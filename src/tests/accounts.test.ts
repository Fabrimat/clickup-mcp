import { test } from "node:test";
import assert from "node:assert/strict";
import { MockAgent, setGlobalDispatcher } from "undici";

// accounts.ts validates the environment on import, so account 1 has to exist before
// the first dynamic import in this file.
process.env.CLICKUP_API_KEY = "key1";
process.env.CLICKUP_TEAM_ID = "team1";

const importAccounts = () => import("../shared/accounts");

test("parseAccounts reads the legacy single account", async () => {
  const { parseAccounts } = await importAccounts();

  const accounts = parseAccounts({ CLICKUP_API_KEY: "key1", CLICKUP_TEAM_ID: "team1" });

  assert.deepEqual(accounts, [{ apiKey: "key1", teamId: "team1", name: "Workspace team1" }]);
});

test("parseAccounts reads numbered accounts and stops at the first gap", async () => {
  const { parseAccounts } = await importAccounts();

  const accounts = parseAccounts({
    CLICKUP_API_KEY: "key1",
    CLICKUP_TEAM_ID: "team1",
    CLICKUP_API_KEY_2: "key2",
    CLICKUP_TEAM_ID_2: "team2",
    // gap at 3 - account 4 must be ignored
    CLICKUP_API_KEY_4: "key4",
    CLICKUP_TEAM_ID_4: "team4",
  });

  assert.deepEqual(accounts.map((a) => a.teamId), ["team1", "team2"]);
});

test("parseAccounts treats unsubstituted user_config placeholders as unset", async () => {
  const { parseAccounts } = await importAccounts();

  const accounts = parseAccounts({
    CLICKUP_API_KEY: "key1",
    CLICKUP_TEAM_ID: "team1",
    CLICKUP_API_KEY_2: "${user_config.clickup_api_key_2}",
    CLICKUP_TEAM_ID_2: "${user_config.clickup_team_id_2}",
  });

  assert.equal(accounts.length, 1);
});

test("parseAccounts rejects an incomplete pair and names the missing variable", async () => {
  const { parseAccounts } = await importAccounts();

  assert.throws(
    () => parseAccounts({ CLICKUP_API_KEY: "key1", CLICKUP_TEAM_ID: "team1", CLICKUP_TEAM_ID_2: "team2" }),
    /CLICKUP_API_KEY_2/
  );
  assert.throws(
    () => parseAccounts({ CLICKUP_API_KEY: "key1", CLICKUP_TEAM_ID: "team1", CLICKUP_API_KEY_2: "key2" }),
    /CLICKUP_TEAM_ID_2/
  );
  assert.throws(() => parseAccounts({}), /Missing Clickup API key or team ID/);
});

test("parseAccounts uses the configured account labels", async () => {
  const { parseAccounts } = await importAccounts();

  const accounts = parseAccounts({
    CLICKUP_API_KEY: "key1",
    CLICKUP_TEAM_ID: "team1",
    CLICKUP_ACCOUNT_NAME: "Agency",
    CLICKUP_API_KEY_2: "key2",
    CLICKUP_TEAM_ID_2: "team2",
    CLICKUP_ACCOUNT_NAME_2: "Client",
  });

  assert.deepEqual(accounts.map((a) => a.name), ["Agency", "Client"]);
});

const TWO_ACCOUNTS = [
  { apiKey: "key1", teamId: "team1", name: "One" },
  { apiKey: "key2", teamId: "team2", name: "Two" },
];

/**
 * Intercepts one path for one specific token and records every hit, so the tests can
 * assert which accounts were actually probed.
 */
function interceptFor(
  client: any,
  calls: string[],
  path: string,
  apiKey: string,
  statusCode: number,
  data: any,
  times = 1
) {
  client
    .intercept({ path, method: "GET", headers: { Authorization: apiKey } })
    .reply(() => {
      calls.push(apiKey);
      return { statusCode, data };
    })
    .times(times);
}

test("disableAccount removes a broken account from routing", async () => {
  const { ACCOUNTS, disableAccount, getRoute, __setAccountsForTest } = await importAccounts();
  __setAccountsForTest(TWO_ACCOUNTS);

  disableAccount(ACCOUNTS[1]);

  assert.deepEqual(ACCOUNTS.map((a) => a.teamId), ["team1"]);
  // Only one account left, so routing collapses to the single-account fast path.
  assert.equal(getRoute("space:unknown")?.teamId, "team1");
});

test("cuFetch falls back to the next account and caches only the winner", async () => {
  const { cuFetch, __setAccountsForTest } = await importAccounts();
  __setAccountsForTest(TWO_ACCOUNTS);

  const mockAgent = new MockAgent();
  mockAgent.disableNetConnect();
  setGlobalDispatcher(mockAgent);
  const client = mockAgent.get("https://api.clickup.com");

  const calls: string[] = [];
  const path = "/api/v2/space/s1";
  interceptFor(client, calls, path, "key1", 401, { err: "Team not authorized" });
  interceptFor(client, calls, path, "key2", 200, { id: "s1" }, 2);

  const first = await cuFetch(`https://api.clickup.com${path}`, undefined, "space:s1");
  assert.equal(first.status, 200);
  assert.deepEqual(calls, ["key1", "key2"]);

  // The route is cached now, so the losing account must not be probed again.
  const second = await cuFetch(`https://api.clickup.com${path}`, undefined, "space:s1");
  assert.equal(second.status, 200);
  assert.deepEqual(calls, ["key1", "key2", "key2"]);

  await mockAgent.close();
});

test("cuFetch returns real errors immediately without trying other accounts", async () => {
  const { cuFetch, __setAccountsForTest } = await importAccounts();
  __setAccountsForTest(TWO_ACCOUNTS);

  const mockAgent = new MockAgent();
  mockAgent.disableNetConnect();
  setGlobalDispatcher(mockAgent);
  const client = mockAgent.get("https://api.clickup.com");

  const calls: string[] = [];
  const path = "/api/v2/space/s500";
  interceptFor(client, calls, path, "key1", 500, { err: "boom" });

  const response = await cuFetch(`https://api.clickup.com${path}`, undefined, "space:s500");
  assert.equal(response.status, 500);
  assert.deepEqual(calls, ["key1"]);

  await mockAgent.close();
});

test("cuFetch returns the first response when every account rejects and caches nothing", async () => {
  const { cuFetch, getRoute, __setAccountsForTest } = await importAccounts();
  __setAccountsForTest(TWO_ACCOUNTS);

  const mockAgent = new MockAgent();
  mockAgent.disableNetConnect();
  setGlobalDispatcher(mockAgent);
  const client = mockAgent.get("https://api.clickup.com");

  const calls: string[] = [];
  const path = "/api/v2/space/nope";
  interceptFor(client, calls, path, "key1", 401, { err: "first" }, 2);
  interceptFor(client, calls, path, "key2", 404, { err: "second" }, 2);

  const response = await cuFetch(`https://api.clickup.com${path}`, undefined, "space:nope");
  assert.equal(response.status, 401);
  assert.deepEqual(await response.json(), { err: "first" });
  assert.equal(getRoute("space:nope"), undefined);

  // A failure must not be cached: the next call probes both accounts again.
  const retry = await cuFetch(`https://api.clickup.com${path}`, undefined, "space:nope");
  assert.equal(retry.status, 401);
  assert.deepEqual(calls, ["key1", "key2", "key1", "key2"]);

  await mockAgent.close();
});

test("cuFetch evaluates the url function per attempted account", async () => {
  const { cuFetch, __setAccountsForTest } = await importAccounts();
  __setAccountsForTest(TWO_ACCOUNTS);

  const mockAgent = new MockAgent();
  mockAgent.disableNetConnect();
  setGlobalDispatcher(mockAgent);
  const client = mockAgent.get("https://api.clickup.com");

  const calls: string[] = [];
  interceptFor(client, calls, "/api/v3/workspaces/team1/docs/d1", "key1", 401, { err: "no" });
  interceptFor(client, calls, "/api/v3/workspaces/team2/docs/d1", "key2", 200, { id: "d1" });

  const response = await cuFetch(
    (account) => `https://api.clickup.com/api/v3/workspaces/${account.teamId}/docs/d1`,
    undefined,
    "doc:d1"
  );
  assert.equal(response.status, 200);
  assert.deepEqual(calls, ["key1", "key2"]);

  await mockAgent.close();
});

// Regression: the route map grew with every resource id ever seen, for the life of the
// process. It is now capped, dropping the oldest routes first.
test("registerRoute keeps at most the configured number of routes, oldest dropped first", async () => {
  const { registerRoute, getRoute, __setAccountsForTest, __setMaxRoutesForTest } = await importAccounts();
  __setAccountsForTest(TWO_ACCOUNTS);
  try {
    __setMaxRoutesForTest(3);
    registerRoute("task:a", TWO_ACCOUNTS[0]);
    registerRoute("task:b", TWO_ACCOUNTS[1]);
    registerRoute("task:c", TWO_ACCOUNTS[0]);
    // Re-registering refreshes "a", so "b" is now the oldest.
    registerRoute("task:a", TWO_ACCOUNTS[0]);
    registerRoute("task:d", TWO_ACCOUNTS[1]);

    assert.equal(__setMaxRoutesForTest(3), 3);
    assert.equal(getRoute("task:b"), undefined);
    assert.equal(getRoute("task:a")?.teamId, "team1");
    assert.equal(getRoute("task:c")?.teamId, "team1");
    assert.equal(getRoute("task:d")?.teamId, "team2");
  } finally {
    __setMaxRoutesForTest();
    __setAccountsForTest(TWO_ACCOUNTS);
  }
});
