import { test } from "node:test";
import assert from "node:assert/strict";
import type { AddressInfo } from "node:net";
import { z } from "zod";

process.env.CLICKUP_MCP_TRANSPORT = "http";
process.env.CLICKUP_MCP_AUTH_TOKEN = "a-very-secret-test-token-1234";
process.env.CLICKUP_MCP_PORT = "0";
process.env.CLICKUP_MCP_BIND = "127.0.0.1";
process.env.CLICKUP_API_KEY = "test-key";
process.env.CLICKUP_TEAM_ID = "team1";

const headers = {
  "Content-Type": "application/json",
  Accept: "application/json, text/event-stream",
  Authorization: `Bearer ${process.env.CLICKUP_MCP_AUTH_TOKEN}`,
};

async function buildTemplate() {
  const { McpServer } = await import("@modelcontextprotocol/sdk/server/mcp.js");
  const template = new McpServer({ name: "shared-template", version: "9.9.9" }, { instructions: "shared instructions" });
  template.registerTool(
    "echo",
    { description: "Echo text back", inputSchema: { text: z.string() } },
    async ({ text }, extra) => ({ content: [{ type: "text", text: `${text} from ${extra.sessionId}` }] })
  );
  template.registerPrompt("hello", { description: "Say hello" }, () => ({
    messages: [{ role: "user", content: { type: "text", text: "hello" } }],
  }));
  return template;
}

async function post(url: string, body: unknown, sessionId?: string) {
  const response = await fetch(url, {
    method: "POST",
    headers: { ...headers, ...(sessionId ? { "mcp-session-id": sessionId, "mcp-protocol-version": "2025-03-26" } : {}) },
    body: JSON.stringify(body),
  });
  const text = await response.text();
  return { response, json: text ? JSON.parse(text) : undefined };
}

test("session servers share the template's tools, prompts and instructions", async () => {
  const { createSessionServerFactory } = await import("../shared/session-server");
  const { startHttpTransport } = await import("../shared/http-transport");
  const httpServer = await startHttpTransport(createSessionServerFactory(await buildTemplate()));
  const url = `http://127.0.0.1:${(httpServer.address() as AddressInfo).port}/mcp`;
  try {
    const sessions: string[] = [];
    for (let i = 0; i < 2; i++) {
      const init = await post(url, {
        jsonrpc: "2.0",
        id: 1,
        method: "initialize",
        params: { protocolVersion: "2025-03-26", capabilities: {}, clientInfo: { name: `client-${i}`, version: "1" } },
      });
      assert.equal(init.response.status, 200);
      assert.equal(init.json.result.serverInfo.name, "shared-template");
      assert.equal(init.json.result.serverInfo.version, "9.9.9");
      assert.equal(init.json.result.instructions, "shared instructions");
      assert.ok(init.json.result.capabilities.tools, "tools capability advertised");
      assert.ok(init.json.result.capabilities.prompts, "prompts capability advertised");
      sessions.push(init.response.headers.get("mcp-session-id")!);
    }

    for (const sessionId of sessions) {
      const list = await post(url, { jsonrpc: "2.0", id: 2, method: "tools/list" }, sessionId);
      assert.deepEqual(list.json.result.tools.map((t: any) => t.name), ["echo"]);
      assert.equal(list.json.result.tools[0].inputSchema.properties.text.type, "string");

      // extra.sessionId comes from the receiving session, not from the shared template.
      const call = await post(url, { jsonrpc: "2.0", id: 3, method: "tools/call", params: { name: "echo", arguments: { text: "hi" } } }, sessionId);
      assert.equal(call.json.result.content[0].text, `hi from ${sessionId}`);

      const invalid = await post(url, { jsonrpc: "2.0", id: 4, method: "tools/call", params: { name: "echo", arguments: { text: 5 } } }, sessionId);
      assert.ok(invalid.json.error, "argument validation still runs");

      const prompts = await post(url, { jsonrpc: "2.0", id: 5, method: "prompts/list" }, sessionId);
      assert.deepEqual(prompts.json.result.prompts.map((p: any) => p.name), ["hello"]);

      const pong = await post(url, { jsonrpc: "2.0", id: 6, method: "ping" }, sessionId);
      assert.deepEqual(pong.json.result, {});
    }
  } finally {
    httpServer.close();
  }
});
