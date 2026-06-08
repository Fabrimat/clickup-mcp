# Multi-workspace Support Implementation Plan

> **For agentic workers:** REQUIRED SUB-SKILL: Use superpowers:subagent-driven-development (recommended) or superpowers:executing-plans to implement this plan task-by-task. Steps use checkbox (`- [ ]`) syntax for tracking.

**Goal:** Let the ClickUp MCP server serve multiple ClickUp workspaces (each its own API token + team ID, possibly a different account), selectable per tool call, while keeping the single-key `CLICKUP_API_KEY`/`CLICKUP_TEAM_ID` config fully backward compatible.

**Architecture:** Introduce a `ClickUpClient` class (one per workspace) that encapsulates credentials, team-scoped URL builders, and the previously module-level promise caches as instance state. A `WorkspaceRegistry` holds the clients and resolves them by name (default when omitted). A singleton `registry` is built from env at config load. Tools gain an optional `workspace` enum param (only when >1 workspace is configured) and route all API access through `registry.getClient(workspace)`.

**Tech Stack:** TypeScript, `@modelcontextprotocol/sdk`, `zod` (reused for config validation — no new deps), `fuse.js`, `undici` MockAgent for tests, `node:test`.

---

## Key conventions used throughout

- **Auth header:** replace every `{ Authorization: CONFIG.apiKey }` with `client.authHeader`. When other headers are present, e.g. `{ Authorization: CONFIG.apiKey, 'Content-Type': 'application/json' }`, replace with `{ ...client.authHeader, 'Content-Type': 'application/json' }`.
- **Team ID:** replace every `CONFIG.teamId` with `client.teamId`.
- **Client resolution in a handler:** `const client = registry.getClient(workspace);` at the top of the handler body (where `workspace` comes from the destructured args; it is `undefined` in single-workspace mode → resolves to the default).
- **`workspaceParam(registry)`** is typed `z.ZodRawShape` on purpose: spreading a `Record<string, ZodTypeAny>` into a tool's shape literal preserves the precise typing of the known fields while letting handlers read `workspace` (typed `any`) without a TS error. If `tsc` ever complains about `workspace`, fall back to `const workspace = (args as any).workspace as string | undefined;`.
- **Verification per task:** `npm run build` (expect: no TypeScript errors) and `npm test` (expect: all tests pass, no failures). Single new test files can be run with `node --test -r ts-node/register src/tests/<file>.test.ts`.

---

## File Structure

- **Create** `src/shared/clickup-client.ts` — `ClickUpClient` (credentials + caches + API methods + URL builders), `WorkspaceRegistry`, `workspaceParam()`, and the private `createFuseIndex` helper.
- **Modify** `src/shared/config.ts` — keep global settings on `CONFIG`; add `loadWorkspaces()` + exported `registry` singleton; remove the old module-level credential throw (now handled by `loadWorkspaces`).
- **Modify** `src/shared/utils.ts` — keep pure helpers (`isTaskId`, `performMultiTermSearch`, `generateTaskUrl`); convert the 6 stateful helpers + URL generators to thin default-client wrappers during migration; change `formatSpaceTree` to take a `client`. Remove dead wrappers in the cleanup task.
- **Modify** every `src/tools/*.ts` and `src/resources/space-resources.ts` — add `workspace` param, route through the resolved client.
- **Modify** `src/index.ts` — eager parallel per-workspace startup, grouped instructions, startup log, pass default workspace user into registration.
- **Create** `src/tests/config.test.ts` — config parsing / registry / backward-compat / token-redaction tests.
- **Modify** `README.md`, `CHANGELOG.md`, `manifest.json` — docs.

---

## Task 1: `ClickUpClient` + `WorkspaceRegistry` + `workspaceParam`

**Files:**
- Create: `src/shared/clickup-client.ts`

- [ ] **Step 1: Create the file with the full implementation**

```ts
import Fuse from "fuse.js";
import { z } from "zod";

const GLOBAL_REFRESH_INTERVAL = 60000; // 60s — the ClickUp rate-limit window

export interface WorkspaceClientOptions {
  name: string;
  token: string;
  teamId: string;
  description?: string;
}

/**
 * One ClickUp API client per configured workspace. Encapsulates credentials,
 * team-scoped URL builders, and the per-workspace promise caches that used to
 * live at module scope in utils.ts. The token is never logged or serialized.
 */
export class ClickUpClient {
  readonly name: string;
  readonly teamId: string;
  readonly description?: string;
  private readonly apiKey: string;

  private userPromise: Promise<any> | null = null;
  private teamMembersPromise: Promise<string[]> | null = null;
  private spaceSearchIndexPromise: Promise<Fuse<any> | null> | null = null;
  private readonly spaceCache = new Map<string, Promise<any>>();
  private readonly spaceContentCache = new Map<
    string,
    Promise<{ lists: any[]; folders: any[]; documents: any[] }>
  >();
  private readonly taskIndices = new Map<string, Promise<Fuse<any>>>();

  constructor(opts: WorkspaceClientOptions) {
    this.name = opts.name;
    this.apiKey = opts.token;
    this.teamId = opts.teamId;
    this.description = opts.description;
  }

  /** Authorization header for fetch. Token is never exposed elsewhere. */
  get authHeader(): { Authorization: string } {
    return { Authorization: this.apiKey };
  }

  /** Redact the token from any accidental logging / JSON.stringify. */
  toJSON() {
    return { name: this.name, teamId: this.teamId, description: this.description };
  }

  listUrl(listId: string): string {
    return `https://app.clickup.com/${this.teamId}/v/li/${listId}`;
  }
  spaceUrl(spaceId: string): string {
    return `https://app.clickup.com/${this.teamId}/v/s/${spaceId}`;
  }
  folderUrl(folderId: string): string {
    return `https://app.clickup.com/${this.teamId}/v/f/${folderId}`;
  }
  documentUrl(docId: string, pageId?: string): string {
    return pageId
      ? `https://app.clickup.com/${this.teamId}/v/dc/${docId}/${pageId}`
      : `https://app.clickup.com/${this.teamId}/v/dc/${docId}`;
  }

  getCurrentUser(): Promise<any> {
    if (this.userPromise) return this.userPromise;
    const fetchPromise = (async () => {
      const res = await fetch("https://api.clickup.com/api/v2/user", {
        headers: this.authHeader,
      });
      if (!res.ok) {
        throw new Error(`Error fetching user info: ${res.status} ${res.statusText}`);
      }
      return await res.json();
    })();
    this.userPromise = fetchPromise;
    setTimeout(() => {
      this.userPromise = null;
      console.error(`Auto-cleaned user data cache [${this.name}]`);
    }, GLOBAL_REFRESH_INTERVAL);
    return fetchPromise;
  }

  getSpaceDetails(spaceId: string): Promise<any> {
    if (!spaceId) return Promise.reject(new Error("Invalid space ID"));
    const cached = this.spaceCache.get(spaceId);
    if (cached) return cached;
    const fetchPromise = fetch(`https://api.clickup.com/api/v2/space/${spaceId}`, {
      headers: this.authHeader,
    })
      .then((res) => {
        if (!res.ok) throw new Error(`Error fetching space ${spaceId}: ${res.status}`);
        return res.json();
      })
      .catch((error) => {
        console.error(`Network error fetching space ${spaceId}:`, error);
        throw new Error(`Error fetching space ${spaceId}: ${error}`);
      });
    this.spaceCache.set(spaceId, fetchPromise);
    return fetchPromise;
  }

  async getTaskSearchIndex(
    space_ids?: string[],
    list_ids?: string[],
    assignees?: string[]
  ): Promise<Fuse<any> | null> {
    const key = JSON.stringify({
      space_ids: space_ids?.sort(),
      list_ids: list_ids?.sort(),
      assignees: assignees?.sort(),
    });
    const cached = this.taskIndices.get(key);
    if (cached) return cached;
    const fetchPromise = (async (): Promise<Fuse<any>> => {
      console.error(`Refreshing task index [${this.name}] for filters: ${key}`);
      const tasks = await this.fetchTasks(space_ids, list_ids, assignees);
      const index = createFuseIndex(tasks);
      console.error(`Task index [${this.name}] created with ${tasks.length} tasks`);
      return index;
    })();
    this.taskIndices.set(key, fetchPromise);
    setTimeout(() => {
      this.taskIndices.delete(key);
      console.error(`Auto-cleaned index [${this.name}] for filters: ${key}`);
    }, GLOBAL_REFRESH_INTERVAL);
    return fetchPromise;
  }

  private async fetchTasks(
    space_ids?: string[],
    list_ids?: string[],
    assignees?: string[]
  ): Promise<any[]> {
    const queryParams = ["order_by=updated", "subtasks=true"];
    if (space_ids?.length) space_ids.forEach((id) => queryParams.push(`space_ids[]=${id}`));
    if (list_ids?.length) list_ids.forEach((id) => queryParams.push(`list_ids[]=${id}`));
    if (assignees?.length) assignees.forEach((id) => queryParams.push(`assignees[]=${id}`));
    const queryString = queryParams.join("&");
    const maxPages =
      space_ids?.length || list_ids?.length || assignees?.length ? 10 : 30;
    const taskListsPromises = [...Array(maxPages)].map(async (_, i) => {
      const url = `https://api.clickup.com/api/v2/team/${this.teamId}/task?${queryString}&page=${i}`;
      try {
        const res = await fetch(url, { headers: this.authHeader });
        return await res.json();
      } catch (e) {
        console.error(`Error fetching page ${i}:`, e);
        return { tasks: [] };
      }
    });
    const taskLists = await Promise.all(taskListsPromises);
    return taskLists.flatMap((taskList) => taskList.tasks || []);
  }

  getSpaceSearchIndex(): Promise<Fuse<any> | null> {
    if (this.spaceSearchIndexPromise) return this.spaceSearchIndexPromise;
    const fetchPromise = (async (): Promise<Fuse<any> | null> => {
      try {
        const url = `https://api.clickup.com/api/v2/team/${this.teamId}/space`;
        const response = await fetch(url, { headers: this.authHeader });
        if (!response.ok) {
          throw new Error(`Error fetching spaces: ${response.status} ${response.statusText}`);
        }
        const data = await response.json();
        const spacesData = data.spaces || [];
        return new Fuse(spacesData as any[], {
          keys: [
            { name: "name", weight: 0.7 },
            { name: "id", weight: 0.6 },
          ],
          includeScore: true,
          threshold: 0.4,
          minMatchCharLength: 1,
        });
      } catch (error) {
        console.error("Error creating space search index:", error);
        return null;
      }
    })();
    this.spaceSearchIndexPromise = fetchPromise;
    setTimeout(() => {
      this.spaceSearchIndexPromise = null;
      console.error(`Auto-cleaned space search index [${this.name}]`);
    }, GLOBAL_REFRESH_INTERVAL);
    return fetchPromise;
  }

  getSpaceContent(
    spaceId: string
  ): Promise<{ lists: any[]; folders: any[]; documents: any[] }> {
    const cacheKey = `space-content-${spaceId}`;
    const cached = this.spaceContentCache.get(cacheKey);
    if (cached) return cached;
    const fetchPromise = (async () => {
      try {
        const [folders, lists, documents] = await Promise.all([
          fetch(`https://api.clickup.com/api/v2/space/${spaceId}/folder`, {
            headers: this.authHeader,
          })
            .then((response) => response.json())
            .then((json) => json.folders || [])
            .catch((e) => {
              console.error(e);
              return [];
            }),
          fetch(`https://api.clickup.com/api/v2/space/${spaceId}/list`, {
            headers: this.authHeader,
          })
            .then((response) => response.json())
            .then((json) => json.lists || [])
            .catch((e) => {
              console.error(e);
              return [];
            }),
          fetch(
            `https://api.clickup.com/api/v3/workspaces/${this.teamId}/docs?parent_id=${spaceId}`,
            { headers: this.authHeader }
          )
            .then((response) => response.json())
            .then((json) => json.docs || [])
            .catch((e) => {
              console.error(e);
              return [];
            }),
        ]);

        const folderListPromises = folders.map(async (folder: any) => {
          try {
            const folderListResponse = await fetch(
              `https://api.clickup.com/api/v2/folder/${folder.id}/list`,
              { headers: this.authHeader }
            );
            if (folderListResponse.ok) {
              const folderListData = await folderListResponse.json();
              folder.lists = folderListData.lists || [];
            }
            return folder;
          } catch (error) {
            console.error(`Error fetching lists for folder ${folder.id}:`, error);
            folder.lists = [];
            return folder;
          }
        });

        const foldersWithLists = await Promise.all(folderListPromises);
        return { lists, folders: foldersWithLists, documents };
      } catch (error) {
        console.error(`Error fetching space content for ${spaceId}:`, error);
        return { lists: [], folders: [], documents: [] };
      }
    })();
    this.spaceContentCache.set(cacheKey, fetchPromise);
    setTimeout(() => {
      this.spaceContentCache.delete(cacheKey);
      console.error(`Auto-cleaned space content cache [${this.name}] for ${spaceId}`);
    }, GLOBAL_REFRESH_INTERVAL);
    return fetchPromise;
  }

  getAllTeamMembers(): Promise<string[]> {
    if (this.teamMembersPromise) return this.teamMembersPromise;
    const fetchPromise = (async (): Promise<string[]> => {
      try {
        const response = await fetch("https://api.clickup.com/api/v2/team", {
          headers: this.authHeader,
        });
        if (!response.ok) {
          console.error(`Error fetching teams: ${response.status} ${response.statusText}`);
          return [];
        }
        const data = await response.json();
        if (!data.teams || !Array.isArray(data.teams)) return [];
        const currentTeam = data.teams.find((team: any) => team.id === this.teamId);
        if (!currentTeam || !currentTeam.members || !Array.isArray(currentTeam.members)) {
          console.error(`Team ${this.teamId} not found or has no members`);
          return [];
        }
        return currentTeam.members.map((member: any) => member.user?.id).filter(Boolean);
      } catch (error) {
        console.error("Error fetching team members:", error);
        return [];
      }
    })();
    this.teamMembersPromise = fetchPromise;
    setTimeout(() => {
      this.teamMembersPromise = null;
      console.error(`Auto-cleaned team members cache [${this.name}]`);
    }, GLOBAL_REFRESH_INTERVAL);
    return fetchPromise;
  }
}

function createFuseIndex(tasks: any[]): Fuse<any> {
  return new Fuse(tasks, {
    keys: [
      { name: "name", weight: 0.7 },
      { name: "id", weight: 0.6 },
      { name: "text_content", weight: 0.5 },
      { name: "tags.name", weight: 0.4 },
      { name: "assignees.username", weight: 0.4 },
      { name: "list.name", weight: 0.3 },
      { name: "folder.name", weight: 0.2 },
      { name: "space.name", weight: 0.1 },
    ],
    findAllMatches: true,
    includeScore: true,
    minMatchCharLength: 2,
    threshold: 0.4,
  });
}

/** Holds one ClickUpClient per workspace and resolves them by name. */
export class WorkspaceRegistry {
  private readonly clients = new Map<string, ClickUpClient>();
  readonly defaultName: string;

  constructor(clients: ClickUpClient[], defaultName: string) {
    for (const c of clients) this.clients.set(c.name, c);
    if (!this.clients.has(defaultName)) {
      throw new Error(
        `Default workspace "${defaultName}" is not among configured workspaces: ${[
          ...this.clients.keys(),
        ].join(", ")}`
      );
    }
    this.defaultName = defaultName;
  }

  get size(): number {
    return this.clients.size;
  }

  names(): string[] {
    return [...this.clients.keys()];
  }

  getDefault(): ClickUpClient {
    return this.clients.get(this.defaultName)!;
  }

  getClient(name?: string): ClickUpClient {
    if (!name) return this.getDefault();
    const client = this.clients.get(name);
    if (!client) {
      throw new Error(
        `Unknown workspace "${name}". Configured workspaces: ${this.names().join(", ")}`
      );
    }
    return client;
  }

  list(): { name: string; teamId: string; description?: string }[] {
    return [...this.clients.values()].map((c) => ({
      name: c.name,
      teamId: c.teamId,
      description: c.description,
    }));
  }
}

/**
 * Returns the `workspace` schema fragment to spread into a tool's shape.
 * Empty when only one workspace is configured (param is omitted entirely).
 * Typed as ZodRawShape so the spread preserves typing of the tool's other fields.
 */
export function workspaceParam(registry: WorkspaceRegistry): z.ZodRawShape {
  if (registry.size <= 1) return {};
  const names = registry.names() as [string, ...string[]];
  const optionList = registry
    .list()
    .map((w) => (w.description ? `${w.name} (${w.description})` : w.name))
    .join(", ");
  return {
    workspace: z
      .enum(names)
      .optional()
      .describe(
        `Which ClickUp workspace to target. Options: ${optionList}. Defaults to "${registry.defaultName}".`
      ),
  };
}
```

- [ ] **Step 2: Verify it compiles**

Run: `npm run build`
Expected: PASS (no TypeScript errors). Nothing imports the new file yet, so behavior is unchanged.

- [ ] **Step 3: Commit**

```bash
git add src/shared/clickup-client.ts
git commit -m "Add ClickUpClient and WorkspaceRegistry"
```

---

## Task 2: `loadWorkspaces()` + `registry` singleton in config.ts

**Files:**
- Modify: `src/shared/config.ts`
- Test: `src/tests/config.test.ts` (created here)

- [ ] **Step 1: Write the failing tests**

Create `src/tests/config.test.ts`:

```ts
import { test } from "node:test";
import assert from "node:assert/strict";

// Ensure the module-load `registry = loadWorkspaces()` succeeds when config.ts
// is first imported (it reads env at import time, like CONFIG does today).
process.env.CLICKUP_API_KEY = "test-key";
process.env.CLICKUP_TEAM_ID = "team1";

test("backward-compatible single key produces one 'default' workspace", async () => {
  delete process.env.CLICKUP_WORKSPACES;
  process.env.CLICKUP_API_KEY = "test-key";
  process.env.CLICKUP_TEAM_ID = "team1";
  const { loadWorkspaces } = await import("../shared/config");
  const reg = loadWorkspaces();
  assert.equal(reg.size, 1);
  assert.equal(reg.defaultName, "default");
  assert.equal(reg.getClient().teamId, "team1");
  assert.equal(reg.getClient("default").teamId, "team1");
});

test("throws on malformed CLICKUP_WORKSPACES JSON", async () => {
  process.env.CLICKUP_WORKSPACES = "{not valid json";
  const { loadWorkspaces } = await import("../shared/config");
  assert.throws(() => loadWorkspaces(), /not valid JSON/);
  delete process.env.CLICKUP_WORKSPACES;
});

test("throws when a workspace is missing teamId", async () => {
  process.env.CLICKUP_WORKSPACES = JSON.stringify({
    workspaces: { a: { token: "pk_x" } },
  });
  const { loadWorkspaces } = await import("../shared/config");
  assert.throws(() => loadWorkspaces(), /teamId/);
  delete process.env.CLICKUP_WORKSPACES;
});

test("parses valid multi-workspace config and honors explicit default", async () => {
  process.env.CLICKUP_WORKSPACES = JSON.stringify({
    default: "makercamp",
    workspaces: {
      shapescape: { token: "pk_a", teamId: "111", description: "Shapescape" },
      makercamp: { token: "pk_b", teamId: "222", description: "Maker Camp" },
    },
  });
  const { loadWorkspaces } = await import("../shared/config");
  const reg = loadWorkspaces();
  assert.equal(reg.size, 2);
  assert.equal(reg.defaultName, "makercamp");
  assert.equal(reg.getClient("shapescape").teamId, "111");
  assert.equal(reg.getClient().teamId, "222"); // default resolves to makercamp
  assert.throws(() => reg.getClient("nope"), /Unknown workspace/);
  delete process.env.CLICKUP_WORKSPACES;
});

test("defaults to the first workspace when no default is given", async () => {
  process.env.CLICKUP_WORKSPACES = JSON.stringify({
    workspaces: {
      first: { token: "pk_a", teamId: "111" },
      second: { token: "pk_b", teamId: "222" },
    },
  });
  const { loadWorkspaces } = await import("../shared/config");
  const reg = loadWorkspaces();
  assert.equal(reg.defaultName, "first");
  delete process.env.CLICKUP_WORKSPACES;
});

test("throws when default names an unknown workspace", async () => {
  process.env.CLICKUP_WORKSPACES = JSON.stringify({
    default: "ghost",
    workspaces: { a: { token: "pk", teamId: "1" } },
  });
  const { loadWorkspaces } = await import("../shared/config");
  assert.throws(() => loadWorkspaces(), /default/);
  delete process.env.CLICKUP_WORKSPACES;
});

test("never exposes tokens via list() or client serialization", async () => {
  process.env.CLICKUP_WORKSPACES = JSON.stringify({
    workspaces: { a: { token: "pk_secret", teamId: "1" } },
  });
  const { loadWorkspaces } = await import("../shared/config");
  const reg = loadWorkspaces();
  const serialized =
    JSON.stringify(reg.list()) + JSON.stringify(reg.getClient("a"));
  assert.ok(!serialized.includes("pk_secret"), "token must not be serialized");
  delete process.env.CLICKUP_WORKSPACES;
});
```

- [ ] **Step 2: Run the tests to verify they fail**

Run: `node --test -r ts-node/register src/tests/config.test.ts`
Expected: FAIL — `loadWorkspaces` is not exported from `../shared/config` yet.

- [ ] **Step 3: Implement `loadWorkspaces` + `registry` in config.ts**

In `src/shared/config.ts`, add the imports at the top (after existing imports / before the `CONFIG` block):

```ts
import { z } from "zod";
import { ClickUpClient, WorkspaceRegistry } from "./clickup-client";
```

Replace the trailing `CONFIG` export + throw block (currently lines ~61–71):

```ts
export const CONFIG = {
  apiKey: process.env.CLICKUP_API_KEY!,
  teamId: process.env.CLICKUP_TEAM_ID!,
  maxImages: process.env.MAX_IMAGES ? parseInt(process.env.MAX_IMAGES) : 4,
  maxResponseSizeMB: process.env.MAX_RESPONSE_SIZE_MB ? parseFloat(process.env.MAX_RESPONSE_SIZE_MB) : 1,
  primaryLanguageHint: detectedLanguageHint, // Store the cleaned code directly
  mode: mcpMode,
};

if (!CONFIG.apiKey || !CONFIG.teamId) {
  throw new Error("Missing Clickup API key or team ID");
}
```

with:

```ts
// Global, workspace-independent settings.
export const CONFIG = {
  apiKey: process.env.CLICKUP_API_KEY, // kept for transitional compatibility; prefer registry clients
  teamId: process.env.CLICKUP_TEAM_ID,
  maxImages: process.env.MAX_IMAGES ? parseInt(process.env.MAX_IMAGES) : 4,
  maxResponseSizeMB: process.env.MAX_RESPONSE_SIZE_MB ? parseFloat(process.env.MAX_RESPONSE_SIZE_MB) : 1,
  primaryLanguageHint: detectedLanguageHint, // Store the cleaned code directly
  mode: mcpMode,
};

const workspaceEntrySchema = z.object({
  token: z.string().min(1, "token must be a non-empty string"),
  teamId: z.string().min(1, "teamId must be a non-empty string"),
  description: z.string().optional(),
});

const workspacesConfigSchema = z.object({
  default: z.string().optional(),
  workspaces: z
    .record(z.string(), workspaceEntrySchema)
    .refine((w) => Object.keys(w).length > 0, {
      message: "must contain at least one workspace",
    }),
});

/**
 * Build the workspace registry from env. Prefers CLICKUP_WORKSPACES (JSON);
 * falls back to the legacy CLICKUP_API_KEY + CLICKUP_TEAM_ID single workspace.
 * Reads process.env at call time so it is directly unit-testable.
 */
export function loadWorkspaces(): WorkspaceRegistry {
  const raw = process.env.CLICKUP_WORKSPACES;
  if (raw && raw.trim()) {
    let parsed: unknown;
    try {
      parsed = JSON.parse(raw);
    } catch (e) {
      throw new Error(
        `CLICKUP_WORKSPACES is not valid JSON: ${e instanceof Error ? e.message : String(e)}`
      );
    }
    const result = workspacesConfigSchema.safeParse(parsed);
    if (!result.success) {
      const detail = result.error.issues
        .map((i) => `${i.path.join(".") || "(root)"}: ${i.message}`)
        .join("; ");
      throw new Error(`CLICKUP_WORKSPACES is invalid: ${detail}`);
    }
    const cfg = result.data;
    const names = Object.keys(cfg.workspaces);
    if (cfg.default && !cfg.workspaces[cfg.default]) {
      throw new Error(
        `CLICKUP_WORKSPACES.default "${cfg.default}" does not match any configured workspace: ${names.join(", ")}`
      );
    }
    const defaultName = cfg.default ?? names[0];
    const clients = names.map(
      (name) =>
        new ClickUpClient({
          name,
          token: cfg.workspaces[name].token,
          teamId: cfg.workspaces[name].teamId,
          description: cfg.workspaces[name].description,
        })
    );
    return new WorkspaceRegistry(clients, defaultName);
  }

  // Backward-compatible single-workspace config.
  const apiKey = process.env.CLICKUP_API_KEY;
  const teamId = process.env.CLICKUP_TEAM_ID;
  if (!apiKey || !teamId) {
    throw new Error("Missing Clickup API key or team ID");
  }
  const client = new ClickUpClient({ name: "default", token: apiKey, teamId });
  return new WorkspaceRegistry([client], "default");
}

export const registry = loadWorkspaces();
```

Note: `CONFIG.apiKey`/`CONFIG.teamId` lose their `!` (now `string | undefined`). That is fine — every remaining direct consumer is migrated to a `client` in later tasks, and those references are still present (and still env-backed) during the migration.

- [ ] **Step 4: Run the new tests to verify they pass**

Run: `node --test -r ts-node/register src/tests/config.test.ts`
Expected: PASS (all 7 tests).

- [ ] **Step 5: Run the full suite to confirm no regressions**

Run: `npm test`
Expected: PASS (all tests, including pre-existing ones).

- [ ] **Step 6: Commit**

```bash
git add src/shared/config.ts src/tests/config.test.ts
git commit -m "Add workspace config loading and registry singleton"
```

---

## Task 3: Move stateful helpers onto the client; leave default-client wrappers in utils.ts

**Files:**
- Modify: `src/shared/utils.ts`

This keeps every existing import working (callers still use the default workspace) while the real logic now lives on `ClickUpClient`. Behavior is unchanged because the default client uses the same env credentials.

- [ ] **Step 1: Replace the moved implementations in `utils.ts` with wrappers**

In `src/shared/utils.ts`:

1. Add an import at the top: `import { registry } from "./config";`
2. Delete the body of these functions and the now-unused module-level cache variables (`cachedUserPromise`, `spaceCache`, `taskIndices`, `fetchTasks`, `createFuseIndex`, `spaceSearchIndexPromise`, `listCache`, `cachedTeamMembersPromise`) and the `GLOBAL_REFRESH_INTERVAL` constant, replacing the six stateful helpers with thin wrappers that delegate to the default client:

```ts
export async function getCurrentUser() {
  return registry.getDefault().getCurrentUser();
}

export function getSpaceDetails(spaceId: string): Promise<any> {
  return registry.getDefault().getSpaceDetails(spaceId);
}

export async function getTaskSearchIndex(
  space_ids?: string[],
  list_ids?: string[],
  assignees?: string[]
): Promise<Fuse<any> | null> {
  return registry.getDefault().getTaskSearchIndex(space_ids, list_ids, assignees);
}

export async function getSpaceSearchIndex(): Promise<Fuse<any> | null> {
  return registry.getDefault().getSpaceSearchIndex();
}

export async function getSpaceContent(
  spaceId: string
): Promise<{ lists: any[]; folders: any[]; documents: any[] }> {
  return registry.getDefault().getSpaceContent(spaceId);
}

export async function getAllTeamMembers(): Promise<string[]> {
  return registry.getDefault().getAllTeamMembers();
}
```

3. Keep `isTaskId`, `performMultiTermSearch`, and `generateTaskUrl` exactly as they are (pure helpers). Keep the `import Fuse from 'fuse.js';` line (still used by the wrapper return types and `performMultiTermSearch`).
4. Keep the URL generators `generateListUrl`, `generateSpaceUrl`, `generateFolderUrl`, `generateDocumentUrl` for now, but make each delegate to the default client so they stay correct and `CONFIG.teamId` is no longer read here:

```ts
export function generateListUrl(listId: string): string {
  return registry.getDefault().listUrl(listId);
}
export function generateSpaceUrl(spaceId: string): string {
  return registry.getDefault().spaceUrl(spaceId);
}
export function generateFolderUrl(folderId: string): string {
  return registry.getDefault().folderUrl(folderId);
}
export function generateDocumentUrl(docId: string, pageId?: string): string {
  return registry.getDefault().documentUrl(docId, pageId);
}
```

5. **Leave `formatSpaceTree` unchanged in this task.** It keeps calling the standalone `generateSpaceUrl`/`generateListUrl`/`generateFolderUrl`/`generateDocumentUrl` wrappers — which now delegate to the default client, so it stays correct for the default workspace and the build stays green. Its signature is changed (to take a `client`) together with both of its call sites in Task 10.

- [ ] **Step 2: Verify build + tests**

Run: `npm run build`
Expected: PASS.

Run: `npm test`
Expected: PASS (all tests). The searchTasks/getTaskById/searchSpaces tests still hit `team1` because the default client uses the env credentials.

- [ ] **Step 3: Commit**

```bash
git add src/shared/utils.ts
git commit -m "Move stateful API helpers onto ClickUpClient with default-client wrappers"
```

---

## Task 4: Migrate `task-tools.ts` (read)

**Files:**
- Modify: `src/tools/task-tools.ts`

`generateTaskMetadata` is shared with `search-tools.ts`, so it gains an **optional last** `client` param defaulting to the default client — this keeps `search-tools.ts` compiling until Task 5.

- [ ] **Step 1: Update imports**

Replace:
```ts
import { CONFIG } from "../shared/config";
import { isTaskId, getSpaceDetails, getAllTeamMembers } from "../shared/utils";
```
with:
```ts
import { registry, workspaceParam } from "../shared/config";
import { ClickUpClient } from "../shared/clickup-client";
import { isTaskId } from "../shared/utils";
```
Add to `src/shared/config.ts` a re-export so tools have one import site:
```ts
export { workspaceParam } from "./clickup-client";
```
(Place this near the `registry` export.)

- [ ] **Step 2: Add the workspace param and resolve the client in `getTaskById`**

In the `getTaskById` registration, change the schema object from:
```ts
    {
      id: z
        .string()
        // ...unchanged...
        .describe(/* unchanged */),
    },
```
to add the workspace param via spread:
```ts
    {
      id: z
        .string()
        .min(6)
        .max(9)
        .refine(val => isTaskId(val), {
          message: "Task ID must be 6-9 alphanumeric characters only"
        })
        .describe(
          `The 6-9 character ID of the task to get without a prefix like "#", "CU-" or "https://app.clickup.com/t/"`
        ),
      ...workspaceParam(registry),
    },
```
Change the handler signature from `async ({ id }) => {` to `async ({ id, workspace }) => {` and add as its first line:
```ts
      const client = registry.getClient(workspace);
```
Thread `client` into the three loaders:
```ts
      const [taskDetailContentBlocks, commentEvents, statusChangeEvents] = await Promise.all([
        loadTaskContent(id, client),
        loadTaskComments(id, client),
        loadTimeInStatusHistory(id, client),
      ]);
```

- [ ] **Step 3: Thread `client` through the module-level helpers**

Update these function signatures and their `fetch` calls:

- `fetchTaskTimeEntries(taskId: string, client: ClickUpClient)`:
  - `const teamMembers = await client.getAllTeamMembers();`
  - `fetch(\`https://api.clickup.com/api/v2/team/${client.teamId}/time_entries?${params}\`, { headers: client.authHeader })`
- `loadTaskContent(taskId: string, client: ClickUpClient)`:
  - `fetch(..., { headers: client.authHeader })`
  - inside, `const timeEntries = await fetchTaskTimeEntries(task.id, client);`
  - `return await generateTaskMetadata(task, timeEntries, true, client);`
- `loadTaskComments(id: string, client: ClickUpClient)`: `fetch(..., { headers: client.authHeader })`
- `loadTimeInStatusHistory(taskId: string, client: ClickUpClient)`: `fetch(url, { headers: client.authHeader })`

- [ ] **Step 4: Update `generateTaskMetadata` to accept an optional client**

Change its signature:
```ts
export async function generateTaskMetadata(
  task: any,
  timeEntries?: any[],
  isDetailView: boolean = false,
  client: ClickUpClient = registry.getDefault()
): Promise<ContentBlock> {
```
and replace `const spaceDetails = await getSpaceDetails(task.space.id);` with `const spaceDetails = await client.getSpaceDetails(task.space.id);`.

- [ ] **Step 5: Verify build + tests**

Run: `npm run build`
Expected: PASS (`search-tools.ts` still compiles because the new `client` arg is optional).

Run: `node --test -r ts-node/register src/tests/getTaskById.test.ts`
Expected: PASS.

Run: `npm test`
Expected: PASS.

- [ ] **Step 6: Commit**

```bash
git add src/tools/task-tools.ts src/shared/config.ts
git commit -m "Route task read tools through the resolved workspace client"
```

---

## Task 5: Migrate `search-tools.ts`

**Files:**
- Modify: `src/tools/search-tools.ts`

- [ ] **Step 1: Update imports**

Replace:
```ts
import {CONFIG} from "../shared/config";
import {isTaskId, getTaskSearchIndex, performMultiTermSearch} from "../shared/utils";
```
with:
```ts
import {CONFIG, registry, workspaceParam} from "../shared/config";
import {isTaskId, performMultiTermSearch} from "../shared/utils";
```
(`CONFIG` is still used for `CONFIG.primaryLanguageHint` in the description.)

- [ ] **Step 2: Add the workspace param to the schema**

After the `assigned_to_me` field in the schema object, add:
```ts
      ...workspaceParam(registry),
```

- [ ] **Step 3: Resolve the client and the correct "me" id**

Change the handler signature to include `workspace`:
```ts
    async ({terms, list_ids, space_ids, only_todo, status, assigned_to_me, workspace}) => {
```
Replace the first lines of the body:
```ts
      const assignees = assigned_to_me ? [userData.user.id as string] : [];
      const searchIndex = await getTaskSearchIndex(space_ids, list_ids, assignees);
```
with:
```ts
      const client = registry.getClient(workspace);
      let assignees: string[] = [];
      if (assigned_to_me) {
        // "me" differs per account; resolve from the selected workspace when one is given.
        const wsUser = workspace ? await client.getCurrentUser() : userData;
        assignees = [wsUser.user.id as string];
      }
      const searchIndex = await client.getTaskSearchIndex(space_ids, list_ids, assignees);
```

- [ ] **Step 4: Route the direct task-id fetch and metadata through the client**

- Replace the direct fetch header `{headers: {Authorization: CONFIG.apiKey}}` with `{headers: client.authHeader}`.
- Both `generateTaskMetadata(task)` call sites (the no-terms branch and the final return) become `generateTaskMetadata(task, undefined, false, client)`.

- [ ] **Step 5: Verify build + tests**

Run: `npm run build`
Expected: PASS.

Run: `node --test -r ts-node/register src/tests/searchTasks.test.ts`
Expected: PASS (2 tests — they pass `userData` and no `workspace`, so the default client + `team1` paths are used exactly as before).

Run: `npm test`
Expected: PASS.

- [ ] **Step 6: Commit**

```bash
git add src/tools/search-tools.ts
git commit -m "Route search tools through the resolved workspace client"
```

---

## Task 6: Migrate `task-write-tools.ts`

**Files:**
- Modify: `src/tools/task-write-tools.ts`

- [ ] **Step 1: Update imports**

Replace:
```ts
import { CONFIG } from "../shared/config";
import { getCurrentUser } from "../shared/utils";
```
with:
```ts
import { CONFIG, registry, workspaceParam } from "../shared/config";
import { ClickUpClient } from "../shared/clickup-client";
```
(`CONFIG` is still used for `CONFIG.primaryLanguageHint` in descriptions.)

- [ ] **Step 2: `addComment` — add param, resolve client**

- Add `...workspaceParam(registry),` to the schema object (after `comment`).
- Handler signature → `async ({ task_id, comment, workspace }) => {`; first body line inside `try`: `const client = registry.getClient(workspace);`
- Replace the POST headers `{ Authorization: CONFIG.apiKey, 'Content-Type': 'application/json' }` with `{ ...client.authHeader, 'Content-Type': 'application/json' }`.

- [ ] **Step 3: `updateTask` — add param, resolve client**

- Add `...workspaceParam(registry),` to the schema object (after `linked_tasks`).
- Handler signature → add `, workspace` to the destructured params.
- First body line inside `try`: `const client = registry.getClient(workspace);`
- Replace `const userData = await getCurrentUser();` with `const userData = await client.getCurrentUser();`.
- Replace all header occurrences in this handler:
  - `{ Authorization: CONFIG.apiKey }` → `client.authHeader` (the GET task fetch, the refresh fetch, the add/remove tag fetches).
  - `{ Authorization: CONFIG.apiKey, 'Content-Type': 'application/json' }` → `{ ...client.authHeader, 'Content-Type': 'application/json' }` (the PUT update).
- Pass `client` to dependency handling: change `updateTaskDependencies(task_id, taskData, { blocking, waiting_on, linked_tasks })` to `updateTaskDependencies(task_id, taskData, { blocking, waiting_on, linked_tasks }, client)`.

- [ ] **Step 4: `createTask` — add param, resolve client**

- Add `...workspaceParam(registry),` to the schema object (after `assignees`).
- Handler signature → add `, workspace`.
- First body line inside `try`: `const client = registry.getClient(workspace);`
- Replace `const userData = await getCurrentUser();` with `const userData = await client.getCurrentUser();`.
- Replace POST headers `{ Authorization: CONFIG.apiKey, 'Content-Type': 'application/json' }` with `{ ...client.authHeader, 'Content-Type': 'application/json' }`.

- [ ] **Step 5: Thread `client` into `updateTaskDependencies`**

Change its signature:
```ts
async function updateTaskDependencies(
  taskId: string,
  taskData: any,
  dependencies: { blocking?: string[]; waiting_on?: string[]; linked_tasks?: string[]; },
  client: ClickUpClient
): Promise<string[]> {
```
Inside the nested `modifyDependency`, replace every `{ Authorization: CONFIG.apiKey }` with `client.authHeader`, and `{ Authorization: CONFIG.apiKey, 'Content-Type': 'application/json' }` with `{ ...client.authHeader, 'Content-Type': 'application/json' }`.

- [ ] **Step 6: Verify build + tests**

Run: `npm run build`
Expected: PASS.

Run: `node --test -r ts-node/register src/tests/createTask.test.ts src/tests/updateTask.test.ts src/tests/addComment.test.ts`
Expected: PASS.

Run: `npm test`
Expected: PASS.

- [ ] **Step 7: Commit**

```bash
git add src/tools/task-write-tools.ts
git commit -m "Route task write tools through the resolved workspace client"
```

---

## Task 7: Migrate `list-tools.ts`

**Files:**
- Modify: `src/tools/list-tools.ts`

- [ ] **Step 1: Update imports**

Replace:
```ts
import { CONFIG } from "../shared/config";
import { generateListUrl, generateSpaceUrl } from "../shared/utils";
```
with:
```ts
import { registry, workspaceParam } from "../shared/config";
```

- [ ] **Step 2: `getListInfo` (read)**

- Add `...workspaceParam(registry),` to the schema (after `list_id`).
- Handler signature → `async ({ list_id, workspace }) => {`; first line inside `try`: `const client = registry.getClient(workspace);`
- Replace both `{ Authorization: CONFIG.apiKey }` headers with `client.authHeader`.
- Replace `generateListUrl(list_id)` → `client.listUrl(list_id)` and `generateSpaceUrl(listData.space?.id || '')` → `client.spaceUrl(listData.space?.id || '')`.

- [ ] **Step 3: `updateListInfo` (write)**

- Add `...workspaceParam(registry),` to the schema (after `append_description`).
- Handler signature → `async ({ list_id, append_description, workspace }) => {`; first line inside `try`: `const client = registry.getClient(workspace);`
- Replace the GET header `{ Authorization: CONFIG.apiKey }` with `client.authHeader`.
- Replace the PUT headers `{ Authorization: CONFIG.apiKey, 'Content-Type': 'application/json' }` with `{ ...client.authHeader, 'Content-Type': 'application/json' }`.

- [ ] **Step 4: Verify build + tests**

Run: `npm run build`
Expected: PASS.

Run: `node --test -r ts-node/register src/tests/getListInfo.test.ts src/tests/updateListInfo.test.ts`
Expected: PASS.

Run: `npm test`
Expected: PASS.

- [ ] **Step 5: Commit**

```bash
git add src/tools/list-tools.ts
git commit -m "Route list tools through the resolved workspace client"
```

---

## Task 8: Migrate `time-tools.ts`

**Files:**
- Modify: `src/tools/time-tools.ts`

- [ ] **Step 1: Update imports**

Replace:
```ts
import { CONFIG } from "../shared/config";
import { getAllTeamMembers } from "../shared/utils";
```
with:
```ts
import { registry, workspaceParam } from "../shared/config";
```

- [ ] **Step 2: `getTimeEntries` (read)**

- Add `...workspaceParam(registry),` to the schema (after `include_all_users`).
- Handler signature → add `, workspace`; first line inside `try`: `const client = registry.getClient(workspace);`
- Replace `const teamMembers = await getAllTeamMembers();` with `const teamMembers = await client.getAllTeamMembers();`.
- Replace `fetch(\`https://api.clickup.com/api/v2/team/${CONFIG.teamId}/time_entries?${params}\`, { headers: { Authorization: CONFIG.apiKey } })` with `fetch(\`https://api.clickup.com/api/v2/team/${client.teamId}/time_entries?${params}\`, { headers: client.authHeader })`.

- [ ] **Step 3: `createTimeEntry` (write)**

- Add `...workspaceParam(registry),` to the schema (after `start_time`).
- Handler signature → add `, workspace`; first line inside `try`: `const client = registry.getClient(workspace);`
- Replace `fetch(\`https://api.clickup.com/api/v2/team/${CONFIG.teamId}/time_entries\`, { method: 'POST', headers: { Authorization: CONFIG.apiKey, 'Content-Type': 'application/json' }, ... })` with `client.teamId` and `{ ...client.authHeader, 'Content-Type': 'application/json' }`.

- [ ] **Step 4: Verify build + tests**

Run: `npm run build`
Expected: PASS.

Run: `node --test -r ts-node/register src/tests/getTimeEntries.test.ts src/tests/createTimeEntry.test.ts`
Expected: PASS.

Run: `npm test`
Expected: PASS.

- [ ] **Step 5: Commit**

```bash
git add src/tools/time-tools.ts
git commit -m "Route time tools through the resolved workspace client"
```

---

## Task 9: Migrate `doc-tools.ts`

**Files:**
- Modify: `src/tools/doc-tools.ts`

`readDocument`'s description references `generateDocumentUrl('doc_id', 'page_id')` at registration time. Use the default client there (the description is static); resolve the per-call client inside handlers.

- [ ] **Step 1: Update imports**

Replace:
```ts
import { CONFIG } from "../shared/config";
import { generateDocumentUrl } from "../shared/utils";
```
with:
```ts
import { registry, workspaceParam } from "../shared/config";
```

- [ ] **Step 2: `readDocument` (read)**

- In the description array, replace `${generateDocumentUrl('doc_id', 'page_id')}` with `${registry.getDefault().documentUrl('doc_id', 'page_id')}`.
- Add `...workspaceParam(registry),` to the schema (after `page`).
- Handler signature → `async ({ doc_id, page, workspace }) => {`; first line inside `try`: `const client = registry.getClient(workspace);`
- Replace every `CONFIG.teamId` with `client.teamId` (3 fetch URLs: docs, pageListing, pages/<id>).
- Replace every `{ Authorization: CONFIG.apiKey }` with `client.authHeader`.
- Replace every `generateDocumentUrl(doc_id)` → `client.documentUrl(doc_id)` and `generateDocumentUrl(doc_id, targetPage.id)` → `client.documentUrl(doc_id, targetPage.id)`.

- [ ] **Step 3: `updateDocumentPage` (write)**

- Add `...workspaceParam(registry),` to the schema (after `append`).
- Handler signature → add `, workspace`; first line inside `try`: `const client = registry.getClient(workspace);`
- Replace `CONFIG.teamId` → `client.teamId` in the PUT URL.
- Replace `{ Authorization: CONFIG.apiKey, 'Content-Type': 'application/json' }` → `{ ...client.authHeader, 'Content-Type': 'application/json' }`.
- Replace `generateDocumentUrl(doc_id, page_id)` → `client.documentUrl(doc_id, page_id)`.

- [ ] **Step 4: `createDocumentOrPage` (write)**

- Add `...workspaceParam(registry),` to the schema (after `content`).
- Handler signature → add `, workspace`; first line inside `try`: `const client = registry.getClient(workspace);`
- Replace every `CONFIG.teamId` → `client.teamId` (the docs POST, the pages POST for a new doc, and the pages POST for an existing doc — 3 URLs).
- Replace every `{ Authorization: CONFIG.apiKey, 'Content-Type': 'application/json' }` → `{ ...client.authHeader, 'Content-Type': 'application/json' }`.
- Replace every `generateDocumentUrl(newDocId)`, `generateDocumentUrl(newDocId, firstPage.id)`, `generateDocumentUrl(doc_id, newPage.id)` with `client.documentUrl(...)` equivalents.

- [ ] **Step 5: Verify build + tests**

Run: `npm run build`
Expected: PASS.

Run: `node --test -r ts-node/register src/tests/readDocument.test.ts src/tests/writeDocument.test.ts`
Expected: PASS.

Run: `npm test`
Expected: PASS.

- [ ] **Step 6: Commit**

```bash
git add src/tools/doc-tools.ts
git commit -m "Route document tools through the resolved workspace client"
```

---

## Task 10: Migrate `space-tools.ts` + `space-resources.ts` + `formatSpaceTree` signature

**Files:**
- Modify: `src/shared/utils.ts` (change `formatSpaceTree` signature)
- Modify: `src/tools/space-tools.ts`
- Modify: `src/resources/space-resources.ts`

Do all three together so the build stays green (these are the only callers of `formatSpaceTree`).

- [ ] **Step 1: Change `formatSpaceTree` to take a client**

In `src/shared/utils.ts`, add `import { ClickUpClient } from "./clickup-client";` (if not already present from Task 3) and change the signature + URL calls:
```ts
export function formatSpaceTree(
  client: ClickUpClient,
  space: any,
  lists: any[],
  folders: any[],
  documents: any[]
): string {
```
Inside the body replace:
- `generateSpaceUrl(space.id)` → `client.spaceUrl(space.id)`
- `generateListUrl(list.id)` (both occurrences) → `client.listUrl(list.id)`
- `generateFolderUrl(folder.id)` → `client.folderUrl(folder.id)`
- `generateDocumentUrl(document.id)` → `client.documentUrl(document.id)`

- [ ] **Step 2: Migrate `space-tools.ts`**

Replace the import:
```ts
import { getSpaceSearchIndex, getSpaceContent, performMultiTermSearch, formatSpaceTree } from "../shared/utils";
```
with:
```ts
import { performMultiTermSearch, formatSpaceTree } from "../shared/utils";
import { registry, workspaceParam } from "../shared/config";
```
- Add `...workspaceParam(registry),` to the schema (after `archived`).
- Handler signature → `async ({ terms, archived = false, workspace }) => {`; first line inside `try`: `const client = registry.getClient(workspace);`
- Replace `await getSpaceSearchIndex()` → `await client.getSpaceSearchIndex()`.
- Replace `await getSpaceContent(space.id)` → `await client.getSpaceContent(space.id)`.
- Replace `formatSpaceTree(space, lists, folders, documents)` → `formatSpaceTree(client, space, lists, folders, documents)`.

- [ ] **Step 3: Migrate `space-resources.ts`**

Resources have no per-call workspace param; they operate on the default workspace. Replace the import:
```ts
import { getSpaceSearchIndex, getSpaceContent, formatSpaceTree } from "../shared/utils";
```
with:
```ts
import { formatSpaceTree } from "../shared/utils";
import { registry } from "../shared/config";
```
- In the `list` callback: `const searchIndex = await registry.getDefault().getSpaceSearchIndex();`
- In the read callback: add `const client = registry.getDefault();` near the top, then `await client.getSpaceContent(spaceId)`, `await client.getSpaceSearchIndex()`, and `formatSpaceTree(client, space, lists, folders, documents)`.

- [ ] **Step 4: Verify build + tests**

Run: `npm run build`
Expected: PASS.

Run: `node --test -r ts-node/register src/tests/searchSpaces.test.ts`
Expected: PASS.

Run: `npm test`
Expected: PASS.

- [ ] **Step 5: Commit**

```bash
git add src/shared/utils.ts src/tools/space-tools.ts src/resources/space-resources.ts
git commit -m "Route space tools and resources through the resolved workspace client"
```

---

## Task 11: Multi-workspace startup in `index.ts`

**Files:**
- Modify: `src/index.ts`

- [ ] **Step 1: Replace the single-workspace startup block**

Update the import line:
```ts
import { CONFIG } from "./shared/config";
import {getCurrentUser, getSpaceSearchIndex} from "./shared/utils";
```
to:
```ts
import { CONFIG, registry } from "./shared/config";
```

Replace the body of `initializeServer()` from the start through the `console.error(\`Pre-loaded ...\`)` line (currently the block that fetches `getCurrentUser()` + `getSpaceSearchIndex()` and builds `instructions`) with:

```ts
  console.error(`Starting ClickUp MCP in ${CONFIG.mode} mode`);

  // Eagerly load each workspace's user + spaces in parallel (health check +
  // instructions). Workspaces are typically separate accounts with independent
  // rate limits, so this is ~2 calls per workspace.
  const loaded = await Promise.all(
    registry.names().map(async (name) => {
      const client = registry.getClient(name);
      const [userData, spacesIndex] = await Promise.all([
        client.getCurrentUser(),
        client.getSpaceSearchIndex(),
      ]);
      const spaces = ((spacesIndex as any)?._docs || []).filter((s: any) => !s.archived);
      console.error(
        `Connected as: ${userData.user.username} (${userData.user.email}) [${name}]`
      );
      return { name, userData, spaces };
    })
  );

  // Required startup log (never includes tokens).
  const summary = registry
    .names()
    .map((name) => {
      const teamId = registry.getClient(name).teamId;
      const marker = name === registry.defaultName ? " [default]" : "";
      return `${name} (${teamId})${marker}`;
    })
    .join(", ");
  console.error(`[ClickUp MCP] Loaded workspaces: ${summary}.`);

  const multi = registry.size > 1;
  const spacesSection = loaded
    .map(({ name, spaces }) => {
      const list = spaces.map((s: any) => `- ${s.name} (space_id: ${s.id})`).join("\n");
      return multi ? `Workspace "${name}" (default: ${name === registry.defaultName}):\n${list}` : list;
    })
    .join("\n");

  const instructions = [
    `ClickUp is a Ticket system. It is used to track tasks, bugs, and other work items.`,
    `Is you are asked for infos about projects or tasks, search for tasks or documents in ClickUp (this MCP) first.`,
    ...(multi
      ? [`Multiple ClickUp workspaces are configured. Pass the "workspace" parameter to target one; it defaults to "${registry.defaultName}".`]
      : []),
    `The following spaces/projects are available:`,
    spacesSection,
  ].join("\n");

  const totalSpaces = loaded.reduce((sum, l) => sum + l.spaces.length, 0);
  console.error(`Pre-loaded ${totalSpaces} active spaces across ${registry.size} workspace(s)`);

  // The default workspace's user is used for static tool descriptions/defaults.
  const userData = loaded.find((l) => l.name === registry.defaultName)!.userData;
```

The rest of `initializeServer()` (creating the `McpServer` with `instructions`, registering the `my-todos` prompt, and the mode-gated `registerXxx(server, userData)` calls) stays unchanged — `userData` now refers to the default workspace user defined above.

- [ ] **Step 2: Verify build + tests**

Run: `npm run build`
Expected: PASS.

Run: `npm test`
Expected: PASS.

- [ ] **Step 3: Smoke-test the CLI with single-workspace env**

Run: `npm run cli instructions`
Expected: prints server instructions listing spaces (single-workspace format, no "Workspace ..." grouping). No token appears in output.

- [ ] **Step 4: Commit**

```bash
git add src/index.ts
git commit -m "Eagerly load all workspaces at startup with grouped instructions and startup log"
```

---

## Task 12: Remove now-dead default-client wrappers from utils.ts

**Files:**
- Modify: `src/shared/utils.ts`

After Tasks 4–11, the only remaining users of the utils wrappers are gone. Remove the dead code; `tsc` confirms nothing still imports them.

- [ ] **Step 1: Delete the unused wrappers**

In `src/shared/utils.ts`, delete `getCurrentUser`, `getSpaceDetails`, `getTaskSearchIndex`, `getSpaceSearchIndex`, `getSpaceContent`, `getAllTeamMembers`, `generateListUrl`, `generateSpaceUrl`, `generateFolderUrl`, `generateDocumentUrl`, and `generateTaskUrl` (verify each is unused first — see Step 2). Keep `isTaskId`, `performMultiTermSearch`, `formatSpaceTree`, and the `registry`/`ClickUpClient`/`Fuse` imports still needed by the remaining code.

- [ ] **Step 2: Confirm nothing references the removed symbols**

Run: `npm run build`
Expected: PASS. If `tsc` reports a missing import, that symbol is still used — restore it (or migrate the straggler) rather than forcing the deletion.

Also grep to be sure:
Run: `git grep -nE "generate(Task|List|Space|Folder|Document)Url|getTaskSearchIndex|getSpaceSearchIndex|getSpaceContent|getAllTeamMembers|getCurrentUser|getSpaceDetails" -- src/tools src/resources src/index.ts`
Expected: no matches in `src/tools`, `src/resources`, or `src/index.ts` (all now call `client.*`).

- [ ] **Step 3: Run the full suite**

Run: `npm test`
Expected: PASS.

- [ ] **Step 4: Commit**

```bash
git add src/shared/utils.ts
git commit -m "Remove dead default-client wrappers from utils"
```

---

## Task 13: Documentation — README, CHANGELOG, manifest.json

**Files:**
- Modify: `README.md`
- Modify: `CHANGELOG.md`
- Modify: `manifest.json`

- [ ] **Step 1: README — add a Multi-workspace setup section**

In `README.md`, immediately after the `## Configuration` env-var list (after the `LANG` bullet, before `### Language-Aware Search Guidance`), insert:

````markdown
- `CLICKUP_WORKSPACES`: (Optional) JSON describing multiple workspaces. When set, it takes precedence over `CLICKUP_API_KEY`/`CLICKUP_TEAM_ID`. See "Multi-workspace setup" below.

### Multi-workspace setup

To connect several ClickUp workspaces (each with its own API token and team ID — they can even belong to different ClickUp accounts), set the `CLICKUP_WORKSPACES` environment variable to a JSON object instead of `CLICKUP_API_KEY` / `CLICKUP_TEAM_ID`:

```json
{
  "default": "shapescape",
  "workspaces": {
    "shapescape": { "token": "pk_xxx", "teamId": "111111", "description": "Shapescape (BRAMCO)" },
    "makercamp":  { "token": "pk_yyy", "teamId": "222222", "description": "Maker Camp" }
  }
}
```

- `workspaces`: a map of workspace name → `{ token, teamId, description? }`. `token` and `teamId` are required.
- `default`: optional; the workspace used when a tool call omits `workspace`. Defaults to the first entry if not set.

When two or more workspaces are configured, every tool gains an optional `workspace` parameter (an enum of the configured names) so you can target a specific workspace per call; omit it to use the default. On startup the server logs the loaded workspaces (names + team IDs only — never tokens), e.g.:

```
[ClickUp MCP] Loaded workspaces: shapescape (111111) [default], makercamp (222222).
```

**Backward compatibility:** if `CLICKUP_WORKSPACES` is not set, the server falls back to the single-workspace `CLICKUP_API_KEY` + `CLICKUP_TEAM_ID` configuration exactly as before, and tools do **not** add a `workspace` parameter. `CLICKUP_MCP_MODE` (read-minimal / read / write) applies across all workspaces.
````

- [ ] **Step 2: CHANGELOG entry**

Add a new entry at the top of `CHANGELOG.md` (match the file's existing heading style):

```markdown
## [Unreleased]

### Added
- Multi-workspace / multi-account support via the `CLICKUP_WORKSPACES` env var. Configure multiple ClickUp workspaces (each its own token + team ID) and select one per tool call with the optional `workspace` parameter. The single-key `CLICKUP_API_KEY` + `CLICKUP_TEAM_ID` configuration remains fully backward compatible.
```

- [ ] **Step 3: manifest.json — add `CLICKUP_WORKSPACES` to env + user_config**

In `manifest.json`, add to `server.mcp_config.env` (after the `CLICKUP_PRIMARY_LANGUAGE` line):
```json
        "CLICKUP_WORKSPACES": "${user_config.clickup_workspaces}"
```
And add to `user_config` (after the `clickup_primary_language` block):
```json
    "clickup_workspaces": {
      "type": "string",
      "title": "Multiple Workspaces (JSON)",
      "description": "Optional JSON to configure multiple ClickUp workspaces. Overrides the single API key/team ID when set. Example: {\"default\":\"main\",\"workspaces\":{\"main\":{\"token\":\"pk_...\",\"teamId\":\"123\"}}}",
      "required": false,
      "sensitive": true
    }
```
Also change `clickup_api_key.required` and `clickup_team_id.required` from `true` to `false` (since they are optional when `CLICKUP_WORKSPACES` is used). The tools array is unchanged (no new tools).

- [ ] **Step 4: Verify build + tests still pass and JSON is valid**

Run: `npm run build`
Expected: PASS.

Run: `node -e "require('./manifest.json'); console.log('manifest OK')"`
Expected: prints `manifest OK` (valid JSON).

Run: `npm test`
Expected: PASS.

- [ ] **Step 5: Commit**

```bash
git add README.md CHANGELOG.md manifest.json
git commit -m "Document multi-workspace setup (README, CHANGELOG, manifest)"
```

---

## Task 14: Manual multi-workspace smoke test (no real API needed)

**Files:** none (verification only)

- [ ] **Step 1: Confirm the workspace param appears only when >1 workspace**

Run (PowerShell):
```powershell
$env:CLICKUP_WORKSPACES = '{"default":"a","workspaces":{"a":{"token":"pk_a","teamId":"111"},"b":{"token":"pk_b","teamId":"222"}}}'
npm run cli searchTasks
```
Expected: the usage/validation output for `searchTasks` includes a `workspace` parameter described with options `a, b` and default `a`. (The call itself may warn about mock/real data — that's fine; we're checking the schema and that no token is printed.)

- [ ] **Step 2: Confirm single-workspace mode has no workspace param**

Run (PowerShell):
```powershell
Remove-Item Env:CLICKUP_WORKSPACES
$env:CLICKUP_API_KEY = "pk_test"; $env:CLICKUP_TEAM_ID = "team1"
npm run cli searchTasks
```
Expected: `searchTasks` schema shows **no** `workspace` parameter (identical to pre-change behavior).

- [ ] **Step 3: Confirm the startup log lists workspaces without tokens**

Run (PowerShell):
```powershell
$env:CLICKUP_WORKSPACES = '{"default":"a","workspaces":{"a":{"token":"pk_secret_a","teamId":"111"},"b":{"token":"pk_secret_b","teamId":"222"}}}'
npm run cli instructions 2>&1 | Select-String "Loaded workspaces"
```
Expected: a line like `[ClickUp MCP] Loaded workspaces: a (111) [default], b (222).` and **no** occurrence of `pk_secret_` anywhere in the output.

(These steps require network access to ClickUp to fully initialize; if running fully offline, instead rely on the `config.test.ts` suite which covers parsing, defaults, and token redaction without network.)

---

## Self-Review notes (for the implementer)

- **Spec coverage:** config loading → Task 2; `ClickUpClient`/`WorkspaceRegistry` factory → Task 1; per-tool `workspace` param → Tasks 4–10; operational modes preserved → unchanged in `index.ts` Task 11; startup log → Task 11; README → Task 13; tests (valid/malformed/missing/backward-compat) → Task 2; never log tokens → `toJSON` redaction (Task 1) + redaction test (Task 2) + startup summary uses team IDs only (Task 11).
- **Type consistency:** `registry`, `workspaceParam`, `ClickUpClient`, `WorkspaceRegistry`, `loadWorkspaces`, `client.authHeader`, `client.teamId`, `client.listUrl/spaceUrl/folderUrl/documentUrl`, `client.getCurrentUser/getSpaceDetails/getTaskSearchIndex/getSpaceSearchIndex/getSpaceContent/getAllTeamMembers`, and `generateTaskMetadata(task, timeEntries?, isDetailView?, client?)` are used with identical names everywhere they appear.
- **Backward-compat invariant:** in single-workspace mode `registry.size === 1`, so `workspaceParam` returns `{}` and tool schemas are byte-for-byte identical; all handlers resolve the default client when `workspace` is undefined. This is what keeps the existing `team1`/`test-key` tests green.
