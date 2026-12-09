// What the init agent proposes and what the owner saves or confirms, checked: shapes and sizes, known apps
// and roles, and nothing that looks like a credential (a saved password, "password: …", a URL with a user
// or password in it). Every problem is collected, so the agent can fix them all in one go.
import { normalizeRoute } from "../board/maps.ts";
import { HttpError } from "../core/context.ts";
import { titleFromId } from "../core/util.ts";
import { PUBLIC_ROLE } from "../runner/accounts.ts";
import { ACCOUNT_ID } from "../shared/config.ts";
import type { SetupEnvironment, SetupProposalInput, SetupRole, SetupRoute, SignUpSetting } from "../shared/types.ts";
import { DEFAULT_BUDGET, MAX_BUDGET } from "../tasks/explore.ts";
import { looksLikeCredential, MEMORY_MAX_CHARS } from "../tasks/memory.ts";
import { isBranchName } from "../tasks/naming.ts";

export { DEFAULT_BUDGET } from "../tasks/explore.ts";

const ENV_ID = /^[a-z0-9][a-z0-9-]{0,39}$/;
const USERINFO_URL = /[a-z][a-z0-9+.-]*:\/\/[^\s/?#@]+@/i;
const MAX_ROLES = 20;
const MAX_ENVIRONMENTS = 10;
const MAX_ROUTES = 300;
const MAX_NOTES = 20;

export interface SetupRules {
  /** The project's app ids; empty when the config has none (apps are not checked then). */
  apps: string[];
  /** Saved passwords: no string may contain one. */
  secrets: string[];
}

/** Every problem found, as "path: what is wrong". */
export class Problems {
  readonly list: string[] = [];

  /** One problem per field is enough (a URL with a password is not also "not a URL"). */
  add(path: string, message: string): void {
    if (this.list.some((p) => p.startsWith(`${path}: `))) return;
    this.list.push(`${path}: ${message}`);
  }

  throwIfAny(what: string): void {
    if (!this.list.length) return;
    const shown = this.list.slice(0, 30).map((p) => `- ${p}`);
    if (this.list.length > 30) shown.push(`- … and ${this.list.length - 30} more`);
    throw new HttpError(400, `${what} needs fixing:\n${shown.join("\n")}`, "invalid_setup");
  }
}

/** The signed-out role every setup has. */
export function publicRole(): SetupRole {
  return { id: PUBLIC_ROLE, title: "Public", description: "Signed out", public: true, apps: [], home: null, signIn: null, accountHint: null };
}

/** `roles` with the public role first (added when missing). */
export function withPublic(roles: SetupRole[]): SetupRole[] {
  const pub = roles.find((r) => r.id === PUBLIC_ROLE) ?? publicRole();
  return [{ ...pub, public: true }, ...roles.filter((r) => r.id !== PUBLIC_ROLE)];
}

/** The base branch's environment (the base page). */
export function baseEnvironment(branch: string): SetupEnvironment {
  const id = branch.toLowerCase().replace(/[^a-z0-9]+/g, "-").replace(/^-+|-+$/g, "").slice(0, 40) || "main";
  return { id, title: branch, branch, production: false, url: null };
}

/** `environments` with the base branch's first (added when missing). */
export function withBase(environments: SetupEnvironment[], baseBranch: string): SetupEnvironment[] {
  const base = environments.find((e) => e.branch === baseBranch);
  if (base) return [base, ...environments.filter((e) => e !== base)];
  const added = baseEnvironment(baseBranch);
  const taken = environments.some((e) => e.id === added.id);
  return [{ ...added, id: taken ? `${added.id}-base` : added.id }, ...environments];
}

/**
 * The confirmed roles merged by id over what the setup had: a confirmed role wins field by field, roles the
 * confirmation does not name are kept (they may hold saved sign-ins), and public stays first.
 */
export function mergeRoles(current: SetupRole[], confirmed: SetupRole[]): SetupRole[] {
  const byId = new Map(current.map((r) => [r.id, r]));
  const merged = confirmed.map((r) => ({ ...(byId.get(r.id) ?? {}), ...r }));
  const named = new Set(confirmed.map((r) => r.id));
  return withPublic([...merged, ...current.filter((r) => !named.has(r.id))]);
}

// ------------------------------------------------------------------ fields

function text(value: unknown, path: string, problems: Problems, opts: { max: number; fallback?: string }): string {
  if (value === undefined || value === null || value === "") {
    if (opts.fallback !== undefined) return opts.fallback;
    problems.add(path, "is required");
    return "";
  }
  if (typeof value !== "string") {
    problems.add(path, "must be a string");
    return "";
  }
  const trimmed = value.trim();
  if (!trimmed && opts.fallback === undefined) problems.add(path, "is empty");
  if (trimmed.length > opts.max) problems.add(path, `keep it under ${opts.max} characters (it has ${trimmed.length})`);
  return trimmed || (opts.fallback ?? "");
}

function optionalText(value: unknown, path: string, problems: Problems, max: number): string | null {
  if (value === undefined || value === null) return null;
  return text(value, path, problems, { max, fallback: "" }) || null;
}

function list(value: unknown, path: string, problems: Problems, max: number): unknown[] {
  if (value === undefined || value === null) return [];
  if (!Array.isArray(value)) {
    problems.add(path, "must be a list");
    return [];
  }
  if (value.length > max) problems.add(path, `at most ${max} items (it has ${value.length})`);
  return value.slice(0, max);
}

function object(value: unknown, path: string, problems: Problems): Record<string, unknown> {
  if (!value || typeof value !== "object" || Array.isArray(value)) {
    problems.add(path, "must be an object");
    return {};
  }
  return value as Record<string, unknown>;
}

function flag(value: unknown, path: string, problems: Problems, fallback: boolean | null): boolean {
  if (typeof value === "boolean") return value;
  if (value === undefined && fallback !== null) return fallback;
  problems.add(path, "must be true or false");
  return false;
}

function knownApps(value: unknown, path: string, rules: SetupRules, problems: Problems): string[] {
  const apps = list(value, path, problems, 20).filter((a): a is string => {
    if (typeof a === "string") return true;
    problems.add(path, "must be a list of app ids");
    return false;
  });
  if (rules.apps.length) {
    const unknown = apps.filter((a) => !rules.apps.includes(a));
    if (unknown.length) problems.add(path, `unknown app${unknown.length === 1 ? "" : "s"} ${unknown.join(", ")} (the apps are ${rules.apps.join(", ")})`);
  }
  return [...new Set(apps)];
}

/** Every string of `value` (deeply): never a credential, never a URL with a user or password in it. */
export function checkStrings(value: unknown, path: string, rules: SetupRules, problems: Problems): void {
  if (typeof value === "string") {
    if (looksLikeCredential(value, rules.secrets)) problems.add(path, "looks like a credential: point at where test accounts come from (a seed file, an env var name), never the password or token itself");
    else if (USERINFO_URL.test(value)) problems.add(path, "has a URL with a user name or password in it: leave the credentials out");
    return;
  }
  if (Array.isArray(value)) value.forEach((v, i) => checkStrings(v, `${path}[${i}]`, rules, problems));
  else if (value && typeof value === "object") for (const [k, v] of Object.entries(value)) checkStrings(v, path ? `${path}.${k}` : k, rules, problems);
}

// ------------------------------------------------------------------ parts of a setup

export function parseRoles(value: unknown, path: string, rules: SetupRules, problems: Problems): SetupRole[] {
  const seen = new Set<string>();
  const roles: SetupRole[] = [];
  list(value, path, problems, MAX_ROLES).forEach((item, i) => {
    const at = `${path}[${i}]`;
    const r = object(item, at, problems);
    const id = text(r.id, `${at}.id`, problems, { max: 40 });
    if (id && id !== PUBLIC_ROLE && !ACCOUNT_ID.test(id)) problems.add(`${at}.id`, `"${id}" is not a role id: lower-case letters, digits and "-", starting with a letter ("admin", "member"); "${PUBLIC_ROLE}" is signed out`);
    if (seen.has(id)) problems.add(`${at}.id`, `"${id}" is listed twice`);
    seen.add(id);
    roles.push({
      id,
      title: text(r.title, `${at}.title`, problems, { max: 80, fallback: id === PUBLIC_ROLE ? "Public" : titleFromId(id) }),
      description: text(r.description, `${at}.description`, problems, { max: 400, fallback: "" }),
      public: id === PUBLIC_ROLE,
      apps: knownApps(r.apps, `${at}.apps`, rules, problems),
      home: optionalText(r.home, `${at}.home`, problems, 200),
      signIn: optionalText(r.signIn, `${at}.signIn`, problems, 300),
      accountHint: optionalText(r.accountHint, `${at}.accountHint`, problems, 300),
    });
  });
  return roles;
}

export function parseEnvironments(value: unknown, path: string, problems: Problems): SetupEnvironment[] {
  const ids = new Set<string>();
  const branches = new Set<string>();
  const out: SetupEnvironment[] = [];
  list(value, path, problems, MAX_ENVIRONMENTS).forEach((item, i) => {
    const at = `${path}[${i}]`;
    const e = object(item, at, problems);
    const branch = text(e.branch, `${at}.branch`, problems, { max: 200 });
    if (branch && !isBranchName(branch)) problems.add(`${at}.branch`, `"${branch}" is not a branch name`);
    const id = text(e.id, `${at}.id`, problems, { max: 40, fallback: branch ? baseEnvironment(branch).id : "" });
    if (id && !ENV_ID.test(id)) problems.add(`${at}.id`, `"${id}" is not an environment id: lower-case letters, digits and "-" ("main", "staging", "production")`);
    if (ids.has(id)) problems.add(`${at}.id`, `"${id}" is listed twice`);
    if (branches.has(branch)) problems.add(`${at}.branch`, `${branch} is listed twice`);
    ids.add(id);
    branches.add(branch);
    out.push({
      id,
      title: text(e.title, `${at}.title`, problems, { max: 80, fallback: branch }),
      branch,
      production: flag(e.production, `${at}.production`, problems, false),
      url: environmentUrl(e.url, `${at}.url`, problems),
    });
  });
  return out;
}

function environmentUrl(value: unknown, path: string, problems: Problems): string | null {
  const raw = optionalText(value, path, problems, 300);
  if (!raw) return null;
  let url: URL;
  try {
    url = new URL(raw);
  } catch {
    problems.add(path, `"${raw}" is not a URL (https://staging.example.com)`);
    return null;
  }
  if (url.protocol !== "http:" && url.protocol !== "https:") problems.add(path, "must be an http(s) URL");
  if (url.username || url.password) problems.add(path, "has a user name or password in it: leave the credentials out");
  return raw;
}

export function parseRoutes(value: unknown, path: string, roleIds: string[], rules: SetupRules, problems: Problems): SetupRoute[] {
  const seen = new Set<string>();
  const out: SetupRoute[] = [];
  list(value, path, problems, MAX_ROUTES).forEach((item, i) => {
    const at = `${path}[${i}]`;
    const r = object(item, at, problems);
    // One app (or none configured yet): routes need not name it.
    const app = text(r.app, `${at}.app`, problems, { max: 40, fallback: rules.apps.length > 1 ? undefined : (rules.apps[0] ?? "") });
    if (app && rules.apps.length && !rules.apps.includes(app)) problems.add(`${at}.app`, `unknown app "${app}" (the apps are ${rules.apps.join(", ")})`);
    const role = text(r.role, `${at}.role`, problems, { max: 40, fallback: PUBLIC_ROLE });
    if (role && !roleIds.includes(role)) problems.add(`${at}.role`, `unknown role "${role}" (the roles are ${roleIds.join(", ")})`);
    const raw = text(r.route, `${at}.route`, problems, { max: 300 });
    if (raw && !raw.startsWith("/") && !/^https?:\/\//i.test(raw)) problems.add(`${at}.route`, `"${raw}" is not a path ("/settings/profile")`);
    const route = raw ? normalizeRoute(raw) : "";
    const priority = r.priority === undefined || r.priority === null ? 50 : r.priority;
    if (typeof priority !== "number" || !Number.isInteger(priority) || priority < 0 || priority > 100) problems.add(`${at}.priority`, "must be a whole number from 0 to 100");
    const key = `${app}\0${role}\0${route}`;
    if (seen.has(key)) return;
    seen.add(key);
    out.push({ app, role, route, title: text(r.title, `${at}.title`, problems, { max: 120, fallback: route }), priority: typeof priority === "number" ? Math.round(priority) : 50 });
  });
  return out;
}

export function parseNotes(value: unknown, path: string, problems: Problems): string[] {
  const notes: string[] = [];
  list(value, path, problems, MAX_NOTES).forEach((item, i) => {
    const note = text(item, `${path}[${i}]`, problems, { max: MEMORY_MAX_CHARS }).replace(/\s*\n\s*/g, " ");
    if (note && !notes.includes(note)) notes.push(note);
  });
  return notes;
}

export function parseBudget(value: unknown, path: string, problems: Problems): number {
  if (typeof value !== "number" || !Number.isInteger(value) || value < 1 || value > MAX_BUDGET) {
    problems.add(path, `must be a whole number of new screens from 1 to ${MAX_BUDGET}`);
    return DEFAULT_BUDGET;
  }
  return value;
}

const SIGNUP_DOMAIN = /^(?=.{3,120}$)([a-z0-9]([a-z0-9-]*[a-z0-9])?\.)+[a-z]{2,24}$/i;
const SIGNUP_LOCAL = /^[a-z0-9]([a-z0-9._-]{0,30}[a-z0-9])?$/i;

/** The sign-up setting (Setup → Sign-ins): a domain you own mail on, a local part, and when to clean up. */
export function parseSignUp(value: unknown, path: string, problems: Problems): SignUpSetting | undefined {
  if (value === undefined || value === null) return undefined;
  if (typeof value !== "object" || Array.isArray(value)) {
    problems.add(path, "must be an object like { enabled, domain, localPart, cleanup }");
    return undefined;
  }
  const v = value as Record<string, unknown>;
  const enabled = v.enabled === true;
  if (v.enabled !== undefined && typeof v.enabled !== "boolean") problems.add(`${path}.enabled`, "must be true or false");
  const domain = typeof v.domain === "string" ? v.domain.trim().toLowerCase() : "";
  const localPart = typeof v.localPart === "string" && v.localPart.trim() ? v.localPart.trim() : "vb";
  if (enabled && !SIGNUP_DOMAIN.test(domain)) problems.add(`${path}.domain`, "must be a domain you receive mail on, like example.com");
  else if (domain && !SIGNUP_DOMAIN.test(domain)) problems.add(`${path}.domain`, "must be a domain like example.com");
  if (!SIGNUP_LOCAL.test(localPart)) problems.add(`${path}.localPart`, "must be letters, digits, dots, dashes or underscores, up to 32");
  if (v.cleanup !== undefined && v.cleanup !== "after-run" && v.cleanup !== "manual") problems.add(`${path}.cleanup`, 'must be "after-run" or "manual"');
  return { enabled, domain, localPart, cleanup: v.cleanup === "manual" ? "manual" : "after-run" };
}

/** submit_setup / POST /setup/proposal: a clean proposal, or HttpError(400) listing every problem. */
export function parseProposal(value: unknown, rules: SetupRules): SetupProposalInput {
  const problems = new Problems();
  const p = object(value, "proposal", problems);
  checkStrings(p, "", rules, problems);
  const roles = withPublic(parseRoles(p.roles, "roles", rules, problems));
  const proposal: SetupProposalInput = {
    summary: text(p.summary, "summary", problems, { max: 2000, fallback: "" }),
    roles,
    environments: parseEnvironments(p.environments, "environments", problems),
    routes: parseRoutes(p.routes, "routes", roles.map((r) => r.id), rules, problems),
    notes: parseNotes(p.notes, "notes", problems),
    productionData: flag(p.productionData, "productionData", problems, null),
  };
  if (!proposal.environments.length) problems.add("environments", "name at least the base branch's environment");
  problems.throwIfAny("The setup proposal");
  return proposal;
}
