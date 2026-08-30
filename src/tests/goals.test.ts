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

test("getGoals with goal_id returns full detail including key result progress", async () => {
  process.env.CLICKUP_API_KEY = "test-key";
  process.env.CLICKUP_TEAM_ID = "team1";

  const { registerGoalToolsRead } = await import("../tools/goal-tools");

  const mockAgent = new MockAgent();
  mockAgent.disableNetConnect();
  setGlobalDispatcher(mockAgent);
  const client = mockAgent.get("https://api.clickup.com");

  client
    .intercept({ path: "/api/v2/goal/g1", method: "GET" })
    .reply(200, {
      goal: {
        id: "g1",
        name: "Ship v2",
        due_date: "1700000000000",
        percent_completed: 42,
        description: "Ship the v2 release",
        owners: [{ id: 1, username: "alice" }],
        key_results: [
          {
            id: "kr1",
            name: "Close 10 tasks",
            type: "number",
            steps_current: 5,
            steps_end: 10,
            unit: "tasks",
            owners: [{ id: 1, username: "alice" }],
          },
        ],
      },
    });

  const { tools, serverStub } = makeServerStub();
  registerGoalToolsRead(serverStub);

  const result = await tools.getGoals({ goal_id: "g1" });
  const text = result.content[0].text as string;

  assert.ok(text.includes("goal_id: g1"));
  assert.ok(text.includes("name: Ship v2"));
  assert.ok(text.includes("progress: 42%"));
  assert.ok(text.includes("owners: alice (1)"));
  assert.ok(text.includes("Close 10 tasks (key_result_id: kr1)"));
  assert.ok(text.includes("progress: 5/10 tasks"));

  await mockAgent.close();
});

test("getGoals with goal_id still renders detail when the API returns the goal unwrapped", async () => {
  process.env.CLICKUP_API_KEY = "test-key";
  process.env.CLICKUP_TEAM_ID = "team1";

  const { registerGoalToolsRead } = await import("../tools/goal-tools");

  const mockAgent = new MockAgent();
  mockAgent.disableNetConnect();
  setGlobalDispatcher(mockAgent);
  const client = mockAgent.get("https://api.clickup.com");

  client
    .intercept({ path: "/api/v2/goal/g2", method: "GET" })
    .reply(200, {
      // No "goal" wrapper - the handler must fall back to the raw body instead of
      // reporting "not found" for a request that actually succeeded.
      id: "g2",
      name: "Unwrapped Goal",
      percent_completed: 5,
      owners: [],
      key_results: [],
    });

  const { tools, serverStub } = makeServerStub();
  registerGoalToolsRead(serverStub);

  const result = await tools.getGoals({ goal_id: "g2" });
  const text = result.content[0].text as string;

  assert.ok(text.includes("goal_id: g2"));
  assert.ok(text.includes("name: Unwrapped Goal"));
  assert.ok(!text.includes("not found"));

  await mockAgent.close();
});

test("getGoals without goal_id lists the workspace's goals", async () => {
  process.env.CLICKUP_API_KEY = "test-key";
  process.env.CLICKUP_TEAM_ID = "team1";

  const { registerGoalToolsRead } = await import("../tools/goal-tools");

  const mockAgent = new MockAgent();
  mockAgent.disableNetConnect();
  setGlobalDispatcher(mockAgent);
  const client = mockAgent.get("https://api.clickup.com");

  client
    .intercept({ path: "/api/v2/team/team1/goal?include_completed=false", method: "GET" })
    .reply(200, {
      goals: [
        {
          id: "g1",
          name: "Ship v2",
          due_date: "1700000000000",
          percent_completed: 10,
          owners: [{ id: 1, username: "alice" }],
        },
      ],
      folders: [],
    });

  const { tools, serverStub } = makeServerStub();
  registerGoalToolsRead(serverStub);

  const result = await tools.getGoals({});
  const text = result.content[0].text as string;

  assert.ok(text.includes("Ship v2 (goal_id: g1)"));
  assert.ok(text.includes("progress: 10%"));
  assert.ok(text.includes("owners: alice (1)"));
  // Listing view must not include per-key-result detail - that requires goal_id.
  assert.ok(!text.includes("key_result_id"));

  await mockAgent.close();
});

test("createGoal reports a key_result_warnings line for a failing key result without dropping the goal", async (t) => {
  t.mock.timers.enable();
  process.env.CLICKUP_API_KEY = "test-key";
  process.env.CLICKUP_TEAM_ID = "team1";

  const { registerGoalToolsWrite } = await import("../tools/goal-tools");

  const mockAgent = new MockAgent();
  mockAgent.disableNetConnect();
  setGlobalDispatcher(mockAgent);
  const client = mockAgent.get("https://api.clickup.com");

  client
    .intercept({ path: "/api/v2/user", method: "GET" })
    .reply(200, { user: { id: 1, username: "me" } });

  let goalBodyCaptured: any;
  client
    .intercept({ path: "/api/v2/team/team1/goal", method: "POST" })
    .reply((opts) => {
      goalBodyCaptured = JSON.parse(String(opts.body));
      return { statusCode: 200, data: { goal: { id: "g1", name: "New Goal" } } };
    });

  client
    .intercept({ path: "/api/v2/goal/g1/key_result", method: "POST" })
    .reply((opts): any => {
      const body = JSON.parse(String(opts.body));
      if (body.name === "Good KR") {
        return { statusCode: 200, data: { key_result: { id: "kr1", name: "Good KR" } } };
      }
      return { statusCode: 400, data: { err: "Bad key result" } };
    })
    .times(2);

  const { tools, serverStub } = makeServerStub();
  registerGoalToolsWrite(serverStub);

  const result = await tools.createGoal({
    name: "New Goal",
    key_results: [
      { name: "Good KR", type: "number", steps_start: 0, steps_end: 10 },
      { name: "Bad KR", type: "number", steps_start: 0, steps_end: 10 },
    ],
  });

  const text = result.content[0].text as string;

  // owners default to the current user when not provided.
  assert.deepEqual(goalBodyCaptured.owners, [1]);
  assert.equal(goalBodyCaptured.multiple_owners, false);

  assert.ok(text.includes("goal_id: g1"));
  assert.ok(text.includes("goal_url: https://app.clickup.com/team1/goals/g1"));
  assert.ok(text.includes('key_results_created: "Good KR" (key_result_id: kr1)'));
  assert.ok(text.includes("key_result_warnings:"));
  assert.ok(text.includes("Bad KR"));

  await mockAgent.close();
  t.mock.timers.runAll();
  t.mock.timers.reset();
});

test("updateGoal rejects a call with neither goal_id nor key_result_id", async () => {
  process.env.CLICKUP_API_KEY = "test-key";
  process.env.CLICKUP_TEAM_ID = "team1";

  const { registerGoalToolsWrite } = await import("../tools/goal-tools");
  const { tools, serverStub } = makeServerStub();
  registerGoalToolsWrite(serverStub);

  const result = await tools.updateGoal({ note: "no id given" });
  assert.ok(result.content[0].text.includes("requires goal_id"));
});
