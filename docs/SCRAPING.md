# Patronum scrapers

Three scrapers, in increasing depth/cost. All reuse the Browserbase account
context; `.env` is auto-loaded via `src/load-env.ts` (bun's own `.env` load
and `dotenv/config` do NOT populate `process.env` in this sandbox — the loader
reads the package-root `.env` by absolute path, overriding empty exports).

| Script | Command | Auth | Best for |
|--------|---------|------|----------|
| `src/scrape-profile.ts` | `bun run scrape` | Browserbase (LLM extract) | quick profile snapshot |
| `src/scrape-deep.ts` | `bun run scrape:deep` | Browserbase (UI + LLM) | fallback; followers UI-capped |
| `src/scrape-api.ts` | `bun run scrape:api` | Browserbase (in-page web API) | **default** — posts, comments, likers, following, stories, email/phone |
| `src/scrape-native.ts` | `bun run scrape:native` | mobile `instagram-private-api` (needs `IG_PROXY`) | **full followers/following** + story engagement |

## What each field comes from

- **Profile, posts (url/image/caption/like+comment counts):** `scrape:api` — web
  API in-browser. `web_profile_info` 400s for some business accounts (deleted
  category asset), so it resolves `userId` from the profile HTML then uses
  `users/{id}/info` + `feed/user/{id}`.
- **Comments (username + profile URL + text), likers:** `scrape:api` — mobile
  web endpoints `media/{id}/comments`, `media/{id}/likers`.
- **Email / phone / address / whatsapp:** `scrape:api` — `users/{id}/info`
  exposes `public_email`, `public_phone_number`, `contact_phone_number`,
  `public_phone_country_code`, `city_name`, `address_street`, `zip`,
  `business_contact_method`, `is_whatsapp_linked`. Populated only for
  business/creator accounts that publish them (empty otherwise).
- **Stories (active, slide count, media links, story links, interactive
  stickers, expiry):** `scrape:api` — `feed/reels_media?reel_ids={id}`.
- **Following (full):** works on both `scrape:api` (web, paginates) and
  `scrape:native`.
- **Followers (full):** `scrape:native` only — see below.
- **Story engagement (view / react / reply):** `scrape:native` — opt-in flags
  `--view-stories --react-story 🔥 --reply-story "text"`. Logged to
  `storyEngagement[]`.

## The followers cap (important)

The web API `/api/v1/friendships/{id}/followers/` **truncates a large account's
followers to ~44 for a low-trust viewer and returns `next_max_id: null`** — no
pagination cursor. Proven via UI scroll, incremental stepping, native CDP wheel,
and the web API directly. It is a **server-side trust throttle**, not a client
bug. `following` is not throttled the same way.

The **mobile API** (`instagram-private-api` → `ig.feed.accountFollowers`) returns
a real `next_max_id` and paginates the full list. This is how instagrowth's
`NativeLeadFinder` + `InstagramClient` enumerate followers at scale (30 pages ×
100/run, cursor saved to resume). `scrape-native.ts` adopts this.

**Requirement:** a fresh mobile login from an IP that doesn't match the account's
normal residential/mobile geo triggers `checkpoint_required` (confirmed by
probe; matches the NL-mobile-proxy note). So `scrape:native` **requires
`IG_PROXY`** (the account's proxy) and refuses to run without it:

```bash
IG_PROXY='http://user:pass@host:port' \
  bun run scrape:native -- --target itsthegrowthgod --followers 20000 --following 6000
```

Without a proxy, `scrape:api` still delivers everything except the full
followers list (you get the ~44 the web API allows).

## Provisioning a mobile session (required before scrape:native)

Patronum accounts are Browserbase-browser-native — their web session lives on
Browserbase's rotating residential IPs and **cannot be bridged to the mobile
API** (cookie reuse → `checkpoint_required`; fresh login on a mismatched proxy →
`checkpoint`/`bad_password`). The mobile API needs a session whose device + IP
are consistent, bound to a **fixed proxy**. So provision once:

```bash
# Step 1 — mobile login through the FIXED proxy (handles TOTP; triggers checkpoint if needed)
IG_PROXY='http://user:pass@host:port' \
  bun run provision:native -- --user vaehtg2025 --password 'CURRENT_PASSWORD'

# Step 2 — only if a code was emailed/texted (same proxy!)
IG_PROXY='http://user:pass@host:port' \
  bun run provision:native -- --user vaehtg2025 --checkpoint-code 123456
```

On success it writes `data/mobile-sessions/<user>.json`. From then on,
`scrape:native` auto-detects and reuses it (no re-login):

```bash
IG_PROXY='http://user:pass@host:port' \
  bun run scrape:native -- --user vaehtg2025 --target itsthegrowthgod \
    --followers 65000 --following 6000
```

**Gotcha:** the `IG_PROXY` value must be identical across provisioning and every
later scrape — a session minted on one IP checkpoints if used from another. The
stored `accounts.json` password may be stale (IG returned `bad_password`); pass
the current password with `--password` if so.
