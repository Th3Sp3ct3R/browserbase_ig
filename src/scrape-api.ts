/**
 * Deep Instagram scrape via Instagram's internal web API, executed inside the
 * authenticated Browserbase page (same-origin fetch → session cookies applied).
 *
 * Why this exists: the UI followers modal is throttled to ~58 rows for
 * low-trust viewer accounts and refuses to paginate. The private web API
 * (/api/v1/friendships/{id}/followers/) uses real max_id cursor pagination
 * and returns far more, with no scrolling and no LLM cost.
 *
 * Collects: profile + posts (url, image, caption, like/comment counts) from a
 * single web_profile_info call; followers + following (cursor-paginated);
 * per-post comments (commenter username + URL + text) and likers.
 *
 * All requests run in-page via fetch with x-ig-app-id + x-csrftoken, credentials
 * included. Rate-limit aware: backs off on 429/5xx, throttles between pages,
 * checkpoints output to disk after every unit.
 *
 * Usage:
 *   bun run scrape:api -- --target itsthegrowthgod
 *   bun run scrape:api -- --target X --followers 5000 --following 6000 \
 *       --posts 12 --comments 100 --likers 500 --throttle 1800
 *   bun run scrape:api -- --target X --phases profile,followers,following
 *
 * Read-only: GET requests to public/authorized surfaces. No writes.
 */
import "./load-env.js";
import { writeFileSync, mkdirSync } from "node:fs";
import { resolve, dirname } from "node:path";
import { fileURLToPath } from "node:url";
import type { Stagehand } from "@browserbasehq/stagehand";
import { getAccount } from "./accounts.js";
import { getContextId } from "./contexts.js";
import { createStagehand, sessionLiveUrl } from "./stagehand.js";
import { classifyPageByUrl, loginInstagram } from "./instagram/login.js";

const root = resolve(dirname(fileURLToPath(import.meta.url)), "..");
const IG_APP_ID = "936619743392459";
const ALL_PHASES = ["profile", "stories", "comments", "likers", "following", "followers"] as const;
type Phase = (typeof ALL_PHASES)[number];

type Args = {
  target?: string;
  user?: string;
  posts: number;
  comments: number;
  likers: number;
  followers: number;
  following: number;
  throttle: number;
  phases: Phase[];
};

function parseArgs(argv: string[]): Args {
  const out: Args = {
    posts: 12,
    comments: 100,
    likers: 500,
    followers: 5000,
    following: 6000,
    throttle: 1800,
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
    else if (a === "--throttle") out.throttle = num(val(), out.throttle);
    else if (eq("--throttle=")) out.throttle = num(eq("--throttle="), out.throttle);
    else if (a === "--phases" || a.startsWith("--phases=")) {
      const raw = a === "--phases" ? val() : a.slice("--phases=".length);
      out.phases = String(raw ?? "")
        .split(",")
        .map((s) => s.trim())
        .filter((s): s is Phase => (ALL_PHASES as readonly string[]).includes(s));
    }
  }
  return out;
}

const sleep = (ms: number) => new Promise((r) => setTimeout(r, ms));

function sessionIdOf(sh: Stagehand): string {
  return (
    (sh as { browserbaseSessionID?: string }).browserbaseSessionID ??
    (sh as { browserbaseSessionId?: string }).browserbaseSessionId ??
    "unknown"
  );
}

type PageLike = {
  goto: (url: string, opts?: Record<string, unknown>) => Promise<unknown>;
  url: () => string;
  evaluate: (fn: string) => Promise<unknown>;
};

// ── In-page authenticated fetch to Instagram's web API ──────────────────────

type ApiResult = { ok: boolean; status: number; json: any | null; raw?: string };

async function apiGet(page: PageLike, path: string, tries = 4): Promise<ApiResult> {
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
    } catch (e) {
      parsed = { status: -2, ok: false, body: e instanceof Error ? e.message : String(e) };
    }

    if (parsed.ok) {
      try {
        return { ok: true, status: parsed.status, json: JSON.parse(parsed.body) };
      } catch {
        return { ok: false, status: parsed.status, json: null, raw: parsed.body };
      }
    }

    // Rate-limited or transient server error → back off and retry
    if (parsed.status === 429 || parsed.status >= 500 || parsed.status < 0) {
      const backoff = Math.min(30_000, 3_000 * attempt * attempt);
      console.log(`[api] ${parsed.status} on ${path.slice(0, 60)} — backoff ${backoff}ms (try ${attempt}/${tries})`);
      await sleep(backoff);
      continue;
    }
    // 4xx (401/403/404) — not retryable
    return { ok: false, status: parsed.status, json: null, raw: parsed.body };
  }
  return { ok: false, status: -1, json: null };
}

// ── Typed row shapes ────────────────────────────────────────────────────────

type UserRow = {
  username: string;
  url: string;
  fullName: string;
  pk: string;
  isPrivate?: boolean;
  isVerified?: boolean;
};

type CommentRow = { username: string; url: string; text: string; likeCount: number; pk: string };

type PostRow = {
  mediaId: string;
  shortcode: string;
  url: string;
  isVideo: boolean;
  img: string;
  caption: string;
  likeCount: number | null;
  commentCount: number | null;
  comments?: CommentRow[];
  likers?: { available: boolean; count: number; users: UserRow[] };
};

// ── Profile + posts (single call) ───────────────────────────────────────────

const JS_EXTRACT_USER_ID = `
  const html = document.documentElement.innerHTML;
  const pats = [/"user_id":"(\\d+)"/, /"profilePage_(\\d+)"/, /"id":"(\\d+)","is_private"/, /instagram:\\/\\/user\\?username=[^&]+&userID=(\\d+)/];
  for (const p of pats) { const m = html.match(p); if (m) return JSON.stringify({ id: m[1] }); }
  return JSON.stringify({ id: '' });
`;

/**
 * Profile + posts. web_profile_info 400s for some accounts (server-side asset
 * bugs), so resolve the userId from the profile page HTML, then use the stable
 * users/{id}/info and feed/user/{id} endpoints.
 */
async function fetchProfile(page: PageLike, target: string, postsCap: number) {
  // 1. userId from the profile page HTML
  try {
    await page.goto(`https://www.instagram.com/${target}/`, { waitUntil: "domcontentloaded", timeoutMs: 45_000 });
  } catch {
    /* SPA load race — tolerate */
  }
  await sleep(3000);
  let userId = "";
  try {
    const idRes = JSON.parse(String(await page.evaluate(`(() => { ${JS_EXTRACT_USER_ID} })()`)));
    userId = String(idRes.id ?? "").trim();
  } catch {
    userId = "";
  }
  if (!userId) return { ok: false as const, status: 0, profile: null, posts: [] as PostRow[] };

  // 2. profile info
  const info = await apiGet(page, `/api/v1/users/${userId}/info/`);
  const u = info.json?.user;
  if (!info.ok || !u) return { ok: false as const, status: info.status, profile: null, posts: [] as PostRow[] };
  const profile = {
    userId,
    username: u.username,
    fullName: u.full_name ?? "",
    bio: u.biography ?? "",
    externalUrl: u.external_url ?? "",
    category: u.category ?? u.category_name ?? "",
    followers: u.follower_count ?? null,
    following: u.following_count ?? null,
    postsCount: u.media_count ?? null,
    isPrivate: !!u.is_private,
    isVerified: !!u.is_verified,
    isBusiness: !!u.is_business,
    // Public contact info — populated for business/creator accounts that publish it.
    // These fields exist on the users/{id}/info response; empty string when not set.
    contact: {
      publicEmail: u.public_email || "",
      publicPhone: u.public_phone_number || "",
      publicPhoneCountryCode: u.public_phone_country_code || "",
      contactPhone: u.contact_phone_number || "",
      businessContactMethod: u.business_contact_method || "",
      whatsappLinked: !!u.is_whatsapp_linked,
      cityName: u.city_name || "",
      addressStreet: u.address_street || "",
      zip: u.zip || "",
      latitude: u.latitude ?? null,
      longitude: u.longitude ?? null,
    },
  };

  // 3. posts via the user feed (paginated)
  const posts: PostRow[] = [];
  let maxId = "";
  while (posts.length < postsCap) {
    const path =
      `/api/v1/feed/user/${userId}/?count=${Math.min(33, postsCap)}` +
      (maxId ? `&max_id=${encodeURIComponent(maxId)}` : "");
    const fr = await apiGet(page, path);
    if (!fr.ok || !fr.json) break;
    const items: any[] = fr.json.items ?? [];
    for (const it of items) {
      const img =
        it.image_versions2?.candidates?.[0]?.url ||
        it.carousel_media?.[0]?.image_versions2?.candidates?.[0]?.url ||
        "";
      posts.push({
        mediaId: String(it.pk),
        shortcode: it.code,
        url: `https://www.instagram.com/p/${it.code}/`,
        isVideo: it.media_type === 2,
        img,
        caption: it.caption?.text ?? "",
        likeCount: it.like_count ?? null,
        commentCount: it.comment_count ?? null,
      });
      if (posts.length >= postsCap) break;
    }
    if (!fr.json.more_available || !fr.json.next_max_id) break;
    maxId = String(fr.json.next_max_id);
    await sleep(800);
  }
  return { ok: true as const, status: 200, profile, posts: posts.slice(0, postsCap) };
}

// ── Followers / following (cursor pagination) ───────────────────────────────

async function fetchFriendships(
  page: PageLike,
  userId: string,
  kind: "followers" | "following",
  cap: number,
  throttleMs: number,
): Promise<{ users: UserRow[]; pages: number; exhausted: boolean; stoppedStatus?: number }> {
  const users: UserRow[] = [];
  const seen = new Set<string>();
  let maxId = "";
  let pages = 0;

  while (users.length < cap) {
    const path =
      `/api/v1/friendships/${userId}/${kind}/?count=100` +
      (maxId ? `&max_id=${encodeURIComponent(maxId)}` : "");
    const r = await apiGet(page, path);
    if (!r.ok || !r.json) {
      console.log(`[api] ${kind}: stopped at ${users.length} (status ${r.status})`);
      return { users: users.slice(0, cap), pages, exhausted: false, stoppedStatus: r.status };
    }
    const batch: any[] = r.json.users ?? [];
    for (const u of batch) {
      const pk = String(u.pk ?? u.id ?? "");
      if (!pk || seen.has(pk)) continue;
      seen.add(pk);
      users.push({
        username: u.username,
        url: `https://www.instagram.com/${u.username}/`,
        fullName: u.full_name ?? "",
        pk,
        isPrivate: !!u.is_private,
        isVerified: !!u.is_verified,
      });
    }
    pages++;
    if (users.length >= cap) break;
    const next = r.json.next_max_id;
    if (!next) return { users: users.slice(0, cap), pages, exhausted: true };
    maxId = String(next);
    if (pages % 5 === 0) console.log(`[api] ${kind}: ${users.length} collected (${pages} pages)…`);
    await sleep(throttleMs);
  }
  return { users: users.slice(0, cap), pages, exhausted: false };
}

// ── Comments / likers per media ─────────────────────────────────────────────

async function fetchComments(
  page: PageLike,
  mediaId: string,
  cap: number,
  throttleMs: number,
): Promise<CommentRow[]> {
  const out: CommentRow[] = [];
  const seen = new Set<string>();
  let minId = "";
  let pages = 0;
  while (out.length < cap) {
    const path =
      `/api/v1/media/${mediaId}/comments/?can_support_threading=true&permalink_enabled=false` +
      (minId ? `&min_id=${encodeURIComponent(minId)}` : "");
    const r = await apiGet(page, path);
    if (!r.ok || !r.json) break;
    const cs: any[] = r.json.comments ?? [];
    for (const c of cs) {
      const pk = String(c.pk ?? "");
      if (pk && seen.has(pk)) continue;
      if (pk) seen.add(pk);
      const username = c.user?.username ?? "";
      out.push({
        username,
        url: username ? `https://www.instagram.com/${username}/` : "",
        text: c.text ?? "",
        likeCount: c.comment_like_count ?? 0,
        pk,
      });
    }
    pages++;
    if (out.length >= cap) break;
    if (!r.json.has_more_comments || !r.json.next_min_id) break;
    minId = String(r.json.next_min_id);
    await sleep(throttleMs);
  }
  return out.slice(0, cap);
}

async function fetchLikers(page: PageLike, mediaId: string, cap: number) {
  const r = await apiGet(page, `/api/v1/media/${mediaId}/likers/`);
  if (!r.ok || !r.json) return { available: false, count: 0, users: [] as UserRow[] };
  const users: UserRow[] = (r.json.users ?? []).slice(0, cap).map((u: any) => ({
    username: u.username,
    url: `https://www.instagram.com/${u.username}/`,
    fullName: u.full_name ?? "",
    pk: String(u.pk ?? ""),
    isVerified: !!u.is_verified,
  }));
  return { available: users.length > 0, count: users.length, users };
}

// ── Stories (active state, slide count, media links, story links, stickers) ──

type StorySlide = {
  mediaId: string;
  storyUrl: string; // permalink to open this story slide
  type: "photo" | "video";
  takenAt: number | null;
  expiringAt: number | null;
  image: string;
  video: string;
  videoDuration: number | null;
  links: string[]; // external "story links" (link stickers / swipe-up CTAs)
  accessibilityCaption: string;
  mentions: string[];
  hashtags: string[];
  interactive: { polls: number; sliders: number; questions: number; quizzes: number };
};

async function fetchStories(page: PageLike, userId: string, username: string) {
  const r = await apiGet(page, `/api/v1/feed/reels_media/?reel_ids=${userId}`);
  const reel =
    r.json?.reels?.[userId] ??
    (Array.isArray(r.json?.reels_media)
      ? r.json.reels_media.find((x: any) => String(x.id) === String(userId))
      : null);
  if (!r.ok || !reel) {
    return { active: false, slideCount: 0, expiringAt: null, latestReelMedia: null, slides: [] as StorySlide[] };
  }
  const items: any[] = reel.items ?? [];
  const slides: StorySlide[] = items.map((it) => {
    const links: string[] = [];
    for (const s of it.story_link_stickers ?? []) {
      const url = s?.story_link?.url;
      if (url) links.push(url);
    }
    for (const c of it.story_cta ?? []) {
      for (const l of c?.links ?? []) {
        if (l?.webUri) links.push(l.webUri);
      }
    }
    return {
      mediaId: String(it.pk ?? it.id ?? ""),
      storyUrl: `https://www.instagram.com/stories/${username}/${String(it.pk ?? it.id ?? "").split("_")[0]}/`,
      type: it.media_type === 2 ? "video" : "photo",
      takenAt: it.taken_at ?? null,
      expiringAt: it.expiring_at ?? null,
      image: it.image_versions2?.candidates?.[0]?.url ?? "",
      video: it.video_versions?.[0]?.url ?? "",
      videoDuration: it.video_duration ?? null,
      links,
      accessibilityCaption: it.accessibility_caption ?? "",
      mentions: (it.reel_mentions ?? it.story_mentions ?? [])
        .map((m: any) => m?.user?.username)
        .filter(Boolean),
      hashtags: (it.story_hashtags ?? []).map((h: any) => h?.hashtag?.name).filter(Boolean),
      interactive: {
        polls: (it.story_polls ?? []).length,
        sliders: (it.story_sliders ?? []).length,
        questions: (it.story_questions ?? []).length,
        quizzes: (it.story_quizs ?? []).length,
      },
    };
  });
  return {
    active: items.length > 0,
    slideCount: items.length,
    expiringAt: reel.expiring_at ?? null,
    latestReelMedia: reel.latest_reel_media ?? null,
    slides,
  };
}

// ── Login (context reuse) ───────────────────────────────────────────────────

async function ensureLoggedIn(user?: string) {
  const account = getAccount(user);
  let contextId = getContextId(account.user);
  let didLogin = false;
  if (!contextId) {
    console.log(`[api] no context for ${account.user}; full login…`);
    const login = await loginInstagram(account);
    contextId = login.contextId;
    didLogin = true;
  }
  const longSession = { sessionTimeoutSeconds: 3600, keepAlive: true as const };
  let sh = createStagehand({ contextId, ...longSession });
  await sh.init();
  let page = sh.context.pages()[0]! as unknown as PageLike;
  console.log(`[api] live view: ${sessionLiveUrl(sh)}`);
  console.log(`[api] acting as @${account.user} (context ${contextId})`);

  try {
    await page.goto("https://www.instagram.com/", { waitUntil: "domcontentloaded", timeoutMs: 45_000 });
  } catch { /* SPA load races — tolerate */ }
  await sleep(2500);

  const kind = classifyPageByUrl(page.url());
  const looksLoggedIn =
    kind === "home" ||
    (kind !== "login" && kind !== "totp" && kind !== "checkpoint" &&
      !page.url().toLowerCase().includes("/accounts/login"));
  if (!looksLoggedIn) {
    console.log(`[api] context cold (state=${kind ?? "unknown"}); re-login…`);
    await sh.close();
    const login = await loginInstagram(account);
    didLogin = true;
    sh = createStagehand({ contextId: login.contextId, ...longSession });
    await sh.init();
    page = sh.context.pages()[0]! as unknown as PageLike;
    try {
      await page.goto("https://www.instagram.com/", { waitUntil: "domcontentloaded", timeoutMs: 45_000 });
    } catch { /* tolerate */ }
    await sleep(2500);
  }
  return { account, stagehand: sh, liveUrl: sessionLiveUrl(sh), didLogin, page };
}

// ── Output (incremental checkpoint) ─────────────────────────────────────────

type Payload = {
  ok: boolean;
  method: "web-api";
  target: string;
  scrapedBy: string;
  sessionId: string;
  liveUrl: string;
  didLogin: boolean;
  scrapedAt: string;
  phases: Phase[];
  caps: Pick<Args, "posts" | "comments" | "likers" | "followers" | "following" | "throttle">;
  status: Record<string, string>;
  profile?: unknown;
  stories?: unknown;
  posts: PostRow[];
  following?: { count: number; exhausted: boolean; pages: number; users: UserRow[] };
  followers?: { count: number; exhausted: boolean; pages: number; users: UserRow[]; stoppedStatus?: number };
};

async function main() {
  const args = parseArgs(process.argv.slice(2));
  const target = (args.target ?? "").replace(/^@/, "").trim();
  if (!target) {
    console.error("Missing --target. Usage: bun run scrape:api -- --target USERNAME");
    process.exit(2);
  }
  if (!args.phases.length) args.phases = [...ALL_PHASES];

  const session = await ensureLoggedIn(args.user);
  const { stagehand, account, page } = session;

  const outDir = resolve(root, "data");
  mkdirSync(outDir, { recursive: true });
  const stamp = new Date().toISOString().replace(/[:.]/g, "-");
  const outPath = resolve(outDir, `api-${target}-${stamp}.json`);

  const payload: Payload = {
    ok: false,
    method: "web-api",
    target,
    scrapedBy: account.user,
    sessionId: sessionIdOf(stagehand),
    liveUrl: session.liveUrl,
    didLogin: session.didLogin,
    scrapedAt: new Date().toISOString(),
    phases: args.phases,
    caps: {
      posts: args.posts,
      comments: args.comments,
      likers: args.likers,
      followers: args.followers,
      following: args.following,
      throttle: args.throttle,
    },
    status: {},
    posts: [],
  };
  const save = () => {
    payload.scrapedAt = new Date().toISOString();
    writeFileSync(outPath, JSON.stringify(payload, null, 2), "utf8");
  };
  console.log(`[api] output: ${outPath}`);
  console.log(`[api] phases: ${args.phases.join(", ")}`);

  try {
    // Profile + posts (always — everything else needs the userId)
    const prof = await fetchProfile(page, target, args.posts);
    if (!prof.ok || !prof.profile) {
      payload.status.profile = `failed:${prof.status}`;
      save();
      throw new Error(
        `profile resolve failed (status ${prof.status}). Session may be rate-limited or logged out. Live: ${session.liveUrl}`,
      );
    }
    payload.profile = prof.profile;
    payload.posts = prof.posts.slice(0, args.posts);
    payload.status.profile = "ok";
    payload.status.posts = `ok:${payload.posts.length}`;
    console.log(
      `[api] @${prof.profile.username} — followers=${prof.profile.followers} following=${prof.profile.following} posts=${prof.profile.postsCount} verified=${prof.profile.isVerified}`,
    );
    console.log(`[api] posts: ${payload.posts.length} (url+image+caption+counts)`);
    save();
    const userId = prof.profile.userId;

    // Stories — active state, slide count, media links, story links, stickers
    if (args.phases.includes("stories")) {
      const st = await fetchStories(page, userId, prof.profile.username);
      payload.stories = st;
      payload.status.stories = st.active ? `ok:${st.slideCount}slides` : "no-active-story";
      const totalLinks = st.slides.reduce((n, s) => n + s.links.length, 0);
      console.log(
        `[api] stories: active=${st.active} slides=${st.slideCount} links=${totalLinks}${st.expiringAt ? ` expires=${new Date(st.expiringAt * 1000).toISOString()}` : ""}`,
      );
      save();
    }

    // Per-post comments + likers
    const wantComments = args.phases.includes("comments");
    const wantLikers = args.phases.includes("likers");
    if (wantComments || wantLikers) {
      for (let i = 0; i < payload.posts.length; i++) {
        const p = payload.posts[i]!;
        console.log(`[api] post ${i + 1}/${payload.posts.length} ${p.shortcode}`);
        if (wantComments) {
          p.comments = await fetchComments(page, p.mediaId, args.comments, Math.max(600, args.throttle / 2));
        }
        if (wantLikers) {
          p.likers = await fetchLikers(page, p.mediaId, args.likers);
        }
        console.log(
          `[api]   comments=${p.comments?.length ?? 0} likers=${p.likers?.count ?? 0}${p.likers && !p.likers.available ? " (hidden)" : ""}`,
        );
        save();
        await sleep(Math.max(400, args.throttle / 3));
      }
      payload.status.comments = wantComments ? "ok" : "skipped";
      payload.status.likers = wantLikers ? "ok" : "skipped";
    }

    // Following
    if (args.phases.includes("following")) {
      console.log(`[api] following: fetching (cap ${args.following})`);
      const f = await fetchFriendships(page, userId, "following", args.following, args.throttle);
      payload.following = { count: f.users.length, exhausted: f.exhausted, pages: f.pages, users: f.users };
      payload.status.following = `ok:${f.users.length}${f.exhausted ? "" : "(capped/stopped)"}`;
      console.log(`[api] following: ${f.users.length} collected over ${f.pages} pages`);
      save();
    }

    // Followers — the whole point of the API path
    if (args.phases.includes("followers")) {
      console.log(`[api] followers: fetching (cap ${args.followers})`);
      const f = await fetchFriendships(page, userId, "followers", args.followers, args.throttle);
      payload.followers = {
        count: f.users.length,
        exhausted: f.exhausted,
        pages: f.pages,
        users: f.users,
        ...(f.stoppedStatus ? { stoppedStatus: f.stoppedStatus } : {}),
      };
      payload.status.followers = `ok:${f.users.length}${f.exhausted ? "" : f.stoppedStatus ? `(stopped ${f.stoppedStatus})` : "(capped)"}`;
      console.log(`[api] followers: ${f.users.length} collected over ${f.pages} pages${f.exhausted ? " (complete)" : ""}`);
      save();
    }

    payload.ok = true;
    save();
    console.log(`\n[api] DONE → ${outPath}`);
    console.log(JSON.stringify({ ok: true, target, status: payload.status, outPath }, null, 2));
  } finally {
    await stagehand.close();
    console.log("[api] session closed");
  }
}

main().catch((err) => {
  console.error("[api] error:", err instanceof Error ? err.message : err);
  if (err instanceof Error && err.stack) console.error(err.stack);
  process.exit(1);
});
