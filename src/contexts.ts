import { existsSync, mkdirSync, readFileSync, writeFileSync } from "node:fs";
import { dirname, resolve } from "node:path";
import { fileURLToPath } from "node:url";
import { Browserbase } from "@browserbasehq/sdk";

const root = resolve(dirname(fileURLToPath(import.meta.url)), "..");

/** Override for tests via PATRONUM_CONTEXTS_PATH; default data/contexts.json */
function storePath(): string {
  if (process.env.PATRONUM_CONTEXTS_PATH) {
    return resolve(process.env.PATRONUM_CONTEXTS_PATH);
  }
  return resolve(root, "data", "contexts.json");
}

export type ContextMap = Record<string, string>;

/**
 * Serialize store mutations so concurrent sessions cannot clobber each other.
 * Node is single-threaded, but we still queue async create+write sequences.
 */
let writeChain: Promise<unknown> = Promise.resolve();

function withStoreLock<T>(fn: () => T | Promise<T>): Promise<T> {
  const run = writeChain.then(() => fn());
  // Keep the chain alive even if a write fails
  writeChain = run.then(
    () => undefined,
    () => undefined,
  );
  return run;
}

function readStore(): ContextMap {
  const path = storePath();
  if (!existsSync(path)) return {};
  try {
    return JSON.parse(readFileSync(path, "utf8")) as ContextMap;
  } catch {
    return {};
  }
}

function writeStore(map: ContextMap): void {
  const path = storePath();
  mkdirSync(dirname(path), { recursive: true });
  writeFileSync(path, JSON.stringify(map, null, 2) + "\n", "utf8");
}

export function getContextId(username: string): string | undefined {
  return readStore()[username];
}

/** Snapshot of the whole username → context id map. */
export function getAllContextIds(): ContextMap {
  return { ...readStore() };
}

/**
 * Persist context id for username. Serialized so concurrent account runs
 * cannot overwrite each other's entries.
 */
export async function setContextId(
  username: string,
  contextId: string,
): Promise<void> {
  await withStoreLock(() => {
    const map = readStore();
    map[username] = contextId;
    writeStore(map);
  });
}

export async function clearContextId(username: string): Promise<void> {
  await withStoreLock(() => {
    const map = readStore();
    delete map[username];
    writeStore(map);
  });
}

export function browserbaseClient(): Browserbase {
  const apiKey = process.env.BROWSERBASE_API_KEY;
  if (!apiKey) {
    throw new Error("BROWSERBASE_API_KEY is not set");
  }
  return new Browserbase({ apiKey });
}

/** Create a new Browserbase context and remember it for this username. */
export async function ensureContextId(
  username: string,
  forceNew = false,
): Promise<string> {
  if (!forceNew) {
    const existing = getContextId(username);
    if (existing) return existing;
  }

  // Serialize create+persist so two cold accounts don't race on the store
  return withStoreLock(async () => {
    if (!forceNew) {
      const existing = getContextId(username);
      if (existing) return existing;
    }
    const bb = browserbaseClient();
    const context = await bb.contexts.create();
    const map = readStore();
    map[username] = context.id;
    writeStore(map);
    console.log(`[context] created ${context.id} for ${username}`);
    return context.id;
  });
}
