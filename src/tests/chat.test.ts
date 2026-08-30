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

test("getChatChannels fuzzy-filters channel names client-side", async (t) => {
  t.mock.timers.enable();
  process.env.CLICKUP_API_KEY = "test-key";
  process.env.CLICKUP_TEAM_ID = "team1";

  const { registerChatToolsRead } = await import("../tools/chat-tools");

  const mockAgent = new MockAgent();
  mockAgent.disableNetConnect();
  setGlobalDispatcher(mockAgent);
  const client = mockAgent.get("https://api.clickup.com");

  client
    .intercept({ path: /\/api\/v3\/workspaces\/team1\/chat\/channels.*/, method: "GET" })
    .reply(200, {
      data: [
        { id: "c1", name: "General", type: "CHANNEL", visibility: "PUBLIC", topic: "team chat" },
        { id: "c2", name: "Random Talk", type: "CHANNEL", visibility: "PUBLIC" },
      ],
    });

  const { tools, serverStub } = makeServerStub();
  registerChatToolsRead(serverStub);

  const result = await tools.getChatChannels({ terms: ["general"] });
  const text = result.content.map((b: any) => b.text || "").join("\n");

  assert.ok(text.includes("General (channel_id: c1)"), `expected General channel in: ${text}`);
  assert.ok(!text.includes("Random Talk"), `did not expect Random Talk in: ${text}`);

  await mockAgent.close();
  t.mock.timers.reset();
});

test("getChatChannels with no terms returns most recently active channels first", async (t) => {
  t.mock.timers.enable();
  process.env.CLICKUP_API_KEY = "test-key";
  process.env.CLICKUP_TEAM_ID = "team1";

  const { registerChatToolsRead } = await import("../tools/chat-tools");

  const mockAgent = new MockAgent();
  mockAgent.disableNetConnect();
  setGlobalDispatcher(mockAgent);
  const client = mockAgent.get("https://api.clickup.com");

  client
    .intercept({ path: /\/api\/v3\/workspaces\/team1\/chat\/channels.*/, method: "GET" })
    .reply(200, {
      data: [
        { id: "c1", name: "Older", type: "CHANNEL", visibility: "PUBLIC", latest_comment_at: 1000 },
        { id: "c2", name: "Newer", type: "CHANNEL", visibility: "PUBLIC", latest_comment_at: 2000 },
      ],
    });

  const { tools, serverStub } = makeServerStub();
  registerChatToolsRead(serverStub);

  const result = await tools.getChatChannels({});
  const text = result.content.map((b: any) => b.text || "").join("\n");

  assert.ok(text.indexOf("Newer (channel_id: c2)") < text.indexOf("Older (channel_id: c1)"), `expected Newer before Older in: ${text}`);

  await mockAgent.close();
  t.mock.timers.reset();
});

test("getChatMessages with message_id fetches replies instead of channel messages", async (t) => {
  t.mock.timers.enable();
  process.env.CLICKUP_API_KEY = "test-key";
  process.env.CLICKUP_TEAM_ID = "team1";

  const { registerChatToolsRead } = await import("../tools/chat-tools");

  const mockAgent = new MockAgent();
  mockAgent.disableNetConnect();
  setGlobalDispatcher(mockAgent);
  const client = mockAgent.get("https://api.clickup.com");

  client
    .intercept({
      path: /\/api\/v3\/workspaces\/team1\/chat\/messages\/m1\/replies.*/,
      method: "GET",
    })
    .reply(200, {
      data: [
        { id: "r1", user_id: "u1", date: 1700000000000, content: "reply content", replies_count: 0 },
      ],
    });

  const { tools, serverStub } = makeServerStub();
  registerChatToolsRead(serverStub);

  const result = await tools.getChatMessages({ channel_id: "c1", message_id: "m1" });
  const text = result.content.map((b: any) => b.text || "").join("\n");

  assert.ok(text.includes("Replies to message m1 in channel c1"), `expected replies header in: ${text}`);
  assert.ok(text.includes("reply content"), `expected reply content in: ${text}`);
  assert.ok(text.includes(new Date(1700000000000).toISOString()), `expected ISO timestamp, not raw epoch, in: ${text}`);
  assert.ok(!text.includes("1700000000000"), `did not expect raw epoch in: ${text}`);

  await mockAgent.close();
  t.mock.timers.reset();
});

test("getChatMessages returns a human-readable explanation when Chat is unavailable", async (t) => {
  t.mock.timers.enable();
  process.env.CLICKUP_API_KEY = "test-key";
  process.env.CLICKUP_TEAM_ID = "team1";

  const { registerChatToolsRead } = await import("../tools/chat-tools");

  const mockAgent = new MockAgent();
  mockAgent.disableNetConnect();
  setGlobalDispatcher(mockAgent);
  const client = mockAgent.get("https://api.clickup.com");

  client
    .intercept({
      path: /\/api\/v3\/workspaces\/team1\/chat\/channels\/c1\/messages.*/,
      method: "GET",
    })
    .reply(403, { err: "Forbidden", ECODE: "OAUTH_027" });

  const { tools, serverStub } = makeServerStub();
  registerChatToolsRead(serverStub);

  const result = await tools.getChatMessages({ channel_id: "c1" });
  const text = result.content.map((b: any) => b.text || "").join("\n");

  assert.ok(text.toLowerCase().includes("chat"), `expected a human explanation mentioning chat in: ${text}`);
  assert.ok(text.toLowerCase().includes("unavailable"), `expected "unavailable" wording in: ${text}`);
  assert.ok(!/^\s*403/.test(text), `did not expect a raw status dump in: ${text}`);

  await mockAgent.close();
  t.mock.timers.reset();
});

test("getChatMessages surfaces a clear error naming the message id when a replies fetch fails (non chat-unavailable status)", async (t) => {
  t.mock.timers.enable();
  process.env.CLICKUP_API_KEY = "test-key";
  process.env.CLICKUP_TEAM_ID = "team1";

  const { registerChatToolsRead } = await import("../tools/chat-tools");

  const mockAgent = new MockAgent();
  mockAgent.disableNetConnect();
  setGlobalDispatcher(mockAgent);
  const client = mockAgent.get("https://api.clickup.com");

  client
    .intercept({
      path: /\/api\/v3\/workspaces\/team1\/chat\/messages\/m1\/replies.*/,
      method: "GET",
    })
    .reply(500, { err: "Internal Server Error" });

  const { tools, serverStub } = makeServerStub();
  registerChatToolsRead(serverStub);

  const result = await tools.getChatMessages({ channel_id: "c1", message_id: "m1" });
  const text = result.content.map((b: any) => b.text || "").join("\n");

  assert.ok(text.includes("m1"), `expected the message id in the error text: ${text}`);
  assert.ok(text.toLowerCase().includes("repl"), `expected the error to mention replies: ${text}`);
  assert.ok(!text.toLowerCase().includes("unavailable"), `500 is a real error, not the chat-unavailable path: ${text}`);

  await mockAgent.close();
  t.mock.timers.reset();
});

test("sendChatMessage posts a threaded reply when reply_to_message_id is given", async (t) => {
  t.mock.timers.enable();
  process.env.CLICKUP_API_KEY = "test-key";
  process.env.CLICKUP_TEAM_ID = "team1";

  const { registerChatToolsWrite } = await import("../tools/chat-tools");

  const mockAgent = new MockAgent();
  mockAgent.disableNetConnect();
  setGlobalDispatcher(mockAgent);
  const client = mockAgent.get("https://api.clickup.com");

  let capturedBody: any;
  client
    .intercept({
      path: "/api/v3/workspaces/team1/chat/messages/m1/replies",
      method: "POST",
    })
    .reply(201, (opts) => {
      capturedBody = JSON.parse(opts.body as string);
      return { id: "r2", content: capturedBody.content };
    });

  const { tools, serverStub } = makeServerStub();
  registerChatToolsWrite(serverStub);

  const result = await tools.sendChatMessage({ channel_id: "c1", content: "hello there", reply_to_message_id: "m1" });
  const text = result.content.map((b: any) => b.text || "").join("\n");

  assert.equal(capturedBody.type, "message");
  assert.equal(capturedBody.content, "hello there");
  assert.equal(capturedBody.content_format, "text/md");
  assert.ok(text.includes("message_id: r2"), `expected new message id in: ${text}`);
  assert.ok(text.includes("channel c1"), `expected channel id in: ${text}`);

  await mockAgent.close();
  t.mock.timers.reset();
});

test("sendChatMessage never reports success when the reply post fails", async (t) => {
  t.mock.timers.enable();
  process.env.CLICKUP_API_KEY = "test-key";
  process.env.CLICKUP_TEAM_ID = "team1";

  const { registerChatToolsWrite } = await import("../tools/chat-tools");

  const mockAgent = new MockAgent();
  mockAgent.disableNetConnect();
  setGlobalDispatcher(mockAgent);
  const client = mockAgent.get("https://api.clickup.com");

  client
    .intercept({
      path: "/api/v3/workspaces/team1/chat/messages/m1/replies",
      method: "POST",
    })
    .reply(500, { err: "Internal Server Error" });

  const { tools, serverStub } = makeServerStub();
  registerChatToolsWrite(serverStub);

  const result = await tools.sendChatMessage({ channel_id: "c1", content: "hello there", reply_to_message_id: "m1" });
  const text = result.content.map((b: any) => b.text || "").join("\n");

  assert.ok(!text.includes("✅"), `must not report success on a failed post: ${text}`);
  assert.ok(!text.includes("message_id:"), `must not fabricate a message_id on a failed post: ${text}`);
  assert.ok(text.includes("m1"), `expected the reply target message id named in the error: ${text}`);
  assert.ok(text.toLowerCase().includes("error"), `expected an explicit error in: ${text}`);

  await mockAgent.close();
  t.mock.timers.reset();
});
