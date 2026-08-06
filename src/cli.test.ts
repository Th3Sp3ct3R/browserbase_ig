import { describe, it } from "node:test";
import assert from "node:assert/strict";
import { execFileSync } from "node:child_process";
import { resolve, dirname } from "node:path";
import { fileURLToPath } from "node:url";
import { helpText } from "./cli.js";

const root = resolve(dirname(fileURLToPath(import.meta.url)), "..");

describe("CLI help", () => {
  it("helpText documents all commands and concurrent path", () => {
    const text = helpText();
    for (const needle of [
      "login",
      "session",
      "start",
      "all",
      "concurrent",
      "--user",
      "--new-context",
      "accounts.json",
      "data/contexts.json",
      "AGENTS.md",
      "bun run",
      "notifications",
    ]) {
      assert.match(text, new RegExp(needle.replace(".", "\\.")));
    }
  });

  it("bun src/cli.ts --help prints usage and exits 0", () => {
    const out = execFileSync("bun", ["src/cli.ts", "--help"], {
      cwd: root,
      encoding: "utf8",
      env: process.env,
    });
    assert.match(out, /USAGE/);
    assert.match(out, /bun run all/);
    assert.match(out, /COMMANDS/);
  });

  it("unknown command prints help and exits non-zero", () => {
    let code = 0;
    let combined = "";
    try {
      execFileSync("bun", ["src/cli.ts", "not-a-command"], {
        cwd: root,
        encoding: "utf8",
        env: process.env,
        stdio: ["ignore", "pipe", "pipe"],
      });
    } catch (err) {
      const e = err as {
        status?: number;
        stdout?: string;
        stderr?: string;
      };
      code = e.status ?? 0;
      combined = `${e.stdout ?? ""}${e.stderr ?? ""}`;
    }
    assert.notEqual(code, 0);
    assert.match(combined, /Unknown command/);
    assert.match(combined, /USAGE/);
  });
});
