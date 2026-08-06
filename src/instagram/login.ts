import { z } from "zod";
import type { Stagehand } from "@browserbasehq/stagehand";
import type { Account } from "../accounts.js";
import { generateTOTP, totpSecondsLeft } from "../totp.js";
import { createStagehand, sessionLiveUrl } from "../stagehand.js";
import { ensureContextId } from "../contexts.js";
import {
  ACT_CLICK_AUTH_APP,
  ACT_CLICK_LOGIN,
  ACT_CLICK_TOTP_SUBMIT,
  ACT_TYPE_PASSWORD,
  ACT_TYPE_TOTP,
  ACT_TYPE_USERNAME,
  OBSERVE_COOKIE_ACCEPT,
  OBSERVE_LOGIN_FORM,
  OBSERVE_POST_LOGIN_DISMISS,
  OBSERVE_TOTP_CODE_FIELD,
  OBSERVE_TOTP_SUBMIT,
  passwordVariables,
  totpVariables,
  usernameVariables,
} from "./prompts.js";

const IG_LOGIN = "https://www.instagram.com/accounts/login/";
const IG_HOME = "https://www.instagram.com/";

export type LoginResult = {
  contextId: string;
  sessionId: string;
  liveUrl: string;
  loggedInAs: string;
};

async function sleep(ms: number) {
  await new Promise((r) => setTimeout(r, ms));
}

/** Best-effort cookie dismiss via observe→act (one LLM hop, then free acts). */
async function dismissCookieBanner(stagehand: Stagehand) {
  try {
    const actions = await stagehand.observe(OBSERVE_COOKIE_ACCEPT);
    if (actions.length > 0) {
      await stagehand.act(actions[0]!);
      await sleep(800);
    }
  } catch {
    // optional
  }
}

/** Dismiss Save login / notifications via observe→act loop. */
async function dismissPostLoginModals(stagehand: Stagehand) {
  for (let round = 0; round < 4; round++) {
    try {
      const actions = await stagehand.observe(OBSERVE_POST_LOGIN_DISMISS);
      if (actions.length === 0) break;
      await stagehand.act(actions[0]!);
      await sleep(1000);
    } catch {
      break;
    }
  }
}

type PageKind = "login" | "totp" | "checkpoint" | "home" | "unknown";

/**
 * Classify page with URL heuristics first (no LLM).
 * LLM extract only when URL cannot decide.
 */
export function classifyPageByUrl(pageUrl: string): PageKind | null {
  const url = pageUrl.toLowerCase();
  if (
    url.includes("/challenge") ||
    url.includes("checkpoint") ||
    url.includes("auth_platform")
  ) {
    return "checkpoint";
  }
  if (
    url.includes("two_factor") ||
    url.includes("two-factor") ||
    url.includes("two_step")
  ) {
    return "totp";
  }
  if (
    url.includes("/accounts/onetap") ||
    url.includes("/accounts/edit") ||
    url.includes("/direct/") ||
    url.includes("/reels") ||
    url === "https://www.instagram.com/" ||
    url.startsWith("https://www.instagram.com/?")
  ) {
    return "home";
  }
  if (url.includes("/accounts/login") && !url.includes("two")) {
    return "login";
  }
  return null;
}

async function classifyPage(
  stagehand: Stagehand,
  pageUrl: string,
): Promise<PageKind> {
  const fromUrl = classifyPageByUrl(pageUrl);
  if (fromUrl) return fromUrl;

  try {
    return await stagehand.extract(
      "Classify the Instagram page kind. Pick login if username/password form, totp if 2FA code or method picker, checkpoint if captcha or blocked, home if logged-in feed or app shell, unknown otherwise.",
      z
        .enum(["login", "totp", "checkpoint", "home", "unknown"])
        .describe("Instagram page kind from visible UI"),
    );
  } catch {
    return "unknown";
  }
}

/**
 * Fill login form: secrets via variables (stable cache keys).
 * Prefer observe once for structure, then variable acts for type/click.
 */
async function fillLoginForm(
  stagehand: Stagehand,
  account: Account,
): Promise<void> {
  const page = stagehand.context.pages()[0]!;

  // Speed: one observe to plan form structure (optional cache warm)
  try {
    await stagehand.observe(OBSERVE_LOGIN_FORM);
  } catch {
    // continue with direct acts
  }

  console.log("[login] act: type username (variables)");
  await stagehand.act(ACT_TYPE_USERNAME, {
    ...usernameVariables(account.user),
    timeout: 10_000,
  });
  await sleep(400);

  console.log("[login] act: type password (variables)");
  await stagehand.act(ACT_TYPE_PASSWORD, {
    ...passwordVariables(account.pass),
    timeout: 10_000,
  });
  await sleep(400);

  console.log("[login] act: click Log in");
  try {
    await page.keyPress("Enter");
  } catch {
    // ignore
  }
  await sleep(500);
  await stagehand.act(ACT_CLICK_LOGIN, { timeout: 8_000 });
}

async function submitTotp(
  stagehand: Stagehand,
  secret: string,
): Promise<PageKind> {
  const page = stagehand.context.pages()[0]!;

  // Prefer URL/DOM over extract when already on code entry
  let step: "method_picker" | "code_entry" | "other" = "code_entry";
  try {
    const codeFields = await stagehand.observe(OBSERVE_TOTP_CODE_FIELD);
    if (codeFields.length === 0) {
      const methods = await stagehand.observe(
        "Find Authentication app or text message options for two-factor",
      );
      step = methods.length > 0 ? "method_picker" : "other";
    }
  } catch {
    step = "code_entry";
  }
  console.log(`[totp] step: ${step}`);

  if (step === "method_picker") {
    console.log("[totp] selecting authentication app…");
    try {
      await stagehand.act(ACT_CLICK_AUTH_APP, { timeout: 8_000 });
      await sleep(2000);
    } catch {
      // continue
    }
  }

  if (totpSecondsLeft() < 8) {
    console.log("[totp] waiting for next time window…");
    await sleep(totpSecondsLeft() * 1000 + 400);
  }

  async function enterAndSubmitCode(code: string) {
    console.log(`[totp] entering code (valid ~${totpSecondsLeft()}s)`);
    // Variables keep TOTP digits out of instruction / cache key
    await stagehand.act(ACT_TYPE_TOTP, {
      ...totpVariables(code),
      timeout: 10_000,
    });
    try {
      await page.keyPress("Enter");
    } catch {
      // ignore
    }
    await sleep(400);
    try {
      const submits = await stagehand.observe(OBSERVE_TOTP_SUBMIT);
      if (submits.length > 0) {
        await stagehand.act(submits[0]!);
      } else {
        await stagehand.act(ACT_CLICK_TOTP_SUBMIT, { timeout: 8_000 });
      }
    } catch {
      await stagehand.act(ACT_CLICK_TOTP_SUBMIT, { timeout: 8_000 });
    }
  }

  await enterAndSubmitCode(generateTOTP(secret));
  await sleep(4500);

  let kind = await classifyPage(stagehand, page.url());
  if (kind === "totp") {
    console.log("[totp] still on 2FA — retrying with fresh code");
    if (totpSecondsLeft() < 5) {
      await sleep(totpSecondsLeft() * 1000 + 400);
    }
    await enterAndSubmitCode(generateTOTP(secret));
    await sleep(4500);
    kind = await classifyPage(stagehand, page.url());
  }

  return kind;
}

async function runLoginInSession(
  stagehand: Stagehand,
  account: Account,
): Promise<string> {
  const page = stagehand.context.pages()[0]!;
  const liveUrl = sessionLiveUrl(stagehand);
  console.log(`[login] live view: ${liveUrl}`);

  console.log("[login] navigating to Instagram login…");
  try {
    await page.goto(IG_LOGIN, {
      waitUntil: "domcontentloaded",
      timeoutMs: 60_000,
    });
  } catch (err) {
    const msg = err instanceof Error ? err.message : String(err);
    console.log(`[login] navigation wait: ${msg} (url=${page.url()})`);
    if (!page.url() || page.url() === "about:blank") throw err;
  }
  await sleep(2500);
  await dismissCookieBanner(stagehand);

  // Context may already be authenticated — skip form if so (URL only, no extract)
  let kindEarly = await classifyPage(stagehand, page.url());
  if (kindEarly === "home") {
    console.log("[login] already authenticated via context");
    await dismissPostLoginModals(stagehand);
    return account.user;
  }

  console.log(`[login] signing in as ${account.user}…`);
  await fillLoginForm(stagehand, account);

  // Wait for navigation / 2FA
  for (let i = 0; i < 15; i++) {
    await sleep(1200);
    const url = page.url();
    if (
      !url.includes("/accounts/login") ||
      url.includes("two") ||
      url.includes("challenge")
    ) {
      break;
    }
  }

  let kind = await classifyPage(stagehand, page.url());
  console.log(`[login] page state: ${kind} (${page.url()})`);

  if (kind === "login" || kind === "unknown") {
    console.log("[login] retrying form fill once…");
    await fillLoginForm(stagehand, account);
    await sleep(5000);
    kind = await classifyPage(stagehand, page.url());
    console.log(`[login] after retry: ${kind} (${page.url()})`);
  }

  if (kind === "totp") {
    kind = await submitTotp(stagehand, account.totp_secret);
    console.log(`[login] after TOTP: ${kind} (${page.url()})`);
  }

  if (kind === "checkpoint") {
    throw new Error(
      `Instagram checkpoint/captcha. Complete manually then re-run session. Live: ${liveUrl}`,
    );
  }

  if (kind === "login" || kind === "totp") {
    throw new Error(
      `Login stuck (state=${kind}). Live: ${liveUrl}`,
    );
  }

  await dismissPostLoginModals(stagehand);

  try {
    await page.goto(IG_HOME, {
      waitUntil: "domcontentloaded",
      timeoutMs: 60_000,
    });
    await sleep(2000);
    await dismissPostLoginModals(stagehand);
  } catch {
    // stay
  }

  kind = await classifyPage(stagehand, page.url());
  if (kind === "login" || kind === "totp" || kind === "checkpoint") {
    throw new Error(
      `Login did not complete (state=${kind}). Live: ${liveUrl}`,
    );
  }

  // Prefer account username — avoid optional extract on success path
  const loggedInAs = account.user;
  console.log(`[login] success — ${loggedInAs} (${page.url()})`);
  return loggedInAs;
}

export async function loginInstagram(
  account: Account,
  options: { forceNewContext?: boolean } = {},
): Promise<LoginResult> {
  const contextId = await ensureContextId(
    account.user,
    options.forceNewContext,
  );
  const stagehand = createStagehand({ contextId });

  try {
    await stagehand.init();
    const liveUrl = sessionLiveUrl(stagehand);
    const sessionId =
      (stagehand as { browserbaseSessionID?: string }).browserbaseSessionID ??
      (stagehand as { browserbaseSessionId?: string }).browserbaseSessionId ??
      "unknown";

    const loggedInAs = await runLoginInSession(stagehand, account);

    return { contextId, sessionId, liveUrl, loggedInAs };
  } finally {
    await stagehand.close();
    console.log("[login] session closed; context should retain auth state");
  }
}
