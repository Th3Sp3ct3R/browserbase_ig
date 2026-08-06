import { readFileSync, existsSync } from "node:fs";
import { resolve, dirname } from "node:path";
import { fileURLToPath } from "node:url";

export type Account = {
  user: string;
  pass: string;
  totp_secret: string;
  email: string;
  "email-pass": string;
};

const root = resolve(dirname(fileURLToPath(import.meta.url)), "..");

function accountsPath(): string {
  const local = resolve(root, "accounts.json");
  if (existsSync(local)) return local;
  const vault = resolve(root, "..", "usr.json");
  if (existsSync(vault)) return vault;
  throw new Error(
    "No accounts.json or ../usr.json found. Copy usr.json to accounts.json.",
  );
}

export function loadAccounts(): Account[] {
  const raw = JSON.parse(readFileSync(accountsPath(), "utf8")) as Account[];
  if (!Array.isArray(raw) || raw.length === 0) {
    throw new Error("accounts file is empty or invalid");
  }
  return raw;
}

export function getAccount(username?: string): Account {
  const accounts = loadAccounts();
  if (!username) return accounts[0]!;
  const found = accounts.find((a) => a.user === username);
  if (!found) {
    const names = accounts.map((a) => a.user).join(", ");
    throw new Error(`Account "${username}" not found. Available: ${names}`);
  }
  return found;
}
