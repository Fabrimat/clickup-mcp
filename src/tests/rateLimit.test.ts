import { test } from "node:test";
import assert from "node:assert/strict";
import { MockAgent, setGlobalDispatcher } from "undici";

// accounts.ts validates the environment on import, so account 1 has to exist before
// the first dynamic import in this file.
process.env.CLICKUP_API_KEY = "key1";
process.env.CLICKUP_TEAM_ID = "team1";

const importAccounts = () => import("../shared/accounts");

const TWO_ACCOUNTS = [
  { apiKey: "key1", teamId: "team1", name: "One" },
  { apiKey: "key2", teamId: "team2", name: "Two" },
];

test("authedFetch retries once on 429 and succeeds on the following 200", async (t) => {
  const { authedFetch, __setAccountsForTest, __setMaxRetryWaitMsForTest } = await importAccounts();
  __setAccountsForTest([{ apiKey: "key1", teamId: "team1", name: "One" }]);
  __setMaxRetryWaitMsForTest(1000);

  const mockAgent = new MockAgent();
  mockAgent.disableNetConnect();
  setGlobalDispatcher(mockAgent);
  const client = mockAgent.get("https://api.clickup.com");

  let hits = 0;
  client
    .intercept({ path: "/api/v2/space/s1", method: "GET" })
    .reply(() => {
      hits++;
      // Retry-After: 0 keeps this test fast without needing fake timers.
      return { statusCode: 429, data: { err: "rate limited" }, responseOptions: { headers: { "retry-after": "0" } } };
    })
    .times(1);
  client
    .intercept({ path: "/api/v2/space/s1", method: "GET" })
    .reply(() => {
      hits++;
      return { statusCode: 200, data: { id: "s1" } };
    })
    .times(1);

  const account = { apiKey: "key1", teamId: "team1", name: "One" };
  const response = await authedFetch(account, "https://api.clickup.com/api/v2/space/s1");

  assert.equal(response.status, 200);
  assert.equal(hits, 2);

  await mockAgent.close();
});

test("authedFetch honours Retry-After over exponential backoff", async (t) => {
  const { authedFetch, __setAccountsForTest, __setMaxRetryWaitMsForTest } = await importAccounts();
  __setAccountsForTest([{ apiKey: "key1", teamId: "team1", name: "One" }]);
  __setMaxRetryWaitMsForTest(5000);

  const mockAgent = new MockAgent();
  mockAgent.disableNetConnect();
  setGlobalDispatcher(mockAgent);
  const client = mockAgent.get("https://api.clickup.com");

  client
    .intercept({ path: "/api/v2/space/s2", method: "GET" })
    .reply(() => ({
      statusCode: 429,
      data: { err: "rate limited" },
      responseOptions: { headers: { "retry-after": "0" } },
    }))
    .times(1);
  client
    .intercept({ path: "/api/v2/space/s2", method: "GET" })
    .reply(200, { id: "s2" })
    .times(1);

  const errors: string[] = [];
  const originalError = console.error;
  console.error = (...args: any[]) => {
    errors.push(args.join(" "));
  };

  const account = { apiKey: "key1", teamId: "team1", name: "One" };
  const start = Date.now();
  const response = await authedFetch(account, "https://api.clickup.com/api/v2/space/s2");
  const elapsed = Date.now() - start;

  console.error = originalError;

  assert.equal(response.status, 200);
  // Retry-After: 0 must be honoured (0ms wait), not the ~500ms exponential fallback.
  assert.ok(elapsed < 300, `expected a near-instant retry, took ${elapsed}ms`);
  assert.ok(
    errors.some((line) => line.includes("retrying in 0ms")),
    `expected a retry log mentioning 0ms, got: ${JSON.stringify(errors)}`
  );

  await mockAgent.close();
});

test("authedFetch caps total retry wait instead of honouring a huge Retry-After", async (t) => {
  const { authedFetch, __setAccountsForTest, __setMaxRetryWaitMsForTest } = await importAccounts();
  __setAccountsForTest([{ apiKey: "key1", teamId: "team1", name: "One" }]);
  // Shrink the budget so the test proves the cap without really waiting ~15s.
  __setMaxRetryWaitMsForTest(50);

  const mockAgent = new MockAgent();
  mockAgent.disableNetConnect();
  setGlobalDispatcher(mockAgent);
  const client = mockAgent.get("https://api.clickup.com");

  let hits = 0;
  client
    .intercept({ path: "/api/v2/space/s3", method: "GET" })
    .reply(() => {
      hits++;
      // A huge Retry-After (1 hour) - must be clamped to the (shrunk) budget, not honoured.
      return {
        statusCode: 429,
        data: { err: "rate limited" },
        responseOptions: { headers: { "retry-after": "3600" } },
      };
    })
    .persist();

  const account = { apiKey: "key1", teamId: "team1", name: "One" };
  const start = Date.now();
  const response = await authedFetch(account, "https://api.clickup.com/api/v2/space/s3");
  const elapsed = Date.now() - start;

  assert.equal(response.status, 429);
  // The real wait must have been clamped to the shrunk budget, not the 1-hour Retry-After.
  assert.ok(elapsed < 1000, `expected the wait to be capped, took ${elapsed}ms`);
  assert.ok(hits >= 1 && hits <= 2, `expected at most a couple of attempts under a tiny budget, got ${hits}`);

  await mockAgent.close();
});

test("a 429 does not advance cuFetch's multi-account probe loop", async (t) => {
  const { cuFetch, __setAccountsForTest, __setMaxRetryWaitMsForTest } = await importAccounts();
  __setAccountsForTest(TWO_ACCOUNTS);
  __setMaxRetryWaitMsForTest(50);

  const mockAgent = new MockAgent();
  mockAgent.disableNetConnect();
  setGlobalDispatcher(mockAgent);
  const client = mockAgent.get("https://api.clickup.com");

  const calls: string[] = [];
  const path = "/api/v2/space/s429";
  client
    .intercept({ path, method: "GET", headers: { Authorization: "key1" } })
    .reply(() => {
      calls.push("key1");
      return {
        statusCode: 429,
        data: { err: "rate limited" },
        responseOptions: { headers: { "retry-after": "0" } },
      };
    })
    .persist();
  client
    .intercept({ path, method: "GET", headers: { Authorization: "key2" } })
    .reply(() => {
      calls.push("key2");
      return { statusCode: 200, data: { id: "s429" } };
    })
    .persist();

  const response = await cuFetch(`https://api.clickup.com${path}`, undefined, "space:s429");

  // 429 is retried against the same (first) account only, exhausts its budget, and is
  // then returned as-is - cuFetch must never fall through to key2 because of it.
  assert.equal(response.status, 429);
  assert.ok(
    calls.every((key) => key === "key1"),
    `expected only key1 to be probed, got: ${JSON.stringify(calls)}`
  );

  await mockAgent.close();
});
