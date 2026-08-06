import { describe, it, before, after } from "node:test";
import assert from "node:assert/strict";
import { mkdtempSync, readFileSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";

const scratch = mkdtempSync(join(tmpdir(), "patronum-ctx-"));
const storeFile = join(scratch, "contexts.json");
process.env.PATRONUM_CONTEXTS_PATH = storeFile;

// Import after env is set so store path resolves correctly
const {
  setContextId,
  getContextId,
  getAllContextIds,
  clearContextId,
} = await import("./contexts.js");

describe("context store multi-user map", () => {
  after(() => {
    try {
      rmSync(scratch, { recursive: true, force: true });
    } catch {
      // ignore
    }
  });

  it("persists distinct context ids per username", async () => {
    await setContextId("alice", "ctx-alice-1");
    await setContextId("bob", "ctx-bob-1");
    await setContextId("carol", "ctx-carol-1");

    assert.equal(getContextId("alice"), "ctx-alice-1");
    assert.equal(getContextId("bob"), "ctx-bob-1");
    assert.equal(getContextId("carol"), "ctx-carol-1");

    const all = getAllContextIds();
    assert.equal(Object.keys(all).length, 3);
    assert.notEqual(all.alice, all.bob);
    assert.notEqual(all.bob, all.carol);
  });

  it("concurrent setContextId does not clobber other users", async () => {
    const users = Array.from({ length: 12 }, (_, i) => `user${i}`);
    await Promise.all(
      users.map((u, i) => setContextId(u, `ctx-concurrent-${i}`)),
    );

    const all = getAllContextIds();
    for (let i = 0; i < users.length; i++) {
      assert.equal(
        all[users[i]!],
        `ctx-concurrent-${i}`,
        `missing or wrong id for ${users[i]}`,
      );
    }

    // On-disk file matches in-memory read via real helpers
    const disk = JSON.parse(readFileSync(storeFile, "utf8")) as Record<
      string,
      string
    >;
    for (const u of users) {
      assert.equal(disk[u], all[u]);
    }
  });

  it("clearContextId removes only the target username", async () => {
    await setContextId("keep-me", "ctx-keep");
    await setContextId("drop-me", "ctx-drop");
    await clearContextId("drop-me");
    assert.equal(getContextId("keep-me"), "ctx-keep");
    assert.equal(getContextId("drop-me"), undefined);
  });
});
