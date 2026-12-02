import { McpServer } from "@modelcontextprotocol/sdk/server/mcp.js";
import { Server } from "@modelcontextprotocol/sdk/server/index.js";

/**
 * SDK internals this module relies on. The SDK is pinned to an exact version in
 * package.json; assertSdkInternals() makes a future upgrade that renames them fail
 * loudly at startup instead of serving sessions without tools.
 */
interface ProtocolInternals {
  _requestHandlers: Map<string, unknown>;
  _serverInfo: { name: string; version: string };
  _instructions?: string;
  _capabilities: Record<string, unknown>;
}

function internals(server: Server): ProtocolInternals {
  return server as unknown as ProtocolInternals;
}

function assertSdkInternals(server: Server): void {
  const inner = internals(server);
  if (!(inner._requestHandlers instanceof Map) || typeof inner._serverInfo?.name !== "string" || typeof inner._capabilities !== "object") {
    throw new Error(
      "@modelcontextprotocol/sdk internals changed (Protocol._requestHandlers / Server._serverInfo / Server._capabilities); " +
      "update src/shared/session-server.ts for the new SDK version."
    );
  }
}

/**
 * Builds lightweight per-session servers that all share one fully registered McpServer.
 *
 * Registering every tool builds its zod schemas and descriptions, ~0.6 MiB per McpServer.
 * The http transport needs one Server per session (a Protocol instance owns exactly one
 * transport), but nothing in the tool, prompt or resource handlers is per session: they
 * close over the template's registries and get everything session-specific through the
 * `extra` argument the *receiving* server builds. So each session gets a bare Server
 * (a few KiB) whose request handlers are the template's, while initialize and ping
 * stay the session server's own.
 */
export function createSessionServerFactory(template: McpServer): () => Server {
  const shared = template.server;
  assertSdkInternals(shared);
  // Capabilities are complete once the template has registered everything, so they are
  // read once here.
  const {
    _serverInfo: serverInfo,
    _instructions: instructions,
    _requestHandlers: sharedHandlers,
    _capabilities: capabilities,
  } = internals(shared);

  return () => {
    const session = new Server(serverInfo, { capabilities, instructions });
    const handlers = internals(session)._requestHandlers;
    for (const [method, handler] of sharedHandlers) {
      // initialize/ping must stay bound to the session's own Server (initialize records
      // the client's capabilities and version on it).
      if (!handlers.has(method)) {
        handlers.set(method, handler);
      }
    }
    return session;
  };
}
