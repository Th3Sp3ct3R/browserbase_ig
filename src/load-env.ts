/**
 * Load .env from the package root into process.env.
 *
 * Bun's built-in .env auto-load and `dotenv/config` do NOT populate
 * process.env in some sandboxed/CI shells (observed: process.cwd() inside the
 * bun process differs from the invoking shell, and dotenv's cwd-based lookup
 * misses). This reads the package-root .env by absolute path and assigns any
 * keys that are not already set — so `bun run scrape:api` works without a
 * manual `set -a && . ./.env` prefix. Import this FIRST, before any module
 * that reads process.env at load time.
 */
import { readFileSync, existsSync } from "node:fs";
import { resolve, dirname } from "node:path";
import { fileURLToPath } from "node:url";

const envPath = resolve(dirname(fileURLToPath(import.meta.url)), "..", ".env");

if (existsSync(envPath)) {
  const text = readFileSync(envPath, "utf8");
  for (const rawLine of text.split(/\r?\n/)) {
    const line = rawLine.trim();
    if (!line || line.startsWith("#")) continue;
    const eq = line.indexOf("=");
    if (eq === -1) continue;
    const key = line.slice(0, eq).trim();
    if (!key) continue;
    let val = line.slice(eq + 1).trim();
    if (
      (val.startsWith('"') && val.endsWith('"')) ||
      (val.startsWith("'") && val.endsWith("'"))
    ) {
      val = val.slice(1, -1);
    }
    // Override when unset OR empty — sandboxed shells sometimes export keys
    // as "" which would otherwise shadow the real .env value.
    if (!process.env[key]) process.env[key] = val;
  }
}
