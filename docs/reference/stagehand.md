# Stagehand

Main referential tree from `patronum.org` — Stagehand docs used to build and operate Patronum’s browser automation.

Source outline: `* Stagehand` in the local org notes (gitignored).

## Install

- TypeScript install: https://docs.stagehand.dev/v3/first-steps/installation#typescript
- In-repo: `package.json` dependency `@browserbasehq/stagehand`; factory `src/stagehand.ts` → `createStagehand()`

## Full reference (self-healing)

- Stagehand class reference (includes **selfHeal** and core API): https://docs.stagehand.dev/v3/references/stagehand
- In-repo: `act` / `observe` / `extract` via Stagehand instance; optional `selfHeal` is available on options but not forced on for every run

## Optimisation

Best-practice guides that shaped login/session/map code:

| Guide | URL |
|-------|-----|
| Caching | https://docs.stagehand.dev/v3/best-practices/caching |
| Deterministic agent | https://docs.stagehand.dev/v3/best-practices/deterministic-agent |
| Speed optimization | https://docs.stagehand.dev/v3/best-practices/speed-optimization |
| Prompting best practices | https://docs.stagehand.dev/v3/best-practices/prompting-best-practices |

In-repo:

- `cacheDir: cache/instagram-auth` (`INSTAGRAM_AUTH_CACHE_DIR`, `resolveAuthCacheDir`)
- Stable act strings + `%variables%` in `src/instagram/prompts.ts`
- URL short-circuit before LLM (`classifyPageByUrl`); observe → act for optional UI
- Explicit login/session scripts (not free-form agent loops on the hot path)

## Making maps

| Primitive | URL | Patronum use |
|-----------|-----|----------------|
| Observe | https://docs.stagehand.dev/v3/basics/observe | Discover interactive elements; map tools + login optional UI |
| Extract | https://docs.stagehand.dev/v3/basics/extract | A11y / structured page data; notifications list |

In-repo tooling:

- `bun run map` → `src/map-elements.ts`
- `bun run map:deep` → `src/map-deep.ts`
- `bun run notifications` → `src/log-notifications.ts` (map-driven open + extract)

## Index

Stagehand docs index (llms.txt): https://docs.stagehand.dev/llms.txt
