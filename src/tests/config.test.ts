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

test("throws when a workspace is missing token", async () => {
  process.env.CLICKUP_WORKSPACES = JSON.stringify({
    workspaces: { a: { teamId: "1" } },
  });
  const { loadWorkspaces } = await import("../shared/config");
  assert.throws(() => loadWorkspaces(), /token/);
  delete process.env.CLICKUP_WORKSPACES;
});

test("throws when default is an empty string", async () => {
  process.env.CLICKUP_WORKSPACES = JSON.stringify({
    default: "",
    workspaces: { a: { token: "pk", teamId: "1" } },
  });
  const { loadWorkspaces } = await import("../shared/config");
  assert.throws(() => loadWorkspaces(), /default/);
  delete process.env.CLICKUP_WORKSPACES;
});
