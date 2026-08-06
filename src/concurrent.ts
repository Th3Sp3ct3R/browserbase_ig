import type { Account } from "./accounts.js";
import { loadAccounts } from "./accounts.js";
import {
  openAuthenticatedSession,
  type SessionCheckResult,
} from "./instagram/session.js";

export type ConcurrentAccountResult = {
  user: string;
  ok: boolean;
  contextId?: string;
  sessionId?: string;
  liveUrl?: string;
  didLogin?: boolean;
  detail?: string;
  error?: string;
  /** Epoch ms when this account's work started */
  startedAt: number;
  /** Epoch ms when this account's work finished */
  finishedAt: number;
};

export type ConcurrentRunResult = {
  ok: boolean;
  command: "all";
  concurrent: true;
  startedAt: number;
  finishedAt: number;
  accounts: ConcurrentAccountResult[];
};

export type OpenSessionFn = (
  account: Account,
) => Promise<SessionCheckResult>;

/**
 * Open authenticated sessions for every account concurrently
 * (overlapping lifetimes via Promise.all). Isolates failures per account.
 */
export async function runAllAccountsConcurrent(
  accounts: Account[] = loadAccounts(),
  openSession: OpenSessionFn = (account) =>
    openAuthenticatedSession(account, { loginIfNeeded: true }),
): Promise<ConcurrentRunResult> {
  const runStartedAt = Date.now();

  console.log(
    `[patronum] concurrent start accounts=${accounts.map((a) => a.user).join(",")}`,
  );

  const settled = await Promise.all(
    accounts.map(async (account): Promise<ConcurrentAccountResult> => {
      const startedAt = Date.now();
      console.log(
        `[patronum] account-start user=${account.user} t=${startedAt}`,
      );
      try {
        const result = await openSession(account);
        const finishedAt = Date.now();
        console.log(
          `[patronum] account-done user=${account.user} ok=${result.loggedIn} t=${finishedAt}`,
        );
        return {
          user: account.user,
          ok: result.loggedIn,
          contextId: result.contextId,
          sessionId: result.sessionId,
          liveUrl: result.liveUrl,
          didLogin: result.didLogin,
          detail: result.detail,
          startedAt,
          finishedAt,
        };
      } catch (err) {
        const finishedAt = Date.now();
        const message = err instanceof Error ? err.message : String(err);
        console.error(
          `[patronum] account-fail user=${account.user} error=${message} t=${finishedAt}`,
        );
        return {
          user: account.user,
          ok: false,
          error: message,
          startedAt,
          finishedAt,
        };
      }
    }),
  );

  const finishedAt = Date.now();
  const ok = settled.every((r) => r.ok);

  return {
    ok,
    command: "all",
    concurrent: true,
    startedAt: runStartedAt,
    finishedAt,
    accounts: settled,
  };
}
