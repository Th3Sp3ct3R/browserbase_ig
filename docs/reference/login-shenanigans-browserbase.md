# Login shenanigans (Browserbase)

Main referential tree from `patronum.org` — Browserbase templates that define how Patronum persists Instagram login and handles MFA.

Source outline: `* Login shenanigans <browserbase>` in the local org notes (gitignored; secrets stay there).

## Persist login sessions

**Run:** Persist login sessions (Browserbase context template)

- Template: https://github.com/browserbase/templates/tree/dev/typescript/context
- In-repo mapping: Browserbase **contexts** via `src/contexts.ts` → `data/contexts.json`; sessions via `createStagehand({ contextId })` in `src/stagehand.ts`

## MFA handling: TOTP code generation

**Run:** MFA handling: TOTP code generation template

- Template: https://github.com/browserbase/templates/tree/dev/typescript/mfa-handling
- In-repo mapping: `src/totp.ts` (`generateTOTP`, `totpSecondsLeft`) + automated TOTP acts in `src/instagram/login.ts`

## Skip MFA on repeat logins

**Run:** Skip MFA on repeat logins template (manual MFA + contexts)

- Template: https://github.com/browserbase/templates/tree/dev/typescript/manual-mfa-with-contexts
- In-repo mapping: warm path `src/instagram/session.ts` → `openAuthenticatedSession()` reuses context cookies so password + TOTP are skipped when the context is still good

## Combined mental model

```
context template     → cookie jar (Browserbase context id per user)
mfa-handling         → generate TOTP, type it once on cold login
manual-mfa-contexts  → next session opens with context; MFA already done
```

| Org bullet | Upstream | Patronum |
|------------|----------|----------|
| Persist login sessions | `typescript/context` | `ensureContextId` / `setContextId` / context on session create |
| MFA TOTP generation | `typescript/mfa-handling` | `loginInstagram` + `totp.ts` |
| Skip MFA on repeat | `typescript/manual-mfa-with-contexts` | `openAuthenticatedSession` warm path |
