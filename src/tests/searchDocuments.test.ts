import { test } from "node:test";
import assert from "node:assert/strict";
import { MockAgent, setGlobalDispatcher } from "undici";

test("searchDocuments fuzzy-matches names, falls back to recency, and caches the listing", async (t) => {
  t.mock.timers.enable();
  process.env.CLICKUP_API_KEY = "test-key";
  process.env.CLICKUP_TEAM_ID = "team1";

  const { registerDocumentToolsRead } = await import("../tools/doc-tools");

  const mockAgent = new MockAgent();
  mockAgent.disableNetConnect();
  setGlobalDispatcher(mockAgent);
  const client = mockAgent.get("https://api.clickup.com");

  // Only one reply registered (not .persist()) - if searchDocuments issued a second
  // HTTP request for the second call below, MockAgent would reject it as unmatched,
  // proving the promise cache is actually being reused.
  client
    .intercept({ path: "/api/v3/workspaces/team1/docs?limit=100", method: "GET" })
    .reply(200, {
      docs: [
        { id: "d1", name: "Design Doc", parent: { id: "s1", type: 4 }, date_updated: "100", date_created: "50" },
        { id: "d2", name: "Random Notes", parent: { id: "s2", type: 4 }, date_updated: "200", date_created: "60" },
      ],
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

  registerDocumentToolsRead(serverStub);

  // Fuzzy match: "design" should surface "Design Doc" but not "Random Notes".
  const matchResult = await tools.searchDocuments({ terms: ["design"] });
  const matchText = matchResult.content[0].text;
  assert.ok(matchText.includes("Design Doc (doc_id: d1)"));
  assert.ok(matchText.includes("readDocument"));
  assert.ok(!matchText.includes("Random Notes"));

  // No terms: falls back to most-recently-updated first (d2 before d1), reusing the
  // cached listing rather than firing a second request.
  const recentResult = await tools.searchDocuments({});
  const recentText = recentResult.content[0].text;
  const d1Index = recentText.indexOf("doc_id: d1");
  const d2Index = recentText.indexOf("doc_id: d2");
  assert.ok(d2Index >= 0 && d1Index >= 0 && d2Index < d1Index, "expected d2 (more recently updated) before d1");

  await mockAgent.close();
  t.mock.timers.reset();
});

test("searchDocuments retries after a failed fetch instead of caching the rejection for 60s", async (t) => {
  t.mock.timers.enable();

  // A distinct team_id from the previous test, so this exercises a fresh entry in the
  // module-level docListingCache rather than the one already populated above.
  const { __setAccountsForTest } = await import("../shared/accounts");
  __setAccountsForTest([{ apiKey: "retry-key", teamId: "team-retry", name: "Retry" }]);

  const { registerDocumentToolsRead } = await import("../tools/doc-tools");

  const mockAgent = new MockAgent();
  mockAgent.disableNetConnect();
  setGlobalDispatcher(mockAgent);
  const client = mockAgent.get("https://api.clickup.com");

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

  registerDocumentToolsRead(serverStub);

  // First call: no interceptor is registered yet, so MockAgent rejects the request as
  // unmatched - the doc listing promise rejects.
  const failResult = await tools.searchDocuments({ terms: ["design"] });
  assert.ok(failResult.content[0].text.includes("Error searching documents"));

  // Second call, immediately after (well within the 60s TTL): register a working reply
  // and try again. If the rejected promise were still cached, this would reuse it and
  // fail again instead of firing a fresh request.
  client
    .intercept({ path: "/api/v3/workspaces/team-retry/docs?limit=100", method: "GET" })
    .reply(200, {
      docs: [{ id: "d1", name: "Design Doc", parent: { id: "s1", type: 4 }, date_updated: "100" }],
    });

  const retryResult = await tools.searchDocuments({ terms: ["design"] });
  assert.ok(retryResult.content[0].text.includes("Design Doc (doc_id: d1)"));

  await mockAgent.close();
  t.mock.timers.reset();
});
