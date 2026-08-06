import { describe, it } from "node:test";
import assert from "node:assert/strict";
import { readFileSync } from "node:fs";
import { resolve, dirname } from "node:path";
import { fileURLToPath } from "node:url";
import {
  ACT_CLICK_LOGIN,
  ACT_TYPE_PASSWORD,
  ACT_TYPE_TOTP,
  ACT_TYPE_USERNAME,
  INSTAGRAM_AUTH_CACHE_DIR,
  instructionContainsSecret,
  passwordVariables,
  totpVariables,
  usernameVariables,
} from "./prompts.js";
import {
  createStagehand,
  resolveAuthCacheDir,
  INSTAGRAM_AUTH_CACHE_DIR as CACHE_FROM_STAGEHAND,
} from "../stagehand.js";
import { classifyPageByUrl } from "./login.js";

const root = resolve(dirname(fileURLToPath(import.meta.url)), "../..");

describe("Stagehand optimization: prompts + cache", () => {
  it("exports workflow-scoped cache dir name", () => {
    assert.equal(INSTAGRAM_AUTH_CACHE_DIR, "cache/instagram-auth");
    assert.equal(CACHE_FROM_STAGEHAND, "cache/instagram-auth");
    assert.ok(resolveAuthCacheDir().endsWith("cache/instagram-auth"));
  });

  it("createStagehand wires cacheDir into Stagehand constructor options", () => {
    // Drive real factory with a fake API key — inspect instance for cacheDir
    const prev = process.env.BROWSERBASE_API_KEY;
    process.env.BROWSERBASE_API_KEY = "test-key-not-real";
    try {
      const sh = createStagehand({ contextId: "ctx-test-uuid" });
      const anySh = sh as unknown as {
        cacheDir?: string;
        opts?: { cacheDir?: string };
        stagehandOptions?: { cacheDir?: string };
      };
      // Stagehand may store options differently; also re-read source contract
      const stagehandSrc = readFileSync(
        resolve(root, "src/stagehand.ts"),
        "utf8",
      );
      assert.match(stagehandSrc, /cacheDir/);
      assert.match(stagehandSrc, /INSTAGRAM_AUTH_CACHE_DIR|instagram-auth/);
      // Prefer runtime field if present
      const runtime =
        anySh.cacheDir ?? anySh.opts?.cacheDir ?? anySh.stagehandOptions?.cacheDir;
      if (runtime) {
        assert.match(String(runtime), /instagram-auth/);
      }
      // Factory returns a Stagehand instance
      assert.equal(typeof sh.init, "function");
    } finally {
      if (prev === undefined) delete process.env.BROWSERBASE_API_KEY;
      else process.env.BROWSERBASE_API_KEY = prev;
    }
  });

  it("credential acts use %variables% and helpers do not put secrets in instructions", () => {
    const secretUser = "unique_user_xyz_99";
    const secretPass = "unique_pass_abc_!!";
    const secretTotp = "123456";

    for (const instr of [
      ACT_TYPE_USERNAME,
      ACT_TYPE_PASSWORD,
      ACT_TYPE_TOTP,
      ACT_CLICK_LOGIN,
    ]) {
      assert.equal(
        instructionContainsSecret(instr, secretUser),
        false,
        `instruction embeds user: ${instr}`,
      );
      assert.equal(instructionContainsSecret(instr, secretPass), false);
      assert.equal(instructionContainsSecret(instr, secretTotp), false);
    }

    assert.match(ACT_TYPE_USERNAME, /%username%/);
    assert.match(ACT_TYPE_PASSWORD, /%password%/);
    assert.match(ACT_TYPE_TOTP, /%totp_code%/);

    const u = usernameVariables(secretUser);
    const p = passwordVariables(secretPass);
    const t = totpVariables(secretTotp);
    assert.equal(u.variables.username, secretUser);
    assert.equal(p.variables.password, secretPass);
    assert.equal(t.variables.totp_code, secretTotp);

    // Real shipped login source must call act with variables, not template secrets
    const loginSrc = readFileSync(
      resolve(root, "src/instagram/login.ts"),
      "utf8",
    );
    assert.match(loginSrc, /usernameVariables|ACT_TYPE_USERNAME/);
    assert.match(loginSrc, /passwordVariables|ACT_TYPE_PASSWORD/);
    assert.match(loginSrc, /totpVariables|ACT_TYPE_TOTP/);
    // Must not interpolate account.pass / generateTOTP into act template strings
    assert.doesNotMatch(
      loginSrc,
      /act\(\s*`[^`]*\$\{account\.pass\}/,
    );
    assert.doesNotMatch(
      loginSrc,
      /act\(\s*`[^`]*\$\{account\.user\}/,
    );
    assert.doesNotMatch(loginSrc, /act\(\s*`[^`]*\$\{code\}/);
    assert.doesNotMatch(loginSrc, /act\(\s*`[^`]*generateTOTP/);
  });

  it("classifyPageByUrl short-circuits without LLM for known IG URLs", () => {
    assert.equal(
      classifyPageByUrl("https://www.instagram.com/accounts/login/"),
      "login",
    );
    assert.equal(
      classifyPageByUrl(
        "https://www.instagram.com/accounts/login/two_step_verification",
      ),
      "totp",
    );
    assert.equal(
      classifyPageByUrl("https://www.instagram.com/accounts/onetap/"),
      "home",
    );
    assert.equal(classifyPageByUrl("https://www.instagram.com/"), "home");
    assert.equal(
      classifyPageByUrl("https://www.instagram.com/challenge/"),
      "checkpoint",
    );
    assert.equal(classifyPageByUrl("https://www.instagram.com/explore/"), null);
  });

  it("login source uses observe for optional UI and omits pageSnapshot on hot path", () => {
    const loginSrc = readFileSync(
      resolve(root, "src/instagram/login.ts"),
      "utf8",
    );
    assert.match(loginSrc, /\.observe\(/);
    assert.doesNotMatch(loginSrc, /pageSnapshot/);
    // session warm path should not require extract
    const sessionSrc = readFileSync(
      resolve(root, "src/instagram/session.ts"),
      "utf8",
    );
    assert.doesNotMatch(sessionSrc, /\.extract\(/);
    assert.match(sessionSrc, /classifyPageByUrl/);
  });
});
