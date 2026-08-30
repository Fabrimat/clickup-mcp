import { test } from "node:test";
import assert from "node:assert/strict";
import { MockAgent, setGlobalDispatcher } from "undici";

test("searchTasks fetches missing task by id", async (t) => {
  t.mock.timers.enable();
  process.env.CLICKUP_API_KEY = "test-key";
  process.env.CLICKUP_TEAM_ID = "team1";

  const { registerSearchTools } = await import("../tools/search-tools");

  const mockAgent = new MockAgent();
  mockAgent.disableNetConnect();
  setGlobalDispatcher(mockAgent);
  const client = mockAgent.get("https://api.clickup.com");

  // Task index requests
  client
    .intercept({ path: /\/api\/v2\/team\/team1\/task.*/, method: "GET" })
    .reply(200, { tasks: [] })
    .persist();

  // Direct fetch for task id not found in index
  let directHit = false;
  client
    .intercept({ path: "/api/v2/task/abc123", method: "GET" })
    .reply(200, () => {
      directHit = true;
      return {
        id: "abc123",
        name: "Fetched Task",
        creator: { username: "creator", id: "1" },
        assignees: [],
        list: { id: "list1", name: "List" },
        space: { id: "space1", name: "Space" },
        status: { status: "open", type: "open" },
        url: "https://app.clickup.com/t/abc123",
        date_created: "0",
        date_updated: "0",
      };
    });

  // Time entry helper calls
  client
    .intercept({ path: "/api/v2/team", method: "GET" })
    .reply(200, { teams: [{ id: "team1", members: [] }] });

  client
    .intercept({
      path: /\/api\/v2\/team\/team1\/time_entries.*/,
      method: "GET",
    })
    .reply(200, { data: [] });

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

  registerSearchTools(serverStub, [{ user: { username: "me", id: "u1" } }] as any);

  const result = await tools.searchTasks({ terms: ["abc123"] });
  assert.ok(directHit, "expected direct task fetch");
  assert.ok(result.content[0].text.includes("task_id: abc123"));

  await mockAgent.close();
  t.mock.timers.reset();
});

test("searchTasks rejects an unknown team_id instead of silently filtering to nothing", async (t) => {
  process.env.CLICKUP_API_KEY = "test-key";
  process.env.CLICKUP_TEAM_ID = "team1";

  const { registerSearchTools } = await import("../tools/search-tools");

  // Deliberately no MockAgent/interceptors: an unknown team_id must be rejected
  // before any network call is attempted.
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

  registerSearchTools(serverStub, [{ user: { username: "me", id: "u1" } }] as any);

  await assert.rejects(
    () => tools.searchTasks({ team_id: "not-a-real-team" }),
    /Unknown team_id not-a-real-team.*team1/,
  );
});

test("searchTasks uses paginated index with filters", async (t) => {
  t.mock.timers.enable();
  process.env.CLICKUP_API_KEY = "test-key";
  process.env.CLICKUP_TEAM_ID = "team1";

  const { registerSearchTools } = await import("../tools/search-tools");

  const mockAgent = new MockAgent();
  mockAgent.disableNetConnect();
  setGlobalDispatcher(mockAgent);
  const client = mockAgent.get("https://api.clickup.com");

  // Paginated task index - two pages of results
  let page0Hit = false;
  let page1Hit = false;
  client
    .intercept({ path: /\/api\/v2\/team\/team1\/task.*page=0/, method: "GET" })
    .reply(200, () => {
      page0Hit = true;
      const base = {
        creator: { username: "creator", id: "1" },
        assignees: [],
        list: { id: "list1", name: "List" },
        space: { id: "space1", name: "Space 1" },
        status: { status: "open", type: "open" },
        date_created: "0",
        date_updated: "0",
      };
      return {
        tasks: [
          {
            ...base,
            id: "t1",
            name: "Bug report",
            url: "https://app.clickup.com/t/t1",
          },
          {
            ...base,
            id: "t2",
            name: "Feature request",
            url: "https://app.clickup.com/t/t2",
          },
          {
            ...base,
            id: "t3",
            name: "Another bug",
            url: "https://app.clickup.com/t/t3",
          },
        ],
      };
    });

  client
    .intercept({ path: /\/api\/v2\/team\/team1\/task.*page=1/, method: "GET" })
    .reply(200, () => {
      page1Hit = true;
      const base = {
        creator: { username: "creator", id: "1" },
        assignees: [],
        list: { id: "list1", name: "List" },
        space: { id: "space1", name: "Space 1" },
        status: { status: "open", type: "open" },
        date_created: "0",
        date_updated: "0",
      };
      return {
        tasks: [
          {
            ...base,
            id: "t4",
            name: "Bugfix followup",
            url: "https://app.clickup.com/t/t4",
          },
          {
            ...base,
            id: "t5",
            name: "Chore",
            url: "https://app.clickup.com/t/t5",
          },
        ],
      };
    });

  // Remaining pages return empty arrays
  client
    .intercept({ path: /\/api\/v2\/team\/team1\/task.*/, method: "GET" })
    .reply(200, { tasks: [] })
    .persist();

  // Time entry helper calls
  client
    .intercept({ path: "/api/v2/team", method: "GET" })
    .reply(200, { teams: [{ id: "team1", members: [] }] });

  client
    .intercept({
      path: /\/api\/v2\/team\/team1\/time_entries.*list_id=list1/,
      method: "GET",
    })
    .reply(200, { data: [] });

  client
    .intercept({ path: "/api/v2/space/space1", method: "GET" })
    .reply(200, { id: "space1", name: "Space 1" });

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

  registerSearchTools(serverStub, [{ user: { username: "me", id: "u1" } }] as any);

  const result = await tools.searchTasks({
    terms: ["bug"],
    list_ids: ["list1"],
    space_ids: ["space1"],
  });

  assert.ok(page0Hit && page1Hit, "expected to fetch multiple pages");
  const combinedText = result.content.map((b: any) => b.text || "").join("\n");
  assert.ok(combinedText.includes("task_id: t1"));
  assert.ok(combinedText.includes("task_id: t3"));
  assert.ok(combinedText.includes("task_id: t4"));

  await mockAgent.close();
  t.mock.timers.reset();
});

test("searchTasks filters on a custom field, client-side, in both the no-terms and terms paths", async (t) => {
  t.mock.timers.enable();
  process.env.CLICKUP_API_KEY = "test-key";
  process.env.CLICKUP_TEAM_ID = "team1";

  // normalizeCustomFieldValue is still a stub (another arm implements it); patch the
  // module's export directly so this test can exercise the filtering logic that
  // consumes it without waiting on that implementation. TS compiles named imports to
  // property access on the required module object, so mutating the same cached
  // CommonJS module here is visible to search-tools.ts's import.
  const customFieldsModule = require("../shared/custom-fields");
  customFieldsModule.normalizeCustomFieldValue = (field: any) => String(field?.value ?? "");

  const { registerSearchTools } = await import("../tools/search-tools");

  const mockAgent = new MockAgent();
  mockAgent.disableNetConnect();
  setGlobalDispatcher(mockAgent);
  const client = mockAgent.get("https://api.clickup.com");

  const base = {
    creator: { username: "creator", id: "1" },
    assignees: [],
    list: { id: "list-cf", name: "List" },
    space: { id: "space-cf", name: "Space" },
    status: { status: "open", type: "open" },
    date_created: "0",
    date_updated: "0",
  };
  const highPriorityField = { id: "f1", name: "Priority Level", value: "High" };
  const lowPriorityField = { id: "f1", name: "Priority Level", value: "Low" };

  client
    .intercept({ path: /\/api\/v2\/team\/team1\/task.*page=0/, method: "GET" })
    .reply(200, {
      tasks: [
        { ...base, id: "high1", name: "Fix urgent bug", url: "https://app.clickup.com/t/high1", custom_fields: [highPriorityField] },
        { ...base, id: "low1", name: "Fix minor bug", url: "https://app.clickup.com/t/low1", custom_fields: [lowPriorityField] },
      ],
    });

  client
    .intercept({ path: /\/api\/v2\/team\/team1\/task.*/, method: "GET" })
    .reply(200, { tasks: [] })
    .persist();

  client
    .intercept({ path: "/api/v2/team", method: "GET" })
    .reply(200, { teams: [{ id: "team1", members: [] }] });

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

  registerSearchTools(serverStub, [{ user: { username: "me", id: "u1" } }] as any);

  // list_ids picks a cache key distinct from the other tests in this file, so this test
  // does not accidentally read a stale index cached by an earlier test.
  const listFilter = { list_ids: ["list-cf"] };

  // No-terms path.
  const noTermsResult = await tools.searchTasks({ ...listFilter, custom_fields: { "Priority Level": "high" } });
  const noTermsText = noTermsResult.content.map((b: any) => b.text || "").join("\n");
  assert.ok(noTermsText.includes("task_id: high1"), "expected the high-priority task");
  assert.ok(!noTermsText.includes("task_id: low1"), "did not expect the low-priority task");

  // Terms path.
  const termsResult = await tools.searchTasks({ ...listFilter, terms: ["bug"], custom_fields: { "Priority Level": "high" } });
  const termsText = termsResult.content.map((b: any) => b.text || "").join("\n");
  assert.ok(termsText.includes("task_id: high1"), "expected the high-priority task");
  assert.ok(!termsText.includes("task_id: low1"), "did not expect the low-priority task");

  await mockAgent.close();
  t.mock.timers.reset();
});

test("task index page fan-out stops at the batch that hits a non-ok/empty page, but keeps the rest of that batch and never requests the next one", async (t) => {
  t.mock.timers.enable();
  process.env.CLICKUP_API_KEY = "test-key";
  process.env.CLICKUP_TEAM_ID = "team1";

  const { getTaskSearchIndex } = await import("../shared/utils");

  const mockAgent = new MockAgent();
  mockAgent.disableNetConnect();
  setGlobalDispatcher(mockAgent);
  const client = mockAgent.get("https://api.clickup.com");

  const taskFor = (id: string) => ({
    id,
    name: id,
    creator: { username: "creator", id: "1" },
    assignees: [],
    list: { id: "list-batch", name: "List" },
    space: { id: "space-batch", name: "Space" },
    status: { status: "open", type: "open" },
    date_created: "0",
    date_updated: "0",
    url: `https://app.clickup.com/t/${id}`,
  });

  // list_ids + space_ids => maxPages=10 => batch 0 is pages 0-4, batch 1 is pages 5-9.
  // page=2 comes back empty inside batch 0 - the loop must stop after that batch, but
  // page=3 (also in batch 0, fetched in parallel) must still be kept.
  client.intercept({ path: /\/api\/v2\/team\/team1\/task.*page=0/, method: "GET" }).reply(200, { tasks: [taskFor("p0")] });
  client.intercept({ path: /\/api\/v2\/team\/team1\/task.*page=1/, method: "GET" }).reply(200, { tasks: [taskFor("p1")] });
  client.intercept({ path: /\/api\/v2\/team\/team1\/task.*page=2/, method: "GET" }).reply(200, { tasks: [] });
  client.intercept({ path: /\/api\/v2\/team\/team1\/task.*page=3/, method: "GET" }).reply(200, { tasks: [taskFor("p3")] });
  client.intercept({ path: /\/api\/v2\/team\/team1\/task.*page=4/, method: "GET" }).reply(200, { tasks: [] });

  let batch2Hit = false;
  client
    .intercept({ path: /\/api\/v2\/team\/team1\/task.*page=5/, method: "GET" })
    .reply(() => {
      batch2Hit = true;
      return { statusCode: 200, data: { tasks: [taskFor("p5")] } };
    });
  client
    .intercept({ path: /\/api\/v2\/team\/team1\/task.*/, method: "GET" })
    .reply(200, { tasks: [] })
    .persist();

  const index = await getTaskSearchIndex(["space-batch"], ["list-batch"]);
  assert.ok(index);
  const ids = ((index as any)._docs as any[]).map((task) => task.id).sort();

  assert.deepEqual(ids, ["p0", "p1", "p3"], "expected pages 0,1,3 from batch 0, batch 1 never fetched");
  assert.equal(batch2Hit, false, "batch 1 (pages 5-9) must not be fetched once batch 0 signalled stop");

  await mockAgent.close();
  t.mock.timers.reset();
});
