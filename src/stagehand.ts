import { resolve, dirname } from "node:path";
import { fileURLToPath } from "node:url";
import { Stagehand } from "@browserbasehq/stagehand";
import { INSTAGRAM_AUTH_CACHE_DIR } from "./instagram/prompts.js";

export type CreateStagehandOptions = {
  /** Browserbase context ID for cookie/auth persistence */
  contextId: string;
  /** Attach to an existing session instead of creating one */
  browserbaseSessionID?: string;
  /**
   * Local Stagehand action cache directory (relative to package root).
   * Defaults to workflow-scoped cache/instagram-auth.
   * Set env PATRONUM_CLEAR_CACHE=true before a run to force fresh inference
   * (caller may rm the dir; this option alone only chooses the path).
   */
  cacheDir?: string;
  /**
   * Browserbase session auto-end timeout in seconds (project default is often ~300).
   * Raise for long observe/map runs.
   */
  sessionTimeoutSeconds?: number;
  /** Keep session alive after disconnect (Hobby+). */
  keepAlive?: boolean;
  /**
   * Route the Browserbase session through a specific external proxy
   * (http://user:pass@host:port) instead of Browserbase's built-in residential
   * pool. Use to make the browser session's egress IP match a mobile client's
   * proxy IP — Instagram checkpoints when a session hops IPs, so pinning both
   * to the same proxy keeps the session consistent.
   */
  externalProxy?: string;
};

/** Browserbase proxy config: external proxy array when given, else the built-in toggle. */
function toBrowserbaseProxies(externalProxy: string | undefined, useProxies: boolean) {
  if (!externalProxy) return useProxies;
  const u = new URL(externalProxy);
  return [
    {
      type: "external" as const,
      server: `${u.protocol}//${u.hostname}:${u.port}`,
      username: decodeURIComponent(u.username),
      password: decodeURIComponent(u.password),
    },
  ];
}

const root = resolve(dirname(fileURLToPath(import.meta.url)), "..");

/** Absolute path for the Instagram auth action cache. */
export function resolveAuthCacheDir(
  relative = INSTAGRAM_AUTH_CACHE_DIR,
): string {
  return resolve(root, relative);
}

/**
 * Stagehand on Browserbase with DeepSeek V4 Pro, context persistence,
 * and local action caching (cacheDir) per Stagehand v3 caching best practices.
 */
export function createStagehand(opts: CreateStagehandOptions): Stagehand {
  const apiKey = process.env.BROWSERBASE_API_KEY;
  if (!apiKey) {
    throw new Error("BROWSERBASE_API_KEY is not set");
  }

  // Stagehand auto-loads DEEPSEEK_API_KEY for deepseek/* models
  if (!process.env.DEEPSEEK_API_KEY && process.env.MODEL_API_KEY) {
    process.env.DEEPSEEK_API_KEY = process.env.MODEL_API_KEY;
  }

  const useProxies = process.env.BROWSERBASE_PROXIES !== "false";
  // Fall back to IG_PROXY so login + scrape route through the SAME fixed proxy
  // for an account (session IP consistency — avoids new-IP checkpoints).
  const externalProxy = opts.externalProxy ?? process.env.IG_PROXY;
  const cacheDir = resolveAuthCacheDir(
    opts.cacheDir ?? INSTAGRAM_AUTH_CACHE_DIR,
  );

  // disableAPI: run Stagehand LLM calls locally (DeepSeek) instead of
  // Stagehand hosted API — more reliable for multi-step act/observe flows.
  // cacheDir: local filesystem action cache (portable when disableAPI is true).
  return new Stagehand({
    env: "BROWSERBASE",
    apiKey,
    model: "deepseek/deepseek-v4-pro",
    disableAPI: true,
    // Keep secrets out of Stagehand logs
    verbose: 0,
    cacheDir,
    ...(opts.keepAlive !== undefined ? { keepAlive: opts.keepAlive } : {}),
    ...(opts.browserbaseSessionID
      ? { browserbaseSessionID: opts.browserbaseSessionID }
      : {
          browserbaseSessionCreateParams: {
            // Residential proxies reduce Instagram bot/checkpoint friction.
            // An external proxy (when supplied) pins egress IP for session
            // consistency with a mobile client.
            proxies: toBrowserbaseProxies(externalProxy, useProxies),
            // Long multi-surface map / browse runs need more than project default
            ...(opts.sessionTimeoutSeconds
              ? { timeout: opts.sessionTimeoutSeconds }
              : {}),
            ...(opts.keepAlive !== undefined
              ? { keepAlive: opts.keepAlive }
              : {}),
            browserSettings: {
              solveCaptchas: true,
              blockAds: true,
              // Fixed viewport stabilizes accessibility-tree cache keys
              viewport: { width: 1280, height: 800 },
              context: {
                id: opts.contextId,
                persist: true,
              },
            },
          },
        }),
  });
}

export function sessionLiveUrl(stagehand: Stagehand): string {
  const id =
    (stagehand as { browserbaseSessionID?: string }).browserbaseSessionID ??
    (stagehand as { browserbaseSessionId?: string }).browserbaseSessionId ??
    "unknown";
  return `https://browserbase.com/sessions/${id}`;
}

export { INSTAGRAM_AUTH_CACHE_DIR };
