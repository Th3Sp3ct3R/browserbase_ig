/**
 * Like Instagram media via authenticated Browserbase page (in-page fetch).
 *
 * Reuses the existing Patronum context/auth flow. Hits Instagram's web
 * like endpoint directly from the authenticated page — no LLM, no clicks.
 *
 * Usage:
 *   bun run like -- --media 1234567890_47119281269
 *   bun run like -- --media 1234567890_47119281269 --target itsthegrowthgod --user vaehtg2025
 *   bun run like -- --from-file data/api-itsthegrowthgod-*.json
 *   bun run like -- --from-file data/api-itsthegrowthgod-*.json --limit 3 --delay 300
 *
 * Options:
 *   --media, -m ID       Instagram compound media ID (media_pk_owner_pk)
 *   --target, -t NAME    Username to scrape posts from (gets latest posts, then likes them)
 *   --user, -u NAME      Acting account from accounts.json (default: first)
 *   --from-file PATH     Read media IDs from a scrape output file
 *   --limit N            Max likes (default: 1 when using --target or --from-file)
 *   --delay N            Min seconds between likes (default: 5)
 *   --delay-max N        Max seconds between likes (default: delay * 3)
 *   --dry-run            Resolve media IDs but don't actually like
 */
import "./load-env.js";
import { writeFileSync, mkdirSync, readFileSync } from "node:fs";
import { resolve, dirname } from "node:path";
import { fileURLToPath } from "node:url";
import { getAccount } from "./accounts.js";
import { getContextId } from "./contexts.js";
import { createStagehand, sessionLiveUrl } from "./stagehand.js";
import { classifyPageByUrl, loginInstagram } from "./instagram/login.js";

const root = resolve(dirname(fileURLToPath(import.meta.url)), "..");
const IG_APP_ID = "936619743392459";

type Args = {
  media?: string;
  target?: string;
  user?: string;
  fromFile?: string;
  limit: number;
  delay: number;
  delayMax: number;
  dryRun: boolean;
};

function parseArgs(argv: string[]): Args {
  const out: Args = { limit: 0, delay: 5, delayMax: 0, dryRun: false };
  const num = (v: string | undefined, d: number) => {
    const n = Number(v);
    return Number.isFinite(n) ? n : d;
  };
  for (let i = 0; i < argv.length; i++) {
    const a = argv[i]!;
    const val = () => argv[++i];
    const eq = (p: string) => (a.startsWith(p) ? a.slice(p.length) : undefined);
    if (a === "--media" || a === "-m") out.media = val();
    else if (eq("--media=")) out.media = eq("--media=");
    else if (a === "--target" || a === "-t") out.target = val();
    else if (eq("--target=")) out.target = eq("--target=");
    else if (a === "--user" || a === "-u") out.user = val();
    else if (eq("--user=")) out.user = eq("--user=");
    else if (a === "--from-file") out.fromFile = val();
    else if (eq("--from-file=")) out.fromFile = eq("--from-file=");
    else if (a === "--limit") out.limit = num(val(), 0);
    else if (eq("--limit=")) out.limit = num(eq("--limit="), 0);
    else if (a === "--delay") out.delay = num(val(), 5);
    else if (eq("--delay=")) out.delay = num(eq("--delay="), 5);
    else if (a === "--delay-max") out.delayMax = num(val(), 0);
    else if (eq("--delay-max=")) out.delayMax = num(eq("--delay-max="), 0);
    else if (a === "--dry-run") out.dryRun = true;
  }
  if (out.delayMax <= 0) out.delayMax = out.delay * 3;
  return out;
}

const sleep = (ms: number) => new Promise((r) => setTimeout(r, ms));
function rand(min: number, max: number) {
  return Math.floor(Math.random() * (max - min + 1)) + min;
}

type PageLike = {
  goto: (url: string, opts?: Record<string, unknown>) => Promise<unknown>;
  url: () => string;
  evaluate: (fn: string) => Promise<unknown>;
};

// ── Login (context reuse from scrape scripts) ────────────────────────────────

async function ensureLoggedIn(user?: string) {
  const account = getAccount(user);
  let contextId = getContextId(account.user);
  let didLogin = false;

  if (!contextId) {
    console.log(`[like] no context for ${account.user}; full login…`);
    const login = await loginInstagram(account);
    contextId = login.contextId;
    didLogin = true;
  }

  const longSession = { sessionTimeoutSeconds: 1800, keepAlive: true as const };
  let stagehand = createStagehand({ contextId, ...longSession });
  await stagehand.init();
  let page = stagehand.context.pages()[0]! as unknown as PageLike;
  console.log(`[like] live view: ${sessionLiveUrl(stagehand)}`);
  console.log(`[like] acting as @${account.user} (context ${contextId})`);

  try {
    await page.goto("https://www.instagram.com/", { waitUntil: "domcontentloaded", timeoutMs: 45_000 });
  } catch { /* tolerate SPA load races */ }
  await sleep(2500);

  const kind = classifyPageByUrl(page.url());
  const looksLoggedIn =
    kind === "home" ||
    (kind !== "login" && kind !== "totp" && kind !== "checkpoint" &&
      !page.url().toLowerCase().includes("/accounts/login"));

  if (!looksLoggedIn) {
    console.log(`[like] context cold (state=${kind ?? "unknown"}); re-login…`);
    await stagehand.close();
    const login = await loginInstagram(account);
    didLogin = true;
    contextId = login.contextId;
    stagehand = createStagehand({ contextId, ...longSession });
    await stagehand.init();
    page = stagehand.context.pages()[0]! as unknown as PageLike;
    try {
      await page.goto("https://www.instagram.com/", { waitUntil: "domcontentloaded", timeoutMs: 45_000 });
    } catch { /* tolerate */ }
    await sleep(2500);
  }

  return { account, stagehand, contextId, liveUrl: sessionLiveUrl(stagehand), didLogin, page };
}

// ── In-page like via Instagram web API ───────────────────────────────────────

type LikeResult = { ok: boolean; status: number; body: string };

async function likeMedia(page: PageLike, mediaId: string, shortcode: string): Promise<LikeResult> {
  // Navigate to the post page first to ensure session/csrf cookies are fresh
  const postUrl = `https://www.instagram.com/p/${shortcode}/`;
  try {
    await page.goto(postUrl, { waitUntil: "domcontentloaded", timeoutMs: 30_000 });
  } catch { /* tolerate */ }
  await sleep(2000);

  const js = `(async () => {
    const csrf = (document.cookie.match(/csrftoken=([^;]+)/) || [])[1] || '';
    try {
      const res = await fetch('/api/v1/media/${mediaId}/like/', {
        method: 'POST',
        headers: {
          'x-ig-app-id': '${IG_APP_ID}',
          'x-csrftoken': csrf,
          'x-requested-with': 'XMLHttpRequest',
          'accept': '*/*',
          'content-type': 'application/x-www-form-urlencoded',
        },
        credentials: 'include',
      });
      const body = await res.text();
      return JSON.stringify({ status: res.status, ok: res.ok, body });
    } catch (e) {
      return JSON.stringify({ status: -1, ok: false, body: String((e && e.message) || e) });
    }
  })()`;

  let parsed: { status: number; ok: boolean; body: string };
  try {
    parsed = JSON.parse(String(await page.evaluate(js)));
  } catch (e) {
    return { ok: false, status: -2, body: e instanceof Error ? e.message : String(e) };
  }
  return parsed;
}

// ── Resolve media IDs from a profile (reuse scrape-api pattern) ──────────────

async function fetchProfilePosts(page: PageLike, target: string, count: number): Promise<string[]> {
  // Extract userId from profile page HTML
  try {
    await page.goto(`https://www.instagram.com/${target}/`, { waitUntil: "domcontentloaded", timeoutMs: 45_000 });
  } catch { /* tolerate */ }
  await sleep(3000);

  const userId = await extractUserId(page);
  if (!userId) {
    console.log("[like] could not extract userId — profile may be private or not found");
    return [];
  }

  // Fetch posts
  const mediaIds: string[] = [];
  let maxId = "";
  while (mediaIds.length < count) {
    const path =
      `/api/v1/feed/user/${userId}/?count=${Math.min(33, count)}` +
      (maxId ? `&max_id=${encodeURIComponent(maxId)}` : "");
    const r = await apiGet(page, path);
    if (!r.ok || !r.json) break;
    const items: any[] = r.json.items ?? [];
    for (const it of items) {
      const id = String(it.pk);
      if (id && !mediaIds.includes(id)) {
        mediaIds.push(id);
      }
      if (mediaIds.length >= count) break;
    }
    if (!r.json.more_available || !r.json.next_max_id) break;
    maxId = String(r.json.next_max_id);
    await sleep(600);
  }
  return mediaIds.slice(0, count);
}

async function extractUserId(page: PageLike): Promise<string> {
  try {
    const raw = String(await page.evaluate(`
      (() => {
        const html = document.documentElement.innerHTML;
        var pats = [/"user_id":"(\\d+)"/, /"profilePage_(\\d+)"/, /instagram:\\\\/\\\\/user\\\\?username=[^&]+&userID=(\\d+)/];
        for (var i = 0; i < pats.length; i++) { var m = html.match(pats[i]); if (m) return JSON.stringify({ id: m[1] }); }
        return JSON.stringify({ id: '' });
      })()
    `));
    return JSON.parse(raw).id ?? "";
  } catch {
    return "";
  }
}

type ApiResult = { ok: boolean; status: number; json: any | null };

async function apiGet(page: PageLike, path: string, tries = 3): Promise<ApiResult> {
  for (let attempt = 1; attempt <= tries; attempt++) {
    const js = `(async () => {
      const csrf = (document.cookie.match(/csrftoken=([^;]+)/) || [])[1] || '';
      try {
        const res = await fetch(${JSON.stringify(path)}, {
          headers: {
            'x-ig-app-id': '${IG_APP_ID}',
            'x-csrftoken': csrf,
            'x-requested-with': 'XMLHttpRequest',
            'accept': '*/*',
          },
          credentials: 'include',
        });
        const body = await res.text();
        return JSON.stringify({ status: res.status, ok: res.ok, body });
      } catch (e) {
        return JSON.stringify({ status: -1, ok: false, body: String((e && e.message) || e) });
      }
    })()`;
    let parsed: { status: number; ok: boolean; body: string };
    try {
      parsed = JSON.parse(String(await page.evaluate(js)));
    } catch {
      parsed = { status: -2, ok: false, body: "eval failed" };
    }
    if (parsed.ok) {
      try {
        return { ok: true, status: parsed.status, json: JSON.parse(parsed.body) };
      } catch {
        return { ok: false, status: parsed.status, json: null };
      }
    }
    if (parsed.status === 429 || parsed.status >= 500) {
      await sleep(3000 * attempt);
      continue;
    }
    return { ok: false, status: parsed.status, json: null };
  }
  return { ok: false, status: -1, json: null };
}

// ── Read media IDs from scrape output file ───────────────────────────────────

function readMediaIdsFromFile(filePath: string): { items: Array<{ id: string; shortcode?: string }>; ownerUserId?: string } {
  const data = JSON.parse(readFileSync(filePath, "utf8"));
  const items: Array<{ id: string; shortcode?: string }> = [];
  const seen = new Set<string>();

  const ownerUserId = data.profile?.userId as string | undefined;

  const add = (id: string, sc?: string) => {
    if (!id || seen.has(id)) return;
    seen.add(id);
    items.push({ id, shortcode: sc });
  };

  if (data.posts && Array.isArray(data.posts)) {
    for (const p of data.posts) {
      let mid = String(p.mediaId ?? "");
      const sc = String(p.shortcode ?? "");
      if (mid) {
        if (!mid.includes("_") && ownerUserId) mid = `${mid}_${ownerUserId}`;
        add(mid, sc || mid.split("_")[0]);
      } else if (sc) {
        add(sc, sc);
      } else if (p.url) {
        const m = String(p.url).match(/\/p\/([A-Za-z0-9_-]+)/);
        if (m) add(m[1], m[1]);
      }
    }
  }

  if (data.mediaIds && Array.isArray(data.mediaIds)) {
    for (const id of data.mediaIds) add(String(id));
  }

  return { items, ownerUserId };
}

// ── Main ────────────────────────────────────────────────────────────────────

async function main() {
  const args = parseArgs(process.argv.slice(2));

  // Gather media items
  let mediaItems: Array<{ id: string; shortcode?: string }> = [];
  if (args.media) {
    mediaItems = args.media.split(",").map((s) => ({ id: s.trim(), shortcode: s.trim() })).filter((m) => m.id);
  }

  if (args.fromFile) {
    const { items: fromFileItems } = readMediaIdsFromFile(args.fromFile);
    mediaItems.push(...fromFileItems);
  }

  const session = await ensureLoggedIn(args.user);
  const { stagehand, account, page } = session;

  // If --target given, fetch their latest posts first
  if (args.target && !args.media && !args.fromFile) {
    const count = args.limit > 0 ? args.limit : 1;
    console.log(`[like] fetching latest ${count} posts from @${args.target}…`);
    const fetchedIds = await fetchProfilePosts(page, args.target, count);
    console.log(`[like] resolved ${fetchedIds.length} media IDs from @${args.target}`);
    mediaItems = fetchedIds.map((id) => ({ id, shortcode: id.split("_")[0] }));
  }

  if (mediaItems.length === 0) {
    console.error("No media IDs. Use --media, --target, or --from-file.");
    process.exit(2);
  }

  const limit = args.limit > 0 ? Math.min(args.limit, mediaItems.length) : mediaItems.length;
  const toLike = mediaItems.slice(0, limit);

  console.log(`\n[like] ${args.dryRun ? "DRY RUN — " : ""}liking ${toLike.length} posts`);
  console.log(`[like] acting account: @${account.user}`);
  console.log(`[like] media: ${toLike.map((m) => m.id).join(", ")}`);
  console.log(`[like] delay: ${args.delay}s–${args.delayMax}s\n`);

  const results: Array<{ mediaId: string; shortcode: string; ok: boolean; status: number; body: string; likedAt: string }> = [];

  for (let i = 0; i < toLike.length; i++) {
    const item = toLike[i]!;
    const shortcode = item.shortcode || item.id.split("_")[0] || item.id;
    console.log(`[like] ${i + 1}/${toLike.length} ▶ ${item.id} (${shortcode})`);

    let result: LikeResult;
    if (args.dryRun) {
      result = { ok: true, status: 200, body: '{"dry_run":true}' };
    } else {
      result = await likeMedia(page, item.id, shortcode);
    }

    results.push({
      mediaId: item.id,
      shortcode,
      ok: result.ok,
      status: result.status,
      body: result.body.slice(0, 500),
      likedAt: new Date().toISOString(),
    });

    const icon = result.ok ? "✓" : "✗";
    console.log(`[like]   ${icon} status=${result.status} ${result.ok ? "" : result.body.slice(0, 200)}`);

    // Safety check: stop on real rate-limit / auth failures
    if (result.status === 429) {
      console.log("\n[like] ⚠ Rate limit (429) — pausing remaining likes");
      break;
    }
    if (result.status === 401 || result.status === 403) {
      console.log("\n[like] ⚠ Auth failed (401/403) — session may be expired");
      break;
    }
    if (result.status === -1 || result.status === -2) {
      console.log("\n[like] ⚠ Network/eval error — stopping");
      break;
    }

    if (i < toLike.length - 1) {
      const wait = rand(args.delay, args.delayMax);
      console.log(`[like]   waiting ${wait}s…`);
      await sleep(wait * 1000);
    }
  }

  // Write output
  const outDir = resolve(root, "data");
  mkdirSync(outDir, { recursive: true });
  const stamp = new Date().toISOString().replace(/[:.]/g, "-");
  const outPath = resolve(outDir, `likes-${stamp}.json`);

  const ok = results.filter((r) => r.ok).length;
  const payload = {
    ok: results.every((r) => r.ok),
    dryRun: args.dryRun,
    actedAs: account.user,
    target: args.target ?? null,
    total: results.length,
    ok,
    failed: results.length - ok,
    results,
  };

  writeFileSync(outPath, JSON.stringify(payload, null, 2), "utf8");
  console.log(`\n[like] ${ok}/${results.length} liked → ${outPath}`);
  console.log(JSON.stringify({ ok: true, target: args.target, liked: ok, failed: results.length - ok, outPath }, null, 2));

  await stagehand.close();
  console.log("[like] session closed");
}

main().catch((err) => {
  console.error("[like] error:", err instanceof Error ? err.message : err);
  if (err instanceof Error && err.stack) console.error(err.stack);
  process.exit(1);
});
