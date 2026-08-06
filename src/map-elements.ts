/**
 * One-off: open authenticated Instagram session, then map page elements
 * via stagehand.observe() and stagehand.extract().
 *
 * Usage: bun src/map-elements.ts [--user NAME]
 *        bun run map -- [--user NAME]
 */
import "dotenv/config";
import { writeFileSync, mkdirSync } from "node:fs";
import { resolve, dirname } from "node:path";
import { fileURLToPath } from "node:url";
import type { Stagehand } from "@browserbasehq/stagehand";
import { getAccount } from "./accounts.js";
import { getContextId } from "./contexts.js";
import { createStagehand, sessionLiveUrl } from "./stagehand.js";
import { classifyPageByUrl, loginInstagram } from "./instagram/login.js";

const root = resolve(dirname(fileURLToPath(import.meta.url)), "..");

function parseUser(argv: string[]): string | undefined {
  for (let i = 0; i < argv.length; i++) {
    const a = argv[i]!;
    if (a === "--user" || a === "-u") return argv[++i];
    if (a.startsWith("--user=")) return a.slice("--user=".length);
  }
  return undefined;
}

function sessionIdOf(stagehand: Stagehand): string {
  return (
    (stagehand as { browserbaseSessionID?: string }).browserbaseSessionID ??
    (stagehand as { browserbaseSessionId?: string }).browserbaseSessionId ??
    "unknown"
  );
}

async function sleep(ms: number) {
  await new Promise((r) => setTimeout(r, ms));
}

async function ensureLoggedIn(user?: string) {
  const account = getAccount(user);
  let contextId = getContextId(account.user);
  let didLogin = false;

  if (!contextId) {
    console.log(`[map] no context for ${account.user}; full login…`);
    const login = await loginInstagram(account);
    contextId = login.contextId;
    didLogin = true;
  }

  const stagehand = createStagehand({ contextId });
  await stagehand.init();
  const liveUrl = sessionLiveUrl(stagehand);
  const sessionId = sessionIdOf(stagehand);

  console.log("");
  console.log("═══════════════════════════════════════════════════════════");
  console.log(`  WATCH IN BROWSERBASE  ·  @${account.user}`);
  console.log(`  ${liveUrl}`);
  console.log(`  context ${contextId}`);
  console.log("═══════════════════════════════════════════════════════════");
  console.log("");

  const page = stagehand.context.pages()[0]!;
  try {
    await page.goto("https://www.instagram.com/", {
      waitUntil: "domcontentloaded",
      timeoutMs: 45_000,
    });
  } catch (err) {
    const msg = err instanceof Error ? err.message : String(err);
    console.log(`[map] nav wait: ${msg} (url=${page.url()})`);
    if (!page.url() || page.url() === "about:blank") throw err;
  }
  await sleep(2500);

  const kind = classifyPageByUrl(page.url());
  const looksLoggedIn =
    kind === "home" ||
    (kind !== "login" &&
      kind !== "totp" &&
      kind !== "checkpoint" &&
      !page.url().toLowerCase().includes("/accounts/login"));

  if (!looksLoggedIn) {
    console.log(
      `[map] context cold (state=${kind ?? "unknown"}); re-login…`,
    );
    await stagehand.close();
    const login = await loginInstagram(account);
    didLogin = true;
    contextId = login.contextId;

    const sh2 = createStagehand({ contextId });
    await sh2.init();
    const liveUrl2 = sessionLiveUrl(sh2);
    console.log(`[map] re-opened live: ${liveUrl2}`);
    const page2 = sh2.context.pages()[0]!;
    try {
      await page2.goto("https://www.instagram.com/", {
        waitUntil: "domcontentloaded",
        timeoutMs: 45_000,
      });
    } catch {
      // continue if URL set
    }
    await sleep(2500);
    return {
      account,
      stagehand: sh2,
      contextId,
      sessionId: sessionIdOf(sh2),
      liveUrl: liveUrl2,
      didLogin,
      page: page2,
    };
  }

  return {
    account,
    stagehand,
    contextId,
    sessionId,
    liveUrl,
    didLogin,
    page,
  };
}

async function main() {
  const user = parseUser(process.argv.slice(2));
  const session = await ensureLoggedIn(user);
  const { stagehand, account, page } = session;

  try {
    const url = page.url();
    console.log(`[map] authenticated page url: ${url}`);
    console.log(`[map] running observe("find all interactive elements")…`);

    const observed = await stagehand.observe(
      "find all interactive elements on the page",
    );

    console.log(`[map] observe returned ${observed.length} element(s)`);

    // Full accessibility / page tree (no instruction)
    console.log(`[map] running extract() for page structure…`);
    let pageTree: unknown = null;
    try {
      pageTree = await stagehand.extract();
    } catch (err) {
      console.log(
        `[map] extract() failed: ${err instanceof Error ? err.message : err}`,
      );
    }

    // Also try a more specific nav-focused observe for home chrome
    console.log(
      `[map] running observe for primary navigation / chrome…`,
    );
    let navObserved: unknown[] = [];
    try {
      navObserved = await stagehand.observe(
        "find primary navigation links and buttons: Home, Search, Explore, Reels, Messages, Notifications, Create, Profile, and any other top-level app chrome",
      );
    } catch (err) {
      console.log(
        `[map] nav observe failed: ${err instanceof Error ? err.message : err}`,
      );
    }

    const outDir = resolve(root, "data");
    mkdirSync(outDir, { recursive: true });
    const stamp = new Date().toISOString().replace(/[:.]/g, "-");
    const outPath = resolve(outDir, `page-map-${account.user}-${stamp}.json`);

    const payload = {
      ok: true,
      user: account.user,
      contextId: session.contextId,
      sessionId: session.sessionId,
      liveUrl: session.liveUrl,
      didLogin: session.didLogin,
      url,
      observedCount: observed.length,
      observed,
      navObservedCount: Array.isArray(navObserved) ? navObserved.length : 0,
      navObserved,
      pageTree,
      mappedAt: new Date().toISOString(),
    };

    writeFileSync(outPath, JSON.stringify(payload, null, 2), "utf8");
    console.log(`[map] wrote ${outPath}`);

    // Compact console summary
    console.log("\n--- OBSERVE: interactive elements ---\n");
    for (let i = 0; i < observed.length; i++) {
      const el = observed[i] as unknown as Record<string, unknown>;
      const desc =
        el.description ?? el.instruction ?? el.selector ?? JSON.stringify(el);
      const method = el.method ?? el.action ?? "";
      console.log(
        `${String(i + 1).padStart(3)}. ${method ? `[${method}] ` : ""}${desc}`,
      );
    }

    if (Array.isArray(navObserved) && navObserved.length > 0) {
      console.log("\n--- OBSERVE: nav / chrome ---\n");
      for (let i = 0; i < navObserved.length; i++) {
        const el = navObserved[i] as unknown as Record<string, unknown>;
        const desc =
          el.description ?? el.instruction ?? el.selector ?? JSON.stringify(el);
        const method = el.method ?? el.action ?? "";
        console.log(
          `${String(i + 1).padStart(3)}. ${method ? `[${method}] ` : ""}${desc}`,
        );
      }
    }

    console.log(
      JSON.stringify(
        {
          ok: true,
          user: account.user,
          contextId: session.contextId,
          sessionId: session.sessionId,
          liveUrl: session.liveUrl,
          didLogin: session.didLogin,
          url,
          observedCount: observed.length,
          navObservedCount: Array.isArray(navObserved)
            ? navObserved.length
            : 0,
          outPath,
        },
        null,
        2,
      ),
    );
  } finally {
    await stagehand.close();
    console.log("[map] session closed");
  }
}

main().catch((err) => {
  console.error("[map] error:", err instanceof Error ? err.message : err);
  if (err instanceof Error && err.stack) console.error(err.stack);
  process.exit(1);
});
