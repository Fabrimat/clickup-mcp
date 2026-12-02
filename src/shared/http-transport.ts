import { randomUUID, timingSafeEqual } from "node:crypto";
import { createServer as createHttpServer, IncomingMessage, Server, ServerResponse } from "node:http";
import type { Socket } from "node:net";
import type { Transport } from "@modelcontextprotocol/sdk/shared/transport.js";
import { StreamableHTTPServerTransport } from "@modelcontextprotocol/sdk/server/streamableHttp.js";
import { isInitializeRequest } from "@modelcontextprotocol/sdk/types.js";
import { CONFIG } from "./config";

const MCP_PATH = "/mcp";

function sendJsonRpcError(
  res: ServerResponse,
  status: number,
  message: string,
  headers: Record<string, string> = {},
  code = -32000
) {
  res.writeHead(status, { "Content-Type": "application/json", ...headers });
  res.end(JSON.stringify({ jsonrpc: "2.0", error: { code, message }, id: null }));
}

function readJsonBody(req: IncomingMessage): Promise<unknown> {
  return new Promise((resolve, reject) => {
    const chunks: Buffer[] = [];
    req.on("data", (chunk) => chunks.push(chunk));
    req.on("end", () => {
      const raw = Buffer.concat(chunks).toString("utf8");
      if (!raw) {
        resolve(undefined);
        return;
      }
      try {
        resolve(JSON.parse(raw));
      } catch (error) {
        reject(error);
      }
    });
    req.on("error", reject);
  });
}

/**
 * Constant-time bearer check against the device tokens this MCP is guarded by.
 * Lengths are compared first because timingSafeEqual throws on a length mismatch
 * instead of returning false - that branch itself leaks nothing beyond "wrong length",
 * which is not a secret.
 */
function isAuthorized(req: IncomingMessage): boolean {
  const header = req.headers.authorization;
  if (!header || !header.startsWith("Bearer ")) {
    return false;
  }
  const provided = Buffer.from(header.slice("Bearer ".length));
  // Any configured token authenticates - they differ only in which device holds them,
  // so revoking one machine is deleting its env var, not rotating everyone else's.
  return CONFIG.httpAuthTokens.some((candidate) => {
    const expected = Buffer.from(candidate);
    if (provided.length !== expected.length) {
      return false;
    }
    return timingSafeEqual(provided, expected);
  });
}

/** McpServer, or the lightweight per-session Server from session-server.ts. */
export interface SessionServer {
  connect(transport: Transport): Promise<void>;
  close(): Promise<void>;
}

interface Session {
  transport: StreamableHTTPServerTransport;
  server: SessionServer;
  lastActivity: number;
  /** POST/DELETE requests still being answered: such a session is never evicted. */
  inFlight: number;
  /** Open GET (SSE) streams: they keep the session from going idle, not from the cap. */
  openStreams: number;
}

export interface HttpTransportOptions {
  /** Close a session after this long without any request or open GET stream. */
  idleTimeoutMs?: number;
  /** Hard cap on live sessions; the least recently used idle one is closed first. */
  maxSessions?: number;
}

/**
 * Starts the Streamable HTTP transport: one server per session (created via
 * `createServer`), guarded by static bearer tokens - one per client device. This MCP
 * stays a single-user tool - network exposure is expected to be a private Tailscale IP,
 * not the public internet - so the tokens are not identities, only revocation units.
 *
 * Sessions are bounded (idle timeout + max count). The SDK only ends a session on an
 * explicit DELETE, and MetaMCP, crashed clients and restarted clients never send one:
 * before these bounds every abandoned session kept its own McpServer (~0.6 MiB) alive
 * forever, which grew the process to 1.4 GiB over 88 days.
 */
export function startHttpTransport(createServer: () => SessionServer, options: HttpTransportOptions = {}): Promise<Server> {
  if (CONFIG.httpAuthTokens.length === 0) {
    // Defensive only: CONFIG already refuses to build when transport=http without at
    // least one valid token, so this can't actually be reached.
    throw new Error("CLICKUP_MCP_AUTH_TOKEN is required for the http transport.");
  }

  const idleTimeoutMs = options.idleTimeoutMs ?? CONFIG.httpSessionIdleTimeoutSeconds * 1000;
  const maxSessions = options.maxSessions ?? CONFIG.httpMaxSessions;

  // Map order is kept as least-recently-used first (touch() re-inserts), so eviction
  // walks from the front.
  const sessions = new Map<string, Session>();

  const closeSession = (id: string, reason: string) => {
    const session = sessions.get(id);
    if (!session) {
      return;
    }
    sessions.delete(id);
    console.error(`Closing MCP session ${id} (${reason}); ${sessions.size} still open`);
    // McpServer.close() closes the transport too, which drops the SDK's own references.
    session.server.close().catch(() => {});
  };

  const touch = (id: string, session: Session) => {
    session.lastActivity = Date.now();
    sessions.delete(id);
    sessions.set(id, session);
  };

  /** Ties a request to its session until the response is fully sent or aborted. */
  const track = (session: Session, req: IncomingMessage, res: ServerResponse) => {
    const isStream = req.method === "GET";
    if (isStream) {
      session.openStreams++;
    } else {
      session.inFlight++;
    }
    res.once("close", () => {
      if (isStream) {
        session.openStreams--;
      } else {
        session.inFlight--;
      }
      session.lastActivity = Date.now();
    });
  };

  const enforceCap = () => {
    // Least recently used first, and sessions without an open stream before those with
    // one: a client holding its GET stream is demonstrably still connected, while a
    // stream-less idle session is most likely abandoned. A session with a request in
    // flight is never closed; if every session is busy the cap is briefly exceeded.
    for (const evictStreaming of [false, true]) {
      for (const [id, session] of sessions) {
        if (sessions.size <= maxSessions) {
          return;
        }
        if (session.inFlight === 0 && (evictStreaming || session.openStreams === 0)) {
          closeSession(id, `over the ${maxSessions} session limit`);
        }
      }
    }
  };

  // Only sessions without an open GET stream can go idle, so a client that vanished
  // without closing its socket (crash, sleep, network change) would pin its session
  // forever. TCP keepalive makes the kernel notice the dead peer and close the socket,
  // which ends the stream and lets the idle timeout run.
  const enableKeepAlive = (socket: Socket) => socket.setKeepAlive(true, 60_000);

  const sweepIdle = () => {
    const now = Date.now();
    for (const [id, session] of sessions) {
      if (session.inFlight === 0 && session.openStreams === 0 && now - session.lastActivity >= idleTimeoutMs) {
        closeSession(id, "idle timeout");
      }
    }
  };
  const sweepTimer = setInterval(sweepIdle, Math.max(1000, Math.min(60_000, Math.floor(idleTimeoutMs / 2))));
  // Must not keep the process alive on its own (tests, graceful shutdown).
  sweepTimer.unref();

  const httpServer = createHttpServer(async (req, res) => {
    // Unauthenticated by design: container/orchestrator health probes and reverse-proxy
    // routing checks have no bearer token to send. Response leaks nothing beyond liveness.
    if (req.url === "/health" && req.method === "GET") {
      res.writeHead(200, { "Content-Type": "application/json" });
      res.end(JSON.stringify({ status: "ok" }));
      return;
    }

    if (req.url !== MCP_PATH) {
      res.writeHead(404, { "Content-Type": "application/json" });
      res.end(JSON.stringify({ error: "Not found" }));
      return;
    }

    // Auth guards every request, before the session map is even consulted - a failed
    // credential must never create or touch session state.
    if (!isAuthorized(req)) {
      sendJsonRpcError(res, 401, "Unauthorized", { "WWW-Authenticate": "Bearer" });
      return;
    }

    try {
      const sessionId = req.headers["mcp-session-id"] as string | undefined;

      if (sessionId) {
        const session = sessions.get(sessionId);
        if (!session) {
          // 404 with the SDK's own "Session not found" (-32001), per the MCP spec, for an
          // unknown, expired or evicted session. Clients only re-initialize on this:
          // MetaMCP in particular treats a 404 as a lost session only when the error text
          // contains "Session not found", and otherwise surfaces a hard tool error. A
          // container restart wipes the session map too, so this must stay transparent.
          sendJsonRpcError(res, 404, "Session not found", {}, -32001);
          return;
        }
        touch(sessionId, session);
        track(session, req, res);
        const body = req.method === "POST" ? await readJsonBody(req) : undefined;
        await session.transport.handleRequest(req, res, body);
        return;
      }

      // No session id: only a fresh `initialize` request may start one.
      if (req.method !== "POST") {
        sendJsonRpcError(res, 400, "Bad Request: missing mcp-session-id header");
        return;
      }

      const body = await readJsonBody(req);
      if (!isInitializeRequest(body)) {
        sendJsonRpcError(res, 400, "Bad Request: no valid session id provided");
        return;
      }

      const mcpServer = createServer();
      const transport: StreamableHTTPServerTransport = new StreamableHTTPServerTransport({
        sessionIdGenerator: () => randomUUID(),
        // This server never sends unsolicited notifications, and (in SDK 1.15.1) a
        // POST-initiated SSE stream carries exactly one event before it ends anyway - so
        // the stream buys nothing here, while plain JSON responses are far friendlier to
        // reverse proxies (e.g. CapRover's Nginx) in front of this container. Streamable
        // HTTP clients already advertise both Accept types and must handle either.
        enableJsonResponse: true,
        onsessioninitialized: (id) => {
          const session: Session = { transport, server: mcpServer, lastActivity: Date.now(), inFlight: 0, openStreams: 0 };
          sessions.set(id, session);
          track(session, req, res);
          enforceCap();
        },
      });
      transport.onclose = () => {
        // Client DELETE, or our own close: either way the session must leave the map,
        // otherwise its McpServer stays reachable forever.
        if (transport.sessionId && sessions.get(transport.sessionId)?.transport === transport) {
          sessions.delete(transport.sessionId);
        }
      };

      await mcpServer.connect(transport);
      await transport.handleRequest(req, res, body);
      if (!transport.sessionId) {
        // Initialize was rejected (bad protocol version, malformed params, ...): no
        // session was created, so nothing else will ever close this server.
        mcpServer.close().catch(() => {});
      }
    } catch (error) {
      console.error("Error handling MCP HTTP request:", error instanceof Error ? error.message : error);
      if (!res.headersSent) {
        sendJsonRpcError(res, 500, "Internal server error");
      }
    }
  });

  const closeAllSessions = (reason: string) => {
    clearInterval(sweepTimer);
    for (const id of [...sessions.keys()]) {
      closeSession(id, reason);
    }
  };
  httpServer.on("connection", enableKeepAlive);
  httpServer.once("close", () => closeAllSessions("server closed"));

  const shutdown = () => {
    console.error("Shutting down ClickUp MCP HTTP transport...");
    httpServer.close();
    // close() only stops accepting new connections; idle keep-alive sockets stay open and
    // would otherwise hold SIGTERM until Docker's 10s SIGKILL on every redeploy/`down`.
    httpServer.closeIdleConnections();
    closeAllSessions("shutdown");
  };
  process.once("SIGINT", shutdown);
  process.once("SIGTERM", shutdown);

  return new Promise((resolve, reject) => {
    httpServer.once("error", reject);
    httpServer.listen(CONFIG.httpPort, CONFIG.httpBind, () => {
      httpServer.on("error", (error) => console.error("ClickUp MCP HTTP server error:", error));
      console.error(
        `ClickUp MCP listening on http://${CONFIG.httpBind}:${CONFIG.httpPort}${MCP_PATH} (transport: http, ` +
        `session idle timeout ${Math.round(idleTimeoutMs / 1000)}s, max ${maxSessions} sessions)`
      );
      resolve(httpServer);
    });
  });
}
