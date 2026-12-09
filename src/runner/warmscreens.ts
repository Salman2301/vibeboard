// The warm screens: per project and app, the screens a warm-up holds devices at (one device each, in order), each
// as a role. The owner's choice is kept daemon-side (kv `warm-screens:<projectId>` → { [app]: { screenId, role }[] },
// older entries plain screen ids), never in vibeboard.config.json; without one the default is every login by role:
// each role's landing screen, else the app's login screen. Only live flows count: not removed, not proposed by a
// task, not quarantined.
import type { DatabaseSync } from "node:sqlite";
import { HttpError } from "../core/context.ts";
import { now, parseJson, titleFromId, toJson } from "../core/util.ts";
import type { AppConfig, VibeBoardConfig } from "../shared/config.ts";
import type { WarmScreenPick, WarmScreens } from "../shared/station.ts";
import type { Account, Flow, Id } from "../shared/types.ts";
import { accountsFile, listAccounts, PUBLIC_ROLE } from "./accounts.ts";

const key = (projectId: Id): string => `warm-screens:${projectId}`;
/**
 * A sign-in phrase as a whole word: "Sign in", "Log in", login, sign-in, signin, log_in, sign_in_screen, 02_login (a
 * letter on either side breaks it: "Setup sign ins", "Blog index", "Designing"), or "auth" alone (auth-login, not
 * "Authors" or "OAuth settings").
 */
const SIGN_IN_WORDS = /(?<![a-z])(?:(?:log|sign)[\s_-]?in|auth(?:entication|enticate)?)(?![a-z])/i;
/** "Chat home after sign in": the screen once signed in. */
const AFTER_SIGN_IN = /(?<![a-z])after[\s_-]+(?:log|sign)[\s_-]?in(?![a-z])/i;
/** A sign-in screen that is not the login screen itself: its errors, a password reset, a sign-up, what follows it. */
const NOT_THE_LOGIN = /(?<![a-z])(?:reset|forgot(?:ten)?|errors?|wrong|invalid|failed|validation|register|registration|expired|after|success(?:ful)?|succeeded|done|completed?)(?![a-z])/i;
/** "loginScreen" → "login Screen", so camel-cased ids split into words. */
const words = (s: string): string => s.replace(/([a-z0-9])([A-Z])/g, "$1 $2");

/** A saved pick: a screen, and the role to open it as (null: as its flow signs in). */
export interface WarmPickRef {
  screenId: string;
  role: string | null;
}

/** The roles a warm pick may name: their ids, titles and apps (listAccounts, in its order), and whether a sign-in is saved. */
export type WarmRoles = readonly (Pick<Account, "id" | "title" | "apps"> & { ready?: boolean })[];

const cleanRole = (role: unknown): string | null => (typeof role === "string" && role.trim() && role.trim() !== PUBLIC_ROLE ? role.trim() : null);
/** A PUT's role asking for signed out ("public"), not "as its flow signs in" (none). */
const askedSignedOut = (role: unknown): boolean => typeof role === "string" && role.trim() === PUBLIC_ROLE;

/** The owner's choice per app (apps without one are absent); old entries (screen ids only) read as role null. */
export function warmChoice(db: DatabaseSync, projectId: Id): Record<string, WarmPickRef[]> {
  const row = db.prepare("SELECT value FROM kv WHERE key = ?").get(key(projectId)) as { value: string } | undefined;
  const raw = parseJson<Record<string, unknown>>(row?.value, {});
  const out: Record<string, WarmPickRef[]> = {};
  for (const [app, list] of Object.entries(raw && typeof raw === "object" ? raw : {})) {
    if (!Array.isArray(list)) continue;
    out[app] = list.flatMap((s): WarmPickRef[] => {
      if (typeof s === "string") return s ? [{ screenId: s, role: null }] : [];
      const ref = s as { screenId?: unknown; role?: unknown } | null;
      return typeof ref?.screenId === "string" && ref.screenId ? [{ screenId: ref.screenId, role: cleanRole(ref.role) }] : [];
    });
  }
  return out;
}

function saveChoice(db: DatabaseSync, projectId: Id, choice: Record<string, WarmPickRef[]>): void {
  db.prepare("INSERT INTO kv (key, value, updated_at) VALUES (?, ?, ?) ON CONFLICT(key) DO UPDATE SET value = excluded.value, updated_at = excluded.updated_at").run(key(projectId), toJson(choice), now());
}

/** The project's sign-in roles, in listAccounts order; none when the accounts file cannot be read. */
export function warmAccounts(home: string, config: VibeBoardConfig | null, projectId: Id): Account[] {
  try {
    return listAccounts(config, accountsFile(home, projectId));
  } catch {
    return [];
  }
}

/** The app's live flows, in board order. */
export function liveFlows(flows: readonly Flow[], app: string): Flow[] {
  return flows.filter((f) => f.app === app && !f.removedAt && !f.proposedBy && !f.quarantined).sort((a, b) => a.order - b.order);
}

/** The board's screens: title, home flow (the lane it sits in) and the owner's role ticks (null: never edited), by id. */
export function boardScreens(db: DatabaseSync, projectId: Id): Map<string, { title: string; flowId: string; roles: string[] | null }> {
  const rows = db.prepare("SELECT id, title, flow_id, roles FROM screens WHERE project_id = ? AND removed_at IS NULL").all(projectId) as { id: string; title: string; flow_id: string; roles: string | null }[];
  return new Map(rows.map((r) => [r.id, { title: r.title, flowId: r.flow_id, roles: r.roles == null ? null : parseJson<string[]>(r.roles, []) }]));
}

type Screens = ReadonlyMap<string, { title: string; flowId: string; roles?: string[] | null }>;

const titleOf = (screens: Screens, id: string): string => screens.get(id)?.title ?? titleFromId(id);
/** The login screen itself (the login default): a sign-in word in its id or title, and none of its errors, resets or after. */
export function looksLogin(screens: Screens, id: string): boolean {
  const texts = [id, titleOf(screens, id)].map(words);
  return texts.some((t) => SIGN_IN_WORDS.test(t)) && !texts.some((t) => NOT_THE_LOGIN.test(t));
}
/** Any screen of signing in (the login screen, its errors, a reset): never a role's landing screen. */
export function signInScreen(screens: Screens, id: string): boolean {
  const texts = [id, titleOf(screens, id)].map(words);
  return texts.some((t) => SIGN_IN_WORDS.test(t.replace(AFTER_SIGN_IN, "")));
}
const roleTitle = (roles: WarmRoles, id: string): string => roles.find((r) => r.id === id)?.title ?? id;

/** The one role a flow signs in as, or null (signed out, or several roles). */
export const soleRole = (f: Pick<Flow, "roles">): string | null => (f.roles?.length === 1 ? f.roles[0] : null);

/**
 * How a flow opens as `role`: "own" (it signs in as exactly that role), "variant" (it signs in as exactly one other
 * role: that role's sign-in goes under the flow's own names), "as-written" (no role asked), or null when it cannot
 * (a public flow, or one of several roles).
 */
export function openAs(flow: Pick<Flow, "roles">, role: string | null): "own" | "variant" | "as-written" | null {
  if (!role) return "as-written";
  const sole = soleRole(flow);
  if (!sole) return null;
  return sole === role ? "own" : "variant";
}

const reaches = (f: Flow, id: string): boolean => f.screenIds.includes(id) || f.targetScreen === id;

/** The flow to replay up to a screen: its home flow when that one is live and reaches it, else the first live one that does. */
export function flowReaching(live: readonly Flow[], screens: Screens, screenId: string): Flow | null {
  return flowFor(live, screens, screenId, null);
}

/**
 * The flow to replay up to a screen as `role`: one that reaches it and signs in as exactly that role, else one of a
 * single role (opened as `role` over it), else its home flow when live, else the first live one. With no role: a
 * public flow that reaches it (its home flow first), else its home flow, else the first live one.
 */
export function flowFor(live: readonly Flow[], screens: Screens, screenId: string, role: string | null): Flow | null {
  const home = screens.get(screenId)?.flowId;
  const takers = live.filter((f) => reaches(f, screenId));
  const ordered = [...takers.filter((f) => f.id === home), ...takers.filter((f) => f.id !== home)];
  if (role) return ordered.find((f) => soleRole(f) === role) ?? ordered.find((f) => soleRole(f) !== null) ?? ordered[0] ?? null;
  // No role: signed out when a public flow reaches it (a login screen first shot in a role's lane), else as written.
  return ordered.find((f) => !f.roles?.length) ?? ordered[0] ?? null;
}

/**
 * A pick through `flow`: with no role asked, a single-role flow's own role (that is how it signs in). `needsSignIn`
 * names the roles it signs in as that have no sign-in saved (a variant needs its role's and the flow's own).
 */
function pick(screens: Screens, roles: WarmRoles, flow: Flow, screenId: string, role: string | null): WarmScreenPick {
  const as = role ?? soleRole(flow);
  const signsIn = [...new Set([...(as ? [as] : []), ...(flow.roles ?? [])])].filter((r) => r !== PUBLIC_ROLE);
  const needsSignIn = signsIn.filter((r) => roles.find((a) => a.id === r)?.ready === false).map((r) => roleTitle(roles, r));
  return { screenId, title: titleOf(screens, screenId), flowId: flow.id, flowName: flow.name, role: as, roleTitle: as ? roleTitle(roles, as) : null, ...(needsSignIn.length ? { needsSignIn } : {}) };
}

/** The screens a flow takes, in order, its target last when it is not among them. */
const screensOf = (f: Flow): string[] => (f.targetScreen && !f.screenIds.includes(f.targetScreen) ? [...f.screenIds, f.targetScreen] : f.screenIds);

/**
 * The login default of an app: the first screen of a public flow (no roles) that looks like a login screen (its
 * id or title), wherever it sits in that flow (a "Sign in" journey often opens on a landing page first), else the
 * first screen of the first public flow, else of the first flow; null when no live flow takes a screen yet. A login
 * screen only a role's flow reaches is no default: replaying it would wait for that role's sign-in.
 */
export function defaultWarmScreen(live: readonly Flow[], screens: Screens, roles: WarmRoles = []): WarmScreenPick | null {
  const first = (f: Flow): string | null => f.screenIds[0] ?? f.targetScreen ?? null;
  const publicFlows = live.filter((f) => !f.roles?.length);
  for (const flow of publicFlows) {
    for (const id of screensOf(flow)) if (looksLogin(screens, id)) return pick(screens, roles, flow, id, null);
  }
  for (const flows of [publicFlows, live]) {
    const flow = flows.find((f) => first(f));
    if (flow) return pick(screens, roles, flow, first(flow) as string, null);
  }
  return null;
}

/**
 * The default of an app: every login by role. For each role of the app (listAccounts order, not the signed-out one,
 * not one limited to other apps), its landing screen: the first live flow that signs in as exactly that role and gets
 * past signing in (else the first that signs in as it), at its first screen that is not a sign-in screen (else its
 * first); else a screen that has the role as a variant (the owner's
 * ticks, else the flow's `vibeboard-roles`) on a flow of one other role, opened as the role over it. Roles neither
 * reaches are named in `unreachable`. No pick at all: the login default.
 */
export function defaultWarmScreens(live: readonly Flow[], screens: Screens, roles: WarmRoles, appKey: string): { picks: WarmScreenPick[]; unreachable: string[] } {
  const picks: WarmScreenPick[] = [];
  const unreachable: string[] = [];
  for (const role of roles) {
    if (role.id === PUBLIC_ROLE || (role.apps.length > 0 && !role.apps.includes(appKey))) continue;
    // Of its own flows, the first that gets past signing in (one that only signs in is the fallback).
    const owns = live.filter((f) => soleRole(f) === role.id && screensOf(f).length > 0);
    const own = owns.find((f) => screensOf(f).some((id) => !signInScreen(screens, id))) ?? owns[0];
    if (own) {
      const ids = screensOf(own);
      picks.push(pick(screens, roles, own, ids.find((id) => !signInScreen(screens, id)) ?? ids[0], role.id));
      continue;
    }
    const variant = live
      .filter((f) => soleRole(f) !== null)
      .map((f) => ({ flow: f, id: screensOf(f).find((id) => !signInScreen(screens, id) && (screens.get(id)?.roles ?? f.variantRoles ?? []).includes(role.id)) }))
      .find((v) => v.id);
    if (variant?.id) picks.push(pick(screens, roles, variant.flow, variant.id, role.id));
    else unreachable.push(role.title);
  }
  if (picks.length) return { picks, unreachable };
  const login = defaultWarmScreen(live, screens, roles);
  return { picks: login ? [login] : [], unreachable };
}

/**
 * A saved pick as it stands on the board now, or why it cannot be one: no live flow reaches it (`gone`), its role is
 * no longer a sign-in role of this app, or no flow opens as its role.
 */
function resolve(live: readonly Flow[], screens: Screens, roles: WarmRoles, appKey: string, ref: WarmPickRef): WarmScreenPick | { why: string; gone?: true } {
  const flow = flowFor(live, screens, ref.screenId, ref.role);
  if (!flow) return { why: "no live flow reaches it", gone: true };
  if (ref.role) {
    const account = roles.find((r) => r.id === ref.role);
    if (!account) return { why: `${ref.role} is no longer a sign-in role` };
    if (account.apps.length && !account.apps.includes(appKey)) return { why: `${account.title} does not sign in to this app` };
  }
  if (!openAs(flow, ref.role)) {
    const signsIn = flow.roles?.length ? `as ${flow.roles.join(" and ")}` : "signed out";
    return { why: `${flow.name} signs in ${signsIn}: it cannot be opened as ${roleTitle(roles, ref.role as string)}` };
  }
  return pick(screens, roles, flow, ref.screenId, ref.role);
}

const pickKey = (p: { screenId: string; role: string | null }): string => `${p.screenId}\0${p.role ?? ""}`;

/** An app's warm screens as the status shows them: the owner's choice (picks no live flow can open are dropped, with a note), else the default. */
export function warmScreensOf(input: { db: DatabaseSync; projectId: Id; appKey: string; app: AppConfig; flows: readonly Flow[]; screens?: Screens; accounts?: WarmRoles }): WarmScreens {
  const { appKey, app } = input;
  const roles = input.accounts ?? [];
  const screens = input.screens ?? boardScreens(input.db, input.projectId);
  const live = liveFlows(input.flows, appKey);
  const asked = warmChoice(input.db, input.projectId)[appKey] ?? [];
  const chosen: WarmScreenPick[] = [];
  const gone: string[] = [];
  const cannot: string[] = [];
  const seen = new Set<string>();
  for (const ref of asked) {
    const got = resolve(live, screens, roles, appKey, ref);
    const label = ref.role ? `${titleOf(screens, ref.screenId)} as ${roleTitle(roles, ref.role)}` : titleOf(screens, ref.screenId);
    if ("why" in got) {
      if (got.gone) gone.push(label);
      else cannot.push(`${label} dropped: ${got.why}`);
    } else if (!seen.has(pickKey(got))) {
      seen.add(pickKey(got));
      chosen.push(got);
    }
  }
  const { picks: defaults, unreachable } = defaultWarmScreens(live, screens, roles, appKey);
  const base = { app: appKey, platform: app.platform, title: app.title, defaults };
  const droppedNote = [gone.length ? `${gone.join(", ")} ${gone.length === 1 ? "is" : "are"} no longer on the board: dropped` : null, ...cannot].filter(Boolean).join("; ") || null;
  if (chosen.length) return { ...base, chosen, isDefault: false, note: droppedNote };
  // A role only a thread's proposed flow signs in as is reachable once the owner applies that thread.
  const proposed = input.flows.filter((f) => f.app === appKey && !f.removedAt && !f.quarantined && f.proposedBy && screensOf(f).length > 0);
  const unreachableNote = unreachable.length
    ? unreachable.map((title) => {
        const id = roles.find((r) => r.title === title)?.id;
        return proposed.some((f) => id && f.roles?.includes(id)) ? `${title}: only a proposed flow signs in as it` : `${title}: no flow signs in as it`;
      }).join("; ")
    : null;
  const nothing = defaults.length ? null : proposed.length ? `No live flow reaches a screen yet (${proposed.length === 1 ? "1 is proposed by a thread in review: apply it" : `${proposed.length} are proposed by threads in review: apply them`} to warm there)` : "No flow reaches a screen yet";
  const note = [nothing, droppedNote, unreachableNote].filter(Boolean).join("; ") || null;
  return { ...base, chosen: defaults, isDefault: true, note };
}

/**
 * Save an app's warm screens (empty: back to the default). Each entry is a screen id (as its flow signs in) or
 * { screenId, role } (role "public": signed out); repeats are collapsed. 400 for an unknown app, screen or role, a
 * role limited to other apps, a screen no live flow of that app reaches, a role its flow cannot sign in as (a public
 * flow, or one of several roles), or signed out where only a flow that signs in reaches it; a single-role flow opens
 * as any other role (a variant).
 */
export function setWarmScreens(input: { db: DatabaseSync; projectId: Id; config: VibeBoardConfig; flows: readonly Flow[]; accounts: WarmRoles; app: unknown; screens: unknown }): void {
  const { db, projectId, config } = input;
  if (typeof input.app !== "string" || !Object.hasOwn(config.apps ?? {}, input.app)) throw new HttpError(400, `No app "${String(input.app)}" in vibeboard.config.json (apps: ${Object.keys(config.apps ?? {}).join(", ") || "none"}).`, "unknown_app");
  const bad = () => new HttpError(400, "screens must be a list of screen ids or { screenId, role } (empty: the default)", "invalid_body");
  if (!Array.isArray(input.screens)) throw bad();
  const refs = input.screens.map((s): WarmPickRef & { signedOut: boolean } => {
    if (typeof s === "string" && s.trim()) return { screenId: s.trim(), role: null, signedOut: false };
    const o = s as { screenId?: unknown; role?: unknown } | null;
    if (!o || typeof o !== "object" || typeof o.screenId !== "string" || !o.screenId.trim()) throw bad();
    if (o.role != null && typeof o.role !== "string") throw bad();
    return { screenId: o.screenId.trim(), role: cleanRole(o.role), signedOut: askedSignedOut(o.role) };
  });
  const app = input.app;
  const screens = boardScreens(db, projectId);
  const live = liveFlows(input.flows, app);
  const saved: WarmPickRef[] = [];
  const seen = new Set<string>();
  for (const ref of refs) {
    const known = screens.has(ref.screenId) || input.flows.some((f) => f.screenIds.includes(ref.screenId));
    if (!known) throw new HttpError(400, `Unknown screen "${ref.screenId}".`, "unknown_screen");
    const account = ref.role ? input.accounts.find((a) => a.id === ref.role) : null;
    if (ref.role && !account) {
      throw new HttpError(400, `No sign-in role "${ref.role}"${input.accounts.length ? ` (roles: ${input.accounts.map((a) => a.id).join(", ")})` : ""}.`, "unknown_role");
    }
    if (account && account.apps.length && !account.apps.includes(app)) {
      throw new HttpError(400, `${account.title} signs in to ${account.apps.map((a) => config.apps[a]?.title ?? a).join(", ")} only, not ${config.apps[app].title}.`, "unknown_role");
    }
    const got = resolve(live, screens, input.accounts, app, ref);
    if ("why" in got) {
      if (!flowFor(live, screens, ref.screenId, null)) throw new HttpError(400, `No live flow of ${config.apps[app].title} reaches ${titleOf(screens, ref.screenId)}: it cannot be a warm screen.`, "unknown_screen");
      throw new HttpError(400, `${titleOf(screens, ref.screenId)}: ${got.why}.`, "no_role_variants");
    }
    // Asked signed out: only a public flow opens it so ("public" is not "as its flow signs in").
    if (ref.signedOut && got.role) {
      throw new HttpError(400, `${titleOf(screens, ref.screenId)}: no live flow reaches it signed out (${got.flowName} signs in as ${got.roleTitle}).`, "no_role_variants");
    }
    // Saved as resolved: "as its flow signs in" on a single-role flow is that role, so repeats collapse.
    if (seen.has(pickKey(got))) continue;
    seen.add(pickKey(got));
    saved.push({ screenId: got.screenId, role: got.role });
  }
  const choice = warmChoice(db, projectId);
  if (saved.length) choice[app] = saved;
  else delete choice[app];
  saveChoice(db, projectId, choice);
}
