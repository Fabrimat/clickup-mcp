/**
 * ClickUp custom fields: definitions, rendering, and value encoding.
 *
 * The load-bearing API facts this module exists to absorb:
 * - PUT /v2/task/{id} does NOT accept custom_fields. Every field changed after creation
 *   costs its own POST /v2/task/{id}/field/{field_id}. There is no batch endpoint.
 * - POST /v2/list/{id}/task DOES accept custom_fields: [{id, value, value_options?}],
 *   so creating a task with its fields already valued is free.
 * - Read and write shapes differ: a dropdown reads back as a numeric `orderindex`
 *   but must be written as the option's UUID.
 */

import { authedFetch, ClickUpAccount, cuFetch } from "./accounts";

const GLOBAL_REFRESH_INTERVAL = 60000; // 60 seconds - that is the rate limit time frame

/**
 * Field types ClickUp computes itself. Writing them is a caller mistake, not an API
 * error to be discovered after half the other fields were already written.
 */
const READ_ONLY_FIELD_TYPES = new Set(["formula", "rollup", "automatic_progress", "voting"]);

// Cache for list custom field definitions to avoid repeated API calls and race conditions
const cachedListFieldPromises = new Map<string, Promise<any[]>>();

/**
 * Custom field definitions for a list, including the ones inherited from its folder,
 * space and workspace. GET /v2/list/{listId}/field, routeKey `list:${listId}`.
 *
 * Caches the PROMISE (not the result) in a module-level Map evicted after
 * GLOBAL_REFRESH_INTERVAL, so concurrent callers before the first resolves share one
 * request - the same pattern as getAllTeamMembers/getCurrentUser in ./utils.
 */
export function getListCustomFields(listId: string): Promise<any[]> {
  if (!listId) {
    return Promise.reject(new Error("Invalid list ID"));
  }

  // Return cached promise if available
  const cachedFields = cachedListFieldPromises.get(listId);
  if (cachedFields) {
    return cachedFields;
  }

  // Create the fetch promise
  const fetchPromise = (async (): Promise<any[]> => {
    const response = await cuFetch(
      `https://api.clickup.com/api/v2/list/${listId}/field`,
      undefined,
      `list:${listId}`
    );

    if (!response.ok) {
      throw new Error(
        `Error fetching custom fields for list ${listId}: ${response.status} ${response.statusText}`
      );
    }

    const data: any = await response.json();
    return Array.isArray(data.fields) ? data.fields : [];
  })();

  // Cache the promise
  cachedListFieldPromises.set(listId, fetchPromise);

  // Auto-cleanup after 60 seconds. Guarded on promise identity: a failed fetch is
  // evicted early (below) and immediately retried, so an unguarded timer from the
  // failed attempt would evict the fresh entry and cut its TTL short.
  const eviction = setTimeout(() => {
    if (cachedListFieldPromises.get(listId) === fetchPromise) {
      cachedListFieldPromises.delete(listId);
      console.error(`Auto-cleaned custom field cache for list ${listId}`);
    }
  }, GLOBAL_REFRESH_INTERVAL);

  // A failure must not poison the cache for a whole minute - drop it right away so the
  // next caller retries, and disarm the timer that has nothing left to clean up. The
  // handler hangs off a derived promise, so callers awaiting the cached one still see
  // the rejection.
  fetchPromise.catch(() => {
    clearTimeout(eviction);
    if (cachedListFieldPromises.get(listId) === fetchPromise) {
      cachedListFieldPromises.delete(listId);
    }
  });

  return fetchPromise;
}

/**
 * Metadata lines for a task's custom fields, appended by generateTaskMetadata.
 *
 * verbose=false (search results, ~50 tasks): only fields that carry a value, decoded,
 *   no UUIDs - search must not pay the token cost of the whole field schema per task.
 * verbose=true (getTaskById): every field defined on the list including the empty ones,
 *   each with its field_id, type and available options, so the agent can write back.
 *
 * Field keys are disambiguated in BOTH modes: two fields may share a name.
 */
export function renderCustomFields(task: any, verbose: boolean): string[] {
  const fields: any[] = Array.isArray(task?.custom_fields) ? task.custom_fields : [];
  if (fields.length === 0) {
    return [];
  }

  const keys = buildFieldKeys(fields);
  const lines: string[] = [];

  fields.forEach((field, index) => {
    const value = normalizeCustomFieldValue(field);

    if (!verbose) {
      // Search results carry meaning only, never schema.
      if (value === "") {
        return;
      }
      lines.push(`${keys[index]}: ${value}`);
      return;
    }

    // GET task already returns every field defined on the list - the `value` key is
    // simply absent when unset - so listing the empty ones costs no extra request.
    lines.push(
      `${keys[index]}: ${value === "" ? "(empty)" : value} [${describeFieldDefinition(field)}]`
    );
  });

  return lines;
}

/**
 * The decoded, human-readable value of one custom field as it appears on a task -
 * dropdown orderindex resolved to the option name, label UUIDs to label names, user
 * objects to usernames, dates to ISO. Empty string when the field has no value.
 *
 * Exists so client-side filtering (searchTasks) can match on meaning without
 * reimplementing the decode or string-scraping rendered output.
 */
export function normalizeCustomFieldValue(field: any): string {
  if (!field || !fieldHasValue(field)) {
    return "";
  }

  const value = field.value;
  const config = field.type_config || {};

  try {
    switch (field.type) {
      case "drop_down": {
        const option = findOptionByValue(config.options, value);
        return option ? optionLabel(option) : renderScalar(value);
      }

      case "labels": {
        const selected = Array.isArray(value) ? value : [value];
        return selected
          .map((entry: any) => {
            const option = findOptionByValue(config.options, entry?.id ?? entry);
            return option ? optionLabel(option) : renderScalar(entry);
          })
          .filter((label: string) => label !== "")
          .join(", ");
      }

      case "users": {
        const users = Array.isArray(value) ? value : [value];
        return users
          .map((user: any) =>
            user && typeof user === "object"
              ? `${user.username || user.email || user.name || user.id} (user_id: ${user.id})`
              : `user_id: ${user}`
          )
          .join(", ");
      }

      case "tasks": {
        const linkedTasks = Array.isArray(value) ? value : [value];
        return linkedTasks
          .map((linked: any) =>
            linked && typeof linked === "object"
              ? `${linked.name || linked.id} (task_id: ${linked.id}${
                  linked.status?.status ? `, status: ${linked.status.status}` : ""
                })`
              : `task_id: ${linked}`
          )
          .join(", ");
      }

      case "date":
        return formatFieldDate(value, config.date_time !== false);

      case "checkbox":
        return String(value) === "true" ? "true" : "false";

      case "currency": {
        const amount =
          typeof config.precision === "number" && Number.isFinite(Number(value))
            ? Number(value).toFixed(config.precision)
            : renderScalar(value);
        return config.currency_type ? `${amount} ${config.currency_type}` : `${amount}`;
      }

      case "location": {
        if (value && typeof value === "object") {
          const coordinates = value.location && typeof value.location === "object" ? value.location : value;
          const address = value.formatted_address || "";
          const hasCoordinates = coordinates.lat !== undefined && coordinates.lng !== undefined;
          if (address && hasCoordinates) {
            return `${address} (lat: ${coordinates.lat}, lng: ${coordinates.lng})`;
          }
          if (address) {
            return address;
          }
          if (hasCoordinates) {
            return `lat: ${coordinates.lat}, lng: ${coordinates.lng}`;
          }
        }
        return renderScalar(value);
      }

      case "manual_progress":
      case "automatic_progress": {
        if (value && typeof value === "object") {
          const parts: string[] = [];
          if (value.current !== undefined && value.current !== null) {
            parts.push(
              value.end !== undefined && value.end !== null
                ? `${value.current} of ${value.end}`
                : `${value.current}`
            );
          }
          if (value.percent_complete !== undefined && value.percent_complete !== null) {
            parts.push(`${value.percent_complete}%`);
          }
          return parts.length > 0 ? parts.join(" - ") : renderScalar(value);
        }
        return renderScalar(value);
      }

      case "emoji":
        return config.count !== undefined
          ? `${renderScalar(value)}/${config.count}`
          : renderScalar(value);

      default:
        // number, short_text, text, url, email, phone - plus anything ClickUp adds
        // later, including the undocumented formula/rollup shapes: render, never crash.
        return renderScalar(value);
    }
  } catch (error) {
    console.error(`Could not decode custom field ${field.name} (field_id: ${field.id}):`, error);
    return renderScalar(value);
  }
}

/**
 * Resolves a caller-supplied field key - a field UUID, or a field name matched
 * case-insensitively - against a list's definitions.
 *
 * THROWS, deliberately: an unknown or ambiguous field name is a caller mistake that
 * must surface before anything is mutated, never as a warning attached to a
 * "success" response. On ambiguity the message lists the candidate field ids so the
 * caller can retry with a UUID.
 */
export function resolveCustomFieldDefinition(definitions: any[], key: string): any {
  const available: any[] = Array.isArray(definitions) ? definitions : [];
  const wanted = String(key ?? "").trim();

  if (!wanted) {
    throw new Error("Custom field key must be a field name or field id, but was empty");
  }

  const byId = available.find((definition) => definition?.id && String(definition.id) === wanted);
  if (byId) {
    return byId;
  }

  // Rendered keys of colliding names carry the field id as a suffix
  // (`custom_company_<uuid>`) - accept those verbatim too.
  const bySuffixedId = available.find(
    (definition) => definition?.id && wanted.endsWith(`_${definition.id}`)
  );
  if (bySuffixedId) {
    return bySuffixedId;
  }

  const lowered = wanted.toLowerCase();
  let matches = available.filter(
    (definition) => String(definition?.name ?? "").trim().toLowerCase() === lowered
  );

  if (matches.length === 0) {
    // Also accept the slugified key from the rendered metadata (`custom_due_quarter`).
    const wantedSlug = slugifyFieldName(wanted.replace(/^custom_/i, ""));
    matches = available.filter((definition) => slugifyFieldName(definition?.name) === wantedSlug);
  }

  if (matches.length === 1) {
    return matches[0];
  }

  if (matches.length === 0) {
    throw new Error(
      `Unknown custom field "${key}". Available fields: ${describeDefinitions(available)}`
    );
  }

  throw new Error(
    `Ambiguous custom field "${key}" - ${matches.length} fields share that name. ` +
      `Retry with one of these field ids: ${describeDefinitions(matches)}`
  );
}

/**
 * Encodes a caller-supplied value into the body of POST /v2/task/{id}/field/{field_id}.
 * THROWS on read-only field types and on values that cannot be encoded for the type.
 */
export function buildCustomFieldValuePayload(
  definition: any,
  input: unknown
): { value: any; value_options?: any } {
  if (!definition || !definition.id) {
    throw new Error("Custom field definition is missing - resolve it first");
  }

  if (READ_ONLY_FIELD_TYPES.has(definition.type)) {
    throw new Error(
      `Custom field "${definition.name}" (field_id: ${definition.id}, type: ${definition.type}) is calculated by ClickUp and cannot be written`
    );
  }

  if (input === undefined || input === null) {
    throw new Error(
      `Custom field "${definition.name}" (field_id: ${definition.id}) got an empty value - ` +
        `pass null through applyCustomFieldValues to clear it instead (that issues a DELETE)`
    );
  }

  const config = definition.type_config || {};

  switch (definition.type) {
    case "drop_down":
      // Written as the option UUID, never the orderindex it reads back as.
      return { value: resolveOption(definition, input).id };

    case "labels": {
      // A full replacement, not a merge.
      const wanted = Array.isArray(input) ? input : [input];
      return { value: wanted.map((entry) => resolveOption(definition, entry).id) };
    }

    case "users": {
      if (isAddRemInput(input)) {
        return {
          value: {
            add: toUserIds(definition, input.add ?? []),
            rem: toUserIds(definition, input.rem ?? []),
          },
        };
      }
      return { value: { add: toUserIds(definition, input), rem: [] } };
    }

    case "tasks": {
      if (isAddRemInput(input)) {
        return {
          value: {
            add: toTaskIds(definition, input.add ?? []),
            rem: toTaskIds(definition, input.rem ?? []),
          },
        };
      }
      return { value: { add: toTaskIds(definition, input), rem: [] } };
    }

    case "date": {
      const { timestamp, hasTime } = parseDateInput(definition, input);
      // The field config decides whether the time part is meaningful; fall back to
      // whatever the caller actually supplied.
      const time = typeof config.date_time === "boolean" ? config.date_time : hasTime;
      return { value: timestamp, value_options: { time } };
    }

    case "location":
      return { value: parseLocationInput(definition, input) };

    case "manual_progress": {
      const current = input && typeof input === "object" ? (input as any).current : input;
      const numeric = Number(current);
      if (!Number.isFinite(numeric)) {
        throw new Error(
          `Custom field "${definition.name}" (field_id: ${definition.id}, type: manual_progress) expects a number, got ${describeInput(input)}`
        );
      }
      return { value: { current: numeric } };
    }

    case "emoji": {
      const numeric = Number(input);
      const max = Number(config.count);
      if (!Number.isInteger(numeric) || numeric < 0 || (Number.isFinite(max) && numeric > max)) {
        throw new Error(
          `Custom field "${definition.name}" (field_id: ${definition.id}, type: emoji) expects an integer between 0 and ${
            Number.isFinite(max) ? max : "the rating count"
          }, got ${describeInput(input)}`
        );
      }
      return { value: numeric };
    }

    case "checkbox": {
      if (typeof input === "boolean") {
        return { value: input };
      }
      const normalized = String(input).trim().toLowerCase();
      if (["true", "1", "yes", "checked"].includes(normalized)) {
        return { value: true };
      }
      if (["false", "0", "no", "unchecked"].includes(normalized)) {
        return { value: false };
      }
      throw new Error(
        `Custom field "${definition.name}" (field_id: ${definition.id}, type: checkbox) expects true or false, got ${describeInput(input)}`
      );
    }

    case "number":
    case "currency": {
      const numeric = typeof input === "number" ? input : Number(String(input).trim());
      if (!Number.isFinite(numeric)) {
        throw new Error(
          `Custom field "${definition.name}" (field_id: ${definition.id}, type: ${definition.type}) expects a number, got ${describeInput(input)}`
        );
      }
      return { value: numeric };
    }

    case "short_text":
    case "text":
    case "url":
    case "email":
    case "phone": {
      if (typeof input === "object") {
        throw new Error(
          `Custom field "${definition.name}" (field_id: ${definition.id}, type: ${definition.type}) expects text, got ${describeInput(input)}`
        );
      }
      return { value: String(input) };
    }

    default:
      // Unknown/new field type: hand the value through untouched rather than block a
      // workspace on a type this build has never heard of.
      return { value: input };
  }
}

/**
 * Encodes a caller-supplied value into one entry of the `custom_fields` array of
 * POST /v2/list/{id}/task. THROWS on the same conditions as
 * buildCustomFieldValuePayload.
 *
 * Note: `value_options` is only honoured by the set-field endpoint; the create body
 * silently ignores it.
 */
export function buildCreateCustomFieldEntry(
  definition: any,
  input: unknown
): { id: string; value: any; value_options?: any } {
  const payload = buildCustomFieldValuePayload(definition, input);
  let value = payload.value;

  // A brand new task has nothing to remove, and the create body takes plain id arrays
  // rather than the add/rem envelope the set-field endpoint wants.
  if ((definition.type === "users" || definition.type === "tasks") && isAddRemInput(value)) {
    value = value.add ?? [];
  }

  return { id: definition.id, value };
}

/**
 * Writes already-resolved values, one POST per field because no batch endpoint exists.
 *
 * Never throws: an API failure on field 3 of 5 must not lose the four that worked.
 * Callers surface `warnings` the way updateTask surfaces tag_warnings /
 * dependency_warnings. Resolution errors are NOT warnings - callers must have run
 * resolveCustomFieldDefinition (which throws) before any mutation.
 */
export async function applyCustomFieldValues(
  taskId: string,
  definitions: any[],
  values: Record<string, unknown>,
  account: ClickUpAccount
): Promise<{ applied: string[]; warnings: string[] }> {
  const applied: string[] = [];
  const warnings: string[] = [];

  // Phase 1: resolve and encode everything BEFORE the first write, so a bad key on the
  // last field cannot leave the first four already mutated. These throws are caller
  // errors and are meant to reach the caller untouched.
  const writes = Object.entries(values || {}).map(([key, input]) => {
    const definition = resolveCustomFieldDefinition(definitions, key);
    // null clears the field - that is a DELETE, not a POST with an empty body.
    const payload = input === null ? null : buildCustomFieldValuePayload(definition, input);
    return { definition, payload };
  });

  // Phase 2: one request per field, because there is no batch endpoint. Failures become
  // warnings so the fields that did land are not lost.
  for (const { definition, payload } of writes) {
    const label = `${definition.name} (field_id: ${definition.id})`;
    const url = `https://api.clickup.com/api/v2/task/${taskId}/field/${definition.id}`;

    try {
      const response = await authedFetch(
        account,
        url,
        payload === null
          ? { method: "DELETE" }
          : {
              method: "POST",
              headers: { "Content-Type": "application/json" },
              body: JSON.stringify(payload),
            }
      );

      if (!response.ok) {
        const body = await response.text().catch(() => "");
        warnings.push(
          `Could not set ${label}: ${response.status} ${response.statusText}${
            body ? ` - ${body.slice(0, 200)}` : ""
          }`
        );
        continue;
      }

      applied.push(label);
    } catch (error) {
      warnings.push(
        `Could not set ${label}: ${error instanceof Error ? error.message : String(error)}`
      );
    }
  }

  return { applied, warnings };
}

// --- internals ---------------------------------------------------------------

/**
 * `value` is simply absent on fields that were never filled in - GET task returns every
 * field defined on the list either way. `false` and `0` are real values.
 */
function fieldHasValue(field: any): boolean {
  const value = field?.value;
  if (value === undefined || value === null || value === "") {
    return false;
  }
  if (Array.isArray(value) && value.length === 0) {
    return false;
  }
  return true;
}

function slugifyFieldName(name: any): string {
  return (
    String(name ?? "")
      .trim()
      .toLowerCase()
      .replace(/[^a-z0-9]+/g, "_")
      .replace(/^_+|_+$/g, "") || "field"
  );
}

/**
 * Metadata keys for a task's fields. Two fields may share a name (a `tasks` "Company"
 * and a `short_text` "Company" is a real workspace), which would otherwise emit two
 * identical lines - so colliding names, and only those, carry their field id.
 */
function buildFieldKeys(fields: any[]): string[] {
  const counts = new Map<string, number>();
  for (const field of fields) {
    const slug = slugifyFieldName(field?.name);
    counts.set(slug, (counts.get(slug) || 0) + 1);
  }

  return fields.map((field) => {
    const slug = slugifyFieldName(field?.name);
    return (counts.get(slug) || 0) > 1 ? `custom_${slug}_${field?.id}` : `custom_${slug}`;
  });
}

/** The schema half of a verbose line: what an agent needs to write the field back. */
function describeFieldDefinition(field: any): string {
  const config = field?.type_config || {};
  const parts = [`field_id: ${field?.id}`, `type: ${field?.type}`];

  switch (field?.type) {
    case "drop_down":
    case "labels":
      parts.push(`options: ${describeOptions(config)}`);
      break;
    case "currency":
      if (config.currency_type) parts.push(`currency: ${config.currency_type}`);
      if (config.precision !== undefined) parts.push(`precision: ${config.precision}`);
      break;
    case "date":
      parts.push(`date_time: ${config.date_time !== false}`);
      break;
    case "emoji":
      if (config.count !== undefined) parts.push(`max: ${config.count}`);
      break;
    case "manual_progress":
      if (config.start !== undefined) parts.push(`start: ${config.start}`);
      if (config.end !== undefined) parts.push(`end: ${config.end}`);
      break;
  }

  if (READ_ONLY_FIELD_TYPES.has(field?.type)) {
    parts.push("read_only: true");
  }

  return parts.join(", ");
}

function describeOptions(config: any): string {
  const options: any[] = Array.isArray(config?.options) ? config.options : [];
  if (options.length === 0) {
    return "none";
  }
  return options.map((option) => `"${optionLabel(option)}" (id: ${option?.id})`).join(", ");
}

function describeDefinitions(definitions: any[]): string {
  if (definitions.length === 0) {
    return "none";
  }
  return definitions
    .map(
      (definition) => `"${definition?.name}" (field_id: ${definition?.id}, type: ${definition?.type})`
    )
    .join(", ");
}

/** `labels` options carry `label`, `drop_down` options carry `name`. */
function optionLabel(option: any): string {
  if (!option || typeof option !== "object") {
    return String(option ?? "");
  }
  return String(option.name ?? option.label ?? option.id ?? "");
}

/** A dropdown reads back as an orderindex, but a UUID is just as valid. */
function findOptionByValue(options: any, value: any): any {
  if (!Array.isArray(options)) {
    return undefined;
  }
  return options.find(
    (option: any) =>
      String(option?.id) === String(value) ||
      (option?.orderindex !== undefined && String(option.orderindex) === String(value))
  );
}

function renderScalar(value: any): string {
  if (value === undefined || value === null) {
    return "";
  }
  if (Array.isArray(value)) {
    return value
      .map((entry) => renderScalar(entry))
      .filter((entry) => entry !== "")
      .join(", ");
  }
  if (typeof value === "object") {
    const meaningful = value.name ?? value.username ?? value.formatted_address ?? value.value;
    if (meaningful !== undefined && meaningful !== null && typeof meaningful !== "object") {
      return String(meaningful);
    }
    try {
      return JSON.stringify(value);
    } catch {
      return String(value);
    }
  }
  return String(value);
}

/**
 * Date fields store epoch ms, sometimes as a string. Date-only fields are rendered in
 * UTC on purpose: they are stored as UTC midnight, and formatting them locally would
 * shift the day for anyone west of Greenwich.
 */
function formatFieldDate(value: any, includeTime: boolean): string {
  const timestamp = typeof value === "number" ? value : parseInt(String(value), 10);
  if (!Number.isFinite(timestamp)) {
    return renderScalar(value);
  }

  const date = new Date(timestamp);
  const pad = (part: number) => String(part).padStart(2, "0");

  if (!includeTime) {
    return `${date.getUTCFullYear()}-${pad(date.getUTCMonth() + 1)}-${pad(date.getUTCDate())}`;
  }

  const offset = date.getTimezoneOffset();
  const sign = offset <= 0 ? "+" : "-";
  const timezoneOffset = `${sign}${pad(Math.floor(Math.abs(offset) / 60))}:${pad(Math.abs(offset) % 60)}`;

  return `${date.getFullYear()}-${pad(date.getMonth() + 1)}-${pad(date.getDate())}T${pad(
    date.getHours()
  )}:${pad(date.getMinutes())}${timezoneOffset}`;
}

function describeInput(input: unknown): string {
  if (typeof input === "object" && input !== null) {
    try {
      return JSON.stringify(input);
    } catch {
      return "[object]";
    }
  }
  return JSON.stringify(input) ?? String(input);
}

/**
 * Accepts an option UUID, an option name (case-insensitively) or - because that is what
 * a dropdown reads back as - an orderindex. Ambiguity throws with the candidate ids
 * rather than guessing.
 */
function resolveOption(definition: any, input: unknown): any {
  const options: any[] = Array.isArray(definition?.type_config?.options)
    ? definition.type_config.options
    : [];

  if (options.length === 0) {
    throw new Error(
      `Custom field "${definition.name}" (field_id: ${definition.id}) has no options to choose from`
    );
  }

  const raw =
    input && typeof input === "object"
      ? (input as any).id ?? (input as any).name ?? (input as any).label
      : input;
  const wanted = String(raw ?? "").trim();

  const byId = options.find((option) => String(option?.id) === wanted);
  if (byId) {
    return byId;
  }

  const byName = options.filter(
    (option) => optionLabel(option).trim().toLowerCase() === wanted.toLowerCase()
  );
  if (byName.length === 1) {
    return byName[0];
  }
  if (byName.length > 1) {
    throw new Error(
      `Ambiguous option "${wanted}" for custom field "${definition.name}" (field_id: ${definition.id}) - ` +
        `${byName.length} options share that name. Retry with one of these option ids: ${byName
          .map((option) => `"${optionLabel(option)}" (id: ${option?.id})`)
          .join(", ")}`
    );
  }

  if (/^\d+$/.test(wanted)) {
    const byIndex = options.filter((option) => String(option?.orderindex) === wanted);
    if (byIndex.length === 1) {
      return byIndex[0];
    }
  }

  throw new Error(
    `Unknown option "${wanted}" for custom field "${definition.name}" (field_id: ${definition.id}). ` +
      `Available options: ${describeOptions(definition.type_config)}`
  );
}

function isAddRemInput(input: unknown): input is { add?: any[]; rem?: any[] } {
  return (
    typeof input === "object" &&
    input !== null &&
    !Array.isArray(input) &&
    ("add" in (input as any) || "rem" in (input as any))
  );
}

function toRawIds(definition: any, input: unknown): any[] {
  const entries = Array.isArray(input) ? input : [input];
  return entries.map((entry) => {
    const raw =
      entry && typeof entry === "object" ? (entry as any).id ?? (entry as any).user?.id : entry;
    if (raw === undefined || raw === null || raw === "") {
      throw new Error(
        `Custom field "${definition.name}" (field_id: ${definition.id}, type: ${definition.type}) got an entry without an id: ${describeInput(entry)}`
      );
    }
    return raw;
  });
}

function toUserIds(definition: any, input: unknown): number[] {
  return toRawIds(definition, input).map((raw) => {
    const numeric = Number(raw);
    if (!Number.isFinite(numeric)) {
      throw new Error(
        `Custom field "${definition.name}" (field_id: ${definition.id}, type: users) expects numeric user ids, got ${describeInput(raw)}`
      );
    }
    return numeric;
  });
}

function toTaskIds(definition: any, input: unknown): string[] {
  return toRawIds(definition, input).map((raw) => String(raw));
}

/** Accepts epoch ms (number or numeric string) as well as an ISO string. */
function parseDateInput(definition: any, input: unknown): { timestamp: number; hasTime: boolean } {
  if (typeof input === "number" && Number.isFinite(input)) {
    return { timestamp: input, hasTime: true };
  }

  const text = String(input).trim();

  if (/^\d+$/.test(text)) {
    return { timestamp: Number(text), hasTime: true };
  }

  const parsed = Date.parse(text);
  if (Number.isNaN(parsed)) {
    throw new Error(
      `Custom field "${definition.name}" (field_id: ${definition.id}, type: date) expects epoch milliseconds or an ISO date, got ${describeInput(input)}`
    );
  }

  return { timestamp: parsed, hasTime: /\d{1,2}:\d{2}/.test(text) };
}

function parseLocationInput(definition: any, input: unknown): any {
  if (!input || typeof input !== "object") {
    throw new Error(
      `Custom field "${definition.name}" (field_id: ${definition.id}, type: location) expects { lat, lng, formatted_address }, got ${describeInput(input)} - ` +
        `ClickUp does not geocode a plain address`
    );
  }

  const source: any = input;
  const coordinates =
    source.location && typeof source.location === "object" ? source.location : source;
  const lat = Number(coordinates.lat);
  const lng = Number(coordinates.lng);

  if (!Number.isFinite(lat) || !Number.isFinite(lng)) {
    throw new Error(
      `Custom field "${definition.name}" (field_id: ${definition.id}, type: location) needs numeric lat and lng, got ${describeInput(input)}`
    );
  }

  return {
    location: { lat, lng },
    formatted_address: String(source.formatted_address ?? ""),
  };
}
