/**
 * Scrape a public Instagram profile using a patronum account's stored context.
 *
 * Logs in (context reuse, login-if-needed) as one of the accounts in
 * accounts.json, navigates to the TARGET profile, and extracts structured
 * data via Stagehand observe/extract. Read-only: it visits the profile and
 * reads the page — no follow/like/comment actions.
 *
 * Usage:
 *   bun src/scrape-profile.ts --target itsthegrowthgod
 *   bun run scrape -- --target itsthegrowthgod --user vaehtg2025 --posts 12
 *
 * Options:
 *   --target, -t NAME   Instagram username to scrape (required)
 *   --user, -u NAME     Acting account from accounts.json (default: first)
 *   --posts N           How many recent posts to extract (default: 12, 0 to skip)
 *
 * Output: data/scrape-<target>-<timestamp>.json  (+ summary JSON on stdout)
 */
import "./load-env.js";
import { writeFileSync, mkdirSync } from "node:fs";
import { resolve, dirname } from "node:path";
import { fileURLToPath } from "node:url";
import { z } from "zod";
import type { Stagehand } from "@browserbasehq/stagehand";
import { getAccount } from "./accounts.js";
import { getContextId } from "./contexts.js";
import { createStagehand, sessionLiveUrl } from "./stagehand.js";
import { classifyPageByUrl, loginInstagram } from "./instagram/login.js";

const root = resolve(dirname(fileURLToPath(import.meta.url)), "..");

type Args = { target?: string; user?: string; posts: number };

function parseArgs(argv: string[]): Args {
  const out: Args = { posts: 12 };
  for (let i = 0; i < argv.length; i++) {
    const a = argv[i]!;
    if (a === "--target" || a === "-t") out.target = argv[++i];
    else if (a.startsWith("--target=")) out.target = a.slice("--target=".length);
    else if (a === "--user" || a === "-u") out.user = argv[++i];
    else if (a.startsWith("--user=")) out.user = a.slice("--user=".length);
    else if (a === "--posts") out.posts = Number(argv[++i] ?? "12");
    else if (a.startsWith("--posts=")) out.posts = Number(a.slice("--posts=".length));
  }
  return out;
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

async function safeGoto(page: { goto: Function; url: () => string }, url: string) {
  try {
    await page.goto(url, { waitUntil: "domcontentloaded", timeoutMs: 45_000 });
  } catch (err) {
    const msg = err instanceof Error ? err.message : String(err);
    console.log(`[scrape] nav wait: ${msg} (url=${page.url()})`);
    if (!page.url() || page.url() === "about:blank") throw err;
  }
  await sleep(2800);
}

/** Reuse stored context; login only if the context is cold. Long session for extract hops. */
async function ensureLoggedIn(user?: string) {
  const account = getAccount(user);
  let contextId = getContextId(account.user);
  let didLogin = false;

  if (!contextId) {
    console.log(`[scrape] no context for ${account.user}; full login…`);
    const login = await loginInstagram(account);
    contextId = login.contextId;
    didLogin = true;
  }

  const longSession = { sessionTimeoutSeconds: 900, keepAlive: true as const };
  const stagehand = createStagehand({ contextId, ...longSession });
  await stagehand.init();
  const liveUrl = sessionLiveUrl(stagehand);
  console.log(`[scrape] live view: ${liveUrl}`);
  console.log(`[scrape] acting as @${account.user} (context ${contextId})`);

  const page = stagehand.context.pages()[0]!;
  await safeGoto(page, "https://www.instagram.com/");

  const kind = classifyPageByUrl(page.url());
  const looksLoggedIn =
    kind === "home" ||
    (kind !== "login" &&
      kind !== "totp" &&
      kind !== "checkpoint" &&
      !page.url().toLowerCase().includes("/accounts/login"));

  if (!looksLoggedIn) {
    console.log(`[scrape] context cold (state=${kind ?? "unknown"}); re-login…`);
    await stagehand.close();
    const login = await loginInstagram(account);
    didLogin = true;
    const sh2 = createStagehand({ contextId: login.contextId, ...longSession });
    await sh2.init();
    console.log(`[scrape] re-opened live: ${sessionLiveUrl(sh2)}`);
    const page2 = sh2.context.pages()[0]!;
    await safeGoto(page2, "https://www.instagram.com/");
    return { account, stagehand: sh2, contextId: login.contextId, liveUrl: sessionLiveUrl(sh2), didLogin, page: page2 };
  }

  return { account, stagehand, contextId, liveUrl, didLogin, page };
}

const ProfileSchema = z.object({
  username: z.string().describe("the @handle of the profile, without the @"),
  fullName: z.string().optional().describe("display name shown on the profile"),
  bio: z.string().optional().describe("the full bio / description text"),
  externalUrl: z.string().optional().describe("any link in the bio"),
  category: z.string().optional().describe("business/creator category label if shown"),
  postsCount: z.string().optional().describe("posts count as displayed, e.g. '1,234'"),
  followers: z.string().optional().describe("followers count as displayed, e.g. '12.3K' or '1,204'"),
  following: z.string().optional().describe("following count as displayed"),
  isPrivate: z.boolean().optional().describe("true if this is a private account"),
  isVerified: z.boolean().optional().describe("true if the account has a verified blue check"),
});

const PostsSchema = z.object({
  posts: z
    .array(
      z.object({
        url: z.string().optional().describe("permalink to the post if available"),
        caption: z.string().optional().describe("caption or alt text preview"),
        likes: z.string().optional().describe("like count if visible"),
        comments: z.string().optional().describe("comment count if visible"),
        isReel: z.boolean().optional(),
        isPinned: z.boolean().optional(),
      }),
    )
    .describe("the grid of recent posts, top-left first"),
});

async function main() {
  const args = parseArgs(process.argv.slice(2));
  const target = (args.target ?? "").replace(/^@/, "").trim();
  if (!target) {
    console.error("Missing --target. Usage: bun run scrape -- --target USERNAME");
    process.exit(2);
  }

  const session = await ensureLoggedIn(args.user);
  const { stagehand, account, page } = session;

  try {
    const profileUrl = `https://www.instagram.com/${target}/`;
    console.log(`\n[scrape] ▶ target @${target}`);
    await safeGoto(page, profileUrl);

    // Detect "user not found" / redirect
    const landedUrl = page.url();
    const notFound = /\/accounts\/login|\/challenge|checkpoint/i.test(landedUrl);
    if (notFound) {
      throw new Error(`Blocked or redirected to ${landedUrl} — account may be gated. Live: ${session.liveUrl}`);
    }

    // 1) Structured profile header
    console.log("[scrape] extract → profile header");
    const profile = (await stagehand.extract(
      "Extract this Instagram profile's public header info: username, display name, full bio text, any external link, category label, and the three counts (posts, followers, following) exactly as displayed. Set isPrivate true if the page says this account is private, isVerified true if there is a blue verified badge.",
      ProfileSchema,
    )) as z.infer<typeof ProfileSchema>;

    console.log(
      `[scrape]   @${profile.username || target} — followers=${profile.followers ?? "?"} following=${profile.following ?? "?"} posts=${profile.postsCount ?? "?"} private=${profile.isPrivate ?? "?"}`,
    );

    // 2) Recent posts grid (skip if private with no access, or --posts 0)
    let posts: z.infer<typeof PostsSchema>["posts"] = [];
    if (args.posts > 0 && !profile.isPrivate) {
      console.log(`[scrape] extract → recent posts (up to ${args.posts})`);
      try {
        const result = (await stagehand.extract(
          `Extract up to ${args.posts} recent posts from this profile's post grid, in display order. For each, capture the permalink URL, any visible caption or alt text, and like/comment counts if shown on hover or overlay. Mark isReel and isPinned where applicable.`,
          PostsSchema,
        )) as z.infer<typeof PostsSchema>;
        posts = (result.posts ?? []).slice(0, args.posts);
        console.log(`[scrape]   posts → ${posts.length} captured`);
      } catch (err) {
        console.log(`[scrape]   posts extract failed: ${err instanceof Error ? err.message : err}`);
      }
    } else if (profile.isPrivate) {
      console.log("[scrape]   private account — skipping post grid");
    }

    // Write output
    const outDir = resolve(root, "data");
    mkdirSync(outDir, { recursive: true });
    const stamp = new Date().toISOString().replace(/[:.]/g, "-");
    const outPath = resolve(outDir, `scrape-${target}-${stamp}.json`);

    const payload = {
      ok: true,
      target,
      scrapedBy: account.user,
      sessionId: sessionIdOf(stagehand),
      liveUrl: session.liveUrl,
      didLogin: session.didLogin,
      scrapedAt: new Date().toISOString(),
      profileUrl,
      profile,
      postsCount: posts.length,
      posts,
    };

    writeFileSync(outPath, JSON.stringify(payload, null, 2), "utf8");
    console.log(`\n[scrape] wrote ${outPath}`);

    console.log(
      JSON.stringify(
        {
          ok: true,
          target,
          scrapedBy: account.user,
          profile,
          postsCaptured: posts.length,
          liveUrl: session.liveUrl,
          outPath,
        },
        null,
        2,
      ),
    );
  } finally {
    await stagehand.close();
    console.log("[scrape] session closed");
  }
}

main().catch((err) => {
  console.error("[scrape] error:", err instanceof Error ? err.message : err);
  if (err instanceof Error && err.stack) console.error(err.stack);
  process.exit(1);
});
