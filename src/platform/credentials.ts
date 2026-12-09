// <home>/credentials.json (0600) is shared by several modules (T3 session, owner passcode, MCP token).
// Every write re-reads the file and replaces it atomically, so fields owned by others survive.
import { randomBytes } from "node:crypto";
import { chmodSync, existsSync, mkdirSync, readFileSync, renameSync, writeFileSync } from "node:fs";
import { join } from "node:path";

export type Credentials = Record<string, unknown> & {
  /** scrypt$N$r$p$saltB64$hashB64 */
  ownerPasscode?: string;
  /** Bearer token for /mcp and the CLI; also written to daemon.json. */
  mcpToken?: string;
};

export function credentialsPath(home: string): string {
  return join(home, "credentials.json");
}

export function readCredentials(home: string): Credentials {
  const path = credentialsPath(home);
  if (!existsSync(path)) return {};
  const text = readFileSync(path, "utf8");
  if (!text.trim()) return {};
  try {
    const parsed = JSON.parse(text) as unknown;
    if (parsed && typeof parsed === "object" && !Array.isArray(parsed)) return parsed as Credentials;
  } catch {}
  // Never silently replace a file holding secrets we cannot parse.
  throw new Error(`${path} is not valid JSON; fix or remove it.`);
}

export function updateCredentials(home: string, mutate: (creds: Credentials) => void): Credentials {
  const creds = readCredentials(home);
  mutate(creds);
  writeSecretJson(credentialsPath(home), creds);
  return creds;
}

export function ensureMcpToken(home: string): string {
  const existing = readCredentials(home).mcpToken;
  if (typeof existing === "string" && existing.length >= 32) return existing;
  const token = randomBytes(32).toString("base64url");
  updateCredentials(home, (c) => {
    c.mcpToken = token;
  });
  return token;
}

/** Write JSON readable only by the user, replacing the file atomically. */
export function writeSecretJson(path: string, value: unknown): void {
  mkdirSync(join(path, ".."), { recursive: true, mode: 0o700 });
  const tmp = `${path}.${process.pid}.${randomBytes(4).toString("hex")}.tmp`;
  writeFileSync(tmp, `${JSON.stringify(value, null, 2)}\n`, { mode: 0o600 });
  chmodSync(tmp, 0o600);
  renameSync(tmp, path);
}
