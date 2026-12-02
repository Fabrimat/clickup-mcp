import { readOptionalEnv } from "./config";

export interface ClickUpAccount {
  apiKey: string;
  teamId: string;
  name: string;
}

/**
 * Reads N ClickUp accounts from the environment.
 *
 * Account 1 uses the legacy unsuffixed vars, every further account adds `_N` with
 * contiguous numbering; parsing stops at the first index where neither var is set.
 * Every var goes through readOptionalEnv() because unset optional MCPB user_config
 * fields arrive as the literal `${user_config.x}` placeholder, which means "absent".
 */
export function parseAccounts(env: Record<string, string | undefined>): ClickUpAccount[] {
  const accounts: ClickUpAccount[] = [];

  for (let index = 1; ; index++) {
    const suffix = index === 1 ? "" : `_${index}`;
    const apiKeyVar = `CLICKUP_API_KEY${suffix}`;
    const teamIdVar = `CLICKUP_TEAM_ID${suffix}`;
    const apiKey = readOptionalEnv(apiKeyVar, env);
    const teamId = readOptionalEnv(teamIdVar, env);

    if (!apiKey && !teamId) {
      break;
    }
    // Half a pair is always a configuration mistake: silently ignoring it would hide
    // a whole workspace, so name the missing variable and fail at startup.
    if (!apiKey) {
      throw new Error(`Missing ${apiKeyVar} (${teamIdVar} is set, so both are required)`);
    }
    if (!teamId) {
      throw new Error(`Missing ${teamIdVar} (${apiKeyVar} is set, so both are required)`);
    }

    accounts.push({
      apiKey,
      teamId,
      name: readOptionalEnv(`CLICKUP_ACCOUNT_NAME${suffix}`, env) || `Workspace ${teamId}`,
    });
  }

  if (accounts.length === 0) {
    throw new Error("Missing Clickup API key or team ID");
  }

  return accounts;
}

export const ACCOUNTS: ClickUpAccount[] = parseAccounts(process.env);

/**
 * Maps a resource id (`task:<id>`, `space:<id>`, `list:<id>`, `folder:<id>`, `doc:<id>`,
 * `view:<id>`) to the account that owns it. Resources cannot move between workspaces,
 * so unlike the data caches this one intentionally has no TTL.
 */
const routes = new Map<string, ClickUpAccount>();

/**
 * Upper bound on remembered routes. Every task, list, doc, ... ever seen adds one, so on
 * a server that runs for months the map would otherwise grow with the workspace history.
 * A forgotten route only costs one extra probe request, so the oldest entries go first.
 */
const MAX_ROUTES = 20_000;
let maxRoutes = MAX_ROUTES;

export function registerRoute(key: string, account: ClickUpAccount): void {
  // Re-insert so the map stays ordered oldest-first.
  routes.delete(key);
  routes.set(key, account);
  if (routes.size > maxRoutes) {
    const oldest = routes.keys().next().value;
    if (oldest !== undefined) {
      routes.delete(oldest);
    }
  }
}

/** Test-only: shrink the route cap; returns the current number of routes. */
export function __setMaxRoutesForTest(limit: number = MAX_ROUTES): number {
  maxRoutes = limit;
  return routes.size;
}

export function getRoute(key: string): ClickUpAccount | undefined {
  return ACCOUNTS.length === 1 ? ACCOUNTS[0] : routes.get(key);
}

export function getAccountForTeam(teamId: string): ClickUpAccount {
  const account = ACCOUNTS.find((candidate) => candidate.teamId === teamId);
  if (!account) {
    throw new Error(
      `Unknown team_id ${teamId}. Configured team_ids: ${ACCOUNTS.map((a) => a.teamId).join(", ")}`
    );
  }
  return account;
}

/**
 * Drops an account from routing once its token turned out to be unusable. A typo in one
 * CLICKUP_API_KEY_N must not take the workspaces that do work down with it.
 */
export function disableAccount(account: ClickUpAccount): void {
  const index = ACCOUNTS.indexOf(account);
  if (index >= 0) {
    ACCOUNTS.splice(index, 1);
  }
}

/** Test-only: swap the configured accounts and drop all cached routes. */
export function __setAccountsForTest(accounts: ClickUpAccount[]): void {
  ACCOUNTS.splice(0, ACCOUNTS.length, ...accounts);
  routes.clear();
}

/**
 * ClickUp answers with 401 - and sometimes 403 or 404 - for resources that live in a
 * workspace the token cannot see, so these three are the "wrong account" signals.
 * Anything else (429, 5xx, 400, ...) is a real error and must not trigger a retry
 * against the other accounts: that would mask the error and burn the rate limit.
 */
const WRONG_ACCOUNT_STATUS = new Set([401, 403, 404]);

/**
 * Total wall-clock time authedFetch is willing to spend retrying one request after a
 * 429. ClickUp's window resets after 60s, but an MCP tool call blocking the whole
 * window would stall the caller far worse than surfacing the 429 does - so this caps
 * well under that, and once the budget runs out the 429 is returned as-is.
 */
const DEFAULT_MAX_RETRY_WAIT_MS = 15_000;
let maxRetryWaitMs = DEFAULT_MAX_RETRY_WAIT_MS;

/** Belt-and-braces cap on retry attempts, independent of the wait budget above, so a
 * server that answers 429 with Retry-After: 0 forever cannot spin authedFetch in a
 * tight loop. */
const MAX_RETRY_ATTEMPTS = 5;

/** Test-only: shrink the retry-wait budget so rate-limit tests don't really sleep. */
export function __setMaxRetryWaitMsForTest(ms: number): void {
  maxRetryWaitMs = ms;
}

function sleep(ms: number): Promise<void> {
  return new Promise((resolve) => setTimeout(resolve, ms));
}

/**
 * How long to wait before retrying a 429, in priority order: Retry-After (ClickUp sends
 * seconds; an HTTP-date is also valid per RFC 9110 and handled for robustness), then
 * X-RateLimit-Reset (ClickUp sends this as an epoch-seconds value), else exponential
 * backoff. Always clamped to `remainingBudgetMs`.
 */
function rateLimitDelayMs(response: Response, attempt: number, remainingBudgetMs: number): number {
  const retryAfter = response.headers.get("retry-after");
  if (retryAfter !== null) {
    const seconds = Number(retryAfter);
    const ms = Number.isFinite(seconds) ? seconds * 1000 : Date.parse(retryAfter) - Date.now();
    if (Number.isFinite(ms)) {
      return Math.min(Math.max(0, ms), remainingBudgetMs);
    }
  }

  const reset = response.headers.get("x-ratelimit-reset");
  if (reset !== null) {
    const resetEpochSeconds = Number(reset);
    if (Number.isFinite(resetEpochSeconds)) {
      return Math.min(Math.max(0, resetEpochSeconds * 1000 - Date.now()), remainingBudgetMs);
    }
  }

  // No hint from the server: exponential backoff, still capped by the budget.
  return Math.min(500 * 2 ** attempt, remainingBudgetMs);
}

/**
 * The single low-level exit to api.clickup.com: attaches the account's token, retries
 * on 429 with backoff, and is the one place a rate-limit retry can live. Everything
 * that talks to ClickUp - cuFetch and the tool modules that still build their own
 * requests - goes through here, so the 100 req/min budget is enforced in one spot
 * rather than at 39 call sites.
 *
 * Only 429 is retried, not 5xx: a 5xx is a real server error unrelated to the rate
 * limit budget this function exists to protect, and cuFetch's caller-visible contract
 * already treats 5xx as "return immediately, do not mask it" (see WRONG_ACCOUNT_STATUS
 * below) - retrying it here would silently contradict that and add latency for no
 * proven benefit.
 *
 * Retries the same account/URL only - never advances a multi-account probe loop, so a
 * 429 cannot be mistaken for a "wrong account" signal by cuFetch.
 */
export async function authedFetch(
  account: ClickUpAccount,
  url: string,
  init?: RequestInit
): Promise<Response> {
  const headers = new Headers(init?.headers as any);
  headers.set("Authorization", account.apiKey);

  let remainingBudgetMs = maxRetryWaitMs;
  let response = await fetch(url, { ...init, headers });

  for (
    let attempt = 0;
    response.status === 429 && attempt < MAX_RETRY_ATTEMPTS && remainingBudgetMs > 0;
    attempt++
  ) {
    const delay = rateLimitDelayMs(response, attempt, remainingBudgetMs);
    console.error(
      `ClickUp rate limit (429) for ${url}: retrying in ${delay}ms ` +
        `(attempt ${attempt + 1}/${MAX_RETRY_ATTEMPTS}, ${remainingBudgetMs}ms of backoff budget left)`
    );
    if (delay > 0) {
      await sleep(delay);
    }
    remainingBudgetMs -= delay;
    response = await fetch(url, { ...init, headers });
  }

  return response;
}

/**
 * fetch() against api.clickup.com with the right account's token.
 *
 * With a single account this is a plain authenticated fetch. With several accounts and
 * a routeKey it probes the accounts in order, caches the winner for the process
 * lifetime and never caches a failure. `url` may be a function for endpoints that embed
 * the teamId (e.g. /api/v3/workspaces/<teamId>/docs), in which case it is evaluated per
 * attempted account.
 */
export async function cuFetch(
  url: string | ((account: ClickUpAccount) => string),
  init?: RequestInit,
  routeKey?: string
): Promise<Response> {
  const resolveUrl = (account: ClickUpAccount) => (typeof url === "function" ? url(account) : url);

  if (ACCOUNTS.length === 1) {
    return authedFetch(ACCOUNTS[0], resolveUrl(ACCOUNTS[0]), init);
  }

  const routedAccount = routeKey ? routes.get(routeKey) : undefined;
  if (routedAccount) {
    // The route is known-correct, so an error here is a real error - no fallback.
    return authedFetch(routedAccount, resolveUrl(routedAccount), init);
  }

  let firstResponse: Response | undefined;
  for (const account of ACCOUNTS) {
    const response = await authedFetch(account, resolveUrl(account), init);
    if (response.ok) {
      if (routeKey) {
        registerRoute(routeKey, account);
      }
      return response;
    }
    if (!WRONG_ACCOUNT_STATUS.has(response.status)) {
      return response;
    }
    firstResponse = firstResponse ?? response;
  }

  // Every account rejected it: hand back the first response so existing callers keep
  // producing their usual error message.
  return firstResponse!;
}
