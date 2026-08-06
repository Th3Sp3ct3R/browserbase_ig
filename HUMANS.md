# Patronum — human guide

Log into Instagram in a **cloud browser** (Browserbase), keep the login cookies in a **context**, and reuse them next time so you don’t re-enter password + 2FA every run.

You do **not** need to understand Stagehand to use this day to day.

---

## One-time setup

1. Install [Bun](https://bun.sh) (or use npm with the scripts as-is) and [age](https://github.com/FiloSottile/age) (`brew install age`).
2. `bun install` (or `npm install`).
3. Decrypt secrets (get the age private key from whoever owns the repo):

```bash
AGE_SECRET_KEY='AGE-SECRET-KEY-...' npm run secrets:decrypt
```

That writes `.env`, `accounts.json`, `data/contexts.json`, and `.agents/config.toml`.

Never commit those plaintext files. Encrypted copies live under `secrets/`.

---

## What each command does

| Command | Plain English |
|---------|----------------|
| **`bun run help`** | Print the full usage menu. |
| **`bun run login`** | Open a cloud browser, type password + 2FA if needed, **save** the session cookies into a Browserbase context. |
| **`bun run session`** | Open a **new** cloud browser that **already has** those cookies. You should already be logged in (`didLogin: false`). If cookies are missing/dead, it runs login for you. |
| **`bun run start`** | Same idea as `session` for the default (first) account. |
| **`bun run all`** | Do `session` (login-if-needed) for **every** account in `accounts.json` **at the same time**. |
| **`bun run concurrent`** | Exact same as `all`. |
| **`bun run notifications`** | Open Notifications from the saved UI map (fallback observe/act) and log activity. |
| **`bun run map` / `map:deep`** | Discover page elements with Stagehand observe/extract. |
| **`bun test`** | Run automated checks (no Instagram needed for most of them). |
| **`bun run typecheck`** | TypeScript compile check. |

### Useful flags

| Flag | Where | Meaning |
|------|--------|---------|
| `--user NAME` | login, session, start, notifications, map | Pick which account (default = first in the file). |
| `--new-context` | login only | Throw away the old cookie jar and make a fresh one (use if login is stuck/weird). |

Examples:

```bash
bun run login -- --user vaehtg2025
bun run session -- --user vaehtg2025
bun run login -- --user vaehtg2025 --new-context
bun run all
bun run notifications -- --user vaehtg2025
```

---

## How to read the JSON it prints

**One account** (`login` / `session`):

| Field | Meaning |
|-------|---------|
| `ok` | Did this account end up logged in? |
| `user` | Which Instagram account. |
| `contextId` | Browserbase cookie-jar id for this user (persisted under `data/contexts.json`). |
| `sessionId` / `liveUrl` | This run’s browser session (you can open `liveUrl` to watch). |
| `didLogin` | `false` = reused cookies; `true` = had to type password/2FA this run. |

**All accounts** (`all`):

- Top-level `ok` is true only if **every** account succeeded.
- `accounts[]` has one row per user with the same fields as above.
- Exit code **1** if any account failed.

---

## Mental model (two layers)

```
accounts.json          → who you are (secrets on disk)
data/contexts.json     → “already logged in” cookie jars (one id per user)
cache/instagram-auth/  → speed-up cache for how the bot clicks the page
                          (safe to delete; next login rebuilds it)
```

- **Context** = Instagram thinks you’re still logged in.
- **Cache** = the automation remembers *where* the buttons were last time (faster; not your password).

If Instagram redesigns the login page and automation starts failing:

```bash
rm -rf cache/instagram-auth
bun run login -- --user YOUR_USER --new-context
```

---

## Typical workflows

**First time / new account**

```bash
bun run login -- --user YOUR_USER
# later…
bun run session -- --user YOUR_USER   # should skip MFA
```

**Every account, parallel**

```bash
bun run all
```

**Something feels broken for one user**

```bash
bun run login -- --user YOUR_USER --new-context
```

---

## What the code pieces are (optional)

You only need this if you’re editing the project.

| Piece | Job |
|-------|-----|
| `src/cli.ts` | Parses commands/flags; prints help and JSON results. |
| `src/accounts.ts` | Reads `accounts.json`. |
| `src/contexts.ts` | Reads/writes username → context id (safe under concurrent writes). |
| `src/concurrent.ts` | Runs all accounts at once; isolates failures per user. |
| `src/stagehand.ts` | Starts a Browserbase browser + Stagehand (model, cache dir, proxies). |
| `src/instagram/login.ts` | Full password + TOTP login flow. |
| `src/instagram/session.ts` | “Open with cookies; login only if needed.” |
| `src/instagram/prompts.ts` | Fixed click/type instructions (secrets filled in via variables). |
| `src/totp.ts` | Generates the 6-digit authenticator code. |

Agents / deep file map: see **`AGENTS.md`**.  
CLI dump: **`npm run help`**.

---

## What “Stagehand optimization” means (plain language)

| Idea | Why you care |
|------|----------------|
| **Action cache** (`cache/instagram-auth`) | Second login is cheaper/faster: fewer AI guesses about which button is which. |
| **Variables for password/TOTP** | Secrets aren’t baked into the instruction text (safer logs; cache works across users). |
| **URL checks first** | If the address bar already says “home” or “2FA”, skip extra AI page-reading. |
| **Observe then act** | Find the button once, click it without re-asking the model for every pixel. |

None of that changes the commands you run—only reliability and speed under the hood.
