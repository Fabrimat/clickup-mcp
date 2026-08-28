import { randomUUID, timingSafeEqual } from "node:crypto";
import { createServer as createHttpServer, IncomingMessage, Server, ServerResponse } from "node:http";
import { McpServer } from "@modelcontextprotocol/sdk/server/mcp.js";
import { StreamableHTTPServerTransport } from "@modelcontextprotocol/sdk/server/streamableHttp.js";
import { isInitializeRequest } from "@modelcontextprotocol/sdk/types.js";
import { CONFIG } from "./config";

const MCP_PATH = "/mcp";

function sendJsonRpcError(res: ServerResponse, status: number, message: string, headers: Record<string, string> = {}) {
  res.writeHead(status, { "Content-Type": "application/json", ...headers });
  res.end(JSON.stringify({ jsonrpc: "2.0", error: { code: -32000, message }, id: null }));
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

/**
 * Starts the Streamable HTTP transport: one McpServer per session (created via
 * `createServer`), guarded by static bearer tokens - one per client device. This MCP
 * stays a single-user tool - network exposure is expected to be a private Tailscale IP,
 * not the public internet - so the tokens are not identities, only revocation units.
 */
export function startHttpTransport(createServer: () => McpServer): Promise<Server> {
  if (CONFIG.httpAuthTokens.length === 0) {
    // Defensive only: CONFIG already refuses to build when transport=http without at
    // least one valid token, so this can't actually be reached.
    throw new Error("CLICKUP_MCP_AUTH_TOKEN is required for the http transport.");
  }

  const transports = new Map<string, StreamableHTTPServerTransport>();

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
        const transport = transports.get(sessionId);
        if (!transport) {
          // 404, per the MCP spec, for an unknown/terminated session - clients (the TS SDK
          // client, mcp-remote) only auto-reinitialize on 404, not 400. A container restart
          // or redeploy wipes this in-memory session map, so this must stay transparent to
          // the client rather than surface as a hard error.
          sendJsonRpcError(res, 404, "Not Found: unknown or expired session id");
          return;
        }
        const body = req.method === "POST" ? await readJsonBody(req) : undefined;
        await transport.handleRequest(req, res, body);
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

      const transport = new StreamableHTTPServerTransport({
        sessionIdGenerator: () => randomUUID(),
        // This server never sends unsolicited notifications, and (in SDK 1.15.1) a
        // POST-initiated SSE stream carries exactly one event before it ends anyway - so
        // the stream buys nothing here, while plain JSON responses are far friendlier to
        // reverse proxies (e.g. CapRover's Nginx) in front of this container. Streamable
        // HTTP clients already advertise both Accept types and must handle either.
        enableJsonResponse: true,
        onsessioninitialized: (id) => {
          transports.set(id, transport);
        },
      });
      transport.onclose = () => {
        if (transport.sessionId) {
          transports.delete(transport.sessionId);
        }
      };

      const mcpServer = createServer();
      await mcpServer.connect(transport);
      await transport.handleRequest(req, res, body);
    } catch (error) {
      console.error("Error handling MCP HTTP request:", error instanceof Error ? error.message : error);
      if (!res.headersSent) {
        sendJsonRpcError(res, 500, "Internal server error");
      }
    }
  });

  const shutdown = () => {
    console.error("Shutting down ClickUp MCP HTTP transport...");
    httpServer.close();
    // close() only stops accepting new connections; idle keep-alive sockets stay open and
    // would otherwise hold SIGTERM until Docker's 10s SIGKILL on every redeploy/`down`.
    httpServer.closeIdleConnections();
    transports.forEach((transport) => {
      transport.close().catch(() => {});
    });
    transports.clear();
  };
  process.once("SIGINT", shutdown);
  process.once("SIGTERM", shutdown);

  return new Promise((resolve, reject) => {
    httpServer.once("error", reject);
    httpServer.listen(CONFIG.httpPort, CONFIG.httpBind, () => {
      httpServer.on("error", (error) => console.error("ClickUp MCP HTTP server error:", error));
      console.error(`ClickUp MCP listening on http://${CONFIG.httpBind}:${CONFIG.httpPort}${MCP_PATH} (transport: http)`);
      resolve(httpServer);
    });
  });
}
