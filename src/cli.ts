import "dotenv/config";
import { getAccount, loadAccounts } from "./accounts.js";
import { runAllAccountsConcurrent } from "./concurrent.js";
import { loginInstagram } from "./instagram/login.js";
import { openAuthenticatedSession } from "./instagram/session.js";

/** Human- and agent-readable CLI help (also printed for unknown commands). */
export function helpText(): string {
  return `patronum — Instagram auth via Stagehand + Browserbase contexts

USAGE
  bun run start -- [command] [options]
  bun run <script> -- [options]
  bun src/cli.ts [command] [options]

COMMANDS
  help, -h, --help     Show this help
  login                Full password + TOTP login; create/reuse context
  session              Open a session with stored context; login if missing
  start                Same as session (default when no command given)
  all                  Concurrent sessions for every account in accounts.json
  concurrent           Alias of all

OPTIONS
  --user, -u NAME      Account username (default: first in accounts.json)
  --user=NAME          Same as --user NAME
  --new-context        Force a new Browserbase context (login only)

BUN SCRIPTS
  bun run login [-- --user NAME] [--new-context]
  bun run session [-- --user NAME]
  bun run start [-- --user NAME]
  bun run all | bun run concurrent
  bun run notifications [-- --user NAME]
  bun run map | bun run map:deep [-- --user NAME]
  bun run typecheck
  bun test

EXAMPLES
  bun run login -- --user vaehtg2025
  bun run login -- --user vaehtg2025 --new-context
  bun run session -- --user 66rd25rd
  bun run all
  bun run notifications -- --user vaehtg2025

OUTPUT
  Single-account: JSON with ok, user, contextId, sessionId, liveUrl, didLogin
  Concurrent (all): JSON with ok, concurrent:true, accounts[] (per-user status)
  Exit 0 only when every targeted account succeeds; otherwise exit 1

DATA
  accounts.json          Credentials (gitignored secrets — do not commit)
  data/contexts.json     username → Browserbase context id (gitignored)

See HUMANS.md for a plain-language guide.
See AGENTS.md for the agent resolver table (intent → file → symbol).
`;
}

function parseArgs(argv: string[]) {
  const args = [...argv];
  const command = args[0] && !args[0].startsWith("-") ? args.shift()! : "start";
  let user: string | undefined;
  let forceNewContext = false;
  let wantHelp = false;

  // Bare flags that mean help even as "command"
  if (
    command === "help" ||
    command === "-h" ||
    command === "--help" ||
    command === "usage"
  ) {
    wantHelp = true;
  }

  for (let i = 0; i < args.length; i++) {
    const a = args[i]!;
    if (a === "--user" || a === "-u") {
      user = args[++i];
    } else if (a.startsWith("--user=")) {
      user = a.slice("--user=".length);
    } else if (a === "--new-context") {
      forceNewContext = true;
    } else if (a === "-h" || a === "--help") {
      wantHelp = true;
    }
  }

  return { command, user, forceNewContext, wantHelp };
}

async function main() {
  const { command, user, forceNewContext, wantHelp } = parseArgs(
    process.argv.slice(2),
  );

  if (wantHelp) {
    console.log(helpText());
    return;
  }

  // Multi-account concurrent path: everything in accounts.json at once
  if (command === "all" || command === "concurrent") {
    if (user) {
      console.error(
        `[patronum] ${command} ignores --user; runs every account in accounts.json`,
      );
    }
    const accounts = loadAccounts();
    console.log(
      `[patronum] command=${command} accounts=${accounts.length} concurrent=true`,
    );
    const result = await runAllAccountsConcurrent(accounts);
    console.log(JSON.stringify(result, null, 2));
    if (!result.ok) process.exit(1);
    return;
  }

  if (command === "login") {
    const account = getAccount(user);
    console.log(`[patronum] command=${command} account=${account.user}`);
    const result = await loginInstagram(account, { forceNewContext });
    console.log(
      JSON.stringify(
        {
          ok: true,
          command: "login",
          user: account.user,
          contextId: result.contextId,
          sessionId: result.sessionId,
          liveUrl: result.liveUrl,
          loggedInAs: result.loggedInAs,
        },
        null,
        2,
      ),
    );
    return;
  }

  if (command === "session" || command === "start") {
    const account = getAccount(user);
    console.log(`[patronum] command=${command} account=${account.user}`);
    const result = await openAuthenticatedSession(account, {
      loginIfNeeded: true,
    });
    console.log(
      JSON.stringify(
        {
          ok: result.loggedIn,
          command,
          user: account.user,
          contextId: result.contextId,
          sessionId: result.sessionId,
          liveUrl: result.liveUrl,
          detail: result.detail,
          didLogin: result.didLogin,
        },
        null,
        2,
      ),
    );
    if (!result.loggedIn) process.exit(1);
    return;
  }

  console.error(`Unknown command: ${command}\n`);
  console.error(helpText());
  process.exit(1);
}

/** True when this file is the process entry (Bun `import.meta.main` or Node argv). */
function isCliEntry(): boolean {
  // Bun (and recent Node) set this when the file is the main module
  if (import.meta.main === true) return true;
  if (import.meta.main === false) return false;
  const arg = process.argv[1];
  if (!arg) return false;
  return (
    arg.endsWith("/cli.ts") ||
    arg.endsWith("/cli.js") ||
    arg.endsWith("src/cli.ts") ||
    arg.endsWith("src/cli.js")
  );
}

// Only run when executed as the entry script (not when imported by tests)
if (isCliEntry()) {
  main().catch((err) => {
    console.error(
      "[patronum] error:",
      err instanceof Error ? err.message : err,
    );
    if (err instanceof Error && err.stack) {
      console.error(err.stack);
    }
    process.exit(1);
  });
}
