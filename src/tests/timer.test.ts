import { test } from "node:test";
import assert from "node:assert/strict";
import { MockAgent, setGlobalDispatcher } from "undici";

test("getRunningTimer reports nothing running when no timer is active", async (t) => {
  t.mock.timers.enable();
  process.env.CLICKUP_API_KEY = "test-key";
  process.env.CLICKUP_TEAM_ID = "team1";

  const { registerTimeToolsRead } = await import("../tools/time-tools");

  const mockAgent = new MockAgent();
  mockAgent.disableNetConnect();
  setGlobalDispatcher(mockAgent);
  const client = mockAgent.get("https://api.clickup.com");

  client
    .intercept({ path: "/api/v2/team/team1/time_entries/current", method: "GET" })
    .reply(200, { data: null });

  const tools: Record<string, any> = {};
  const serverStub = {
    tool: (
      name: string,
      _desc: string,
      _schema: any,
      _opts: any,
      handler: any,
    ) => {
      tools[name] = handler;
    },
  } as any;

  registerTimeToolsRead(serverStub);

  const result = await tools.getRunningTimer({});
  assert.ok(result.content[0].text.includes("No timer is currently running in any configured workspace."));

  await mockAgent.close();
  t.mock.timers.reset();
});

test("stopTimer with nothing running makes no write call", async (t) => {
  t.mock.timers.enable();
  process.env.CLICKUP_API_KEY = "test-key";
  process.env.CLICKUP_TEAM_ID = "team1";

  const { registerTimeToolsWrite } = await import("../tools/time-tools");

  const mockAgent = new MockAgent();
  mockAgent.disableNetConnect();
  setGlobalDispatcher(mockAgent);
  const client = mockAgent.get("https://api.clickup.com");

  client
    .intercept({ path: "/api/v2/team/team1/time_entries/current", method: "GET" })
    .reply(200, { data: null });
  // Deliberately no interceptor for POST .../time_entries/stop: if the handler ever
  // fired that call, MockAgent would reject it and the test's success assertion below
  // would fail.

  const tools: Record<string, any> = {};
  const serverStub = {
    tool: (
      name: string,
      _desc: string,
      _schema: any,
      _opts: any,
      handler: any,
    ) => {
      tools[name] = handler;
    },
  } as any;

  registerTimeToolsWrite(serverStub);

  const result = await tools.stopTimer({});
  assert.ok(result.content[0].text.includes("No timer is currently running in any configured workspace."));

  await mockAgent.close();
  t.mock.timers.reset();
});

test("stopTimer asks for team_id when multiple workspaces have a timer running, without stopping either", async (t) => {
  t.mock.timers.enable();

  const { __setAccountsForTest } = await import("../shared/accounts");
  __setAccountsForTest([
    { apiKey: "key1", teamId: "team1", name: "One" },
    { apiKey: "key2", teamId: "team2", name: "Two" },
  ]);

  const { registerTimeToolsWrite } = await import("../tools/time-tools");

  const mockAgent = new MockAgent();
  mockAgent.disableNetConnect();
  setGlobalDispatcher(mockAgent);
  const client = mockAgent.get("https://api.clickup.com");

  client
    .intercept({
      path: "/api/v2/team/team1/time_entries/current",
      method: "GET",
      headers: { Authorization: "key1" },
    })
    .reply(200, {
      data: { id: "e1", task: { id: "t1", name: "Task One" }, start: String(Date.now() - 60000), duration: -1 },
    });

  client
    .intercept({
      path: "/api/v2/team/team2/time_entries/current",
      method: "GET",
      headers: { Authorization: "key2" },
    })
    .reply(200, {
      data: { id: "e2", task: { id: "t2", name: "Task Two" }, start: String(Date.now() - 30000), duration: -1 },
    });
  // Deliberately no interceptor for either workspace's POST .../time_entries/stop: an
  // ambiguous state must never fire a write against either one.

  const tools: Record<string, any> = {};
  const serverStub = {
    tool: (
      name: string,
      _desc: string,
      _schema: any,
      _opts: any,
      handler: any,
    ) => {
      tools[name] = handler;
    },
  } as any;

  registerTimeToolsWrite(serverStub);

  const result = await tools.stopTimer({});
  const text = result.content[0].text;
  assert.ok(text.includes("Multiple workspaces have a timer running"));
  assert.ok(text.includes("team_id: team1"));
  assert.ok(text.includes("team_id: team2"));

  await mockAgent.close();
  t.mock.timers.reset();
});
