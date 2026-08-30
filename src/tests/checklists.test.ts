import { test } from "node:test";
import assert from "node:assert/strict";
import { MockAgent, setGlobalDispatcher } from "undici";

// --- renderChecklists (pure function, no network needed) ---

test("renderChecklists renders progress, checkbox glyphs, and every id on a realistic task payload", async () => {
  const { renderChecklists } = await import("../shared/checklists");

  const task = {
    id: "task123",
    checklists: [
      {
        id: "cl1",
        name: "Launch Checklist",
        orderindex: 0,
        resolved: 1,
        unresolved: 2,
        items: [
          { id: "it1", name: "Write specs", orderindex: 0, resolved: true, assignee: null, parent: null },
          {
            id: "it2",
            name: "Review PR",
            orderindex: 1,
            resolved: false,
            assignee: { id: 42, username: "Jane" },
            parent: null,
          },
          { id: "it3", name: "Sub task", orderindex: 2, resolved: false, assignee: null, parent: "it2" },
        ],
      },
    ],
  };

  const lines = renderChecklists(task);

  assert.deepEqual(lines, [
    "checklist: Launch Checklist (checklist_id: cl1, 1/3 done)",
    "  [x] Write specs (item_id: it1)",
    "  [ ] Review PR (item_id: it2) (assignee: Jane (42))",
    "    [ ] Sub task (item_id: it3)",
  ]);
});

test("renderChecklists returns an empty array when the task has no checklists", async () => {
  const { renderChecklists } = await import("../shared/checklists");

  assert.deepEqual(renderChecklists({ id: "task1" }), []);
  assert.deepEqual(renderChecklists({ id: "task1", checklists: [] }), []);
});

test("renderChecklists never throws on a malformed payload", async () => {
  const { renderChecklists } = await import("../shared/checklists");

  assert.doesNotThrow(() => renderChecklists(null));
  assert.doesNotThrow(() => renderChecklists(undefined));
  assert.doesNotThrow(() => renderChecklists({ checklists: "not-an-array" }));
  assert.doesNotThrow(() => renderChecklists({ checklists: [null, { id: "cl1", items: "not-an-array" }, {}] }));
  assert.deepEqual(renderChecklists({ checklists: "not-an-array" }), []);
});

// --- createChecklist / updateChecklistItem (network via undici MockAgent) ---

function makeServerStub() {
  const tools: Record<string, any> = {};
  const serverStub = {
    tool: (name: string, _desc: string, _schema: any, _opts: any, handler: any) => {
      tools[name] = handler;
    },
  } as any;
  return { tools, serverStub };
}

test("createChecklist collects per-item failures into warnings instead of aborting", async (t) => {
  t.mock.timers.enable();
  process.env.CLICKUP_API_KEY = "test-key";
  process.env.CLICKUP_TEAM_ID = "team1";

  const { registerChecklistTools } = await import("../tools/checklist-tools");

  const mockAgent = new MockAgent();
  mockAgent.disableNetConnect();
  setGlobalDispatcher(mockAgent);
  const client = mockAgent.get("https://api.clickup.com");

  client
    .intercept({ path: "/api/v2/task/task123/checklist", method: "POST" })
    .reply(200, { checklist: { id: "cl1", name: "My Checklist", items: [] } });

  client
    .intercept({ path: "/api/v2/checklist/cl1/checklist_item", method: "POST" })
    .reply((opts): any => {
      const body = JSON.parse(String(opts.body));
      if (body.name === "Step 1") {
        return {
          statusCode: 200,
          data: { checklist: { id: "cl1", items: [{ id: "it1", name: "Step 1" }] } },
        };
      }
      return { statusCode: 400, data: { err: "could not create item" } };
    })
    .times(2);

  const { tools, serverStub } = makeServerStub();
  registerChecklistTools(serverStub);

  const result = await tools.createChecklist({
    task_id: "task123",
    name: "My Checklist",
    items: ["Step 1", "Step 2"],
  });

  const text = result.content[0].text as string;
  assert.ok(text.includes("checklist_id: cl1"));
  assert.ok(text.includes("created_item_ids: it1"));
  assert.ok(text.includes("warnings:"));
  assert.ok(text.includes("Step 2"));
  assert.ok(!text.includes('"Step 1":'));

  await mockAgent.close();
  t.mock.timers.runAll();
  t.mock.timers.reset();
});

test("updateChecklistItem edits the item when item_id is given", async (t) => {
  t.mock.timers.enable();
  process.env.CLICKUP_API_KEY = "test-key";
  process.env.CLICKUP_TEAM_ID = "team1";

  const { registerChecklistTools } = await import("../tools/checklist-tools");

  const mockAgent = new MockAgent();
  mockAgent.disableNetConnect();
  setGlobalDispatcher(mockAgent);
  const client = mockAgent.get("https://api.clickup.com");

  let bodyCaptured: any;
  client
    .intercept({ path: "/api/v2/checklist/cl1/checklist_item/it1", method: "PUT" })
    .reply((opts) => {
      bodyCaptured = JSON.parse(String(opts.body));
      return { statusCode: 200, data: {} };
    });

  const { tools, serverStub } = makeServerStub();
  registerChecklistTools(serverStub);

  const result = await tools.updateChecklistItem({
    checklist_id: "cl1",
    item_id: "it1",
    resolved: true,
  });

  assert.deepEqual(bodyCaptured, { resolved: true });
  assert.ok(result.content[0].text.includes("item_id: it1"));
  assert.ok(result.content[0].text.includes("Checklist item updated successfully"));

  await mockAgent.close();
  t.mock.timers.runAll();
  t.mock.timers.reset();
});

test("updateChecklistItem edits the checklist itself when item_id is omitted", async (t) => {
  t.mock.timers.enable();
  process.env.CLICKUP_API_KEY = "test-key";
  process.env.CLICKUP_TEAM_ID = "team1";

  const { registerChecklistTools } = await import("../tools/checklist-tools");

  const mockAgent = new MockAgent();
  mockAgent.disableNetConnect();
  setGlobalDispatcher(mockAgent);
  const client = mockAgent.get("https://api.clickup.com");

  let bodyCaptured: any;
  client
    .intercept({ path: "/api/v2/checklist/cl1", method: "PUT" })
    .reply((opts) => {
      bodyCaptured = JSON.parse(String(opts.body));
      return { statusCode: 200, data: {} };
    });

  const { tools, serverStub } = makeServerStub();
  registerChecklistTools(serverStub);

  const result = await tools.updateChecklistItem({
    checklist_id: "cl1",
    name: "Renamed Checklist",
  });

  assert.deepEqual(bodyCaptured, { name: "Renamed Checklist" });
  assert.ok(result.content[0].text.includes("checklist_id: cl1"));
  assert.ok(result.content[0].text.includes("Checklist updated successfully"));

  await mockAgent.close();
  t.mock.timers.runAll();
  t.mock.timers.reset();
});

test("updateChecklistItem deletes the checklist itself when item_id is omitted and delete is true", async (t) => {
  t.mock.timers.enable();
  process.env.CLICKUP_API_KEY = "test-key";
  process.env.CLICKUP_TEAM_ID = "team1";

  const { registerChecklistTools } = await import("../tools/checklist-tools");

  const mockAgent = new MockAgent();
  mockAgent.disableNetConnect();
  setGlobalDispatcher(mockAgent);
  const client = mockAgent.get("https://api.clickup.com");

  client.intercept({ path: "/api/v2/checklist/cl1", method: "DELETE" }).reply(200, {});

  const { tools, serverStub } = makeServerStub();
  registerChecklistTools(serverStub);

  const result = await tools.updateChecklistItem({ checklist_id: "cl1", delete: true });

  assert.ok(result.content[0].text.includes("permanently deleted"));
  assert.ok(result.content[0].text.includes("cl1"));

  await mockAgent.close();
  t.mock.timers.runAll();
  t.mock.timers.reset();
});

test("updateChecklistItem rejects resolved/assignee without item_id", async (t) => {
  t.mock.timers.enable();
  process.env.CLICKUP_API_KEY = "test-key";
  process.env.CLICKUP_TEAM_ID = "team1";

  const { registerChecklistTools } = await import("../tools/checklist-tools");

  const mockAgent = new MockAgent();
  mockAgent.disableNetConnect();
  setGlobalDispatcher(mockAgent);

  const { tools, serverStub } = makeServerStub();
  registerChecklistTools(serverStub);

  const result = await tools.updateChecklistItem({ checklist_id: "cl1", resolved: true });

  assert.ok(result.content[0].text.includes("only apply to a checklist item"));

  await mockAgent.close();
  t.mock.timers.runAll();
  t.mock.timers.reset();
});
