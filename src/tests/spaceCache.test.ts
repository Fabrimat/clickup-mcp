import { test } from "node:test";
import assert from "node:assert/strict";
import { MockAgent, setGlobalDispatcher } from "undici";

process.env.CLICKUP_API_KEY = "key1";
process.env.CLICKUP_TEAM_ID = "team1";

// Regression: getSpaceDetails cached its promise forever, failures included, so one
// transient error made a space permanently unreadable for the life of the process.
test("getSpaceDetails does not keep a failed fetch cached", async () => {
  const mockAgent = new MockAgent();
  mockAgent.disableNetConnect();
  setGlobalDispatcher(mockAgent);
  const client = mockAgent.get("https://api.clickup.com");
  let calls = 0;
  client
    .intercept({ path: "/api/v2/space/s-flaky", method: "GET" })
    .reply((): { statusCode: number; data: object } => {
      calls++;
      return calls === 1 ? { statusCode: 500, data: { err: "boom" } } : { statusCode: 200, data: { id: "s-flaky", name: "Flaky" } };
    })
    .times(2);

  const { getSpaceDetails } = await import("../shared/utils");
  await assert.rejects(getSpaceDetails("s-flaky"));
  const space = await getSpaceDetails("s-flaky");
  assert.equal(space.name, "Flaky");
  assert.equal(calls, 2);

  // A successful fetch is still served from cache within the TTL.
  assert.equal((await getSpaceDetails("s-flaky")).name, "Flaky");
  assert.equal(calls, 2);
});
