// The warm screens dialog's model (pure, so the unit tests can run it): an app's live flows with the screens each
// one can warm at and the roles each screen can be opened as, the ordered picks, and the "Opens at" line. It follows
// src/runner/warmscreens.ts: only live flows count (not removed, not proposed by a task, not quarantined), a screen
// sits under the flow the daemon replays to reach it (its home flow when that one reaches it, else the first that
// does). A screen's toggles come from every live flow that reaches it: as its home flow signs in (signed out, or as a
// multi-role flow does), and, when a single-role flow reaches it, as each role (its own, or a variant). The default
// picks come from the daemon.
import { warmLabel, type WarmScreens } from "../../../src/shared/station.ts";
import type { Account, Flow } from "../../../src/shared/types.ts";

/** The board's screens by id: title and home flow (Screen.flowId). */
export type ScreenIndex = ReadonlyMap<string, { title: string; flowId: string }>;

/** The project's sign-in roles as the dialog needs them (listAccounts order). */
export type WarmRole = Pick<Account, "id" | "title" | "apps" | "ready">;

/** One toggle of a screen: the role it opens as (null: signed out, or as a multi-role flow signs in). A screen with
 * a single null toggle is a checkbox; otherwise each toggle is a chip. */
export interface WarmOption {
  role: string | null;
  label: string;
  /** Opened as a flow signs in (no role, or a flow that signs in as exactly this role), not a variant. */
  own: boolean;
  /** A role with no email and password saved (for a variant, its role's or the flow's own): a warm-up skips it until they are. */
  noSignIn: boolean;
}

export interface WarmScreenGroup {
  flowId: string;
  flowName: string;
  /** How the lane's flow signs in: public (signed out), role (exactly one role), roles (several). */
  kind: "public" | "role" | "roles";
  screens: { id: string; title: string; options: WarmOption[] }[];
}

/** A pick as the dialog keeps and sends it. */
export interface WarmDraftPick {
  screenId: string;
  role: string | null;
}

/** The signed-out role: never a chip. */
const PUBLIC_ROLE = "public";

/** The daemon's fallback title of a screen it has no row for: "02_sign-in" → "Sign in". */
export function titleOf(screens: ScreenIndex, id: string): string {
  const known = screens.get(id)?.title;
  if (known) return known;
  const words = id.replace(/^\d+[-_ ]*/, "").replace(/[-_]+/g, " ").trim();
  return words ? words[0].toUpperCase() + words.slice(1) : id;
}

/** The app's live flows, in board order. */
export function liveFlows(flows: readonly Flow[], app: string): Flow[] {
  return flows.filter((f) => f.app === app && !f.removedAt && !f.proposedBy && !f.quarantined).sort((a, b) => a.order - b.order);
}

const reaches = (f: Flow, id: string): boolean => f.screenIds.includes(id) || f.targetScreen === id;

/** The screens a flow takes, its target last when it is not among them. */
const screensOf = (f: Flow): string[] => (f.targetScreen && !f.screenIds.includes(f.targetScreen) ? [...f.screenIds, f.targetScreen] : f.screenIds);

/** The flow the daemon replays to reach a screen: its home flow when that one is live and reaches it, else the first live one that does. */
export function flowReaching(live: readonly Flow[], screens: ScreenIndex, id: string): Flow | null {
  const takers = live.filter((f) => reaches(f, id));
  const home = screens.get(id)?.flowId;
  return takers.find((f) => f.id === home) ?? takers[0] ?? null;
}

const roleTitle = (roles: readonly WarmRole[], id: string): string => roles.find((r) => r.id === id)?.title ?? id;

const soleRole = (f: Flow): string | null => (f.roles?.length === 1 ? f.roles[0] : null);

/** How a flow signs in, as its lane shows it. */
const kindOf = (f: Flow): WarmScreenGroup["kind"] => (!f.roles?.length ? "public" : f.roles.length > 1 ? "roles" : "role");

/**
 * A screen's toggles, from every live flow that reaches it (as the daemon resolves a pick): no role opens it signed
 * out when any public flow reaches it, else as its home flow signs in (as a multi-role flow does; a single-role home
 * flow's no-role pick is that role's); a role opens it when any single-role flow reaches it (through that role's own
 * flow when there is one, else as a variant over another's). So a role flow that starts on a shared public screen
 * still offers that screen as its role, and a login screen first shot in a role's lane can still be warmed signed out.
 */
function optionsOf(home: Flow, takers: readonly Flow[], roles: readonly WarmRole[], app: string): WarmOption[] {
  const homeRoles = home.roles ?? [];
  const out: WarmOption[] = [];
  if (!homeRoles.length || takers.some((t) => !t.roles?.length)) out.push({ role: null, label: "Signed out", own: true, noSignIn: false });
  else if (homeRoles.length > 1) out.push({ role: null, label: `As ${homeRoles.map((r) => roleTitle(roles, r)).join(" and ")}`, own: true, noSignIn: false });
  const own = takers.map(soleRole).filter((r): r is string => r !== null);
  if (!own.length) return out;
  const ids = [soleRole(home), ...roles.filter((r) => r.id !== PUBLIC_ROLE && (own.includes(r.id) || !r.apps.length || r.apps.includes(app))).map((r) => r.id), ...own];
  const ready = (id: string) => roles.find((r) => r.id === id)?.ready ?? false;
  // A variant opens over the first single-role flow (its home flow first), as the daemon does: that flow's own role
  // needs a sign-in too.
  const base = [home, ...takers.filter((t) => t !== home)].map(soleRole).find((r): r is string => r !== null) ?? null;
  // A role that signs in to other apps only (Account.apps) is no pick of this app: the daemon refuses it on save.
  const elsewhere = (id: string): boolean => {
    const apps = roles.find((r) => r.id === id)?.apps ?? [];
    return apps.length > 0 && !apps.includes(app);
  };
  for (const id of new Set(ids.filter((r): r is string => r !== null && r !== PUBLIC_ROLE && !elsewhere(r)))) {
    const isOwn = own.includes(id);
    out.push({ role: id, label: roleTitle(roles, id), own: isOwn, noSignIn: !ready(id) || (!isOwn && base !== null && !ready(base)) });
  }
  return out;
}

/** The dialog's list: each live flow (lane) of the app with the screens it is the way to, in flow order, each screen once with its toggles. */
export function warmScreenGroups(flows: readonly Flow[], screens: ScreenIndex, app: string, roles: readonly WarmRole[] = []): WarmScreenGroup[] {
  const live = liveFlows(flows, app);
  return live
    .map((f) => ({
      flowId: f.id,
      flowName: f.name,
      kind: kindOf(f),
      screens: [...new Set(screensOf(f))]
        .filter((id) => flowReaching(live, screens, id)?.id === f.id)
        .map((id) => ({ id, title: titleOf(screens, id), options: optionsOf(f, live.filter((t) => reaches(t, id)), roles, app) })),
    }))
    .filter((g) => g.screens.length > 0);
}

/** Whether a pick has no sign-in saved for a role it signs in as (its toggle's mark); false when no toggle has it. */
export function pickNoSignIn(groups: readonly WarmScreenGroup[], pick: WarmDraftPick): boolean {
  for (const g of groups) {
    const o = g.screens.find((s) => s.id === pick.screenId)?.options.find((x) => x.role === (pick.role ?? null));
    if (o) return o.noSignIn;
  }
  return false;
}

export const samePick = (a: WarmDraftPick, b: WarmDraftPick): boolean => a.screenId === b.screenId && (a.role ?? null) === (b.role ?? null);

/** Where a pick sits in the list (-1: not picked). */
export const pickIndex = (list: readonly WarmDraftPick[], pick: WarmDraftPick): number => list.findIndex((p) => samePick(p, pick));

/** Turn a pick on or off: a new one goes last (table 1 takes the first pick, table 2 the second). */
export function togglePick(list: readonly WarmDraftPick[], pick: WarmDraftPick, on: boolean): WarmDraftPick[] {
  const rest = list.filter((p) => !samePick(p, pick));
  return on ? [...rest, { screenId: pick.screenId, role: pick.role ?? null }] : rest;
}

/** The picks an app opens at now, as the dialog starts with them (the default ones when no choice is saved). */
export const draftOf = (ws: Pick<WarmScreens, "chosen">): WarmDraftPick[] => ws.chosen.map((c) => ({ screenId: c.screenId, role: c.role }));

/** A pick's name in the picked list: "Dashboard as Admin", or the screen alone (signed out, or as its flow signs in). */
export function pickLabel(pick: WarmDraftPick, screens: ScreenIndex, roles: readonly WarmRole[], known: readonly WarmScreens["chosen"][number][] = []): string {
  const same = known.find((k) => samePick(k, pick));
  if (same) return warmLabel(same);
  return warmLabel({ title: titleOf(screens, pick.screenId), roleTitle: pick.role ? roleTitle(roles, pick.role) : null });
}

/** The "Opens at" line of an app: its warm picks, or why it opens at none. */
export function opensAtText(ws: Pick<WarmScreens, "chosen" | "note">): string {
  if (ws.chosen.length) return ws.chosen.map((c) => warmLabel(c)).join(", ");
  return ws.note ?? "No screen yet";
}
