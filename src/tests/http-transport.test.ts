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

async function startTestServer(options: { idleTimeoutMs?: number; maxSessions?: number } = {}) {
  const { startHttpTransport } = await import("../shared/http-transport");
  const { McpServer } = await import("@modelcontextprotocol/sdk/server/mcp.js");

  const httpServer = await startHttpTransport(
    () => new McpServer({ name: "test-server", version: "0.0.0" }),
    options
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
    // MetaMCP only treats a 404 as a lost session (and re-initializes) when the error
    // text says "Session not found" - the SDK's own wording and code.
    const body = await response.json();
    assert.equal(body.error.message, "Session not found");
    assert.equal(body.error.code, -32001);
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

const authHeaders = {
  "Content-Type": "application/json",
  Accept: "application/json, text/event-stream",
  Authorization: `Bearer ${TOKEN}`,
};

async function openSession(url: string): Promise<string> {
  const response = await fetch(url, { method: "POST", headers: authHeaders, body: JSON.stringify(initializeBody) });
  assert.equal(response.status, 200);
  await response.body?.cancel();
  const sessionId = response.headers.get("mcp-session-id");
  assert.ok(sessionId);
  return sessionId;
}

async function ping(url: string, sessionId: string): Promise<number> {
  const response = await fetch(url, {
    method: "POST",
    headers: { ...authHeaders, "mcp-session-id": sessionId, "mcp-protocol-version": "2025-03-26" },
    body: JSON.stringify({ jsonrpc: "2.0", id: 9, method: "ping" }),
  });
  await response.body?.cancel();
  return response.status;
}

const sleep = (ms: number) => new Promise((resolve) => setTimeout(resolve, ms));

// Regression: abandoned sessions (no DELETE) used to live forever, each pinning a whole
// McpServer - the 1.4 GiB leak on mimir.
test("http transport closes a session after the idle timeout", async () => {
  const { httpServer, url } = await startTestServer({ idleTimeoutMs: 1000 });
  try {
    const idle = await openSession(url);
    const active = await openSession(url);
    assert.equal(await ping(url, idle), 200);
    // Keep one session busy past the timeout; leave the other one alone.
    for (let i = 0; i < 5; i++) {
      await sleep(400);
      assert.equal(await ping(url, active), 200);
    }
    assert.equal(await ping(url, idle), 404);
    assert.equal(await ping(url, active), 200);
  } finally {
    httpServer.close();
  }
});

test("http transport evicts the least recently used session over the cap", async () => {
  const { httpServer, url } = await startTestServer({ maxSessions: 2 });
  try {
    const first = await openSession(url);
    const second = await openSession(url);
    // Touch the first one so the second becomes least recently used.
    assert.equal(await ping(url, first), 200);
    const third = await openSession(url);
    assert.equal(await ping(url, second), 404);
    assert.equal(await ping(url, first), 200);
    assert.equal(await ping(url, third), 200);
  } finally {
    httpServer.close();
  }
});

test("http transport forgets a session the client deletes", async () => {
  const { httpServer, url } = await startTestServer();
  try {
    const sessionId = await openSession(url);
    const response = await fetch(url, {
      method: "DELETE",
      headers: { ...authHeaders, "mcp-session-id": sessionId, "mcp-protocol-version": "2025-03-26" },
    });
    await response.body?.cancel();
    assert.equal(response.status, 200);
    assert.equal(await ping(url, sessionId), 404);
  } finally {
    httpServer.close();
  }
});

/** Opens the standalone GET (SSE) stream SDK clients keep for a whole session. */
async function openStream(url: string, sessionId: string): Promise<AbortController> {
  const controller = new AbortController();
  const response = await fetch(url, {
    method: "GET",
    headers: { Authorization: authHeaders.Authorization, Accept: "text/event-stream", "mcp-session-id": sessionId, "mcp-protocol-version": "2025-03-26" },
    signal: controller.signal,
  });
  assert.equal(response.status, 200);
  // Keep reading in the background so the stream stays open until aborted.
  response.body?.pipeTo(new WritableStream()).catch(() => {});
  return controller;
}

test("http transport never times out a session that holds its GET stream", async () => {
  const { httpServer, url } = await startTestServer({ idleTimeoutMs: 1000 });
  try {
    const streaming = await openSession(url);
    const stream = await openStream(url, streaming);
    await sleep(2500);
    // Quiet for longer than the timeout, but still connected: must survive.
    assert.equal(await ping(url, streaming), 200);

    // Once the client goes away the stream closes and the idle clock starts.
    stream.abort();
    await sleep(2500);
    assert.equal(await ping(url, streaming), 404);
  } finally {
    httpServer.close();
  }
});

test("http transport evicts stream-less sessions before streaming ones over the cap", async () => {
  const { httpServer, url } = await startTestServer({ maxSessions: 2 });
  const streams: AbortController[] = [];
  try {
    const streaming = await openSession(url);
    streams.push(await openStream(url, streaming));
    const quiet = await openSession(url);
    // "streaming" is now the least recently used, but it is connected.
    const third = await openSession(url);
    assert.equal(await ping(url, quiet), 404);
    assert.equal(await ping(url, streaming), 200);
    assert.equal(await ping(url, third), 200);
  } finally {
    streams.forEach((stream) => stream.abort());
    httpServer.close();
  }
});
