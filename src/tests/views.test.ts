import { test } from "node:test";
import assert from "node:assert/strict";
import { MockAgent, setGlobalDispatcher } from "undici";

function makeServerStub() {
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
  return { tools, serverStub };
}

test("getViews rejects when no parent id is given", async () => {
  process.env.CLICKUP_API_KEY = "test-key";
  process.env.CLICKUP_TEAM_ID = "team1";

  const { registerViewTools } = await import("../tools/view-tools");
  const { tools, serverStub } = makeServerStub();
  registerViewTools(serverStub);

  const result = await tools.getViews({});
  assert.ok(result.content[0].text.includes("requires exactly one of"));
  assert.ok(result.content[0].text.includes("none were provided"));
});

test("getViews rejects when several parent ids are given", async () => {
  process.env.CLICKUP_API_KEY = "test-key";
  process.env.CLICKUP_TEAM_ID = "team1";

  const { registerViewTools } = await import("../tools/view-tools");
  const { tools, serverStub } = makeServerStub();
  registerViewTools(serverStub);

  const result = await tools.getViews({ list_id: "list1", space_id: "space1" });
  assert.ok(result.content[0].text.includes("requires exactly one of"));
  assert.ok(result.content[0].text.includes("got 2"));
  assert.ok(result.content[0].text.includes("list_id"));
  assert.ok(result.content[0].text.includes("space_id"));
});

test("getViews lists views for a list, summarising filters/grouping", async () => {
  process.env.CLICKUP_API_KEY = "test-key";
  process.env.CLICKUP_TEAM_ID = "team1";

  const { registerViewTools } = await import("../tools/view-tools");

  const mockAgent = new MockAgent();
  mockAgent.disableNetConnect();
  setGlobalDispatcher(mockAgent);
  const client = mockAgent.get("https://api.clickup.com");

  client
    .intercept({ path: "/api/v2/list/list1/view", method: "GET" })
    .reply(200, {
      views: [
        {
          id: "v1",
          name: "My Board",
          type: "board",
          grouping: { field: "status" },
          sorting: { fields: [{ field: "priority" }] },
          filters: { fields: [{ field: "assignee" }], search: "urgent" },
        },
      ],
      required_views: {
        list: { id: "v0", name: "List", type: "list", grouping: {}, sorting: {}, filters: {} },
      },
    });

  const { tools, serverStub } = makeServerStub();
  registerViewTools(serverStub);

  const result = await tools.getViews({ list_id: "list1" });
  const text = result.content[0].text as string;

  assert.ok(text.includes("My Board (view_id: v1) — board"));
  assert.ok(text.includes("grouped by status"));
  assert.ok(text.includes("sorted by priority"));
  assert.ok(text.includes("filtered by assignee"));
  assert.ok(text.includes('search: "urgent"'));
  assert.ok(text.includes("List (view_id: v0) — list"));

  await mockAgent.close();
});

test("getViewTasks reports last_page and points to the next page when more tasks are available", async () => {
  process.env.CLICKUP_API_KEY = "test-key";
  process.env.CLICKUP_TEAM_ID = "team1";

  const { registerViewTools } = await import("../tools/view-tools");

  const mockAgent = new MockAgent();
  mockAgent.disableNetConnect();
  setGlobalDispatcher(mockAgent);
  const client = mockAgent.get("https://api.clickup.com");

  client
    .intercept({ path: "/api/v2/view/v1/task?page=0", method: "GET" })
    .reply(200, {
      tasks: [
        {
          id: "t1",
          name: "Task One",
          creator: { username: "creator", id: "1" },
          assignees: [],
          list: { id: "list1", name: "List" },
          space: { id: "space1", name: "Space" },
          status: { status: "open", type: "open" },
          url: "https://app.clickup.com/t/t1",
          date_created: "0",
          date_updated: "0",
        },
      ],
      last_page: false,
    });

  const { tools, serverStub } = makeServerStub();
  registerViewTools(serverStub);

  const result = await tools.getViewTasks({ view_id: "v1" });
  const summary = result.content[0].text as string;

  assert.ok(summary.includes("view_id: v1"));
  assert.ok(summary.includes("page: 0"));
  assert.ok(summary.includes("tasks_returned: 1"));
  assert.ok(summary.includes("last_page: false"));
  assert.ok(summary.includes("page: 1"));
  assert.ok(result.content[1].text.includes("task_id: t1"));

  await mockAgent.close();
});

test("getViewTasks reports last_page true and no next-page hint on the final page", async () => {
  process.env.CLICKUP_API_KEY = "test-key";
  process.env.CLICKUP_TEAM_ID = "team1";

  const { registerViewTools } = await import("../tools/view-tools");

  const mockAgent = new MockAgent();
  mockAgent.disableNetConnect();
  setGlobalDispatcher(mockAgent);
  const client = mockAgent.get("https://api.clickup.com");

  client
    .intercept({ path: "/api/v2/view/v1/task?page=2", method: "GET" })
    .reply(200, { tasks: [], last_page: true });

  const { tools, serverStub } = makeServerStub();
  registerViewTools(serverStub);

  const result = await tools.getViewTasks({ view_id: "v1", page: 2 });
  const summary = result.content[0].text as string;

  assert.ok(summary.includes("page: 2"));
  assert.ok(summary.includes("tasks_returned: 0"));
  assert.ok(summary.includes("last_page: true"));
  assert.ok(summary.includes("This is the last page."));
  assert.equal(result.content.length, 1);

  await mockAgent.close();
});
