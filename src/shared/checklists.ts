/**
 * Rendering for ClickUp task checklists.
 *
 * Kept in its own module so the read side (getTaskById, via generateTaskMetadata)
 * and the write side (checklist-tools) can evolve without fighting over task-tools.ts.
 */

/**
 * Above this many items per checklist, the tail is summarised instead of listed in
 * full - this runs on every getTaskById, and a checklist with hundreds of items must
 * not drown out the rest of the task metadata.
 */
const MAX_RENDERED_ITEMS_PER_CHECKLIST = 40;

function formatAssignee(assignee: any): string {
  if (!assignee || typeof assignee !== "object") {
    return "";
  }
  const name = assignee.username || assignee.email;
  const id = assignee.id;
  if (name && id !== undefined) {
    return ` (assignee: ${name} (${id}))`;
  }
  if (id !== undefined) {
    return ` (assignee: ${id})`;
  }
  return "";
}

/**
 * One checklist item as a single line. Indented one level further when it has a
 * `parent` (ClickUp supports one level of item nesting) so sub-items are visually
 * grouped under their parent without needing a tree structure.
 */
function renderItemLine(item: any): string | null {
  if (!item || typeof item !== "object" || item.id === undefined) {
    return null;
  }
  const checkbox = item.resolved ? "[x]" : "[ ]";
  const name = typeof item.name === "string" && item.name.length > 0 ? item.name : "(unnamed item)";
  const indent = item.parent ? "    " : "  ";
  return `${indent}${checkbox} ${name} (item_id: ${item.id})${formatAssignee(item.assignee)}`;
}

/**
 * One checklist as a header line ("checklist: ... (checklist_id: ..., resolved/total
 * done)") followed by one indented checkbox line per item. Never throws - a malformed
 * checklist or item is skipped rather than aborting the whole render, since this feeds
 * straight into generateTaskMetadata's output on every getTaskById.
 */
function renderChecklist(checklist: any): string[] {
  if (!checklist || typeof checklist !== "object" || checklist.id === undefined) {
    return [];
  }

  const name = typeof checklist.name === "string" && checklist.name.length > 0
    ? checklist.name
    : "(unnamed checklist)";
  const resolved = Number.isFinite(checklist.resolved) ? checklist.resolved : 0;
  const unresolved = Number.isFinite(checklist.unresolved) ? checklist.unresolved : 0;
  const total = resolved + unresolved;

  const lines = [`checklist: ${name} (checklist_id: ${checklist.id}, ${resolved}/${total} done)`];

  const items = Array.isArray(checklist.items) ? checklist.items : [];
  const sortedItems = [...items].sort((a, b) => {
    const orderA = Number.isFinite(a?.orderindex) ? a.orderindex : 0;
    const orderB = Number.isFinite(b?.orderindex) ? b.orderindex : 0;
    return orderA - orderB;
  });

  const shown = sortedItems.slice(0, MAX_RENDERED_ITEMS_PER_CHECKLIST);
  for (const item of shown) {
    const line = renderItemLine(item);
    if (line) {
      lines.push(line);
    }
  }

  const remaining = sortedItems.length - shown.length;
  if (remaining > 0) {
    lines.push(`  ... and ${remaining} more item(s) (see resolved/unresolved counts above)`);
  }

  return lines;
}

/**
 * Metadata lines describing every checklist on a task, in the flat `key: value`
 * style generateTaskMetadata uses. Returns an empty array when the task has none.
 *
 * Must expose the checklist id and each item id - an agent that reads an item has to
 * be able to resolve/uncheck it afterwards, and this repo's convention is to mention
 * IDs next to names.
 */
export function renderChecklists(task: any): string[] {
  try {
    const checklists = task?.checklists;
    if (!Array.isArray(checklists) || checklists.length === 0) {
      return [];
    }

    const sortedChecklists = [...checklists].sort((a, b) => {
      const orderA = Number.isFinite(a?.orderindex) ? a.orderindex : 0;
      const orderB = Number.isFinite(b?.orderindex) ? b.orderindex : 0;
      return orderA - orderB;
    });

    const lines: string[] = [];
    for (const checklist of sortedChecklists) {
      lines.push(...renderChecklist(checklist));
    }
    return lines;
  } catch (error) {
    console.error("renderChecklists: failed to render task checklists:", error);
    return [];
  }
}
