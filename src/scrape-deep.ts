/**
 * Deep Instagram profile scrape via a patronum account context.
 *
 * Collects, with incremental checkpointing + self-healing fallbacks:
 *   - posts: real permalink URLs + thumbnail image URLs (DOM-read, reliable)
 *   - per-post: real caption, like count, comments (commenter username + URL + text)
 *   - per-post likers (username + URL) where Instagram exposes them
 *   - followers list (capped) and following list
 *
 * Strategy:
 *   - DOM extraction (page.evaluate) for structural data — URLs, image src,
 *     modal user rows. Cache-free, cheap, resilient to LLM drift.
 *   - Stagehand extract (LLM, cached via cacheDir) as fallback for caption/
 *     comments so it self-heals when Instagram's DOM changes.
 *   - Writes the output JSON after every post and every phase, so a mid-run
 *     Instagram checkpoint keeps whatever was already collected.
 *
 * Usage:
 *   bun run scrape:deep -- --target itsthegrowthgod
 *   bun run scrape:deep -- --target itsthegrowthgod --user vaehtg2025 \
 *       --posts 12 --comments 50 --likers 100 --followers 2000 --following 6000
 *   bun run scrape:deep -- --target X --phases posts,comments,followers
 *
 * Read-only: visits public surfaces + opens modals. No follow/like/comment.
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
const ALL_PHASES = ["posts", "comments", "likers", "following", "followers"] as const;
type Phase = (typeof ALL_PHASES)[number];

type Args = {
  target?: string;
  user?: string;
  posts: number;
  comments: number;
  likers: number;
  followers: number;
  following: number;
  phases: Phase[];
};

function parseArgs(argv: string[]): Args {
  const out: Args = {
    posts: 12,
    comments: 50,
    likers: 100,
    followers: 2000,
    following: 6000,
    phases: [...ALL_PHASES],
  };
  const num = (v: string | undefined, d: number) => {
    const n = Number(v);
    return Number.isFinite(n) ? n : d;
  };
  for (let i = 0; i < argv.length; i++) {
    const a = argv[i]!;
    const val = () => argv[++i];
    const eq = (p: string) => (a.startsWith(p) ? a.slice(p.length) : undefined);
    if (a === "--target" || a === "-t") out.target = val();
    else if (eq("--target=")) out.target = eq("--target=");
    else if (a === "--user" || a === "-u") out.user = val();
    else if (eq("--user=")) out.user = eq("--user=");
    else if (a === "--posts") out.posts = num(val(), out.posts);
    else if (eq("--posts=")) out.posts = num(eq("--posts="), out.posts);
    else if (a === "--comments") out.comments = num(val(), out.comments);
    else if (eq("--comments=")) out.comments = num(eq("--comments="), out.comments);
    else if (a === "--likers") out.likers = num(val(), out.likers);
    else if (eq("--likers=")) out.likers = num(eq("--likers="), out.likers);
    else if (a === "--followers") out.followers = num(val(), out.followers);
    else if (eq("--followers=")) out.followers = num(eq("--followers="), out.followers);
    else if (a === "--following") out.following = num(val(), out.following);
    else if (eq("--following=")) out.following = num(eq("--following="), out.following);
    else if (a === "--phases" || eq("--phases=")) {
      const raw = a === "--phases" ? val() : eq("--phases=");
      out.phases = String(raw ?? "")
        .split(",")
        .map((s) => s.trim())
        .filter((s): s is Phase => (ALL_PHASES as readonly string[]).includes(s));
    }
  }
  return out;
}

function sessionIdOf(sh: Stagehand): string {
  return (
    (sh as { browserbaseSessionID?: string }).browserbaseSessionID ??
    (sh as { browserbaseSessionId?: string }).browserbaseSessionId ??
    "unknown"
  );
}

const sleep = (ms: number) => new Promise((r) => setTimeout(r, ms));

/** Halt signal: Instagram bounced us to login/checkpoint — stop and save partial. */
class HaltError extends Error {}

type PageLike = {
  goto: (url: string, opts?: Record<string, unknown>) => Promise<unknown>;
  url: () => string;
  evaluate: (fn: string) => Promise<unknown>;
  keyPress?: (k: string) => Promise<void>;
  keyboard?: { press?: (k: string) => Promise<void> };
};

async function safeGoto(page: PageLike, url: string, waitMs = 2800) {
  try {
    await page.goto(url, { waitUntil: "domcontentloaded", timeoutMs: 45_000 });
  } catch (err) {
    const msg = err instanceof Error ? err.message : String(err);
    console.log(`[deep] nav wait: ${msg} (url=${page.url()})`);
    if (!page.url() || page.url() === "about:blank") throw err;
  }
  await sleep(waitMs);
  const kind = classifyPageByUrl(page.url());
  if (kind === "login" || kind === "totp" || kind === "checkpoint") {
    throw new HaltError(`Instagram gate hit (state=${kind}, url=${page.url()})`);
  }
}

/** Run an evaluate whose body returns JSON.stringify(...); parse it in Node. */
async function evalJson<T>(page: PageLike, body: string, fallback: T): Promise<T> {
  try {
    const raw = await page.evaluate(`(() => { ${body} })()`);
    return JSON.parse(String(raw)) as T;
  } catch (err) {
    console.log(`[deep] evalJson failed: ${err instanceof Error ? err.message : err}`);
    return fallback;
  }
}

async function withRetry<T>(
  label: string,
  fn: () => Promise<T>,
  tries = 3,
  baseMs = 1500,
): Promise<T | null> {
  for (let attempt = 1; attempt <= tries; attempt++) {
    try {
      return await fn();
    } catch (err) {
      if (err instanceof HaltError) throw err; // never retry through a checkpoint
      const msg = err instanceof Error ? err.message : String(err);
      console.log(`[deep] ${label} attempt ${attempt}/${tries} failed: ${msg}`);
      if (attempt < tries) await sleep(baseMs * attempt);
    }
  }
  console.log(`[deep] ${label} gave up after ${tries} tries`);
  return null;
}

// ── DOM snippets (return JSON strings) ──────────────────────────────────────

const JS_GRID_POSTS = `
  const seen = {}, out = [];
  const links = [...document.querySelectorAll('a[href*="/p/"], a[href*="/reel/"]')];
  for (const a of links) {
    const href = a.getAttribute('href') || '';
    const m = href.match(/\\/(p|reel)\\/([^/?]+)/);
    if (!m) continue;
    const shortcode = m[2];
    if (seen[shortcode]) continue; seen[shortcode] = 1;
    const img = a.querySelector('img');
    out.push({
      shortcode, type: m[1],
      url: 'https://www.instagram.com/' + m[1] + '/' + shortcode + '/',
      img: img ? (img.getAttribute('src') || '') : '',
      alt: img ? (img.getAttribute('alt') || '') : '',
    });
  }
  return JSON.stringify(out);
`;

const JS_DIALOG_SCROLL = `
  const dialogs = document.querySelectorAll('div[role="dialog"]');
  const dlg = dialogs[dialogs.length - 1];
  if (!dlg) return JSON.stringify({ ok: false, h: 0 });
  // Scroll every overflow container in the dialog — Instagram's virtualized
  // list sometimes loads via a container other than the tallest one.
  let maxH = 0, scrolled = 0;
  for (const el of dlg.querySelectorAll('div')) {
    const oy = getComputedStyle(el).overflowY;
    if ((oy === 'auto' || oy === 'scroll') && el.scrollHeight > el.clientHeight + 20) {
      el.scrollTop = el.scrollHeight;
      scrolled++;
      if (el.scrollHeight > maxH) maxH = el.scrollHeight;
    }
  }
  // Pull the last rendered row into view to force the next lazy batch.
  const links = dlg.querySelectorAll('a[role="link"]');
  if (links.length) { try { links[links.length - 1].scrollIntoView({ block: 'end' }); } catch (e) {} }
  return JSON.stringify({ ok: scrolled > 0 || links.length > 0, h: maxH });
`;

const JS_DIALOG_USERS = `
  const dialogs = document.querySelectorAll('div[role="dialog"]');
  const dlg = dialogs[dialogs.length - 1];
  if (!dlg) return JSON.stringify([]);
  const seen = {}, rows = [];
  for (const a of dlg.querySelectorAll('a[role="link"], a[href]')) {
    const href = a.getAttribute('href') || '';
    if (!/^\\/[A-Za-z0-9._]+\\/$/.test(href)) continue;
    const u = href.replace(/\\//g, '');
    if (!u || seen[u]) continue; seen[u] = 1;
    let fullName = '';
    try {
      const box = a.closest('div[role="none"]') || a.closest('li') || a.parentElement;
      const txt = (box && box.innerText ? box.innerText : '').split('\\n').map(s => s.trim()).filter(Boolean);
      fullName = (txt.find(t => t.toLowerCase() !== u.toLowerCase() && t !== 'Follow' && t !== 'Following' && t !== 'Remove') || '');
    } catch (e) {}
    rows.push({ username: u, url: 'https://www.instagram.com/' + u + '/', fullName });
  }
  return JSON.stringify(rows);
`;

const JS_POST_LIKECOUNT = `
  let n = '';
  const a = document.querySelector('a[href$="/liked_by/"]');
  if (a && a.innerText) n = a.innerText.trim();
  if (!n) {
    const secs = [...document.querySelectorAll('section, span')].map(e => (e.innerText||'').trim());
    const hit = secs.find(t => /^[0-9.,]+\\s*(likes|like)$/i.test(t) || /liked by/i.test(t));
    if (hit) n = hit;
  }
  return JSON.stringify({ likeCountText: n });
`;

// ── Modal user harvester (followers / following / likers) ───────────────────

type UserRow = { username: string; url: string; fullName?: string };

const JS_DIALOG_PRESENT = `return JSON.stringify({ present: document.querySelectorAll('div[role="dialog"]').length > 0 });`;

/**
 * Open a count modal (followers / following / likers) by CLICKING the count
 * link via Stagehand observe→act. Deep-linking /followers/ etc. no longer
 * mounts the dialog; clicking does. observe/act is cached (cacheDir) and
 * self-heals across Instagram DOM changes. Returns true if a dialog appeared.
 */
async function openCountModal(
  stagehand: Stagehand,
  page: PageLike,
  instruction: string,
  label: string,
): Promise<boolean> {
  const already = await evalJson<{ present: boolean }>(page, JS_DIALOG_PRESENT, { present: false });
  if (already.present) return true;
  await withRetry(
    `open ${label} modal`,
    async () => {
      const actions = await stagehand.observe(instruction);
      if (!actions.length) throw new Error("count link not found");
      await stagehand.act(actions[0]!);
      await sleep(3800);
      const present = await evalJson<{ present: boolean }>(page, JS_DIALOG_PRESENT, { present: false });
      if (!present.present) throw new Error("dialog did not appear");
      return true;
    },
    2,
  );
  const present = await evalJson<{ present: boolean }>(page, JS_DIALOG_PRESENT, { present: false });
  return present.present;
}

async function harvestDialogUsers(
  page: PageLike,
  cap: number,
  label: string,
): Promise<{ users: UserRow[]; hitCap: boolean }> {
  const byUser = new Map<string, UserRow>();
  let idle = 0;
  const maxIdle = 12; // large lists lazy-load slowly; tolerate stalls before giving up
  let lastCount = 0;
  const maxLoops = 2000;

  for (let loop = 0; loop < maxLoops; loop++) {
    const batch = await evalJson<UserRow[]>(page, JS_DIALOG_USERS, []);
    for (const u of batch) {
      if (!byUser.has(u.username)) {
        byUser.set(u.username, {
          username: u.username,
          url: u.url,
          ...(u.fullName ? { fullName: u.fullName } : {}),
        });
      }
    }
    if (byUser.size >= cap) {
      console.log(`[deep] ${label}: reached cap ${cap}`);
      return { users: [...byUser.values()].slice(0, cap), hitCap: true };
    }
    if (byUser.size === lastCount) {
      idle++;
      if (idle >= maxIdle) {
        console.log(`[deep] ${label}: list exhausted at ${byUser.size}`);
        break;
      }
    } else {
      idle = 0;
      lastCount = byUser.size;
      if (loop % 5 === 0) console.log(`[deep] ${label}: ${byUser.size} collected…`);
    }
    const scroll = await evalJson<{ ok: boolean }>(page, JS_DIALOG_SCROLL, { ok: false });
    if (!scroll.ok) {
      idle++;
      if (idle >= maxIdle) break;
    }
    await sleep(1100);
  }
  return { users: [...byUser.values()].slice(0, cap), hitCap: false };
}

// ── LLM extract schemas (self-healing fallback) ─────────────────────────────

const PostDetailSchema = z.object({
  caption: z.string().optional().describe("the full written caption text of the post, verbatim"),
  likeCount: z.string().optional().describe("the like count as displayed, e.g. '1,204' or '2.3K'"),
  comments: z
    .array(
      z.object({
        username: z.string().describe("the commenter's @handle without the @"),
        text: z.string().describe("the comment text"),
      }),
    )
    .describe("visible top-level comments in display order"),
});

// ── Output writer (incremental checkpoint) ──────────────────────────────────

type Payload = {
  ok: boolean;
  target: string;
  scrapedBy: string;
  sessionId: string;
  liveUrl: string;
  didLogin: boolean;
  scrapedAt: string;
  profileUrl: string;
  phases: Phase[];
  caps: Pick<Args, "posts" | "comments" | "likers" | "followers" | "following">;
  status: Record<string, string>;
  profile?: unknown;
  posts: Array<Record<string, unknown>>;
  following?: { count: number; hitCap: boolean; users: UserRow[] };
  followers?: { count: number; hitCap: boolean; users: UserRow[] };
  halted?: string;
};

function makeWriter(outPath: string, payload: Payload) {
  return () => {
    payload.scrapedAt = new Date().toISOString();
    writeFileSync(outPath, JSON.stringify(payload, null, 2), "utf8");
  };
}

// ── Login (context reuse) ───────────────────────────────────────────────────

async function ensureLoggedIn(user?: string) {
  const account = getAccount(user);
  let contextId = getContextId(account.user);
  let didLogin = false;
  if (!contextId) {
    console.log(`[deep] no context for ${account.user}; full login…`);
    const login = await loginInstagram(account);
    contextId = login.contextId;
    didLogin = true;
  }
  const longSession = { sessionTimeoutSeconds: 3600, keepAlive: true as const };
  let stagehand = createStagehand({ contextId, ...longSession });
  await stagehand.init();
  let page = stagehand.context.pages()[0]! as unknown as PageLike;
  console.log(`[deep] live view: ${sessionLiveUrl(stagehand)}`);
  console.log(`[deep] acting as @${account.user} (context ${contextId})`);

  await safeGoto(page, "https://www.instagram.com/").catch(() => {});
  const kind = classifyPageByUrl(page.url());
  const looksLoggedIn =
    kind === "home" ||
    (kind !== "login" && kind !== "totp" && kind !== "checkpoint" &&
      !page.url().toLowerCase().includes("/accounts/login"));

  if (!looksLoggedIn) {
    console.log(`[deep] context cold (state=${kind ?? "unknown"}); re-login…`);
    await stagehand.close();
    const login = await loginInstagram(account);
    didLogin = true;
    contextId = login.contextId;
    stagehand = createStagehand({ contextId, ...longSession });
    await stagehand.init();
    page = stagehand.context.pages()[0]! as unknown as PageLike;
    await safeGoto(page, "https://www.instagram.com/");
  }
  return { account, stagehand, contextId, liveUrl: sessionLiveUrl(stagehand), didLogin, page };
}

// ── Per-post detail (caption + likes + comments + likers) ───────────────────

async function loadMoreComments(stagehand: Stagehand, rounds: number) {
  for (let i = 0; i < rounds; i++) {
    try {
      const actions = await stagehand.observe(
        "find the button to load or view more comments on this post",
      );
      if (!actions.length) break;
      await stagehand.act(actions[0]!);
      await sleep(1400);
    } catch {
      break;
    }
  }
}

async function scrapePostDetail(
  stagehand: Stagehand,
  page: PageLike,
  post: { url: string; shortcode: string },
  caps: { comments: number; likers: number },
  wantLikers: boolean,
) {
  await safeGoto(page, post.url, 3000);

  // like count via DOM (cheap), fallback filled by LLM extract below
  const likeDom = await evalJson<{ likeCountText: string }>(page, JS_POST_LIKECOUNT, {
    likeCountText: "",
  });

  // Nudge more comments into the DOM (cached acts), then LLM extract for
  // caption + comments — resilient to Instagram's shifting comment markup.
  if (caps.comments > 12) await loadMoreComments(stagehand, 4);

  const detail = await withRetry(
    `post ${post.shortcode} detail`,
    () =>
      stagehand.extract(
        `Extract this Instagram post's real written caption, its like count as displayed, and up to ${caps.comments} visible comments. For each comment give the commenter's username (handle without @) and the comment text. Ignore the caption itself as a comment.`,
        PostDetailSchema,
      ) as Promise<z.infer<typeof PostDetailSchema>>,
    2,
  );

  const comments = (detail?.comments ?? []).slice(0, caps.comments).map((c) => ({
    username: c.username.replace(/^@/, ""),
    url: `https://www.instagram.com/${c.username.replace(/^@/, "")}/`,
    text: c.text,
  }));

  // Likers modal (often hidden — degrade gracefully)
  let likers: { available: boolean; count: number; hitCap: boolean; users: UserRow[] } = {
    available: false,
    count: 0,
    hitCap: false,
    users: [],
  };
  if (wantLikers && caps.likers > 0) {
    try {
      const opened = await openCountModal(
        stagehand,
        page,
        "click the likes count or the 'liked by' link on this post to open the list of people who liked it",
        `likers ${post.shortcode}`,
      );
      if (opened) {
        const harvested = await harvestDialogUsers(page, caps.likers, `likers ${post.shortcode}`);
        likers = {
          available: harvested.users.length > 0,
          count: harvested.users.length,
          hitCap: harvested.hitCap,
          users: harvested.users,
        };
      } else {
        console.log(`[deep] likers ${post.shortcode}: no modal (hidden by IG)`);
      }
    } catch (err) {
      if (err instanceof HaltError) throw err;
      console.log(`[deep] likers ${post.shortcode} failed: ${err instanceof Error ? err.message : err}`);
    }
  }

  return {
    shortcode: post.shortcode,
    url: post.url,
    caption: detail?.caption ?? "",
    likeCount: detail?.likeCount || likeDom.likeCountText || "",
    commentCount: comments.length,
    comments,
    likers,
  };
}

// ── Main ────────────────────────────────────────────────────────────────────

async function main() {
  const args = parseArgs(process.argv.slice(2));
  const target = (args.target ?? "").replace(/^@/, "").trim();
  if (!target) {
    console.error("Missing --target. Usage: bun run scrape:deep -- --target USERNAME");
    process.exit(2);
  }
  if (!args.phases.length) args.phases = [...ALL_PHASES];

  const session = await ensureLoggedIn(args.user);
  const { stagehand, account, page } = session;
  const profileUrl = `https://www.instagram.com/${target}/`;

  const outDir = resolve(root, "data");
  mkdirSync(outDir, { recursive: true });
  const stamp = new Date().toISOString().replace(/[:.]/g, "-");
  const outPath = resolve(outDir, `deep-${target}-${stamp}.json`);

  const payload: Payload = {
    ok: false,
    target,
    scrapedBy: account.user,
    sessionId: sessionIdOf(stagehand),
    liveUrl: session.liveUrl,
    didLogin: session.didLogin,
    scrapedAt: new Date().toISOString(),
    profileUrl,
    phases: args.phases,
    caps: {
      posts: args.posts,
      comments: args.comments,
      likers: args.likers,
      followers: args.followers,
      following: args.following,
    },
    status: {},
    posts: [],
  };
  const save = makeWriter(outPath, payload);
  console.log(`[deep] output: ${outPath}`);
  console.log(`[deep] phases: ${args.phases.join(", ")}`);

  try {
    // Profile header (reuse the shallow extract shape inline)
    await safeGoto(page, profileUrl, 3000);
    const ProfileSchema = z.object({
      username: z.string(),
      fullName: z.string().optional(),
      bio: z.string().optional(),
      followers: z.string().optional(),
      following: z.string().optional(),
      postsCount: z.string().optional(),
      isPrivate: z.boolean().optional(),
      isVerified: z.boolean().optional(),
    });
    payload.profile = await withRetry(
      "profile header",
      () =>
        stagehand.extract(
          "Extract this Instagram profile header: username, display name, bio, and the three counts (posts, followers, following) as displayed. isPrivate true if private, isVerified true if blue check.",
          ProfileSchema,
        ),
      2,
    );
    save();
    const priv = (payload.profile as { isPrivate?: boolean } | undefined)?.isPrivate === true;
    if (priv) {
      console.log("[deep] private account — grid/lists likely inaccessible; attempting anyway");
    }

    // Phase: posts (URLs + images) — DOM read, scroll to load the grid
    let gridPosts: Array<{ shortcode: string; type: string; url: string; img: string; alt: string }> = [];
    if (args.phases.includes("posts") || args.phases.includes("comments") || args.phases.includes("likers")) {
      for (let s = 0; s < 6; s++) {
        gridPosts = await evalJson(page, JS_GRID_POSTS, gridPosts);
        if (gridPosts.length >= args.posts) break;
        await page.evaluate(`window.scrollBy(0, 1400)`).catch(() => {});
        await sleep(1300);
      }
      gridPosts = gridPosts.slice(0, args.posts);
      payload.posts = gridPosts.map((p) => ({ ...p, comments: [], likers: { available: false, users: [] } }));
      payload.status.posts = `ok:${gridPosts.length}`;
      console.log(`[deep] posts: ${gridPosts.length} URLs + images captured`);
      save();
    }

    // Phase: comments (+ caption + likes) and likers, per post
    const wantComments = args.phases.includes("comments");
    const wantLikers = args.phases.includes("likers");
    if (wantComments || wantLikers) {
      for (let i = 0; i < gridPosts.length; i++) {
        const p = gridPosts[i]!;
        console.log(`[deep] post ${i + 1}/${gridPosts.length} — ${p.url}`);
        const detail = await withRetry(
          `post ${p.shortcode}`,
          () =>
            scrapePostDetail(
              stagehand,
              page,
              p,
              { comments: wantComments ? args.comments : 0, likers: wantLikers ? args.likers : 0 },
              wantLikers,
            ),
          2,
        );
        if (detail) {
          payload.posts[i] = { ...p, ...detail };
          console.log(
            `[deep]   caption=${detail.caption ? "yes" : "no"} likes=${detail.likeCount || "?"} comments=${detail.commentCount} likers=${detail.likers.count}${detail.likers.available ? "" : " (hidden)"}`,
          );
        }
        save();
      }
      payload.status.comments = wantComments ? "ok" : "skipped";
      payload.status.likers = wantLikers ? "ok" : "skipped";
    }

    // Phase: following (click count → modal → harvest)
    if (args.phases.includes("following")) {
      console.log(`[deep] following: opening modal (cap ${args.following})`);
      await safeGoto(page, profileUrl, 2600);
      const opened = await openCountModal(
        stagehand,
        page,
        "click the 'following' count link to open the following list modal",
        "following",
      );
      if (opened) {
        const following = await harvestDialogUsers(page, args.following, "following");
        payload.following = { count: following.users.length, hitCap: following.hitCap, users: following.users };
        payload.status.following = `ok:${following.users.length}${following.hitCap ? "(capped)" : ""}`;
        console.log(`[deep] following: ${following.users.length} collected`);
      } else {
        payload.following = { count: 0, hitCap: false, users: [] };
        payload.status.following = "modal-not-opened";
        console.log("[deep] following: modal did not open");
      }
      save();
    }

    // Phase: followers (click count → modal → harvest, capped)
    if (args.phases.includes("followers")) {
      console.log(`[deep] followers: opening modal (cap ${args.followers})`);
      await safeGoto(page, profileUrl, 2600);
      const opened = await openCountModal(
        stagehand,
        page,
        "click the 'followers' count link to open the followers list modal",
        "followers",
      );
      if (opened) {
        const followers = await harvestDialogUsers(page, args.followers, "followers");
        payload.followers = { count: followers.users.length, hitCap: followers.hitCap, users: followers.users };
        payload.status.followers = `ok:${followers.users.length}${followers.hitCap ? "(capped)" : ""}`;
        console.log(`[deep] followers: ${followers.users.length} collected${followers.hitCap ? " (hit cap)" : ""}`);
      } else {
        payload.followers = { count: 0, hitCap: false, users: [] };
        payload.status.followers = "modal-not-opened";
        console.log("[deep] followers: modal did not open");
      }
      save();
    }

    payload.ok = true;
    save();
    console.log(`\n[deep] DONE → ${outPath}`);
    console.log(JSON.stringify({ ok: true, target, status: payload.status, outPath }, null, 2));
  } catch (err) {
    if (err instanceof HaltError) {
      payload.halted = err.message;
      save();
      console.log(`\n[deep] HALTED (partial saved): ${err.message}`);
      console.log(JSON.stringify({ ok: false, halted: err.message, status: payload.status, outPath }, null, 2));
    } else {
      payload.halted = err instanceof Error ? err.message : String(err);
      save();
      throw err;
    }
  } finally {
    await stagehand.close();
    console.log("[deep] session closed");
  }
}

main().catch((err) => {
  console.error("[deep] error:", err instanceof Error ? err.message : err);
  if (err instanceof Error && err.stack) console.error(err.stack);
  process.exit(1);
});
