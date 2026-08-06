/**
 * Native mobile-API scraper via instagram-private-api (IgApiClient).
 *
 * This is the path that breaks the web follower cap. The web API
 * (/api/v1/friendships/{id}/followers/) truncates a large account's followers
 * to ~44 for a low-trust web viewer and returns no pagination cursor. The
 * MOBILE API (ig.feed.accountFollowers) returns a real next_max_id and
 * paginates the full list — this is exactly how instagrowth's NativeLeadFinder
 * + InstagramClient enumerate followers at scale.
 *
 * It also captures what the web path can't reach cleanly:
 *   - contact info: public_email / public_phone_number / contact_phone_number
 *     / address / whatsapp  (ig.user.info — mobile returns these fields)
 *   - stories: active state, slide count, media links, story link stickers,
 *     interactive stickers, expiry  (ig.feed.userStory)
 *   - opt-in story engagement: view (seen), react (emoji/❤️), reply (DM)
 *
 * IMPORTANT — proxy requirement:
 *   A fresh mobile login from a host IP that doesn't match the account's normal
 *   residential/mobile geo triggers `checkpoint_required` (confirmed by probe;
 *   see the NL-mobile-proxy note). instagrowth sets ig.state.proxyUrl to the
 *   account's stored proxy. This script REQUIRES the IG_PROXY env var and
 *   refuses to run without it, to avoid checkpointing an account.
 *
 * Usage:
 *   IG_PROXY='http://user:pass@host:port' \
 *     bun run scrape:native -- --target itsthegrowthgod --followers 20000 --following 6000
 *   ...add --posts 12 --comments 100 --likers 500 for per-post data
 *   ...add --view-stories --react-story 🔥 --reply-story "love this" to engage (WRITES)
 *
 * Read-only unless a story-engagement flag is passed.
 */
import "./load-env.js";
import { writeFileSync, mkdirSync, existsSync, readFileSync } from "node:fs";
import { resolve, dirname } from "node:path";
import { fileURLToPath } from "node:url";
import { IgApiClient } from "instagram-private-api";
import { getAccount, type Account } from "./accounts.js";
import { getContextId } from "./contexts.js";
import { createStagehand } from "./stagehand.js";
import { generateTOTP, totpSecondsLeft } from "./totp.js";

const COOKIE_KEYS = new Set(["sessionid", "ds_user_id", "csrftoken", "mid", "ig_did", "rur", "shbid", "shbts", "datr"]);

const root = resolve(dirname(fileURLToPath(import.meta.url)), "..");
const ALL_PHASES = ["profile", "stories", "posts", "comments", "likers", "following", "followers"] as const;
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
  viewStories: boolean;
  reactStory: string | null;
  replyStory: string | null;
  auth: "cookies" | "login";
};

function parseArgs(argv: string[]): Args {
  const out: Args = {
    posts: 12, comments: 100, likers: 500, followers: 20000, following: 6000,
    throttle: 2500, phases: [...ALL_PHASES], viewStories: false, reactStory: null, replyStory: null,
    auth: "cookies",
  };
  const num = (v: string | undefined, d: number) => { const n = Number(v); return Number.isFinite(n) ? n : d; };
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
    else if (a === "--view-stories") out.viewStories = true;
    else if (a === "--react-story") out.reactStory = val() ?? "🔥";
    else if (eq("--react-story=")) out.reactStory = eq("--react-story=") || "🔥";
    else if (a === "--reply-story") out.replyStory = val() ?? null;
    else if (eq("--reply-story=")) out.replyStory = eq("--reply-story=") ?? null;
    else if (a === "--auth") out.auth = val() === "login" ? "login" : "cookies";
    else if (eq("--auth=")) out.auth = eq("--auth=") === "login" ? "login" : "cookies";
    else if (a === "--phases" || a.startsWith("--phases=")) {
      const raw = a === "--phases" ? val() : a.slice("--phases=".length);
      out.phases = String(raw ?? "").split(",").map((s) => s.trim())
        .filter((s): s is Phase => (ALL_PHASES as readonly string[]).includes(s));
    }
  }
  return out;
}

const sleep = (ms: number) => new Promise((r) => setTimeout(r, ms));

type UserRow = {
  username: string; url: string; fullName: string; pk: string;
  isPrivate?: boolean; isVerified?: boolean; followerCount?: number | null;
};

function mapUser(u: any): UserRow {
  return {
    username: u.username,
    url: `https://www.instagram.com/${u.username}/`,
    fullName: u.full_name ?? "",
    pk: String(u.pk ?? u.id ?? ""),
    isPrivate: !!u.is_private,
    isVerified: !!u.is_verified,
    followerCount: u.follower_count ?? null,
  };
}

// ── Login (fresh mobile session with proxy + TOTP) ──────────────────────────

async function mobileLogin(account: Account, proxy: string): Promise<IgApiClient> {
  const ig = new IgApiClient();
  ig.state.generateDevice(account.user);
  ig.state.proxyUrl = proxy;
  await ig.simulate.preLoginFlow();

  try {
    await ig.account.login(account.user, account.pass);
  } catch (err: any) {
    const name = err?.name ?? "";
    const twoFactorInfo =
      err?.response?.body?.two_factor_info ?? err?.twoFactorInfo ?? null;
    if (name.includes("TwoFactor") || twoFactorInfo) {
      const identifier = twoFactorInfo?.two_factor_identifier;
      if (!identifier) throw new Error(`2FA required but no identifier returned: ${err?.message}`);
      if (totpSecondsLeft() < 6) await sleep(totpSecondsLeft() * 1000 + 400);
      const code = generateTOTP(account.totp_secret);
      console.log(`[native] submitting TOTP (valid ~${totpSecondsLeft()}s)`);
      await ig.account.twoFactorLogin({
        username: account.user,
        verificationCode: code,
        twoFactorIdentifier: identifier,
        verificationMethod: "0", // 0 = TOTP authenticator app
        trustThisDevice: "1",
      });
    } else {
      throw err;
    }
  }
  return ig;
}

/**
 * Reuse the account's Browserbase session in the mobile client — no password.
 * Opens the Browserbase context, extracts the full cookie jar (incl. HttpOnly
 * sessionid), injects into IgApiClient, and routes mobile calls through IG_PROXY.
 * Preferred over a fresh login (which IG soft-blocks / can checkpoint).
 */
async function buildClientFromContext(account: Account, proxy: string): Promise<IgApiClient> {
  const contextId = getContextId(account.user);
  if (!contextId) throw new Error(`no Browserbase context for ${account.user}`);
  // Pin the browser session to the SAME proxy the mobile client will use, so
  // the cookies are minted/seen on that IP — mobile calls from the same IP then
  // don't checkpoint (the old-server model: session bound to one proxy).
  const sh = createStagehand({ contextId, sessionTimeoutSeconds: 300, keepAlive: true, externalProxy: proxy });
  await sh.init();
  const page = sh.context.pages()[0]! as any;
  await page.goto("https://www.instagram.com/", { waitUntil: "domcontentloaded", timeoutMs: 45_000 }).catch(() => {});
  await sleep(2000);
  let cookies: Array<{ name: string; value: string }> = [];
  try {
    cookies = await (sh.context as any).cookies();
  } catch {
    /* fall through — validated below */
  }
  await sh.close();

  const jarCookies = cookies.filter((c) => COOKIE_KEYS.has(c.name) && c.value);
  if (!jarCookies.some((c) => c.name === "sessionid")) {
    throw new Error("no sessionid in Browserbase context cookies");
  }

  const ig = new IgApiClient();
  ig.state.generateDevice(account.user);
  ig.state.proxyUrl = proxy;
  const jar = (ig.state.cookieJar as any)._jar;
  let injected = 0;
  for (const c of jarCookies) {
    try {
      jar.setCookieSync(`${c.name}=${c.value}; Domain=.instagram.com; Path=/; Secure; HttpOnly`, "https://i.instagram.com");
      injected++;
    } catch {
      /* skip malformed */
    }
  }
  const dsId = jarCookies.find((c) => c.name === "ds_user_id")?.value;
  if (dsId) (ig.state as any).igUDsUserId = String(dsId);
  console.log(`[native] reused Browserbase session (${injected} cookies injected)`);
  return ig;
}

/**
 * Load a persisted mobile session (from provision-native.ts). This is the
 * consistent-session path: the device + session were minted together on the
 * fixed proxy, so mobile calls don't checkpoint.
 */
function savedSessionPath(user: string): string {
  return resolve(root, "data", "mobile-sessions", `${user}.json`);
}

async function buildClientFromSavedSession(user: string, proxy: string): Promise<IgApiClient> {
  const p = savedSessionPath(user);
  if (!existsSync(p)) throw new Error("no saved mobile session");
  const ig = new IgApiClient();
  await ig.state.deserialize(JSON.parse(readFileSync(p, "utf8")));
  ig.state.proxyUrl = proxy;
  return ig;
}

// ── Followers / following (full pagination) ─────────────────────────────────

async function harvestFeed(
  ig: IgApiClient,
  kind: "followers" | "following",
  pk: string,
  cap: number,
  throttleMs: number,
): Promise<{ users: UserRow[]; pages: number; exhausted: boolean }> {
  const feed = kind === "followers" ? ig.feed.accountFollowers(pk) : ig.feed.accountFollowing(pk);
  const users: UserRow[] = [];
  const seen = new Set<string>();
  let pages = 0;
  let exhausted = false;
  do {
    let batch: any[];
    try {
      batch = await feed.items();
    } catch (err: any) {
      console.log(`[native] ${kind} page ${pages + 1} error: ${err?.message ?? err}`);
      break;
    }
    for (const u of batch) {
      const pkStr = String(u.pk ?? u.id ?? "");
      if (!pkStr || seen.has(pkStr)) continue;
      seen.add(pkStr);
      users.push(mapUser(u));
    }
    pages++;
    if (pages % 5 === 0) console.log(`[native] ${kind}: ${users.length} collected (${pages} pages)…`);
    if (users.length >= cap) break;
    if (!feed.isMoreAvailable()) { exhausted = true; break; }
    await sleep(throttleMs);
  } while (true);
  return { users: users.slice(0, cap), pages, exhausted };
}

// ── Output ──────────────────────────────────────────────────────────────────

type Payload = Record<string, any>;

async function main() {
  const args = parseArgs(process.argv.slice(2));
  const target = (args.target ?? "").replace(/^@/, "").trim();
  if (!target) { console.error("Missing --target"); process.exit(2); }
  if (!args.phases.length) args.phases = [...ALL_PHASES];

  const proxy = process.env.IG_PROXY;
  if (!proxy) {
    console.error(
      "\n[native] IG_PROXY is required. A fresh mobile login without the account's\n" +
      "residential/mobile proxy triggers checkpoint_required and can lock the account.\n" +
      "Set the account's proxy, e.g.:\n" +
      "  IG_PROXY='http://user:pass@host:port' bun run scrape:native -- --target " + target + "\n",
    );
    process.exit(3);
  }

  const account = getAccount(args.user);
  const engaging = args.viewStories || !!args.reactStory || !!args.replyStory;
  console.log(`[native] account=@${account.user} target=@${target} proxy=set engage=${engaging}`);

  const outDir = resolve(root, "data");
  mkdirSync(outDir, { recursive: true });
  const stamp = new Date().toISOString().replace(/[:.]/g, "-");
  const outPath = resolve(outDir, `native-${target}-${stamp}.json`);
  const payload: Payload = {
    ok: false, method: "mobile-api", target, scrapedBy: account.user,
    scrapedAt: new Date().toISOString(), phases: args.phases,
    caps: { posts: args.posts, comments: args.comments, likers: args.likers, followers: args.followers, following: args.following, throttle: args.throttle },
    status: {}, posts: [], storyEngagement: [],
  };
  const save = () => { payload.scrapedAt = new Date().toISOString(); writeFileSync(outPath, JSON.stringify(payload, null, 2), "utf8"); };
  console.log(`[native] output: ${outPath}`);

  let ig: IgApiClient;
  const hasSaved = existsSync(savedSessionPath(account.user));
  if (args.auth === "login") {
    console.log("[native] logging in (fresh mobile login)…");
    ig = await mobileLogin(account, proxy);
  } else if (hasSaved) {
    console.log("[native] using saved mobile session (from provision-native)…");
    ig = await buildClientFromSavedSession(account.user, proxy);
  } else {
    console.log("[native] no saved session; auth=cookies — reusing Browserbase session…");
    try {
      ig = await buildClientFromContext(account, proxy);
    } catch (err: any) {
      console.log(`[native] context reuse failed (${err?.message}); falling back to fresh login…`);
      ig = await mobileLogin(account, proxy);
    }
  }
  console.log("[native] client ready");

  // Resolve target
  const info: any = await ig.user.usernameinfo(target).catch(async () => {
    const pk = await ig.user.getIdByUsername(target);
    return ig.user.info(pk);
  });
  const pk = String(info.pk ?? info.id);

  // Profile + contact (mobile user.info exposes contact fields)
  const full: any = await ig.user.info(pk);
  payload.profile = {
    userId: pk, username: full.username, fullName: full.full_name ?? "",
    bio: full.biography ?? "", externalUrl: full.external_url ?? "",
    category: full.category ?? full.category_name ?? "",
    followers: full.follower_count ?? null, following: full.following_count ?? null,
    postsCount: full.media_count ?? null, isPrivate: !!full.is_private,
    isVerified: !!full.is_verified, isBusiness: !!full.is_business,
    contact: {
      publicEmail: full.public_email || "", publicPhone: full.public_phone_number || "",
      publicPhoneCountryCode: full.public_phone_country_code || "",
      contactPhone: full.contact_phone_number || "",
      businessContactMethod: full.business_contact_method || "",
      whatsappLinked: !!full.is_whatsapp_linked,
      cityName: full.city_name || "", addressStreet: full.address_street || "",
      zip: full.zip || "", latitude: full.latitude ?? null, longitude: full.longitude ?? null,
    },
  };
  payload.status.profile = "ok";
  console.log(`[native] @${full.username} followers=${full.follower_count} following=${full.following_count} email=${full.public_email || "-"} phone=${full.public_phone_number || "-"}`);
  save();

  // Stories
  if (args.phases.includes("stories")) {
    try {
      const storyFeed = ig.feed.userStory(pk);
      const items: any[] = await storyFeed.items();
      const slides = items.map((it) => {
        const links: string[] = [];
        for (const s of it.story_link_stickers ?? []) if (s?.story_link?.url) links.push(s.story_link.url);
        for (const c of it.story_cta ?? []) for (const l of c?.links ?? []) if (l?.webUri) links.push(l.webUri);
        return {
          mediaId: String(it.pk ?? it.id), type: it.media_type === 2 ? "video" : "photo",
          takenAt: it.taken_at ?? null, expiringAt: it.expiring_at ?? null,
          image: it.image_versions2?.candidates?.[0]?.url ?? "",
          video: it.video_versions?.[0]?.url ?? "", videoDuration: it.video_duration ?? null,
          links, accessibilityCaption: it.accessibility_caption ?? "",
          interactive: {
            polls: (it.story_polls ?? []).length, sliders: (it.story_sliders ?? []).length,
            questions: (it.story_questions ?? []).length, quizzes: (it.story_quizs ?? []).length,
          },
        };
      });
      payload.stories = { active: items.length > 0, slideCount: items.length, slides };
      payload.status.stories = items.length > 0 ? `ok:${items.length}slides` : "no-active-story";
      console.log(`[native] stories: active=${items.length > 0} slides=${items.length}`);

      // Opt-in engagement (WRITES)
      if (engaging && items.length > 0) {
        for (const it of items) {
          const storyId = `${it.pk}_${it.user?.pk ?? pk}`;
          const logEntry: any = { storyMediaId: String(it.pk), actions: [] };
          try {
            if (args.viewStories) {
              const ts = String(it.taken_at ?? Math.floor(Date.now() / 1000));
              await ig.story.seen([{ ...it, taken_at: it.taken_at } as any]).catch(async () => {
                await (ig as any).request.send({
                  url: "/api/v1/media/seen/", method: "POST",
                  form: { reels: JSON.stringify({ [storyId]: [`${ts}_${ts}`] }) },
                });
              });
              logEntry.actions.push("viewed");
            }
            if (args.reactStory) {
              await (ig as any).request.send({
                url: "/api/v1/direct_v2/threads/broadcast/reel_react/", method: "POST",
                form: { media_id: String(it.pk), recipient_users: JSON.stringify([[String(it.user?.pk ?? pk)]]), reaction_emoji: args.reactStory, reactor_type: "0" },
              });
              logEntry.actions.push(`reacted:${args.reactStory}`);
            }
            if (args.replyStory) {
              const thread = ig.entity.directThread([String(it.user?.pk ?? pk)]);
              await thread.broadcastText(args.replyStory);
              logEntry.actions.push("replied");
            }
          } catch (err: any) {
            logEntry.error = err?.message ?? String(err);
          }
          payload.storyEngagement.push(logEntry);
          console.log(`[native]   story ${it.pk}: ${logEntry.actions.join(", ") || logEntry.error}`);
          await sleep(args.throttle);
        }
      }
    } catch (err: any) {
      payload.status.stories = `error:${err?.message?.slice(0, 60)}`;
      console.log(`[native] stories error: ${err?.message ?? err}`);
    }
    save();
  }

  // Posts + per-post comments/likers
  if (args.phases.includes("posts") || args.phases.includes("comments") || args.phases.includes("likers")) {
    const userFeed = ig.feed.user(pk);
    const items: any[] = [];
    do {
      const batch = await userFeed.items();
      items.push(...batch);
      if (items.length >= args.posts) break;
    } while (userFeed.isMoreAvailable());
    const posts = items.slice(0, args.posts);

    payload.posts = [];
    for (let i = 0; i < posts.length; i++) {
      const it = posts[i]!;
      const row: any = {
        mediaId: String(it.pk), shortcode: it.code, url: `https://www.instagram.com/p/${it.code}/`,
        isVideo: it.media_type === 2, img: it.image_versions2?.candidates?.[0]?.url ?? it.carousel_media?.[0]?.image_versions2?.candidates?.[0]?.url ?? "",
        caption: it.caption?.text ?? "", likeCount: it.like_count ?? null, commentCount: it.comment_count ?? null,
      };
      if (args.phases.includes("comments") && args.comments > 0) {
        const cf = ig.feed.mediaComments(String(it.pk));
        const cs: any[] = [];
        do {
          const b = await cf.items();
          cs.push(...b);
          if (cs.length >= args.comments) break;
        } while (cf.isMoreAvailable());
        row.comments = cs.slice(0, args.comments).map((c) => ({
          username: c.user?.username ?? "", url: c.user?.username ? `https://www.instagram.com/${c.user.username}/` : "",
          text: c.text ?? "", likeCount: c.comment_like_count ?? 0, pk: String(c.pk ?? ""),
        }));
      }
      if (args.phases.includes("likers") && args.likers > 0) {
        const lk: any = await ig.media.likers(String(it.pk)).catch(() => ({ users: [] }));
        const users = (lk.users ?? []).slice(0, args.likers).map(mapUser);
        row.likers = { available: users.length > 0, count: users.length, users };
      }
      payload.posts.push(row);
      console.log(`[native] post ${i + 1}/${posts.length} ${it.code}: comments=${row.comments?.length ?? 0} likers=${row.likers?.count ?? 0}`);
      save();
      await sleep(Math.max(800, args.throttle / 2));
    }
    payload.status.posts = `ok:${payload.posts.length}`;
  }

  // Following
  if (args.phases.includes("following")) {
    console.log(`[native] following: fetching (cap ${args.following})`);
    const f = await harvestFeed(ig, "following", pk, args.following, args.throttle);
    payload.following = { count: f.users.length, pages: f.pages, exhausted: f.exhausted, users: f.users };
    payload.status.following = `ok:${f.users.length}${f.exhausted ? "(complete)" : ""}`;
    console.log(`[native] following: ${f.users.length} over ${f.pages} pages`);
    save();
  }

  // Followers — the cap-breaking phase
  if (args.phases.includes("followers")) {
    console.log(`[native] followers: fetching (cap ${args.followers})`);
    const f = await harvestFeed(ig, "followers", pk, args.followers, args.throttle);
    payload.followers = { count: f.users.length, pages: f.pages, exhausted: f.exhausted, users: f.users };
    payload.status.followers = `ok:${f.users.length}${f.exhausted ? "(complete)" : "(capped)"}`;
    console.log(`[native] followers: ${f.users.length} over ${f.pages} pages${f.exhausted ? " (complete)" : ""}`);
    save();
  }

  payload.ok = true;
  save();
  console.log(`\n[native] DONE → ${outPath}`);
  console.log(JSON.stringify({ ok: true, target, status: payload.status, outPath }, null, 2));
}

main().catch((err) => {
  console.error("[native] error:", err instanceof Error ? err.message : err);
  if (err instanceof Error && err.stack) console.error(err.stack);
  process.exit(1);
});
