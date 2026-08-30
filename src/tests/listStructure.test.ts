import { test } from "node:test";
import assert from "node:assert/strict";
import { MockAgent, setGlobalDispatcher } from "undici";

test("createList rejects both folder_id and space_id", async (t) => {
  process.env.CLICKUP_API_KEY = "test-key";
  process.env.CLICKUP_TEAM_ID = "team1";

  const { registerListToolsWrite } = await import("../tools/list-tools");

  const mockAgent = new MockAgent();
  mockAgent.disableNetConnect();
  setGlobalDispatcher(mockAgent);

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

  registerListToolsWrite(serverStub);

  const bothResult = await tools.createList({ name: "Sprint 12", folder_id: "folder1", space_id: "space1" });
  assert.ok(bothResult.content[0].text.includes("only ONE"));

  await mockAgent.close();
});

test("createList rejects neither folder_id nor space_id", async (t) => {
  process.env.CLICKUP_API_KEY = "test-key";
  process.env.CLICKUP_TEAM_ID = "team1";

  const { registerListToolsWrite } = await import("../tools/list-tools");

  const mockAgent = new MockAgent();
  mockAgent.disableNetConnect();
  setGlobalDispatcher(mockAgent);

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

  registerListToolsWrite(serverStub);

  const neitherResult = await tools.createList({ name: "Sprint 12" });
  assert.ok(neitherResult.content[0].text.includes("neither was given"));

  await mockAgent.close();
});

test("createFolder creates a folder successfully", async (t) => {
  t.mock.timers.enable();
  process.env.CLICKUP_API_KEY = "test-key";
  process.env.CLICKUP_TEAM_ID = "team1";

  const { registerListToolsWrite } = await import("../tools/list-tools");

  const mockAgent = new MockAgent();
  mockAgent.disableNetConnect();
  setGlobalDispatcher(mockAgent);
  const client = mockAgent.get("https://api.clickup.com");

  let bodyCaptured: any;
  client
    .intercept({ path: "/api/v2/space/space123/folder", method: "POST" })
    .reply((opts) => {
      bodyCaptured = JSON.parse(String(opts.body));
      return { statusCode: 200, data: { id: "folder456", name: "Sprint Folder" } };
    });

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

  registerListToolsWrite(serverStub);

  const result = await tools.createFolder({ space_id: "space123", name: "Sprint Folder" });

  assert.equal(bodyCaptured.name, "Sprint Folder");
  assert.ok(result.content[0].text.includes("folder456"));
  assert.ok(result.content[0].text.includes("Sprint Folder"));
  assert.ok(result.content[0].text.includes("/v/f/folder456"));

  await mockAgent.close();
  t.mock.timers.runAll();
  t.mock.timers.reset();
});

test("deleteList returns success text on 200", async (t) => {
  t.mock.timers.enable();
  process.env.CLICKUP_API_KEY = "test-key";
  process.env.CLICKUP_TEAM_ID = "team1";

  const { registerListToolsWrite } = await import("../tools/list-tools");

  const mockAgent = new MockAgent();
  mockAgent.disableNetConnect();
  setGlobalDispatcher(mockAgent);
  const client = mockAgent.get("https://api.clickup.com");

  client
    .intercept({ path: "/api/v2/list/list789", method: "GET" })
    .reply(200, { id: "list789", name: "Empty List", task_count: 0 });
  client
    .intercept({ path: "/api/v2/list/list789/task?include_closed=true&subtasks=true&page=0", method: "GET" })
    .reply(200, { tasks: [] });
  client
    .intercept({ path: "/api/v2/list/list789/task?archived=true&subtasks=true&page=0", method: "GET" })
    .reply(200, { tasks: [] });
  client
    .intercept({ path: "/api/v2/list/list789", method: "DELETE" })
    .reply(200, {});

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

  registerListToolsWrite(serverStub);

  const result = await tools.deleteList({ list_id: "list789", confirm: true });

  assert.ok(result.content[0].text.includes("Successfully deleted"));
  assert.ok(result.content[0].text.includes("list789"));

  await mockAgent.close();
  t.mock.timers.runAll();
  t.mock.timers.reset();
});

test("deleteList returns error text on failure response", async (t) => {
  t.mock.timers.enable();
  process.env.CLICKUP_API_KEY = "test-key";
  process.env.CLICKUP_TEAM_ID = "team1";

  const { registerListToolsWrite } = await import("../tools/list-tools");

  const mockAgent = new MockAgent();
  mockAgent.disableNetConnect();
  setGlobalDispatcher(mockAgent);
  const client = mockAgent.get("https://api.clickup.com");

  client
    .intercept({ path: "/api/v2/list/badlist", method: "GET" })
    .reply(200, { id: "badlist", name: "Doomed List", task_count: 0 });
  client
    .intercept({ path: "/api/v2/list/badlist/task?include_closed=true&subtasks=true&page=0", method: "GET" })
    .reply(200, { tasks: [] });
  client
    .intercept({ path: "/api/v2/list/badlist/task?archived=true&subtasks=true&page=0", method: "GET" })
    .reply(200, { tasks: [] });
  client
    .intercept({ path: "/api/v2/list/badlist", method: "DELETE" })
    .reply(404, { err: "List not found" });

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

  registerListToolsWrite(serverStub);

  const result = await tools.deleteList({ list_id: "badlist", confirm: true });

  assert.ok(result.content[0].text.includes("Error deleting list"));
  assert.ok(result.content[0].text.includes("404"));

  await mockAgent.close();
  t.mock.timers.runAll();
  t.mock.timers.reset();
});

test("deleteList refuses when the list still has tasks", async (t) => {
  t.mock.timers.enable();
  process.env.CLICKUP_API_KEY = "test-key";
  process.env.CLICKUP_TEAM_ID = "team1";

  const { registerListToolsWrite } = await import("../tools/list-tools");

  const mockAgent = new MockAgent();
  mockAgent.disableNetConnect();
  setGlobalDispatcher(mockAgent);
  const client = mockAgent.get("https://api.clickup.com");

  // No DELETE interceptor registered: if the handler calls DELETE anyway, the
  // undispatched request throws and the test fails, proving the guard actually blocks it.
  client
    .intercept({ path: "/api/v2/list/fulllist", method: "GET" })
    .reply(200, { id: "fulllist", name: "Sprint 12", task_count: 7 });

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

  registerListToolsWrite(serverStub);

  const result = await tools.deleteList({ list_id: "fulllist", confirm: true });

  assert.ok(result.content[0].text.includes("Refusing to delete"));
  assert.ok(result.content[0].text.includes("Sprint 12"));
  assert.ok(result.content[0].text.includes("fulllist"));
  assert.ok(result.content[0].text.includes("7 open task"));

  await mockAgent.close();
  t.mock.timers.runAll();
  t.mock.timers.reset();
});

test("deleteList refuses a list with task_count: 0 that still has a closed task", async (t) => {
  t.mock.timers.enable();
  process.env.CLICKUP_API_KEY = "test-key";
  process.env.CLICKUP_TEAM_ID = "team1";

  const { registerListToolsWrite } = await import("../tools/list-tools");

  const mockAgent = new MockAgent();
  mockAgent.disableNetConnect();
  setGlobalDispatcher(mockAgent);
  const client = mockAgent.get("https://api.clickup.com");

  // task_count excludes closed tasks, so the list looks empty here...
  client
    .intercept({ path: "/api/v2/list/finishedsprint", method: "GET" })
    .reply(200, { id: "finishedsprint", name: "Finished Sprint", task_count: 0 });
  // ...but the authoritative include_closed listing proves it is not.
  client
    .intercept({ path: "/api/v2/list/finishedsprint/task?include_closed=true&subtasks=true&page=0", method: "GET" })
    .reply(200, { tasks: [{ id: "closedtask1", status: { status: "closed" } }] });
  client
    .intercept({ path: "/api/v2/list/finishedsprint/task?archived=true&subtasks=true&page=0", method: "GET" })
    .reply(200, { tasks: [] });
  // No DELETE interceptor registered: an undispatched request would throw and fail the
  // test, proving the guard actually blocks the delete in this case.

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

  registerListToolsWrite(serverStub);

  const result = await tools.deleteList({ list_id: "finishedsprint", confirm: true });

  assert.ok(result.content[0].text.includes("Refusing to delete"));
  assert.ok(result.content[0].text.includes("Finished Sprint"));
  assert.ok(result.content[0].text.includes("finishedsprint"));
  assert.ok(result.content[0].text.includes("1 task"));

  await mockAgent.close();
  t.mock.timers.runAll();
  t.mock.timers.reset();
});

test("deleteList deletes a genuinely empty list (no open, closed, or archived tasks)", async (t) => {
  t.mock.timers.enable();
  process.env.CLICKUP_API_KEY = "test-key";
  process.env.CLICKUP_TEAM_ID = "team1";

  const { registerListToolsWrite } = await import("../tools/list-tools");

  const mockAgent = new MockAgent();
  mockAgent.disableNetConnect();
  setGlobalDispatcher(mockAgent);
  const client = mockAgent.get("https://api.clickup.com");

  client
    .intercept({ path: "/api/v2/list/reallyempty", method: "GET" })
    .reply(200, { id: "reallyempty", name: "Really Empty List", task_count: 0 });
  client
    .intercept({ path: "/api/v2/list/reallyempty/task?include_closed=true&subtasks=true&page=0", method: "GET" })
    .reply(200, { tasks: [] });
  client
    .intercept({ path: "/api/v2/list/reallyempty/task?archived=true&subtasks=true&page=0", method: "GET" })
    .reply(200, { tasks: [] });
  client
    .intercept({ path: "/api/v2/list/reallyempty", method: "DELETE" })
    .reply(200, {});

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

  registerListToolsWrite(serverStub);

  const result = await tools.deleteList({ list_id: "reallyempty", confirm: true });

  assert.ok(result.content[0].text.includes("Successfully deleted"));
  assert.ok(result.content[0].text.includes("reallyempty"));

  await mockAgent.close();
  t.mock.timers.runAll();
  t.mock.timers.reset();
});
