# Patronum — Instagram auth via Stagehand + Browserbase

TypeScript Stagehand project: Instagram login with automated TOTP, persisted in Browserbase **contexts**.

**Humans:** start with [`HUMANS.md`](./HUMANS.md) (commands, JSON fields, workflows). This file is the agent/resolver map.

## Docs

**Referential (from `patronum.org` high-level trees — start here when building):**

- Login / Browserbase templates: [`docs/reference/login-shenanigans-browserbase.md`](./docs/reference/login-shenanigans-browserbase.md)
- Stagehand install, optimisations, maps: [`docs/reference/stagehand.md`](./docs/reference/stagehand.md)

**Upstream (same links live in those files):**

- Stagehand index: https://docs.stagehand.dev/llms.txt
- Install (TS): https://docs.stagehand.dev/v3/first-steps/installation#typescript
- Contexts: https://docs.browserbase.com/features/contexts
- Templates combined: `context`, `mfa-handling`, `manual-mfa-with-contexts`
- In-repo CLI help: `bun run help` or `bun src/cli.ts --help`

## Setup

```bash
cd patronum
bun install   # or: npm install
# Decrypt secrets (age) — get AGE_SECRET_KEY from repo owner:
AGE_SECRET_KEY='AGE-SECRET-KEY-...' npm run secrets:decrypt
# → writes .env, accounts.json, data/contexts.json, .agents/config.toml
```

Runtime is **Bun** (`packageManager: bun@…`). Prefer `bun run …` / `bun src/…` (npm scripts also work).

## Commands

```bash
# Help (humans + agents)
bun run help
bun src/cli.ts --help

# Default account = first in accounts.json
bun run login                  # full login + TOTP, save context
bun run session                # new session with context; should skip MFA
bun run start                  # session if context exists, else login

# All accounts in accounts.json concurrently (one context each)
bun run all                    # Promise.all over every account
bun run concurrent             # alias of all

# Pick account / force new context
bun run login -- --user vaehtg2025
bun run login -- --user vaehtg2025 --new-context
bun run session -- --user vaehtg2025

# Map UI / log notifications (uses data/page-map-deep-*.json when present)
bun run map -- --user vaehtg2025
bun run map:deep -- --user vaehtg2025
bun run notifications -- --user vaehtg2025

# Checks
bun run typecheck
bun test
```

Context IDs are stored in `data/contexts.json` (gitignored). **Do not delete** after login — reuse is the point.

## Resolver table

Use this when navigating or changing code. Prefer the listed symbol over re-implementing behavior.

| Intent | Path | Symbol / notes |
|--------|------|----------------|
| Referential: Browserbase login + MFA templates | `docs/reference/login-shenanigans-browserbase.md` | org tree *Login shenanigans*; context / mfa / skip-MFA templates |
| Referential: Stagehand install, optimise, maps | `docs/reference/stagehand.md` | org tree *Stagehand*; observe/extract/selfHeal links |
| CLI entry, parse args, help text | `src/cli.ts` | `main`, `parseArgs`, **`helpText()`** |
| Load credentials from disk | `src/accounts.ts` | `loadAccounts()`, `getAccount(username?)` |
| Account shape | `src/accounts.ts` | `Account` (`user`, `pass`, `totp_secret`, …) |
| Concurrent multi-account run | `src/concurrent.ts` | **`runAllAccountsConcurrent()`** → `ConcurrentRunResult` |
| Per-account concurrent result row | `src/concurrent.ts` | `ConcurrentAccountResult` (`user`, `ok`, `contextId`, `didLogin`, …) |
| Open session (login if needed) | `src/instagram/session.ts` | **`openAuthenticatedSession()`** |
| Full login + TOTP flow | `src/instagram/login.ts` | **`loginInstagram()`**, `runLoginInSession` |
| TOTP code generation | `src/totp.ts` | `generateTOTP()`, `totpSecondsLeft()` |
| Stagehand / Browserbase factory | `src/stagehand.ts` | `createStagehand({ contextId })`, `sessionLiveUrl()`, **`cacheDir`** via `resolveAuthCacheDir()` |
| Stable act strings + secret variables | `src/instagram/prompts.ts` | `ACT_TYPE_*`, `usernameVariables` / `passwordVariables` / `totpVariables`, `INSTAGRAM_AUTH_CACHE_DIR` |
| URL page classification (no LLM) | `src/instagram/login.ts` | **`classifyPageByUrl()`** |
| Context id get/set (persisted) | `src/contexts.ts` | `getContextId`, **`setContextId`** (async, write-locked), `getAllContextIds` |
| Create Browserbase context | `src/contexts.ts` | `ensureContextId(username, forceNew?)` |
| Context store path | `src/contexts.ts` | default `data/contexts.json`; override `PATRONUM_CONTEXTS_PATH` (tests) |
| Credentials file | `accounts.json` | array of accounts (gitignored) |
| Context map file | `data/contexts.json` | `Record<username, contextId>` (gitignored) |
| Env secrets | `.env` | `BROWSERBASE_API_KEY`, `DEEPSEEK_API_KEY` / `MODEL_API_KEY` |
| Age vault (ciphertext) | `secrets/` | `env.age`, `accounts.json.age`, … — `npm run secrets:decrypt` |
| Proxies toggle | env | `BROWSERBASE_PROXIES=false` disables residential proxies |
| Unit: concurrency isolation | `src/concurrent.test.ts` | overlap + per-account failure isolation |
| Unit: context map writes | `src/contexts.test.ts` | multi-user concurrent `setContextId` |
| Unit: CLI help | `src/cli.test.ts` | `--help` exit 0; unknown command prints usage |
| Unit: cache + variable prompts | `src/instagram/prompts.test.ts` | `cacheDir`, secrets not in act strings, URL classify |
| Local action cache (gitignored) | `cache/instagram-auth/` | Stagehand local cache; `rm -rf cache/instagram-auth` if IG DOM breaks acts |

### Decision shortcuts

| Want… | Do… |
|-------|-----|
| Rebuild from upstream templates/docs | Read `docs/reference/login-shenanigans-browserbase.md` + `docs/reference/stagehand.md` |
| Authenticate **one** account | `bun run session -- --user NAME` (or `login` if cold / force) |
| Authenticate **all** accounts at once | `bun run all` |
| Force fresh Browserbase cookies | `bun run login -- --user NAME --new-context` |
| Log current notifications (map-driven) | `bun run notifications -- --user NAME` |
| Deep UI map | `bun run map:deep -- --user NAME` |
| Change CLI flags / help | `src/cli.ts` only |
| Change parallel orchestration | `src/concurrent.ts` (keep login/session pure) |
| Change Instagram UI automation | `src/instagram/login.ts` / `session.ts` |
| Change where context ids live | `src/contexts.ts` (keep username → id map) |
| Add an account | Append to `accounts.json`; next `all` or `login -- --user …` creates context |

## Stagehand optimizations (v3 best practices)

| Guide | What we do |
|-------|------------|
| [Caching](https://docs.stagehand.dev/v3/best-practices/caching) | `cacheDir: cache/instagram-auth`; credentials/TOTP via `%var%` + `variables` (cache key uses keys not values) |
| [Deterministic agent](https://docs.stagehand.dev/v3/best-practices/deterministic-agent) | Same descriptive `cacheDir`; explicit login/session scripts (not free-form agent) |
| [Speed](https://docs.stagehand.dev/v3/best-practices/speed-optimization) | `observe` → `act` for optional UI; URL short-circuit before LLM; no diagnostic extract on warm success path |
| [Prompting](https://docs.stagehand.dev/v3/best-practices/prompting-best-practices) | One action per `act`; label-anchored; secrets only in variables; `verbose: 0` |

Browserbase **context** (`data/contexts.json`) = auth cookies. Local **cacheDir** = action inference reuse. Clear cache if Instagram DOM changes: `rm -rf cache/instagram-auth`.

## Model

`deepseek/deepseek-v4-pro` via `DEEPSEEK_API_KEY`, with `disableAPI: true` (local Stagehand LLM calls against a Browserbase browser). Proxies on by default (`BROWSERBASE_PROXIES=false` to disable).

## Verified

- Account `vaehtg2025` logs in with password + automated TOTP
- Context id stored in `data/contexts.json`
- `bun run session` opens a **new** Browserbase session already authenticated (`didLogin: false`)
- `bun run login` on a warm context short-circuits: “already authenticated via context”
- `bun run all` opens concurrent sessions for every account; warm reuse reports `didLogin: false` and reuses stored context ids

## Secrets

| Item | Path |
|------|------|
| Ciphertext vault | `secrets/*.age` (committed) |
| Public age recipient | `secrets/age.pubkey` |
| Decrypt | `npm run secrets:decrypt` (needs `AGE_SECRET_KEY` or `secrets/AGE_SECRET_KEY`) |
| Re-encrypt | `npm run secrets:encrypt` |
| How-to | `secrets/README.md` |

Never commit plaintext `.env`, `accounts.json`, `data/contexts.json`, or `secrets/AGE_SECRET_KEY`.  
`patronum.org` is local-only (gitignored; **not** in the age vault). Stagehand runs with `verbose: 0`.

## Phase 2

`bun run all` opens one Browserbase session per account in `accounts.json` **concurrently** (overlapping lifetimes). Per-account results include `user`, `contextId`, `ok`, `didLogin`. Context store writes are serialized so concurrent runs cannot clobber username → context id entries.

## Docs lint hook

After resolver-relevant code changes, a project hook decides whether a **docs lint is due** and injects a prompt to refresh `AGENTS.md` + `HUMANS.md` (and every path in the resolver table). Harness-agnostic: lives under `.agents/hooks/` (Claude/Cursor-compatible event names).

| Piece | Path |
|-------|------|
| Hook config | `.agents/hooks/docs-resolver-lint.json` |
| Logic | `scripts/hooks/docs-resolver-lint.mjs` |
| Prompt body | `scripts/hooks/docs-resolver-lint.prompt.md` |

**When due:** PostToolUse saw edits under resolver paths / `src/**` / `package.json` and `AGENTS.md`/`HUMANS.md` were not updated at or after that change (per session state in `.agents/state/`, gitignored).  
**When not:** docs edited after the code change (clears due), or only noise paths (`cache/`, `data/`, lockfiles).

## MCP (optional)

Hosted Browserbase MCP config decrypts to `.agents/config.toml` (from `secrets/agents-config.toml.age`). Auth automation for Instagram uses the Stagehand SDK path, not MCP.
