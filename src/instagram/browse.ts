import type { Account } from "../accounts.js";
import { getContextId } from "../contexts.js";
import { createStagehand, sessionLiveUrl } from "../stagehand.js";
import { classifyPageByUrl, loginInstagram } from "./login.js";
import type { Stagehand } from "@browserbasehq/stagehand";

export type BrowseResult = {
  user: string;
  ok: boolean;
  contextId?: string;
  sessionId?: string;
  liveUrl?: string;
  didLogin: boolean;
  scrolls: number;
  holdSeconds: number;
  detail: string;
  error?: string;
  startedAt: number;
  finishedAt: number;
};

export type BrowseOptions = {
  scrolls?: number;
  /** Keep Browserbase session open this many seconds so you can watch live view. */
  holdSeconds?: number;
};

async function sleep(ms: number) {
  await new Promise((r) => setTimeout(r, ms));
}

function sessionIds(stagehand: Stagehand): {
  liveUrl: string;
  sessionId: string;
} {
  const liveUrl = sessionLiveUrl(stagehand);
  const sessionId =
    (stagehand as { browserbaseSessionID?: string }).browserbaseSessionID ??
    (stagehand as { browserbaseSessionId?: string }).browserbaseSessionId ??
    "unknown";
  return { liveUrl, sessionId };
}

function announceLive(user: string, liveUrl: string, contextId: string) {
  // Loud, easy to spot in the terminal while sessions stay open
  console.log("");
  console.log("═══════════════════════════════════════════════════════════");
  console.log(`  WATCH IN BROWSERBASE  ·  @${user}`);
  console.log(`  ${liveUrl}`);
  console.log(`  context ${contextId}`);
  console.log("═══════════════════════════════════════════════════════════");
  console.log("");
}

/**
 * Open an authenticated session (reuse context, login if expired/missing),
 * scroll the feed, optionally hold open for live watching, then close.
 */
export async function browseWithScroll(
  account: Account,
  options: BrowseOptions = {},
): Promise<BrowseResult> {
  const scrolls = options.scrolls ?? 4;
  const holdSeconds = Math.max(0, options.holdSeconds ?? 0);
  const startedAt = Date.now();
  let didLogin = false;
  let contextId = getContextId(account.user);

  if (!contextId) {
    console.log(`[browse] no context for ${account.user}; login…`);
    const login = await loginInstagram(account);
    contextId = login.contextId;
    didLogin = true;
  }

  // Session must outlive hold + scroll time (BB project default is often ~300s)
  const sessionTimeoutSeconds = Math.max(
    600,
    holdSeconds + scrolls * 15 + 180,
  );

  let stagehand: Stagehand | null = createStagehand({
    contextId,
    sessionTimeoutSeconds,
    keepAlive: holdSeconds > 0,
  });
  try {
    await stagehand.init();
    let { liveUrl, sessionId } = sessionIds(stagehand);
    announceLive(account.user, liveUrl, contextId);

    let page = stagehand.context.pages()[0]!;
    try {
      await page.goto("https://www.instagram.com/", {
        waitUntil: "domcontentloaded",
        timeoutMs: 45_000,
      });
    } catch (err) {
      const msg = err instanceof Error ? err.message : String(err);
      console.log(
        `[browse] ${account.user} nav wait: ${msg} (url=${page.url()})`,
      );
      if (!page.url() || page.url() === "about:blank") throw err;
    }
    await sleep(2000);

    const kind = classifyPageByUrl(page.url());
    const loggedIn =
      kind === "home" ||
      (kind !== "login" &&
        kind !== "totp" &&
        kind !== "checkpoint" &&
        !page.url().toLowerCase().includes("/accounts/login"));

    if (!loggedIn) {
      console.log(
        `[browse] ${account.user} context cold (state=${kind ?? "unknown"}); re-login…`,
      );
      await stagehand.close();
      stagehand = null;
      const login = await loginInstagram(account);
      didLogin = true;
      contextId = login.contextId;

      stagehand = createStagehand({
        contextId,
        sessionTimeoutSeconds,
        keepAlive: holdSeconds > 0,
      });
      await stagehand.init();
      ({ liveUrl, sessionId } = sessionIds(stagehand));
      announceLive(account.user, liveUrl, contextId);
      page = stagehand.context.pages()[0]!;
      try {
        await page.goto("https://www.instagram.com/", {
          waitUntil: "domcontentloaded",
          timeoutMs: 45_000,
        });
      } catch {
        // continue if URL is set
      }
      await sleep(2000);
    }

    await scrollFeed(page, account.user, scrolls);
    await holdForWatch(page, account.user, liveUrl, holdSeconds);

    return {
      user: account.user,
      ok: true,
      contextId,
      sessionId,
      liveUrl,
      didLogin,
      scrolls,
      holdSeconds,
      detail:
        holdSeconds > 0
          ? `authenticated; scrolled ${scrolls}×; held ${holdSeconds}s for live watch`
          : `authenticated; scrolled ${scrolls}×`,
      startedAt,
      finishedAt: Date.now(),
    };
  } catch (err) {
    const message = err instanceof Error ? err.message : String(err);
    return {
      user: account.user,
      ok: false,
      contextId,
      didLogin,
      scrolls: 0,
      holdSeconds,
      detail: "failed",
      error: message,
      startedAt,
      finishedAt: Date.now(),
    };
  } finally {
    if (stagehand) {
      try {
        await stagehand.close();
        console.log(`[browse] ${account.user} session closed`);
      } catch {
        // ignore
      }
    }
  }
}

async function scrollFeed(
  page: {
    evaluate?: (fn: string | (() => void)) => Promise<unknown>;
    mouse?: { wheel?: (x: number, y: number) => Promise<void> };
    keyPress?: (key: string) => Promise<void>;
  },
  user: string,
  scrolls: number,
): Promise<void> {
  for (let i = 0; i < scrolls; i++) {
    console.log(`[browse] ${user} scroll ${i + 1}/${scrolls}`);
    await oneScroll(page, i);
    await sleep(1200 + Math.floor(Math.random() * 800));
  }
  await sleep(1500);
}

async function oneScroll(
  page: {
    evaluate?: (fn: string | (() => void)) => Promise<unknown>;
    mouse?: { wheel?: (x: number, y: number) => Promise<void> };
    keyPress?: (key: string) => Promise<void>;
  },
  i: number,
): Promise<void> {
  try {
    if (page.mouse?.wheel) {
      await page.mouse.wheel(0, 900 + i * 120);
    } else if (page.evaluate) {
      await page.evaluate(
        `window.scrollBy({ top: ${800 + i * 150}, left: 0, behavior: 'smooth' })`,
      );
    } else if (page.keyPress) {
      await page.keyPress("PageDown");
    }
  } catch {
    try {
      await page.evaluate?.(`window.scrollBy(0, ${900 + i * 100})`);
    } catch {
      // ignore
    }
  }
}

/** Keep the session alive so Browserbase live view stays open. */
async function holdForWatch(
  page: {
    evaluate?: (fn: string | (() => void)) => Promise<unknown>;
    mouse?: { wheel?: (x: number, y: number) => Promise<void> };
    keyPress?: (key: string) => Promise<void>;
  },
  user: string,
  liveUrl: string,
  holdSeconds: number,
): Promise<void> {
  if (holdSeconds <= 0) return;

  const end = Date.now() + holdSeconds * 1000;
  console.log(
    `[browse] ${user} HOLDING OPEN ${holdSeconds}s for live watch → ${liveUrl}`,
  );

  let n = 0;
  while (Date.now() < end) {
    const left = Math.ceil((end - Date.now()) / 1000);
    if (n % 3 === 0) {
      console.log(`[browse] ${user} still live (${left}s left) ${liveUrl}`);
      // gentle scroll so the feed keeps moving while you watch
      await oneScroll(page, n);
    }
    n++;
    await sleep(10_000);
  }
  console.log(`[browse] ${user} hold finished`);
}

/**
 * Browse all accounts concurrently (overlapping sessions).
 */
export async function browseAllAccounts(
  accounts: Account[],
  options: BrowseOptions = {},
): Promise<{
  ok: boolean;
  command: "browse";
  concurrent: true;
  holdSeconds: number;
  startedAt: number;
  finishedAt: number;
  accounts: BrowseResult[];
}> {
  const holdSeconds = Math.max(0, options.holdSeconds ?? 0);
  const startedAt = Date.now();
  console.log(
    `[browse] concurrent start accounts=${accounts.map((a) => a.user).join(",")} hold=${holdSeconds}s`,
  );
  if (holdSeconds > 0) {
    console.log(
      `[browse] Sessions stay open ~${holdSeconds}s — open each WATCH IN BROWSERBASE URL as it prints.`,
    );
  }

  const results = await Promise.all(
    accounts.map(async (account) => {
      console.log(
        `[browse] account-start user=${account.user} t=${Date.now()}`,
      );
      const result = await browseWithScroll(account, options);
      console.log(
        `[browse] account-done user=${account.user} ok=${result.ok} t=${Date.now()}`,
      );
      return result;
    }),
  );

  return {
    ok: results.every((r) => r.ok),
    command: "browse",
    concurrent: true,
    holdSeconds,
    startedAt,
    finishedAt: Date.now(),
    accounts: results,
  };
}
