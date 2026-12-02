export const rawPrimaryLang = process.env.CLICKUP_PRIMARY_LANGUAGE || process.env.LANG;
let detectedLanguageHint: string | undefined = undefined;

/**
 * Enhanced language detection that handles various formats and common language names
 */
function detectLanguage(rawLang: string): string | undefined {
  if (!rawLang) return undefined;
  
  const normalizedLang = rawLang.toLowerCase().trim();
  
  // German language detection
  if (normalizedLang === 'de' || normalizedLang === 'german' || normalizedLang === 'deutsch' || normalizedLang.startsWith('de_') || normalizedLang.startsWith('de-')) {
    return 'de';
  }
  
  // English language detection
  if (normalizedLang === 'en' || normalizedLang === 'english' || normalizedLang.startsWith('en_') || normalizedLang.startsWith('en-')) {
    return 'en';
  }
  
  // French language detection
  if (normalizedLang === 'fr' || normalizedLang === 'french' || normalizedLang === 'français' || normalizedLang.startsWith('fr_') || normalizedLang.startsWith('fr-')) {
    return 'fr';
  }
  
  // Spanish language detection
  if (normalizedLang === 'es' || normalizedLang === 'spanish' || normalizedLang === 'español' || normalizedLang.startsWith('es_') || normalizedLang.startsWith('es-')) {
    return 'es';
  }
  
  // Italian language detection
  if (normalizedLang === 'it' || normalizedLang === 'italian' || normalizedLang === 'italiano' || normalizedLang.startsWith('it_') || normalizedLang.startsWith('it-')) {
    return 'it';
  }
  
  // Fallback: extract the primary language part (e.g., 'en' from 'en_US.UTF-8' or 'en-GB')
  const langPart = normalizedLang.match(/^[a-zA-Z]{2,3}/);
  if (langPart) {
    return langPart[0].toLowerCase();
  }
  
  return undefined;
}

if (rawPrimaryLang) {
  detectedLanguageHint = detectLanguage(rawPrimaryLang);
}

// MCP Mode configuration
export type McpMode = 'read-minimal' | 'read' | 'write';
const rawMode = process.env.CLICKUP_MCP_MODE?.toLowerCase();
let mcpMode: McpMode = 'write'; // Default to write (full functionality)

if (rawMode === 'read-minimal' || rawMode === 'read') {
  mcpMode = rawMode;
} else if (rawMode && rawMode !== 'write') {
  console.error(`Invalid CLICKUP_MCP_MODE "${rawMode}". Using default "write". Valid options: read-minimal, read, write`);
}

// MCP Transport configuration - stdio (default) is what every existing client uses;
// http is opt-in for self-hosting behind a bearer token (see readAuthTokens below).
export type McpTransport = 'stdio' | 'http';
const rawTransport = readOptionalEnv("CLICKUP_MCP_TRANSPORT")?.toLowerCase();
let mcpTransport: McpTransport = 'stdio';

if (rawTransport === 'http') {
  mcpTransport = 'http';
} else if (rawTransport && rawTransport !== 'stdio') {
  console.error(`Invalid CLICKUP_MCP_TRANSPORT "${rawTransport}". Using default "stdio". Valid options: stdio, http`);
}

/**
 * The bearer tokens are the only auth layer in front of the http transport, so unlike
 * every other setting here they must never fall back to a default: missing or short
 * means "refuse to start", not "start unprotected". stdio mode never touches these,
 * so a token typo there must not fail servers that never asked for http.
 *
 * One token per client device - CLICKUP_MCP_AUTH_TOKEN, then _2, _3, ... using the same
 * contiguous numbering as the account vars. Any of them authenticates; the point is
 * revocation, so losing a machine costs one deleted line and a restart instead of
 * rotating the token on every client.
 */
function readAuthTokens(transport: McpTransport): string[] {
  const tokens: string[] = [];

  for (let index = 1; ; index++) {
    const suffix = index === 1 ? "" : `_${index}`;
    const name = `CLICKUP_MCP_AUTH_TOKEN${suffix}`;
    const token = readOptionalEnv(name);
    if (!token) {
      break;
    }
    if (transport === 'http' && token.length < 16) {
      throw new Error(
        `${name} must be at least 16 characters when CLICKUP_MCP_TRANSPORT=http. ` +
        'Generate one with `openssl rand -hex 32` and keep it secret - these tokens are the only thing guarding this MCP over the network.'
      );
    }
    tokens.push(token);
  }

  if (transport === 'http' && tokens.length === 0) {
    throw new Error(
      'CLICKUP_MCP_AUTH_TOKEN is required and must be at least 16 characters when CLICKUP_MCP_TRANSPORT=http. ' +
      'Generate one with `openssl rand -hex 32` and keep it secret - it is the only thing guarding this MCP over the network.'
    );
  }

  return tokens;
}

/**
 * Numeric settings are exposed as optional MCPB user_config fields, so their env
 * values can arrive blank or - if the host does not substitute an unset optional
 * field - as the literal `${user_config.x}` placeholder. Both mean "not configured"
 * and must fall back to the default rather than fail or turn into NaN.
 */
export function readOptionalEnv(
  name: string,
  env: Record<string, string | undefined> = process.env
): string | undefined {
  const raw = env[name]?.trim();
  if (!raw || /^\$\{.*}$/.test(raw)) {
    return undefined;
  }
  return raw;
}

/**
 * A typo must not silently change a limit: `parseFloat("Infinity")` would disable
 * the comment age check altogether and `parseFloat("abc")` would yield NaN, which
 * compares false against every size and so lifts the upload limit instead of
 * enforcing it. Fail at startup instead.
 */
function parseNumericEnv(
  name: string,
  fallback: number,
  { min, expectation }: { min: number; expectation: string }
): number {
  const raw = readOptionalEnv(name);
  if (raw === undefined) {
    return fallback;
  }
  const value = Number(raw);
  if (!Number.isFinite(value) || value < min) {
    throw new Error(`Invalid ${name} "${raw}". ${expectation}`);
  }
  return value;
}

// Account credentials (CLICKUP_API_KEY[_N] / CLICKUP_TEAM_ID[_N]) are parsed and
// validated in ./accounts - all API access routes through ACCOUNTS there.
export const CONFIG = {
  maxImages: process.env.MAX_IMAGES ? parseInt(process.env.MAX_IMAGES) : 4,
  maxResponseSizeMB: process.env.MAX_RESPONSE_SIZE_MB ? parseFloat(process.env.MAX_RESPONSE_SIZE_MB) : 1,
  // Upper bound for a single image uploaded to ClickUp. Unlike maxResponseSizeMB this is
  // not about context window budget - it only guards against accidentally pushing huge
  // files into a ticket.
  maxUploadSizeMB: parseNumericEnv("MAX_UPLOAD_SIZE_MB", 10, {
    min: 1,
    expectation: "Expected a positive number of megabytes.",
  }),
  // How long after creation a comment may still be edited. ClickUp has no way to tell
  // "written by this MCP" apart from "written by the token owner in the UI", so this
  // window is the actual guard against rewriting history. 0 disables editing entirely.
  commentEditWindowHours: parseNumericEnv("CLICKUP_COMMENT_EDIT_WINDOW_HOURS", 24, {
    min: 0,
    expectation: "Expected a non-negative number of hours (0 disables editComment).",
  }),
  primaryLanguageHint: detectedLanguageHint, // Store the cleaned code directly
  mode: mcpMode,
  transport: mcpTransport,
  // Only meaningful when transport is "http".
  // min 0 (not 1) on purpose: port 0 is the standard way to ask the OS for a free
  // ephemeral port, which the test suite relies on to avoid a fixed port collision.
  httpPort: parseNumericEnv("CLICKUP_MCP_PORT", 3231, {
    min: 0,
    expectation: "Expected a non-negative port number (0 picks a free port).",
  }),
  httpBind: readOptionalEnv("CLICKUP_MCP_BIND") || "127.0.0.1",
  // One per client device (CLICKUP_MCP_AUTH_TOKEN, _2, _3, ...); any of them authenticates.
  httpAuthTokens: readAuthTokens(mcpTransport),
  // Streamable HTTP sessions are only ever ended by an explicit DELETE, which most
  // clients (MetaMCP's pool, crashed or restarted clients) never send. Each session holds
  // a whole McpServer (~0.6 MiB), so without these two bounds they pile up until the
  // process runs out of memory. A session idle longer than the timeout is closed; the
  // client gets 404 "Session not found". Sessions holding an open GET (SSE) stream, which
  // SDK-based clients such as MetaMCP open right after initialize, never count as idle.
  httpSessionIdleTimeoutSeconds: parseNumericEnv("CLICKUP_MCP_SESSION_IDLE_TIMEOUT_SECONDS", 1800, {
    min: 1,
    expectation: "Expected a positive number of seconds.",
  }),
  // Hard cap on live sessions; the least recently used one without an open stream is
  // closed first to make room. A session costs ~5 KiB since tools are registered once
  // (session-server.ts), so the cap is generous enough never to close a live client.
  httpMaxSessions: parseNumericEnv("CLICKUP_MCP_MAX_SESSIONS", 256, {
    min: 1,
    expectation: "Expected a positive number of sessions.",
  }),
};