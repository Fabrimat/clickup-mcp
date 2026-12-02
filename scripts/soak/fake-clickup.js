// Minimal fake of the ClickUp REST API for soak tests. No real ClickUp call is ever made:
// preload-redirect.js rewrites https://api.clickup.com to this server.
// Data is synthetic and deterministic; it only has to be shaped like ClickUp's answers.
"use strict";
const http = require("node:http");

const TEAMS = (process.env.FAKE_TEAMS || "team1,team2").split(",");
const TASKS_PER_TEAM = Number(process.env.FAKE_TASKS_PER_TEAM || 200);
// Extra bytes of text per task (a synthetic task is ~1.3 KB of JSON; real ClickUp tasks
// with custom fields and descriptions are usually several KB).
const TASK_PAD_BYTES = Number(process.env.FAKE_TASK_PAD_BYTES || 0);

function space(teamId, i) {
  return { id: `${teamId}-s${i}`, name: `Space ${i} of ${teamId}`, archived: false, private: false, statuses: [] };
}
function task(teamId, i) {
  const id = `${teamId.replace(/[^a-z0-9]/gi, "").slice(-3)}t${String(i).padStart(4, "0")}`.slice(0, 9);
  return {
    id,
    custom_id: null,
    name: `Synthetic task ${i} in ${teamId}`,
    text_content: "Lorem ipsum ".repeat(20),
    description: "Lorem ipsum ".repeat(20),
    markdown_description: "Lorem ipsum ".repeat(20),
    status: { status: "open", type: "open" },
    date_created: "1700000000000",
    date_updated: "1700000000000",
    creator: { id: 1, username: "fake" },
    assignees: [{ id: 1, username: "fake", email: "fake@example.invalid" }],
    tags: [],
    list: { id: `${teamId}-l1`, name: "List 1" },
    folder: { id: `${teamId}-f1`, name: "Folder 1", hidden: true },
    space: { id: `${teamId}-s0` },
    team_id: teamId,
    url: `https://app.clickup.com/t/${id}`,
    custom_fields: TASK_PAD_BYTES
      ? [{ id: "cf-pad", name: "Notes", type: "text", value: `${i} ${"x".repeat(TASK_PAD_BYTES)}` }]
      : [],
    attachments: [],
  };
}

function route(method, url) {
  const u = new URL(url, "http://fake");
  const p = u.pathname;
  let m;
  if (p === "/api/v2/user") return { user: { id: 1, username: "fake-user", email: "fake@example.invalid" } };
  if (p === "/api/v2/team") return { teams: TEAMS.map((id) => ({ id, name: id, members: [{ user: { id: 1, username: "fake-user", email: "fake@example.invalid" } }] })) };
  if ((m = p.match(/^\/api\/v2\/team\/([^/]+)\/space$/))) return { spaces: [0, 1, 2].map((i) => space(m[1], i)) };
  if ((m = p.match(/^\/api\/v2\/team\/([^/]+)\/task$/))) {
    // 100 per page like ClickUp; the server stops at 30 pages (3000 tasks) per workspace.
    const page = Number(u.searchParams.get("page") || 0);
    const from = page * 100;
    const to = Math.min(TASKS_PER_TEAM, from + 100);
    return { tasks: Array.from({ length: Math.max(0, to - from) }, (_, i) => task(m[1], from + i)), last_page: to >= TASKS_PER_TEAM };
  }
  if ((m = p.match(/^\/api\/v2\/space\/([^/]+)$/))) return space(m[1].split("-s")[0], 0);
  if ((m = p.match(/^\/api\/v2\/space\/([^/]+)\/(folder|list)$/))) return { folders: [], lists: [] };
  if ((m = p.match(/^\/api\/v2\/task\/([^/]+)$/))) return { ...task(TEAMS[0], 1), id: m[1] };
  if ((m = p.match(/^\/api\/v2\/task\/([^/]+)\/comment$/))) return { comments: [] };
  if ((m = p.match(/^\/api\/v2\/task\/([^/]+)\/time_in_status$/))) return {};
  if ((m = p.match(/^\/api\/v2\/team\/([^/]+)\/time_entries/))) return { data: [] };
  return {};
}

let requests = 0;
const server = http.createServer((req, res) => {
  requests++;
  req.resume();
  req.on("end", () => {
    const body = JSON.stringify(route(req.method, req.url));
    res.writeHead(200, { "Content-Type": "application/json" });
    res.end(body);
  });
});

const port = Number(process.env.FAKE_CLICKUP_PORT || 0);
server.listen(port, "127.0.0.1", () => {
  const addr = server.address();
  // The only stdout line: the harness reads the chosen port from it.
  console.log(JSON.stringify({ fakeClickUpPort: addr.port }));
});
process.on("SIGTERM", () => { console.error(`fake-clickup served ${requests} requests`); process.exit(0); });
