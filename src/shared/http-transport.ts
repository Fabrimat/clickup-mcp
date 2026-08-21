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
 * Constant-time bearer check against the single static token this MCP is guarded by.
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
  const expected = Buffer.from(CONFIG.httpAuthToken as string);
  if (provided.length !== expected.length) {
    return false;
  }
  return timingSafeEqual(provided, expected);
}

/**
 * Starts the Streamable HTTP transport: one McpServer per session (created via
 * `createServer`), guarded by a single static bearer token. This MCP stays a
 * single-user tool - network exposure is expected to be a private Tailscale IP,
 * not the public internet - so there is no per-user auth, just the one token.
 */
export function startHttpTransport(createServer: () => McpServer): Promise<Server> {
  if (!CONFIG.httpAuthToken) {
    // Defensive only: CONFIG already refuses to build when transport=http without a
    // valid token, so this can't actually be reached.
    throw new Error("CLICKUP_MCP_AUTH_TOKEN is required for the http transport.");
  }

  const transports = new Map<string, StreamableHTTPServerTransport>();

  const httpServer = createHttpServer(async (req, res) => {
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
          sendJsonRpcError(res, 400, "Bad Request: unknown or expired session id");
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
