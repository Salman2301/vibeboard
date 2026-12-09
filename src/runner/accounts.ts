// Sign-in accounts per role: who flows sign in as. Roles come from vibeboard.config.json `accounts`
// (committed: title, description, apps; never credentials) and from the project's accounts file
// in vibeboard's data folder (~/.vibeboard/projects/<id>/accounts.json, mode 0600), which can add roles
// of its own and holds the email and password. Every flow gets <ROLE>_EMAIL and <ROLE>_PASSWORD;
// passwords are redacted from logs and never leave the owner API (only `hasPassword` does).
import { chmodSync, existsSync, mkdirSync, readFileSync, renameSync, writeFileSync } from "node:fs";
import { dirname, join } from "node:path";
import { HttpError } from "../core/context.ts";
import { now } from "../core/util.ts";
import { ACCOUNT_ID, type AccountRole, type VibeBoardConfig } from "../shared/config.ts";
import type { Account } from "../shared/types.ts";

interface StoredAccount extends AccountRole {
  email?: string;
  password?: string;
  updatedAt?: string;
}

interface AccountsFile {
  version: 1;
  roles: Record<string, StoredAccount>;
}

export interface AccountPatch {
  title?: string;
  description?: string;
  apps?: string[];
  email?: string;
  /** A new password; omitted keeps the saved one, "" removes it. */
  password?: string;
}

/** The signed-out role of a project's setup: it has no sign-in, so no account. */
export const PUBLIC_ROLE = "public";

export function accountsFile(home: string, projectId: string): string {
  return join(home, "projects", projectId, "accounts.json");
}

/** The env var names a role's flows read: MEMBER_EMAIL / MEMBER_PASSWORD for "member". */
export function accountEnvNames(id: string): { email: string; password: string } {
  const base = id.toUpperCase().replace(/-/g, "_");
  return { email: `${base}_EMAIL`, password: `${base}_PASSWORD` };
}

function readFile(file: string): AccountsFile {
  if (!existsSync(file)) return { version: 1, roles: {} };
  let parsed: unknown;
  try {
    parsed = JSON.parse(readFileSync(file, "utf8"));
  } catch (err) {
    throw new Error(`${file} is not valid JSON: ${(err as Error).message}`);
  }
  const roles = (parsed as { roles?: unknown } | null)?.roles;
  if (!roles || typeof roles !== "object" || Array.isArray(roles)) throw new Error(`${file} needs a "roles" object`);
  return { version: 1, roles: roles as Record<string, StoredAccount> };
}

function writeAccounts(file: string, data: AccountsFile): void {
  mkdirSync(dirname(file), { recursive: true });
  const tmp = `${file}.${process.pid}.tmp`;
  writeFileSync(tmp, `${JSON.stringify(data, null, 2)}\n`, { mode: 0o600 });
  renameSync(tmp, file);
  chmodSync(file, 0o600);
}

/** Every role (config first, then the file's own), with what is saved for it. */
export function listAccounts(config: VibeBoardConfig | null, file: string): Account[] {
  const stored = readFile(file).roles;
  const fromConfig = config?.accounts ?? {};
  const ids = [...Object.keys(fromConfig), ...Object.keys(stored).filter((id) => !(id in fromConfig))];
  return ids.filter((id) => ACCOUNT_ID.test(id)).map((id) => {
    const c = fromConfig[id];
    const s = stored[id] ?? {};
    return {
      id,
      title: s.title || c?.title || id,
      description: s.description || c?.description || "",
      apps: s.apps ?? c?.apps ?? [],
      source: c ? "config" : "local",
      email: s.email || null,
      hasPassword: !!s.password,
      ready: !!s.email && !!s.password,
      env: accountEnvNames(id),
      updatedAt: s.updatedAt ?? null,
    };
  });
}

/** Add or update a role's account. A role from the config keeps the config's title and description unless set here. */
export function saveAccount(config: VibeBoardConfig | null, file: string, id: string, patch: AccountPatch): Account {
  if (!ACCOUNT_ID.test(id)) throw new HttpError(400, `Role ids are lower-case letters, digits and "-", starting with a letter (got "${id}").`, "bad_request");
  if (id === PUBLIC_ROLE) throw new HttpError(400, `"${PUBLIC_ROLE}" is the signed-out role: it has no sign-in.`, "bad_request");
  const data = readFile(file);
  const current: StoredAccount = { ...(data.roles[id] ?? {}) };
  for (const key of ["title", "description", "email"] as const) {
    if (patch[key] === undefined) continue;
    const value = patch[key].trim();
    if (value) current[key] = value;
    else delete current[key];
  }
  if (patch.apps !== undefined) {
    const known = new Set(Object.keys(config?.apps ?? {}));
    const unknown = patch.apps.filter((a) => !known.has(a));
    if (unknown.length) throw new HttpError(400, `Unknown app(s): ${unknown.join(", ")}.`, "bad_request");
    if (patch.apps.length) current.apps = patch.apps;
    else delete current.apps;
  }
  if (patch.password !== undefined) {
    if (patch.password && patch.password.length < 4) throw new HttpError(400, "Passwords shorter than 4 characters cannot be hidden from run logs.", "bad_request");
    if (patch.password) current.password = patch.password;
    else delete current.password;
  }
  current.updatedAt = now();
  data.roles[id] = current;
  writeAccounts(file, data);
  return listAccounts(config, file).find((a) => a.id === id) as Account;
}

/** Forget a role's saved account. A role from the config stays listed, without credentials. */
export function removeAccount(config: VibeBoardConfig | null, file: string, id: string): void {
  const data = readFile(file);
  if (!(id in data.roles)) {
    if (config?.accounts?.[id]) return;
    throw new HttpError(404, `No role "${id}".`, "not_found");
  }
  delete data.roles[id];
  writeAccounts(file, data);
}

/** The env every flow gets: each saved role's <ROLE>_EMAIL and <ROLE>_PASSWORD, and the passwords to redact. */
export function accountEnv(config: VibeBoardConfig | null, file: string): { env: Record<string, string>; secrets: string[] } {
  const stored = readFile(file).roles;
  const env: Record<string, string> = {};
  const secrets: string[] = [];
  for (const account of listAccounts(config, file)) {
    const s = stored[account.id];
    if (s?.email) env[account.env.email] = s.email;
    if (s?.password) {
      env[account.env.password] = s.password;
      secrets.push(s.password);
    }
  }
  return { env, secrets };
}

/**
 * The roles a flow's text signs in as: it reads that role's <ROLE>_EMAIL or <ROLE>_PASSWORD, or calls a sign-in
 * helper with the role's id (`signIn(page, "member", login)`, `logInAs("member")`): vibeboard's signIn() reads
 * MEMBER_EMAIL itself, so the flow file never names it. The helper names match the board's sign-in steps
 * (SIGN_IN_FN in steps.ts).
 */
export function rolesUsedBy(text: string, accounts: Account[]): Account[] {
  return accounts.filter((a) => new RegExp(`\\b(${a.env.email}|${a.env.password})\\b`).test(text) || signInCall(a.id).test(text));
}

/** A sign-in helper called with this role id as its first or second argument (role ids need no escaping). */
const signInCall = (id: string): RegExp => new RegExp(`(?<![\\w$.])(?:sign_?in|log_?in|authenticate)(?:As\\w*)?\\s*\\(\\s*(?:[\\w$.]+\\s*,\\s*)?["'\`]${id}["'\`]`, "i");

/** The step name of a flow that was not run for want of a sign-in (in run logs and old flow results). */
export const SIGN_IN_STEP = "sign in";

export interface SignInBlock {
  /** Role ids with no saved email or password. */
  roles: string[];
  message: string;
}

/** Why a flow cannot sign in, or null: a role it uses has no email or password saved. */
export function signInBlock(text: string, accounts: Account[]): SignInBlock | null {
  const missing = rolesUsedBy(text, accounts).filter((a) => !a.ready);
  if (!missing.length) return null;
  const names = missing.map((a) => `"${a.title}" (${a.id})`).join(", ");
  return { roles: missing.map((a) => a.id), message: `no sign-in saved for ${names}: add the email and password on the board (Capture → Sign-in accounts), then run it again` };
}

export function missingAccounts(text: string, accounts: Account[]): string | null {
  return signInBlock(text, accounts)?.message ?? null;
}

/** Flow file -> why it cannot sign in, for the flows whose file reads a role with nothing saved. */
export function blockedFlows(files: { flowId: string; file: string }[], accounts: Account[]): Map<string, SignInBlock> {
  const out = new Map<string, SignInBlock>();
  if (!accounts.some((a) => !a.ready)) return out;
  for (const { flowId, file } of files) {
    let text: string;
    try {
      text = readFileSync(file, "utf8");
    } catch {
      continue;
    }
    const block = signInBlock(text, accounts);
    if (block) out.set(flowId, block);
  }
  return out;
}
