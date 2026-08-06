import { describe, it } from "node:test";
import assert from "node:assert/strict";
import type { Account } from "./accounts.js";
import { runAllAccountsConcurrent } from "./concurrent.js";
import type { SessionCheckResult } from "./instagram/session.js";

function fakeAccount(user: string): Account {
  return {
    user,
    pass: "x",
    totp_secret: "SEGVYV46Q3L43OA2QAWSVQ5XEFBBMWEP",
    email: `${user}@example.com`,
    "email-pass": "x",
  };
}

describe("runAllAccountsConcurrent", () => {
  it("runs all accounts with overlapping lifetimes (not pure sequential)", async () => {
    const accounts = [fakeAccount("a"), fakeAccount("b"), fakeAccount("c")];
    let inFlight = 0;
    let maxInFlight = 0;
    const openOrder: string[] = [];

    const openSession = async (
      account: Account,
    ): Promise<SessionCheckResult> => {
      openOrder.push(account.user);
      inFlight++;
      maxInFlight = Math.max(maxInFlight, inFlight);
      // Stagger so concurrent starts can overlap
      await new Promise((r) => setTimeout(r, 40));
      inFlight--;
      return {
        contextId: `ctx-${account.user}`,
        sessionId: `sess-${account.user}`,
        liveUrl: `https://browserbase.com/sessions/sess-${account.user}`,
        loggedIn: true,
        detail: `Authenticated as ${account.user}`,
        didLogin: false,
      };
    };

    const result = await runAllAccountsConcurrent(accounts, openSession);

    assert.equal(result.command, "all");
    assert.equal(result.concurrent, true);
    assert.equal(result.ok, true);
    assert.equal(result.accounts.length, 3);
    assert.ok(
      maxInFlight >= 2,
      `expected overlapping work, maxInFlight=${maxInFlight}`,
    );

    for (const row of result.accounts) {
      assert.equal(row.ok, true);
      assert.ok(row.contextId?.startsWith("ctx-"));
      assert.equal(row.didLogin, false);
      assert.ok(row.startedAt <= row.finishedAt);
    }

    // All started before any pure serial chain would finish third
    const starts = result.accounts.map((a) => a.startedAt);
    const finishes = result.accounts.map((a) => a.finishedAt);
    const earliestFinish = Math.min(...finishes);
    const latestStart = Math.max(...starts);
    assert.ok(
      latestStart < earliestFinish || maxInFlight >= 2,
      "starts should overlap finishes of concurrent work",
    );
    assert.deepEqual(openOrder.sort(), ["a", "b", "c"]);
  });

  it("isolates per-account failures without failing siblings", async () => {
    const accounts = [
      fakeAccount("ok1"),
      fakeAccount("bad"),
      fakeAccount("ok2"),
    ];

    const openSession = async (
      account: Account,
    ): Promise<SessionCheckResult> => {
      if (account.user === "bad") {
        throw new Error("simulated login failure");
      }
      return {
        contextId: `ctx-${account.user}`,
        sessionId: `sess-${account.user}`,
        liveUrl: "https://browserbase.com/sessions/x",
        loggedIn: true,
        detail: account.user,
        didLogin: false,
      };
    };

    const result = await runAllAccountsConcurrent(accounts, openSession);

    assert.equal(result.ok, false);
    const byUser = Object.fromEntries(result.accounts.map((r) => [r.user, r]));
    assert.equal(byUser.ok1!.ok, true);
    assert.equal(byUser.ok2!.ok, true);
    assert.equal(byUser.bad!.ok, false);
    assert.match(byUser.bad!.error ?? "", /simulated login failure/);
    assert.equal(byUser.ok1!.contextId, "ctx-ok1");
    assert.equal(byUser.ok2!.contextId, "ctx-ok2");
  });

  it("reports ok=false when session returns not logged in", async () => {
    const accounts = [fakeAccount("half")];
    const result = await runAllAccountsConcurrent(accounts, async () => ({
      contextId: "ctx-half",
      sessionId: "sess-half",
      liveUrl: "https://browserbase.com/sessions/half",
      loggedIn: false,
      detail: "Login form",
      didLogin: false,
    }));
    assert.equal(result.ok, false);
    assert.equal(result.accounts[0]!.ok, false);
    assert.equal(result.accounts[0]!.user, "half");
  });
});
