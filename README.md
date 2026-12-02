# ClickUp MCP for AI Assistants

Model Context Protocol (MCP) server enabling AI assistants to interact with ClickUp workspaces. Get complete task context with comments and images, search across projects, create and update tasks, collaborate through comments, and track time - all through natural language.

## This MCP vs Official ClickUp MCP

> See also: [Official ClickUp MCP Documentation](https://developer.clickup.com/docs/connect-an-ai-assistant-to-clickups-mcp-server)

| Feature              | This MCP                                              | Official ClickUp MCP                        |
|----------------------|-------------------------------------------------------|---------------------------------------------|
| **Setup**            | Local npm/npx install                                 | Remote MCP (no install)                     |
| **Authentication**   | API key only                                          | OAuth only                                  |
| **Task Context**     | Complete with comments, status history, inline images | Requires mutiple tool calls for full contxt |
| **Image Support**    | Read and write: inline images with smart size budgeting, and `![](local/path.png)` uploads automatically | Upload via separate tool calls; base64 capped at ~200KB |
| **Search**           | Fuzzy search on recent tasks (limited scope)          | Full ClickUp search database                |
| **Documents**        | CRUD operations                                       | CRUD + document search                      |
| **Time Tracking**    | View and create entries                               | Timers and entries                          |
| **Chat Integration** | Not supported                                         | Supported                                   |
| **Connected Apps**   | Not supported                                         | Connected Search                            |
| **Best For**         | Coding tools, automation, context gathering           | Chat apps, task management                  |
| **Support**          | Community (open source)                               | Official ClickUp                            |

**Choose this MCP when:**
- You need rich task context with inline images for AI coding tools
- You want to write screenshots into tickets by local file path (running locally, it reads the file itself instead of taking base64)
- You need API key authentication for automation or CI/CD pipelines
- You want the `read-minimal` mode optimized for development workflows

**Choose Official MCP when:**
- You need OAuth authentication for enterprise security compliance
- You need Chat integration or Connected Search features
- You want official support and no local installation

## What You Can Do

Turn natural language into powerful ClickUp actions:

**Agentic Coding & Development:**
- *"Look at CU-abc123, can you find the relevant code?"*
- *"Can you build the dashboard like described in https://app.clickup.com/t/12a23b45c?"*
- *"Check task CU-xyz789 and fix the bugs mentioned in the comments"*
- *"Implement the API endpoints described in the integration task"*

**Time Tracking & Productivity:**
- *"Book 2 hours for the client meeting on the XYZ project"*
- *"How much time did I spend on development tasks this week?"*
- *"Log 30 minutes for code review on the authentication feature"*

**Smart Search & Discovery:**
- *"What task did I mention the CSV import in?"*
- *"Find all tasks related to the payment gateway integration"*
- *"Show me tasks where users reported login issues"*

**Daily Workflow Management:**
- *"What do I need to do today?"*
- *"Create a task for fixing the dashboard bug in the frontend list"*
- *"Update the API documentation task to 'in review' status"*
- *"What tasks are blocking the mobile app release?"*

**Rich Context & Collaboration:**
- *"Show me all comments on the user authentication task"*
- *"What's the latest update on the database migration?"*
- *"Add a comment to the design task about the new wireframes"*

**Document Management:**
- *"Find documents about job posting in hauptsache.net space"*
- *"Search for API documentation across all spaces"*
- *"Read the API documentation in the development space"*
- *"Create a new requirements document for the mobile app project"*
- *"Update the meeting notes with today's decisions"*
- *"What documents are in the product strategy space?"*

## Key Features

### 🔍 **Intelligent Search**
- Fuzzy matching across task names, descriptions, and comments
- Multi-language search support for international teams
- Filter by assignees, projects, status, and metadata

### 💬 **Complete Context**
- Full comment histories and team discussions
- Task descriptions with embedded images  
- List descriptions and project guidelines
- Document content with page navigation
- Access to complete task history and decisions

### ⏱️ **Time Tracking**
- Log time entries with descriptions
- View historical time logs and entries
- Query time entries by task or date range

### 📋 **Task & Document Management**
- Create and update tasks with markdown descriptions
- Create, read, and update documents and pages
- Apply targeted edits to document pages via find/replace or heading-based section operations
- Add comments and collaborate with team members
- Manage priorities, due dates, assignees, and tags
- Handle time estimates and custom field values

### 🔒 **Safety Features**
- **Append-Only Descriptions**: Description fields are never overwritten - new content is safely appended with timestamps
- **Normal Field Updates**: Status, priority, assignees, tags, and dates can be updated normally (easily revertible through ClickUp's history)

## Installation

### Prerequisites

For all installation methods, you'll need:
- Your `CLICKUP_API_KEY` (Profile Icon > Settings > Apps > API Token ~ usually starts with pk_)
- Your `CLICKUP_TEAM_ID` (The 7–10 digit number in the URL when you are in the settings)

### Option 1: MCPB Bundle (Recommended for Claude Desktop)

Download the pre-built bundle from our [releases page](https://github.com/hauptsacheNet/clickup-mcp/releases). This method requires no Node.js installation.

You'll get a configuration screen where you are prompted to enter your API key and team ID.

### Option 2: NPX Installation

This method automatically updates to the latest version and is preferred for users who want the newest features.

**For Claude Desktop, Windsurf, Cursor and others:**

Add the following to your MCP configuration file:

```json
{
  "mcpServers": {
    "clickup": {
      "command": "npx",
      "args": [
        "@hauptsache.net/clickup-mcp@latest"
      ],
      "env": {
        "CLICKUP_API_KEY": "your_api_key",
        "CLICKUP_TEAM_ID": "your_team_id"
      }
    }
  }
}
```

Replace `your_api_key` and `your_team_id` with your actual ClickUp credentials.

**Where to add this configuration:**
- **Claude Desktop**: Settings > Developer > Edit Config
- **Windsurf**: Add to your MCP configuration file
- **Cursor**: Configure through the MCP settings panel

### Option 3: Coding Tools Integration

**Claude Code (CLI):**
```bash
claude mcp add --scope user clickup \
  --env CLICKUP_API_KEY=YOUR_KEY \
  --env CLICKUP_TEAM_ID=YOUR_ID \
  --env CLICKUP_MCP_MODE=read-minimal \
  --env MAX_IMAGES=16 \
  --env MAX_RESPONSE_SIZE_MB=4 \
  -- npx -y @hauptsache.net/clickup-mcp
```

> Claude Code can handle a lot of images, thus the recommended increased limits.
 
> Note the `CLICKUP_MCP_MODE=read-minimal`. This is my usage recommendation, but feel free to use one of the other modes.

**OpenAI Codex:**
Add these lines to your `~/.codex/config.toml` file:
```toml
[mcp_servers.clickup]
command = "npx"
args = ["-y", "@hauptsache.net/clickup-mcp@latest"]
env = { "CLICKUP_API_KEY" = "YOUR_KEY", "CLICKUP_TEAM_ID" = "YOUR_ID", "CLICKUP_MCP_MODE" = "read-minimal" }
```

> Codex seems to not be able to handle images from MCP's. See [this issue](https://github.com/openai/codex/issues/3741) for more details.

> Note the `CLICKUP_MCP_MODE=read-minimal`. This is my usage recommendation, but feel free to use one of the other modes.

### Installing this fork (multi-account support)

The multi-account feature lives in this fork and is **not** part of the upstream npm package, so `npx @hauptsache.net/clickup-mcp@latest` won't include it. Run the fork straight from GitHub instead:

```json
{
  "mcpServers": {
    "clickup": {
      "command": "npx",
      "args": ["-y", "github:Fabrimat/clickup-mcp"],
      "env": {
        "CLICKUP_API_KEY": "your_api_key",
        "CLICKUP_TEAM_ID": "your_team_id"
      }
    }
  }
}
```

The first run clones and builds the server (Node.js required), later runs start from the npx cache.

### Option 4: Self-hosted on a VPS (one install for every PC)

This is a **stdio** MCP server: the MCP client starts the process and talks to it over stdin/stdout, so there is no web service to host. You can either install it locally on each PC (options 1–3) or install it **once on a VPS** and have every PC start it over SSH — API keys and updates then live in a single place, and the PCs need neither Node.js nor any credentials.

**On the VPS:**

```bash
git clone https://github.com/Fabrimat/clickup-mcp.git /opt/clickup-mcp
cd /opt/clickup-mcp
npm install && npm run build
```

Create `/opt/clickup-mcp/.env` with your credentials and lock it down (`chmod 600 .env`):

```env
CLICKUP_API_KEY=pk_account1_key
CLICKUP_TEAM_ID=12345
CLICKUP_ACCOUNT_NAME=Work Account
CLICKUP_API_KEY_2=pk_account2_key
CLICKUP_TEAM_ID_2=67890
CLICKUP_ACCOUNT_NAME_2=Personal Account
```

**On each PC**, point the MCP client at SSH instead of npx (requires SSH key authentication — the client cannot type a password):

```json
{
  "mcpServers": {
    "clickup": {
      "command": "ssh",
      "args": [
        "user@your-vps",
        "cd /opt/clickup-mcp && node -r dotenv/config dist/index.js"
      ]
    }
  }
}
```

`-r dotenv/config` loads the `.env` on the VPS, so the client config carries no API keys at all.

**Updating:** on the VPS run `git pull && npm install && npm run build` — every PC picks up the new version on its next session.

> ⚠️ Don't expose the server over plain HTTP with a stdio-to-HTTP gateway unless you put real authentication in front of it: anyone who can reach the port could act on ClickUp with your API keys.

### Option 4b: HTTP transport over Tailscale

The SSH setup above is the zero-open-port option (nothing ever listens on a network port). If your clients are already on the same [Tailscale](https://tailscale.com) network as the VPS, you can instead run this MCP as a real HTTP server bound to the VPS's Tailscale IP, guarded by a single static bearer token. This MCP remains a single-user tool: the token is the *only* auth layer, so bind to the Tailscale IP (not `0.0.0.0`) so nothing is reachable outside your tailnet, and treat the token like a password.

**On the VPS**, add to `/opt/clickup-mcp/.env` (in addition to the `CLICKUP_API_KEY`/`CLICKUP_TEAM_ID` lines from above):

```env
CLICKUP_MCP_TRANSPORT=http
CLICKUP_MCP_PORT=3231
CLICKUP_MCP_BIND=100.x.y.z
CLICKUP_MCP_AUTH_TOKEN=replace-with-output-of-openssl-rand-hex-32
# Optional: one more token per extra device, so you can revoke them individually
#CLICKUP_MCP_AUTH_TOKEN_2=a-different-openssl-rand-hex-32
```

Generate the token with `openssl rand -hex 32`. `CLICKUP_MCP_BIND` is the VPS's own Tailscale IP (find it with `tailscale ip -4`).

Sessions are bounded so a long-running server keeps a flat memory footprint: a session with no request and no open GET (SSE) stream for `CLICKUP_MCP_SESSION_IDLE_TIMEOUT_SECONDS` (default `1800`) is closed, and at most `CLICKUP_MCP_MAX_SESSIONS` (default `256`) stay open, the least recently used one without an open stream being closed first. Clients built on the official MCP SDK (MetaMCP is one) open a GET stream right after `initialize` and keep it for the whole session, so such a client is not timed out however long it stays quiet. A request on a closed session gets `404` with the MCP SDK's `-32001 Session not found`, the signal clients use to start a new session.

Run it with a minimal systemd unit, `/etc/systemd/system/clickup-mcp.service`:

```ini
[Unit]
Description=ClickUp MCP (HTTP transport)
After=network.target

[Service]
WorkingDirectory=/opt/clickup-mcp
ExecStart=/usr/bin/node -r dotenv/config dist/index.js
Restart=on-failure
User=clickup-mcp

[Install]
WantedBy=multi-user.target
```

```bash
sudo systemctl enable --now clickup-mcp
```

**On each PC**, point the client at `http://<tailscale-ip>:3231/mcp` with the bearer token in the `Authorization` header.

Claude Code:

```bash
claude mcp add --transport http clickup http://100.x.y.z:3231/mcp --header "Authorization: Bearer <token>"
```

Claude Desktop has no native way to send a header for an HTTP MCP server, so go through the [`mcp-remote`](https://www.npmjs.com/package/mcp-remote) shim instead:

```json
{
  "mcpServers": {
    "clickup": {
      "command": "npx",
      "args": [
        "-y",
        "mcp-remote",
        "http://100.x.y.z:3231/mcp",
        "--allow-http",
        "--header",
        "Authorization:${CLICKUP_MCP_AUTH}"
      ],
      "env": { "CLICKUP_MCP_AUTH": "Bearer <token>" }
    }
  }
}
```

Two details that are easy to get wrong here. `--allow-http` is required: `mcp-remote` refuses any non-HTTPS URL that is not localhost, and over Tailscale the transport is already encrypted by WireGuard, so plain HTTP is the normal case. And the token goes through an `env` entry rather than inline, because `mcp-remote` substitutes `${VAR}` into the header itself - which sidesteps the question of how a header value containing a space survives argument parsing. On Windows, set `"command": "npx.cmd"`: Electron spawns the command without a shell, so bare `npx` may not resolve.

**Updating:** same as the SSH variant - `git pull && npm install && npm run build` on the VPS, then `sudo systemctl restart clickup-mcp`.

### Option 4c: Docker (Compose or CapRover)

**Docker Compose**

Copy the example env file and fill in your credentials:

```bash
cp .env.example .env      # then edit with CLICKUP_API_KEY, CLICKUP_TEAM_ID, CLICKUP_MCP_AUTH_TOKEN
docker compose up -d
```

Generate the auth token with `openssl rand -hex 32`. The image already bakes in `CLICKUP_MCP_TRANSPORT=http`, `CLICKUP_MCP_BIND=0.0.0.0`, and `CLICKUP_MCP_PORT=3231`, so `.env` only needs the three credentials.

**Why `0.0.0.0` in a container:** Inside the container, `0.0.0.0` means "listen on all interfaces"; the published port mapping (`-p` or `docker-compose.yml`) is the trust boundary. The container itself listens on all IPs *inside* the isolated container network, and the published mapping exposes only the port you choose to the outside. This is the standard Docker pattern.

By default, `docker-compose.yml` publishes on `127.0.0.1:3231` (localhost only). To reach the server from other machines:
- **On a Tailscale network:** Change the published address to your host's Tailscale IP (e.g. `100.x.y.z:3231:3231`) — same as Option 4b.
- **Expose broadly (use with caution):** Change to `3231:3231` (all interfaces), but only if you understand the security implications and use a strong `CLICKUP_MCP_AUTH_TOKEN`.

**Docker Compose client setup:** Point at `http://<host>:3231/mcp` with the bearer token in the `Authorization` header. See [Option 4b](#option-4b-http-transport-over-tailscale) for client configuration (Claude Code and Claude Desktop via `mcp-remote`).

**Updating:** `git pull && docker compose up -d --build`.

**CapRover**

`captain-definition` sits at the repo root, so `caprover deploy` (or a GitHub/webhook integration) builds the `Dockerfile` as-is.

In the CapRover app config:
- Set **Container HTTP Port** to `3231` — CapRover defaults to `80`, but the image listens on `3231`.
- Add environment variables: `CLICKUP_API_KEY`, `CLICKUP_TEAM_ID`, `CLICKUP_MCP_AUTH_TOKEN`. Transport, bind, and port are already baked into the image.
- Enable HTTPS and **Force HTTPS** — CapRover apps are on the public internet by default.
- Keep the app at **1 instance** — MCP sessions are held in-process, and CapRover round-robins across replicas with no session stickiness, so scaling past one breaks sessions mid-conversation.

⚠️ **Security warning for CapRover:** Unlike the Tailscale setup (bound to your private network), a CapRover app is reachable from anywhere. The single bearer token is your only auth layer. Use a full 32-byte random token, force HTTPS, and consider adding CapRover's built-in basic-auth or IP restrictions on top for defense in depth.

**CapRover client setup:** Point at `https://<app-name>.<your-root-domain>/mcp` with the bearer token in the `Authorization` header (same header format as Compose). CapRover's Nginx proxies port 3231 internally; clients connect over HTTPS on 443.

**Slow first call note:** CapRover's Nginx defaults to a 60s `proxy_read_timeout`. A slow first call — building the search index on a large workspace — can exceed that and come back as a 504. If you hit it, raise `proxy_read_timeout` in the app's Nginx configuration.

**Health check**

`GET /health` returns `200` with no token required — used by the image's `HEALTHCHECK` and handy for confirming TLS/proxy routing works before involving the token:

```bash
curl https://your-app.example.com/health
```

## MCP Modes & Available Tools

The ClickUp MCP supports three operational modes to balance functionality, security, and performance:

- **🚀 `read-minimal`**: Perfect for AI coding assistants and context gathering
- **📖 `read`**: Full read-only access for project exploration and workflow understanding  
- **✏️ `write`** (Default): Complete functionality for task management and productivity workflows

| Tool                   | read-minimal | read | write | Description                                                                             |
|------------------------|:------------:|:----:|:-----:|-----------------------------------------------------------------------------------------|
| `getTaskById`          |      ✅       |  ✅   |   ✅   | Get complete task details including comments, images, and metadata                      |
| `addComment`           |      ❌       |  ❌   |   ✅   | Add comments to tasks for collaboration                                                 |
| `editComment`          |      ❌       |  ❌   |   ✅   | Correct your own comment within 24h instead of posting a follow-up                      |
| `updateTask`           |      ❌       |  ❌   |   ✅   | Update tasks (status, priority, assignees, etc.) with **SAFE APPEND-ONLY** descriptions |
| `createTask`           |      ❌       |  ❌   |   ✅   | Create new tasks with full markdown support                                             |
| `searchTasks`          |      ✅       |  ✅   |   ✅   | Find tasks by content, keywords, assignees, or project context                          |
| `searchSpaces`         |      ❌       |  ✅   |   ✅   | Browse workspace structure, project organization, and documents                         |
| `getListInfo`          |      ❌       |  ✅   |   ✅   | Get list details and available statuses for task creation                               |
| `updateListInfo`       |      ❌       |  ❌   |   ✅   | **SAFE APPEND-ONLY** updates to list descriptions (preserves existing content)          |
| `getTimeEntries`       |      ❌       |  ✅   |   ✅   | View time entries and analyze time spent across projects                                |
| `createTimeEntry`      |      ❌       |  ❌   |   ✅   | Log time entries for task tracking                                                      |
| `readDocument`         |      ❌       |  ✅   |   ✅   | Get document details, page structure, and content with navigation                       |
| `searchDocuments`      |      ❌       |  ✅   |   ✅   | Search documents by name and space with fuzzy matching and space filtering              |
| `updateDocumentPage`   |      ❌       |  ❌   |   ✅   | Update existing page content or name with replace/append modes                          |
| `editDocumentPage`     |      ❌       |  ❌   |   ✅   | Apply targeted edits (find/replace, section updates) to existing pages atomically       |
| `createDocumentOrPage` |      ❌       |  ❌   |   ✅   | Create new documents with first page, or add pages/sub-pages to existing documents      |

### Setting the Mode

Add the mode to your MCP configuration:

```json
{
  "mcpServers": {
    "clickup": {
      "command": "npx",
      "args": ["-y", "@hauptsache.net/clickup-mcp@latest"],
      "env": {
        "CLICKUP_API_KEY": "your_api_key",
        "CLICKUP_TEAM_ID": "your_team_id",
        "CLICKUP_MCP_MODE": "read"
      }
    }
  }
}
```

## Configuration

This MCP server can be configured using environment variables. In the desktop extension (`.mcpb`) installer, the API key, team ID, primary language, upload size limit and comment edit window are offered as form fields; the remaining variables have to be set on the server environment directly.

- `CLICKUP_API_KEY`: (Required) Your ClickUp API key.
- `CLICKUP_TEAM_ID`: (Required) Your ClickUp Team ID (formerly Workspace ID).
- `CLICKUP_MCP_MODE`: (Optional) Controls which tools are available. Options: `read-minimal`, `read`, `write` (default).
- `MAX_IMAGES`: (Optional) The maximum number of images to return for a task in `getTaskById`. Defaults to 4.
- `MAX_RESPONSE_SIZE_MB`: (Optional) The maximum response size in megabytes for `getTaskById`. Uses intelligent size budgeting to fit the most important images within the limit. Defaults to 1.
- `MAX_UPLOAD_SIZE_MB`: (Optional) The maximum size of a single image uploaded when writing comments or descriptions. Defaults to 10.
- `CLICKUP_COMMENT_EDIT_WINDOW_HOURS`: (Optional) How long after creation `editComment` may still rewrite a comment. Defaults to 24. Set to `0` to disable comment editing entirely.
- `CLICKUP_PRIMARY_LANGUAGE`: (Optional) A hint for the primary language used in your ClickUp tasks (e.g., "de" for German, "en" for English). This helps the `searchTask` tool provide more tailored guidance in its description for multilingual searches.
- `LANG`: (Optional) If `CLICKUP_PRIMARY_LANGUAGE` is not set, the MCP will check this standard environment variable (e.g., "en_US.UTF-8", "de_DE") as a fallback to infer the primary language.
- `CLICKUP_MCP_TRANSPORT`: (Optional) `stdio` (default) or `http`. See [Option 4b: HTTP over Tailscale](#option-4b-http-transport-over-tailscale) below.
- `CLICKUP_MCP_PORT`: (Optional, http transport only) Port to listen on. Defaults to `3231`.
- `CLICKUP_MCP_BIND`: (Optional, http transport only) Bind address. Defaults to `127.0.0.1`. Set this to your Tailscale IP (e.g. `100.x.y.z`) to make the server reachable over your tailnet; `0.0.0.0` binds to every interface, including the public internet if the host has one - at your own risk.
- `CLICKUP_MCP_AUTH_TOKEN`: (Required when `CLICKUP_MCP_TRANSPORT=http`) A static bearer token guarding every request. There is no other auth layer, so treat it like a password. Generate one with `openssl rand -hex 32`. Must be at least 16 characters; the server refuses to start otherwise.
- `CLICKUP_MCP_AUTH_TOKEN_2`, `_3`, ...: (Optional, http transport only) Additional bearer tokens, one per client device. Any configured token authenticates - they are revocation units, not identities. Numbering must be contiguous, and each must also be at least 16 characters. Revoke a lost machine by deleting its line and restarting, instead of rotating the token on every client.

### Multiple Accounts / Workspaces

The MCP supports managing multiple ClickUp accounts as separate workspaces. Each account routes transparently: resource lookups automatically find the owning workspace, while searches and listings aggregate results across all workspaces with workspace labels.

**Configuration:**
- **Account 1 (primary):** `CLICKUP_API_KEY` + `CLICKUP_TEAM_ID` (unchanged, backward compatible)
- **Account 2+:** Add `CLICKUP_API_KEY_2` + `CLICKUP_TEAM_ID_2`, `CLICKUP_API_KEY_3` + `CLICKUP_TEAM_ID_3`, etc. (contiguous numbering; a gap stops the scan)
- **Optional display names:** `CLICKUP_ACCOUNT_NAME` (defaults to `Workspace <team_id>`), `CLICKUP_ACCOUNT_NAME_2`, etc.
- **Startup validation:** Missing a team ID or API key for a numbered account is a startup error.

**Rate limits:** ClickUp allows 100 requests/minute per token, so each additional account brings its own rate-limit budget; multi-account mode does not share or consume account 1's limit.

**Example with two accounts (Claude Desktop):**

```json
{
  "mcpServers": {
    "clickup": {
      "command": "npx",
      "args": [
        "-y",
        "github:Fabrimat/clickup-mcp"
      ],
      "env": {
        "CLICKUP_API_KEY": "pk_account1_key",
        "CLICKUP_TEAM_ID": "12345",
        "CLICKUP_ACCOUNT_NAME": "Work Account",
        "CLICKUP_API_KEY_2": "pk_account2_key",
        "CLICKUP_TEAM_ID_2": "67890",
        "CLICKUP_ACCOUNT_NAME_2": "Personal Account"
      }
    }
  }
}
```

**Tool behavior:**
- `getTaskById`, `readDocument`, `getListInfo`: Transparently find the resource in its owning workspace
- `searchTasks`, `searchSpaces`, `searchDocuments`: Aggregate results from all workspaces, each result labeled with the workspace name and team_id
- `createTask`, `createDocumentOrPage`: Create in the specified list or space (the account is determined by the target resource)
- Write operations (`updateTask`, `updateListInfo`, `addComment`, `createTimeEntry`, etc.) work on resources in their owning workspace

### Language-Aware Search Guidance

The `searchTask` tool's description will dynamically adjust based on the detected primary language:
- If `CLICKUP_PRIMARY_LANGUAGE` or `LANG` suggests a known primary language (e.g., German), the tool's description will specifically recommend providing search terms in both English and that detected language (e.g., German) for optimal results.
- If no primary language is detected, a more general recommendation for multilingual workspaces will be provided.

This feature aims to improve search effectiveness when the language of user queries (often English) differs from the language of the tasks in ClickUp, without making the MCP itself perform translations. The responsibility for providing bilingual search terms still lies with the agent calling the MCP, but the MCP offers more specific advice if it has a language hint.

## Markdown Formatting Support

Task descriptions and list documentation support full markdown formatting:

### Examples

**Task Creation with Markdown:**
```
Create a task called "API Integration" with description:
# API Integration Requirements

## Authentication
- Implement OAuth 2.0 flow
- Add JWT token validation
- **Priority**: High security standards

## Endpoints
1. `/api/users` - User management
2. `/api/data` - Data retrieval
3. `/api/webhook` - Event notifications

## Testing
- [ ] Unit tests for auth flow
- [ ] Integration tests
- [ ] Load testing with 1000+ concurrent users

> **Note**: This replaces the legacy REST implementation

See related task: https://app.clickup.com/t/abc123
```

**Append-Only Updates (Safe):**
When updating task descriptions, content is safely appended:
```markdown
[Existing task description content]

---
**Edit (2024-01-15):** Added new acceptance criteria based on client feedback:
- Must support mobile responsive design
- Performance requirement: < 2s load time
```

This ensures no existing content is ever lost while maintaining a clear audit trail.

## Writing Images Into Tickets

`addComment`, `editComment`, `createTask` and `updateTask` accept images as ordinary markdown. Because
this server runs locally, it reads the file itself - so a **local path is enough**:

```markdown
Ist umgesetzt. So sieht es aus:

**1. Login öffnen** – der Kunde gibt nur seine E-Mail-Adresse ein.

![Die Login-Maske fragt nur nach der E-Mail](/Users/me/shots/login.png)
```

Accepted sources: local file paths, `data:` URIs, http(s) URLs (downloaded, then
re-uploaded), and existing ClickUp attachment URLs (embedded without re-uploading).

Notes:

- **Prefer paths over base64.** A path costs a few tokens; the same screenshot as a
  `data:` URI costs roughly 4/3 of its file size in the request.
- **The caption becomes the attachment filename**, and that filename is what ClickUp
  displays beneath the image - so write a caption that reads well.
- **An image inside a numbered list breaks ClickUp's numbering.** Write walkthrough
  steps as bold lines with the image between them, as above.
- Only real PNG/JPEG/GIF/WebP files are uploaded - the content is checked, not the
  extension. A file that fails **aborts the write**: `addComment`, `editComment` and
  `updateTask` report every broken reference and change nothing, so the markdown can be
  fixed and the call retried without creating duplicates. `createTask` validates its
  images before creating the task; only an upload failing afterwards is reported as a
  warning, since the task already exists at that point.
- Attachments always belong to a task, so document pages cannot embed uploads this way.

## Performance & Limitations

**Optimized for AI Workflows:**
- **Smart Image Processing**: Intelligent size budgeting prioritizes the most recent images while respecting both count (`MAX_IMAGES`, default: 4) and total response size limits (`MAX_RESPONSE_SIZE_MB`, default: 1MB)
- **Search Scope**: Searches within the most recent 1000-3000 tasks to prevent running into rate limits (exact number varies by endpoint)
- **Search Results**: Returns up to 50 most relevant matches to prevent flooding the agent with too many results

**Current Scope:**
- Focused on task-level operations rather than bulk workspace management
- Optimized for conversational AI workflows rather than data migration
- Designed for productivity enhancement, not administrative operations

These limitations ensure reliable performance while covering the most common use cases for both development context and productivity management.

## License

MIT
