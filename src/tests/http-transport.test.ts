import { test } from "node:test";
import assert from "node:assert/strict";
import type { AddressInfo } from "node:net";

// config.ts reads these at import time and refuses to build if transport=http lacks a
// valid token, so they must be set before the first dynamic import below.
process.env.CLICKUP_MCP_TRANSPORT = "http";
process.env.CLICKUP_MCP_AUTH_TOKEN = "a-very-secret-test-token-1234";
process.env.CLICKUP_MCP_AUTH_TOKEN_2 = "a-second-device-token-5678";
process.env.CLICKUP_MCP_PORT = "0"; // ephemeral port
process.env.CLICKUP_MCP_BIND = "127.0.0.1";
process.env.CLICKUP_API_KEY = "test-key";
process.env.CLICKUP_TEAM_ID = "team1";

const TOKEN = process.env.CLICKUP_MCP_AUTH_TOKEN;
const SECOND_DEVICE_TOKEN = process.env.CLICKUP_MCP_AUTH_TOKEN_2;

async function startTestServer() {
  const { startHttpTransport } = await import("../shared/http-transport");
  const { McpServer } = await import("@modelcontextprotocol/sdk/server/mcp.js");

  const httpServer = await startHttpTransport(
    () => new McpServer({ name: "test-server", version: "0.0.0" })
  );
  const { port } = httpServer.address() as AddressInfo;
  return { httpServer, url: `http://127.0.0.1:${port}/mcp` };
}

const initializeBody = {
  jsonrpc: "2.0",
  id: 1,
  method: "initialize",
  params: {
    protocolVersion: "2025-03-26",
    capabilities: {},
    clientInfo: { name: "test-client", version: "1.0.0" },
  },
};

test("http transport rejects a request without a bearer token", async () => {
  const { httpServer, url } = await startTestServer();
  try {
    const response = await fetch(url, {
      method: "POST",
      headers: {
        "Content-Type": "application/json",
        Accept: "application/json, text/event-stream",
      },
      body: JSON.stringify(initializeBody),
    });
    assert.equal(response.status, 401);
    assert.equal(response.headers.get("www-authenticate"), "Bearer");
    assert.equal(response.headers.get("mcp-session-id"), null);
  } finally {
    httpServer.close();
  }
});

test("http transport rejects a request with the wrong bearer token", async () => {
  const { httpServer, url } = await startTestServer();
  try {
    const response = await fetch(url, {
      method: "POST",
      headers: {
        "Content-Type": "application/json",
        Accept: "application/json, text/event-stream",
        Authorization: "Bearer wrong-token-wrong-token",
      },
      body: JSON.stringify(initializeBody),
    });
    assert.equal(response.status, 401);
    assert.equal(response.headers.get("mcp-session-id"), null);
  } finally {
    httpServer.close();
  }
});

test("http transport accepts the correct token and starts a session on initialize", async () => {
  const { httpServer, url } = await startTestServer();
  try {
    const response = await fetch(url, {
      method: "POST",
      headers: {
        "Content-Type": "application/json",
        Accept: "application/json, text/event-stream",
        Authorization: `Bearer ${TOKEN}`,
      },
      body: JSON.stringify(initializeBody),
    });
    assert.equal(response.status, 200);
    const sessionId = response.headers.get("mcp-session-id");
    assert.ok(sessionId, "expected a mcp-session-id response header");
    // Body must be drained, or Node keeps the ephemeral SSE connection alive and the
    // test process never exits cleanly.
    await response.body?.cancel();
  } finally {
    httpServer.close();
  }
});

test("http transport accepts any configured device token, not just the first", async () => {
  const { httpServer, url } = await startTestServer();
  try {
    const response = await fetch(url, {
      method: "POST",
      headers: {
        "Content-Type": "application/json",
        Accept: "application/json, text/event-stream",
        Authorization: `Bearer ${SECOND_DEVICE_TOKEN}`,
      },
      body: JSON.stringify(initializeBody),
    });
    assert.equal(response.status, 200);
    assert.ok(response.headers.get("mcp-session-id"), "expected a mcp-session-id response header");
    await response.body?.cancel();
  } finally {
    httpServer.close();
  }
});

test("http transport rejects an unknown session id without creating one", async () => {
  const { httpServer, url } = await startTestServer();
  try {
    const response = await fetch(url, {
      method: "POST",
      headers: {
        "Content-Type": "application/json",
        Accept: "application/json, text/event-stream",
        Authorization: `Bearer ${TOKEN}`,
        "mcp-session-id": "00000000-0000-0000-0000-000000000000",
      },
      body: JSON.stringify({ jsonrpc: "2.0", id: 2, method: "tools/list", params: {} }),
    });
    // 404, not 400: per the MCP spec, clients auto-reinitialize on 404 for an
    // unknown/terminated session (see http-transport.ts).
    assert.equal(response.status, 404);
  } finally {
    httpServer.close();
  }
});

test("http transport serves /health without an Authorization header", async () => {
  const { httpServer, url } = await startTestServer();
  try {
    const response = await fetch(url.replace("/mcp", "/health"));
    assert.equal(response.status, 200);
    assert.deepEqual(await response.json(), { status: "ok" });
  } finally {
    httpServer.close();
  }
});

test("http transport 404s on any path other than /mcp", async () => {
  const { httpServer, url } = await startTestServer();
  try {
    const response = await fetch(url.replace("/mcp", "/nope"), {
      headers: { Authorization: `Bearer ${TOKEN}` },
    });
    assert.equal(response.status, 404);
  } finally {
    httpServer.close();
  }
});
