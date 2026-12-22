// The T3 session in <home>/credentials.json (0600). The file is shared with other modules (owner
// passcode, MCP token), so every write re-reads it and replaces it atomically with only our keys changed.
import { execFile } from "node:child_process";
import { randomBytes } from "node:crypto";
import { chmodSync, existsSync, mkdirSync, readFileSync, renameSync, writeFileSync } from "node:fs";
import { dirname, join } from "node:path";

export interface T3Credentials {
  t3Token?: string;
  t3BaseUrl?: string;
  t3TokenExpiresAt?: string;
  /** Scopes T3 reported for the token when it was stored. */
  t3Scopes?: string[];
}

const T3_KEYS = ["t3Token", "t3BaseUrl", "t3TokenExpiresAt", "t3Scopes"] as const;

export function credentialsFile(home: string): string {
  return join(home, "credentials.json");
}

function readAll(home: string): Record<string, unknown> {
  const path = credentialsFile(home);
  if (!existsSync(path)) return {};
  const text = readFileSync(path, "utf8");
  if (!text.trim()) return {};
  try {
    const parsed = JSON.parse(text) as unknown;
    if (parsed && typeof parsed === "object" && !Array.isArray(parsed)) return parsed as Record<string, unknown>;
  } catch {}
  // Never overwrite a file of secrets we cannot parse: the other keys would be lost.
  throw new Error(`${path} is not valid JSON; fix or remove it.`);
}

export function readT3Credentials(home: string): T3Credentials {
  const all = readAll(home);
  const creds: T3Credentials = {};
  if (typeof all.t3Token === "string" && all.t3Token) creds.t3Token = all.t3Token;
  if (typeof all.t3BaseUrl === "string" && all.t3BaseUrl) creds.t3BaseUrl = all.t3BaseUrl;
  if (typeof all.t3TokenExpiresAt === "string") creds.t3TokenExpiresAt = all.t3TokenExpiresAt;
  if (Array.isArray(all.t3Scopes)) creds.t3Scopes = all.t3Scopes.filter((s): s is string => typeof s === "string");
  return creds;
}

/** Merge `patch` into the file (undefined leaves a key alone, null removes it); other keys are preserved. */
export function saveT3Credentials(home: string, patch: { [K in keyof T3Credentials]?: T3Credentials[K] | null }): void {
  const all = readAll(home);
  for (const key of T3_KEYS) {
    if (!(key in patch) || patch[key] === undefined) continue;
    if (patch[key] === null) delete all[key];
    else all[key] = patch[key];
  }
  writeSecretJson(credentialsFile(home), all);
}

function writeSecretJson(path: string, value: unknown): void {
  mkdirSync(dirname(path), { recursive: true, mode: 0o700 });
  const tmp = `${path}.${process.pid}.${randomBytes(4).toString("hex")}.tmp`;
  writeFileSync(tmp, `${JSON.stringify(value, null, 2)}\n`, { mode: 0o600 });
  chmodSync(tmp, 0o600);
  renameSync(tmp, path);
}

export type ExecFn = (file: string, args: string[], opts: { timeoutMs: number }) => Promise<{ stdout: string; stderr: string }>;

const execAsync: ExecFn = (file, args, opts) =>
  new Promise((resolve, reject) => {
    execFile(file, args, { timeout: opts.timeoutMs, maxBuffer: 1 << 20, windowsHide: true }, (error, stdout, stderr) => {
      if (error) reject(Object.assign(error, { stdout: String(stdout), stderr: String(stderr) }));
      else resolve({ stdout: String(stdout), stderr: String(stderr) });
    });
  });

export const VIBEBOARD_SCOPES = ["orchestration:read", "orchestration:operate", "source-control:write"] as const;

/**
 * Issue a local T3 bearer session with vibeboard's scopes via the `t3` CLI (writes straight into T3's auth
 * store; no HTTP). Only call this when the user agreed (onboarding / `vibeboard init`): it mints a 30-day secret.
 */
export async function issueLocalSession(opts: { t3Bin?: string; ttl?: string; label?: string; exec?: ExecFn } = {}): Promise<{ token: string }> {
  const args = ["auth", "session", "issue", ...VIBEBOARD_SCOPES.flatMap((s) => ["--scope", s]), "--ttl", opts.ttl ?? "30d", "--label", opts.label ?? "vibeboard", "--token-only"];
  let stdout: string;
  try {
    ({ stdout } = await (opts.exec ?? execAsync)(opts.t3Bin ?? "t3", args, { timeoutMs: 60_000 }));
  } catch (error) {
    const stderr = String((error as { stderr?: string }).stderr ?? "").trim().split("\n").slice(-3).join(" ");
    throw new Error(`\`t3 auth session issue\` failed: ${stderr || (error as Error).message}`);
  }
  // The CLI runs under Electron, which may print noise; the token is the last non-empty line.
  const token = stdout.split("\n").map((l) => l.trim()).filter(Boolean).pop() ?? "";
  if (!token || /\s/.test(token)) throw new Error("`t3 auth session issue` printed no token");
  return { token };
}
