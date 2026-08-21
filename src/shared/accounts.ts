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

export function registerRoute(key: string, account: ClickUpAccount): void {
  routes.set(key, account);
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
  const authorize = (account: ClickUpAccount): RequestInit => {
    const headers = new Headers(init?.headers as any);
    headers.set("Authorization", account.apiKey);
    return { ...init, headers };
  };

  if (ACCOUNTS.length === 1) {
    return fetch(resolveUrl(ACCOUNTS[0]), authorize(ACCOUNTS[0]));
  }

  const routedAccount = routeKey ? routes.get(routeKey) : undefined;
  if (routedAccount) {
    // The route is known-correct, so an error here is a real error - no fallback.
    return fetch(resolveUrl(routedAccount), authorize(routedAccount));
  }

  let firstResponse: Response | undefined;
  for (const account of ACCOUNTS) {
    const response = await fetch(resolveUrl(account), authorize(account));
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
