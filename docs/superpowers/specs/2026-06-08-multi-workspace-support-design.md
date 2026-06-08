# Multi-workspace / multi-account support — Design

**Date:** 2026-06-08
**Status:** Approved (ready for implementation planning)

## Goal

Add support for multiple ClickUp workspaces (each its own API token + team ID,
potentially a different ClickUp account) to the MCP server, selectable per tool
call. The existing single-workspace configuration (`CLICKUP_API_KEY` +
`CLICKUP_TEAM_ID`) must remain fully backward compatible.

## Background (current architecture)

- `src/shared/config.ts` exposes a module-level singleton `CONFIG` that reads
  `CLICKUP_API_KEY` / `CLICKUP_TEAM_ID` from env at import and throws if either
  is missing. It also carries global settings: `maxImages`,
  `maxResponseSizeMB`, `primaryLanguageHint`, `mode` (`CLICKUP_MCP_MODE`:
  `read-minimal` | `read` | `write`).
- `src/shared/utils.ts` holds all stateful API helpers — `getCurrentUser`,
  `getSpaceSearchIndex`, `getTaskSearchIndex`, `getSpaceDetails`,
  `getSpaceContent`, `getAllTeamMembers` — plus URL generators
  (`generateListUrl`, `generateSpaceUrl`, `generateFolderUrl`,
  `generateDocumentUrl`, `generateTaskUrl`) and `formatSpaceTree`. Every one of
  these reads `CONFIG.apiKey` / `CONFIG.teamId` directly and caches **promises**
  in module-level variables/Maps with a 60s `setTimeout` cleanup (the rate-limit
  window). `CONFIG` is referenced in ~58 places across 8 files.
- `src/tools/*.ts` register tools via `server.tool(name, desc, zodSchema, opts,
  handler)`. Several make direct `fetch` calls with
  `Authorization: CONFIG.apiKey`. `userData` (the current user) is passed into
  registration functions and baked into descriptions (e.g. the `assigned_to_me`
  filter) and used at runtime as the "me" assignee id.
- `src/index.ts` `initializeServer()` fetches the current user + space list once
  at startup (health check + LLM-facing instructions listing spaces), then
  registers tools according to `CONFIG.mode`.
- Tests (`src/tests/*.test.ts`) set `process.env.CLICKUP_API_KEY = "test-key"` /
  `CLICKUP_TEAM_ID = "team1"` **before** importing a tool module, intercept
  `https://api.clickup.com/.../team1/...` with undici `MockAgent`, and call
  `registerXxx(serverStub, userData)` directly. **Implication:** the default
  workspace must keep using the env credentials unchanged, and registration
  function signatures must stay compatible, or existing tests break.

## Decisions (confirmed with user)

1. **Startup loading:** eager — load every workspace's user + spaces in parallel
   at boot (health-checks all keys; instructions list all spaces grouped by
   workspace). Workspaces are typically separate accounts with independent
   100-calls/min limits, so ~2 calls/workspace at startup is safe.
2. **`workspace` param in single-workspace mode:** omit it entirely. The param
   only appears once 2+ workspaces are configured, so existing single-workspace
   tool schemas stay byte-for-byte identical.
3. **Refactor shape:** a `ClickUpClient` class encapsulating credentials + the
   (now per-instance) caches + the API helper methods, held by a
   `WorkspaceRegistry`. (Confirmed by user; the alternative of free functions
   taking a client param was offered and not chosen.)

## Components

### 1. `ClickUpClient` (new — `src/shared/clickup-client.ts`)

One instance per configured workspace. Encapsulates credentials and the
per-workspace cache state that today lives at module scope.

- **Fields:** `name: string`, `teamId: string`, `description?: string`,
  `private apiKey: string`.
- **Auth:** `get authHeader(): { Authorization: string }` for `fetch`. The
  `apiKey` is never logged and is excluded from any `toString`/serialization.
- **URL builders** (teamId-aware): `listUrl(id)`, `spaceUrl(id)`,
  `folderUrl(id)`, `documentUrl(id, pageId?)`. `taskUrl(id)` is teamId-free and
  may remain a standalone util.
- **Methods** (moved off `utils.ts`, each with its own instance-level cache +
  60s cleanup, preserving the cache-the-promise pattern):
  `getCurrentUser()`, `getSpaceSearchIndex()`,
  `getTaskSearchIndex(space_ids?, list_ids?, assignees?)`,
  `getSpaceDetails(spaceId)`, `getSpaceContent(spaceId)`, `getAllTeamMembers()`.

### 2. `WorkspaceRegistry` (new — in `clickup-client.ts`, alongside `ClickUpClient`)

Holds the clients and resolves them.

- `getClient(name?: string): ClickUpClient` — returns the named client, or the
  default when `name` is omitted/undefined. Throws a clear error for an unknown
  name.
- `getDefault(): ClickUpClient`, `defaultName: string`.
- `list(): { name, teamId, description? }[]` — for the startup log and the enum
  parameter description (never includes tokens).
- `size` / `names()`.

### 3. Config loading (`src/shared/config.ts` refactor)

- `CONFIG` retains only the global, workspace-independent settings:
  `maxImages`, `maxResponseSizeMB`, `primaryLanguageHint`, `mode`. Credentials
  move into the registry.
- New `loadWorkspaces(): WorkspaceRegistry`:
  - If `CLICKUP_WORKSPACES` is set → `JSON.parse` then validate with a **zod**
    schema (zod is already a dependency — no new runtime deps). Shape:
    ```jsonc
    {
      "default": "shapescape",            // optional; defaults to first key
      "workspaces": {
        "shapescape": { "token": "pk_xxx", "teamId": "111111", "description": "..." },
        "makercamp":  { "token": "pk_yyy", "teamId": "222222", "description": "..." }
      }
    }
    ```
    - `workspaces` must be a non-empty object; each entry requires non-empty
      `token` and `teamId` strings; `description` optional.
    - `default`, if present, must name an existing workspace (else throw).
    - Malformed JSON, missing/empty required fields, or bad `default` →
      throw a clear, actionable error message.
  - Else → fall back to `CLICKUP_API_KEY` + `CLICKUP_TEAM_ID` as a single
    workspace named `"default"`; same "Missing ClickUp API key or team ID"
    throw as today when absent.
- Exports a singleton `registry` initialized at module load (mirrors today's
  `CONFIG` init timing so env set before import — as tests do — is honored).

### 4. `utils.ts`

- Stateful helpers move onto `ClickUpClient`. `utils.ts` keeps the pure helpers:
  `isTaskId`, `performMultiTermSearch`, `generateTaskUrl`, and `formatSpaceTree`
  — the latter changed to take a `client` (so it can build teamId-aware URLs):
  `formatSpaceTree(client, space, lists, folders, documents)`.
- Tool files import the helpers they need from the client / utils accordingly.

### 5. Tools (`src/tools/*.ts`)

- A small helper produces the workspace parameter:
  `workspaceParam(registry)` → `{ workspace: z.enum([...names]).optional()
  .describe("Which ClickUp workspace to target. Options: <name> (<description>),
  …. Defaults to <defaultName>.") }` when `registry.size > 1`, else `{}`. It is
  spread into each tool's existing schema object.
- Each handler resolves `const client = registry.getClient(workspace)` and
  routes all API access through it: `CONFIG.apiKey` → `client.authHeader`,
  `CONFIG.teamId` → `client.teamId`, util calls → `client.<method>(...)`, URL
  builders → `client.<x>Url(...)`.
- "Me" / `assigned_to_me`: the static description keeps showing the **default**
  workspace user (passed at registration; signature unchanged so tests are
  unaffected). At call-time, when a non-default `workspace` is selected, the "me"
  assignee id is resolved via that client's `getCurrentUser()`, so multi-account
  is correct. With no `workspace` arg, behavior is identical to today.

### 6. Startup (`src/index.ts`)

- For each workspace, eagerly and in parallel fetch `getCurrentUser()` +
  `getSpaceSearchIndex()`. Build the instructions block listing spaces grouped
  by workspace (showing IDs alongside names per CLAUDE.md). Log
  `Connected as: <username> (<email>) [<workspace>]` per workspace.
- Emit the required startup log line, e.g.:
  `[ClickUp MCP] Loaded workspaces: shapescape (111111) [default], makercamp (222222).`
  Never log tokens.
- Pass the default workspace's `userData` into tool registration. `CONFIG.mode`
  gating of which tools register is unchanged and applies across all workspaces.

### 7. CLI (`src/cli.ts`)

- Preserve current behavior. The mock-credential fallback continues to apply
  when neither `CLICKUP_WORKSPACES` nor `CLICKUP_API_KEY` is configured.

### 8. `manifest.json`

- Add `CLICKUP_WORKSPACES` to `user_config` (multiline string, sensitive),
  documented as the multi-workspace JSON. No new MCP tools, so the tools section
  is unchanged.

## Testing

New `src/tests/config.test.ts` covering `loadWorkspaces` / registry:

- valid multi-workspace JSON → both clients present, correct default resolved.
- malformed JSON (`CLICKUP_WORKSPACES` not parseable) → throws.
- missing required field (entry without `token` or `teamId`) → throws.
- `default` naming an unknown workspace → throws.
- backward-compat: no `CLICKUP_WORKSPACES`, only `CLICKUP_API_KEY` +
  `CLICKUP_TEAM_ID` → single workspace named `default`; `getClient()` returns it.
- `getClient("unknown")` throws; `getClient()` returns default.

All existing tests must remain green (default client uses env `team1`/`test-key`;
registration signatures unchanged; single-workspace mode adds no `workspace`
param).

## Documentation

- README: new "Multi-workspace setup" section with the full JSON config example,
  the startup-log example, and an explicit backward-compatibility note.
- CHANGELOG: entry for multi-workspace support.

## Constraints honored

- TypeScript throughout; match existing style.
- No new runtime dependencies (reuse zod for validation).
- Never log API tokens.
- Keep all existing tests passing; add config-parsing tests.
- Respect the 100-calls/min ClickUp limit (per-workspace promise caches; eager
  startup is ~2 calls per separate-account workspace).
