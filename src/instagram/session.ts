import type { Account } from "../accounts.js";
import { getContextId } from "../contexts.js";
import { createStagehand, sessionLiveUrl } from "../stagehand.js";
import { classifyPageByUrl, loginInstagram } from "./login.js";

export type SessionCheckResult = {
  contextId: string;
  sessionId: string;
  liveUrl: string;
  loggedIn: boolean;
  detail: string;
  didLogin: boolean;
};

/**
 * Open a Browserbase session with the stored context and verify Instagram auth.
 * If no context (or not logged in), runs the full login flow first.
 * Warm path: URL heuristics only (no extract) when page kind is already known.
 */
export async function openAuthenticatedSession(
  account: Account,
  options: { loginIfNeeded?: boolean } = {},
): Promise<SessionCheckResult> {
  const loginIfNeeded = options.loginIfNeeded ?? true;
  const contextId = getContextId(account.user);

  // Cold path: full login already proved auth — return that result.
  if (!contextId) {
    if (!loginIfNeeded) {
      throw new Error(
        `No context for ${account.user}. Run: npm run login -- --user ${account.user}`,
      );
    }
    console.log(`[session] no context for ${account.user}; running login…`);
    const login = await loginInstagram(account);
    return {
      contextId: login.contextId,
      sessionId: login.sessionId,
      liveUrl: login.liveUrl,
      loggedIn: true,
      detail: login.loggedInAs,
      didLogin: true,
    };
  }

  const stagehand = createStagehand({ contextId });
  try {
    await stagehand.init();
    const liveUrl = sessionLiveUrl(stagehand);
    const sessionId =
      (stagehand as { browserbaseSessionID?: string }).browserbaseSessionID ??
      (stagehand as { browserbaseSessionId?: string }).browserbaseSessionId ??
      "unknown";

    console.log(`[session] live view: ${liveUrl}`);
    console.log(`[session] using context ${contextId}`);

    const page = stagehand.context.pages()[0]!;
    // Instagram SPAs often hang on load events; don't fail the warm path solely on that.
    try {
      await page.goto("https://www.instagram.com/", {
        waitUntil: "domcontentloaded",
        timeoutMs: 45_000,
      });
    } catch (err) {
      const msg = err instanceof Error ? err.message : String(err);
      console.log(
        `[session] navigation wait: ${msg} (url=${page.url() || "unknown"})`,
      );
      if (!page.url() || page.url() === "about:blank") {
        throw err;
      }
    }

    await new Promise((r) => setTimeout(r, 2000));

    const url = page.url();
    const kind = classifyPageByUrl(url);

    let loggedIn: boolean;
    let detail: string;

    if (kind === "home") {
      loggedIn = true;
      detail = `Authenticated as ${account.user}`;
    } else if (kind === "login" || kind === "totp" || kind === "checkpoint") {
      loggedIn = false;
      detail = `Not authenticated (state=${kind}, url=${url})`;
    } else {
      // Ambiguous URL — treat login URL as not auth; otherwise assume warm cookies
      const lower = url.toLowerCase();
      loggedIn = !(
        lower.includes("/accounts/login") &&
        !lower.includes("onetap") &&
        !lower.includes("two_step")
      );
      detail = loggedIn
        ? `Authenticated as ${account.user}`
        : `Login form (url=${url})`;
    }

    if (!loggedIn && loginIfNeeded) {
      console.log("[session] context not authenticated; re-running login…");
      await stagehand.close();
      const login = await loginInstagram(account);
      return {
        contextId: login.contextId,
        sessionId: login.sessionId,
        liveUrl: login.liveUrl,
        loggedIn: true,
        detail: login.loggedInAs,
        didLogin: true,
      };
    }

    console.log(
      loggedIn
        ? `[session] authenticated — ${detail}`
        : `[session] NOT authenticated — ${detail}`,
    );

    return {
      contextId,
      sessionId,
      liveUrl,
      loggedIn,
      detail,
      didLogin: false,
    };
  } finally {
    await stagehand.close();
    console.log("[session] session closed");
  }
}
