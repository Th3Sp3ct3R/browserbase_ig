/**
 * Provision a patronum account for the mobile API (instagram-private-api).
 *
 * One-time flow: fresh mobile login through a FIXED proxy, handling TOTP and
 * email/SMS checkpoint challenges, then persist the mobile session to
 * data/mobile-sessions/<user>.json. After this, `scrape:native` reuses the
 * saved session (consistent device + IP) — no re-login, no checkpoint.
 *
 * Why a saved mobile session (not the Browserbase cookies): the mobile API
 * rejects a session minted for a different IP/context. A native mobile login
 * bound to a stable proxy is the only consistent path (this is instagrowth's
 * model: stored session_state + fixed proxy).
 *
 * Usage — step 1 (trigger login / checkpoint):
 *   IG_PROXY='http://user:pass@host:port' \
 *     bun src/provision-native.ts --user vaehtg2025 [--password 'CURRENT_PW']
 *
 * Usage — step 2 (if a checkpoint code was emailed/texted):
 *   IG_PROXY='http://user:pass@host:port' \
 *     bun src/provision-native.ts --user vaehtg2025 --checkpoint-code 123456
 *
 * The proxy MUST stay the same across steps and all later scrapes.
 */
import "./load-env.js";
import { writeFileSync, mkdirSync, existsSync, readFileSync } from "node:fs";
import { resolve, dirname } from "node:path";
import { fileURLToPath } from "node:url";
import { IgApiClient } from "instagram-private-api";
import { getAccount } from "./accounts.js";
import { generateTOTP, totpSecondsLeft } from "./totp.js";

const root = resolve(dirname(fileURLToPath(import.meta.url)), "..");
const sleep = (ms: number) => new Promise((r) => setTimeout(r, ms));

export function sessionPath(user: string): string {
  return resolve(root, "data", "mobile-sessions", `${user}.json`);
}

function parse(argv: string[]) {
  const out: { user?: string; password?: string; code?: string; method?: string } = {};
  for (let i = 0; i < argv.length; i++) {
    const a = argv[i]!;
    if (a === "--user" || a === "-u") out.user = argv[++i];
    else if (a.startsWith("--user=")) out.user = a.slice(7);
    else if (a === "--password") out.password = argv[++i];
    else if (a.startsWith("--password=")) out.password = a.slice(11);
    else if (a === "--checkpoint-code") out.code = argv[++i];
    else if (a.startsWith("--checkpoint-code=")) out.code = a.slice(18);
    else if (a === "--method") out.method = argv[++i]; // 0=SMS, 1=email
    else if (a.startsWith("--method=")) out.method = a.slice(9);
  }
  return out;
}

async function saveSession(user: string, ig: IgApiClient) {
  const serialized: any = await ig.state.serialize();
  delete serialized.constants; // huge + regenerated on deserialize
  const dir = dirname(sessionPath(user));
  mkdirSync(dir, { recursive: true });
  writeFileSync(sessionPath(user), JSON.stringify(serialized, null, 2), "utf8");
  console.log(`[provision] saved mobile session → ${sessionPath(user)}`);
}

async function main() {
  const args = parse(process.argv.slice(2));
  if (!args.user) { console.error("Missing --user"); process.exit(2); }
  const proxy = process.env.IG_PROXY;
  if (!proxy) { console.error("IG_PROXY is required and must be the same across all steps + later scrapes."); process.exit(3); }

  const account = getAccount(args.user);
  const password = args.password || account.pass;
  const ig = new IgApiClient();
  ig.state.generateDevice(account.user); // deterministic device from username
  ig.state.proxyUrl = proxy;

  // If a prior in-progress session exists (checkpoint step 2), restore it so the
  // challenge context carries over.
  if (existsSync(sessionPath(account.user)) && args.code) {
    try {
      await ig.state.deserialize(JSON.parse(readFileSync(sessionPath(account.user), "utf8")));
      console.log("[provision] restored in-progress session for checkpoint step");
    } catch { /* fresh */ }
  }

  console.log(`[provision] @${account.user} via proxy — ${args.code ? "submitting checkpoint code" : "login"}`);

  // Checkpoint step 2: submit the emailed/texted code
  if (args.code) {
    try {
      await (ig as any).challenge.sendSecurityCode(args.code);
      console.log("[provision] checkpoint code accepted");
      await saveSession(account.user, ig);
      console.log("[provision] DONE — provisioned. Run: bun run scrape:native -- --user " + account.user + " --target <t>");
      return;
    } catch (err: any) {
      console.error("[provision] checkpoint code rejected:", err?.message ?? err);
      process.exit(1);
    }
  }

  await ig.simulate.preLoginFlow();

  try {
    await ig.account.login(account.user, password);
    console.log("[provision] login OK (no 2FA/checkpoint)");
    await saveSession(account.user, ig);
    console.log("[provision] DONE — provisioned.");
    return;
  } catch (err: any) {
    const name = err?.name ?? "";
    const body = err?.response?.body ?? {};

    // 2FA (TOTP)
    const twoFactorInfo = body.two_factor_info ?? err?.twoFactorInfo ?? null;
    if (name.includes("TwoFactor") || twoFactorInfo) {
      const identifier = twoFactorInfo?.two_factor_identifier;
      if (!identifier) { console.error("[provision] 2FA required but no identifier"); process.exit(1); }
      if (totpSecondsLeft() < 6) await sleep(totpSecondsLeft() * 1000 + 400);
      console.log(`[provision] submitting TOTP (valid ~${totpSecondsLeft()}s)`);
      try {
        await ig.account.twoFactorLogin({
          username: account.user, verificationCode: generateTOTP(account.totp_secret),
          twoFactorIdentifier: identifier, verificationMethod: "0", trustThisDevice: "1",
        });
        console.log("[provision] 2FA OK");
        await saveSession(account.user, ig);
        console.log("[provision] DONE — provisioned.");
        return;
      } catch (e2: any) {
        console.error("[provision] 2FA failed:", e2?.message ?? e2);
        process.exit(1);
      }
    }

    // Checkpoint challenge
    if (name.includes("Checkpoint") || body.message === "checkpoint_required" || body.error_type === "checkpoint_challenge_required") {
      console.log("[provision] checkpoint required — triggering challenge…");
      try {
        await (ig as any).challenge.auto(true);
        const state: any = (ig as any).challenge?.state ?? {};
        console.log(`[provision] challenge step: ${state.step_name ?? "?"} (contact hint: ${JSON.stringify(state.step_data ?? {})})`);
        // Optionally select method (1=email, 0=SMS)
        if (args.method && state.step_name === "select_verify_method") {
          await (ig as any).challenge.selectVerifyMethod(args.method);
          console.log(`[provision] selected verify method ${args.method}`);
        }
        await saveSession(account.user, ig); // persist challenge context for step 2
        console.log("\n[provision] A verification code was sent (check the account's email/SMS).");
        console.log("[provision] Re-run WITH the code, same proxy:");
        console.log(`  IG_PROXY='${proxy.replace(/:[^:@]*@/, ":***@")}' bun src/provision-native.ts --user ${account.user} --checkpoint-code CODE`);
        return;
      } catch (e3: any) {
        console.error("[provision] challenge trigger failed:", e3?.message ?? e3);
        process.exit(1);
      }
    }

    // Bad password
    if (name.includes("BadPassword") || body.message?.includes?.("password")) {
      console.error("\n[provision] Instagram rejected the password for @" + account.user + ".");
      console.error("The stored password is stale or wrong. Re-run with the CURRENT password:");
      console.error(`  IG_PROXY='...' bun src/provision-native.ts --user ${account.user} --password 'CURRENT_PW'`);
      process.exit(1);
    }

    console.error("[provision] login error:", err?.message ?? err);
    process.exit(1);
  }
}

main().catch((err) => {
  console.error("[provision] error:", err instanceof Error ? err.message : err);
  process.exit(1);
});
