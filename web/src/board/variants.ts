// Role variants on the board (docs/plans/screen-flows-and-store.md, decisions 8-13). A screen's shots per
// (role, device) live under variant keys (src/shared/variants.ts): "" / "tablet" for the flow's own role,
// "@member" / "tablet@member" for another. Device columns stay devices (layout, geometry, ?devices=); the
// role a card shows is picked on the card, and each column then reads the key of its device in that role.
// Here: the key of a (device, role) pair, the roles a card or the viewer offers, why a pair has no shot
// (other devices run only the primary role), the roles editor's rules and the merge suggestion's wording.
// Pure (no DOM, no React): test/unit/web/variants.test.ts.
import { deviceOf, isRoleVariant, parseVariant, variantKey } from "../../../src/shared/variants.ts";
import type { BoardScreen, RoleMerge, ScreenRoles, Shot } from "../../../src/shared/types.ts";
import { roleTitle } from "./roleNames.ts";
import { deviceLabel, idOfStored, orderDevices, type DeviceApp } from "./devices.ts";

type Variants = ScreenRoles | null | undefined;
type ScreenShots = Pick<BoardScreen, "current" | "before" | "devices">;
/** Role titles from the setup (Board.roles); a role without one is named from its id. */
export type RoleTitles = readonly { id: string; title: string }[];

export const NOT_CAPTURED = "Not captured yet";
export const OTHER_DEVICES = "Not captured: other devices run only the primary role";
/** Why a switcher offers a role that is not ticked: comments are pinned on its view. */
export const KEPT_FOR_COMMENTS = "Not ticked: shown for the comments pinned on this role";

/**
 * The flow's own role on a screen without role variants (its flow signs in as no single role, or no longer does):
 * plain device keys. A switcher offers it beside a role that still has comments pinned on its view.
 */
export const OWN_ROLE = "";

/** The card and the viewer offer a role switcher: the screen has variants and shows two roles or more. */
export function hasRoleSwitch(v: Variants): boolean {
  return !!v && orderedRoles(v).length > 1;
}

/** The role a key shows: its suffix, else the flow's own role; null on screens without variants. */
export function roleOfKey(key: string, v: Variants): string | null {
  return parseVariant(key).role ?? v?.base ?? null;
}

/**
 * The key a device ("" = the app's primary) is stored under, signed in as `role` (null or OWN_ROLE: the flow's own
 * role). Without variants a role still has its key: comments and shots stay on it after the flow lost them.
 */
export function keyOn(device: string, role: string | null, v: Variants): string {
  return variantKey(device, role, v?.base ?? null);
}

/** What a card or the viewer shows first: the primary role on the primary device ("" without variants). */
export function defaultKey(v: Variants): string {
  return v ? variantKey("", v.primary, v.base) : "";
}

/**
 * The role a card shows: the one picked on it while the card offers it (ticked, or one of the screen's `stray`
 * roles), else the primary; null (the flow's own) without variants.
 */
export function shownRole(v: Variants, picked: string | null | undefined, stray: readonly string[] = []): string | null {
  if (picked && ((v && orderedRoles(v).includes(picked)) || stray.includes(picked))) return picked;
  return v ? v.primary : null;
}

/** The ticked roles, primary first: the switcher's order. */
export function orderedRoles(v: ScreenRoles): string[] {
  return [v.primary, ...v.ticked.filter((r) => r !== v.primary)];
}

/**
 * The roles of these keys (a screen's pinned comments, a draft pin) that its switcher would not offer: unticked
 * ones, or any role's on a screen without variants. Their pins show only on a card in that role, so the card offers
 * them too.
 */
export function strayRoles(keys: Iterable<string | null>, v: Variants): string[] {
  const offered = v ? orderedRoles(v) : [];
  const out = new Set<string>();
  for (const key of keys) {
    const role = key === null ? null : v ? roleOfKey(key, v) : parseVariant(key).role;
    if (role && !offered.includes(role)) out.add(role);
  }
  return [...out];
}

/** The shot stored under a key (its current one, else a work page's before); null when the pair has none. */
export function shotAt(screen: ScreenShots, key: string): Shot | null {
  if (!key) return screen.current ?? screen.before ?? null;
  const on = screen.devices?.[key];
  return on?.current ?? on?.before ?? null;
}

/**
 * Why a (device, role) pair has no shot: another role than the primary one on another device than the primary
 * one is never captured (decision 9: other devices run only the primary role); anything else just wasn't yet.
 */
export function missingWhy(device: string, role: string | null, v: Variants): string {
  if (!v) return NOT_CAPTURED;
  return (role ?? v.base) !== v.primary && device !== "" ? OTHER_DEVICES : NOT_CAPTURED;
}

/** "Member" for a role id: its setup title, else the id in words ("Default" for OWN_ROLE). */
export function roleName(id: string, titles: RoleTitles = []): string {
  if (id === OWN_ROLE) return "Default";
  return titles.find((r) => r.id === id)?.title || roleTitle(id);
}

/**
 * A key's label on a screen (the composer, a thread): its device ("Desktop"), with the role named whenever the
 * screen has a role switcher or the key is another role's ("Desktop · as Member"). Never the raw key.
 */
export function variantLabel(key: string, app: DeviceApp | null | undefined, v: Variants, titles: RoleTitles = []): string {
  const device = deviceLabel(app ? idOfStored(app, deviceOf(key)) : deviceOf(key));
  const role = hasRoleSwitch(v) || isRoleVariant(key) ? roleOfKey(key, v) : null;
  if (!role) return device;
  const name = roleName(role, titles);
  return device ? `${device} · as ${name}` : `As ${name}`;
}

/** The no-access badge's explanation (decision 10). */
export function noAccessTitle(role: string): string {
  return `Signed in as ${role}, this screen is not reachable: this is what they see instead.`;
}

// ---------------------------------------------------------------- the card's role switcher

export interface RoleChoice {
  role: string;
  title: string;
  /** A column the card shows has a shot of it. */
  captured: boolean;
  /** Why it is greyed out; null when captured. */
  why: string | null;
  /** Every shot of it the card shows is a "no access" one. */
  noAccess: boolean;
  /** Offered for the comments pinned on it, not for a tick: never greyed out. */
  stray: boolean;
}

/**
 * The roles a card's switcher offers for the device columns it shows (stored devices, "" = the primary): the
 * ticked roles, primary first, then the `stray` roles that still have comments pinned on them (strayRoles; on a
 * screen without variants after its flow's own role, OWN_ROLE); [] when that makes fewer than two. A ticked role
 * with no shot on those columns is greyed out with the reason (only the primary role runs on the other devices).
 */
export function roleChoices(screen: ScreenShots & Pick<BoardScreen, "variants">, devices: readonly string[], titles: RoleTitles = [], stray: readonly string[] = []): RoleChoice[] {
  const v = screen.variants;
  const ticked = v ? orderedRoles(v) : [];
  const roles = [...(v ? ticked : [OWN_ROLE]), ...stray.filter((r) => !ticked.includes(r) && r !== OWN_ROLE)];
  if (roles.length < 2) return [];
  return roles.map((role) => {
    const shots = devices.map((d) => shotAt(screen, keyOn(d, role, v))).filter((s): s is Shot => !!s);
    const captured = shots.length > 0;
    const isStray = !!role && !ticked.includes(role);
    const why = captured ? null : isStray ? KEPT_FOR_COMMENTS : v && role !== v.primary && !devices.includes("") ? OTHER_DEVICES : NOT_CAPTURED;
    return { role, title: roleName(role, titles), captured, why, noAccess: captured && shots.every((s) => s.access === "none"), stray: isStray };
  });
}

// ---------------------------------------------------------------- the viewer's switchers

/** A screen's captured keys split into the viewer's two switchers. */
export interface VariantGrid {
  /** Devices: the primary ("") first, then the others with captures in board order. */
  devices: string[];
  /**
   * Roles: the ticked ones (primary first), then roles captured before they were unticked. Without variants: []
   * when every key is the flow's own, else OWN_ROLE then the roles of the others (captured before the flow lost them).
   */
  roles: string[];
  /** The keys that have captures. */
  keys: ReadonlySet<string>;
}

export function variantGrid(keys: Iterable<string>, v: Variants): VariantGrid {
  const set = new Set(keys);
  const parts = [...set].map(parseVariant);
  const devices = ["", ...orderDevices(parts.map((p) => p.device))];
  if (!v) {
    const others = [...new Set(parts.flatMap((p) => (p.role ? [p.role] : [])))];
    return { devices, roles: others.length ? [OWN_ROLE, ...others] : [], keys: set };
  }
  const ticked = orderedRoles(v);
  const older = parts.map((p) => p.role ?? v.base).filter((r) => !ticked.includes(r));
  return { devices, roles: [...ticked, ...new Set(older)], keys: set };
}

/** One (device, role) pair of the viewer: its key, and why it is greyed out (null: it has captures). */
export interface VariantPair {
  key: string;
  device: string;
  role: string | null;
  why: string | null;
}

export function pairOf(grid: VariantGrid, device: string, role: string | null, v: Variants): VariantPair {
  const key = keyOn(device, role, v);
  return { key, device, role, why: grid.keys.has(key) ? null : missingWhy(device, role, v) };
}

/** Switching role keeps the device when that role has captures on it, else lands on the first device it has. */
export function keyForRole(grid: VariantGrid, role: string, device: string, v: Variants): string {
  const same = keyOn(device, role, v);
  if (grid.keys.has(same)) return same;
  return grid.devices.map((d) => keyOn(d, role, v)).find((k) => grid.keys.has(k)) ?? keyOn("", role, v);
}

/**
 * The key ?device= names: a captured one (spelled any way: "@<base>" is ""); absent or unknown, the default
 * (the primary role on the primary device) when it has captures, else "".
 */
export function viewerKey(param: string | null | undefined, grid: VariantGrid, v: Variants): string {
  if (param != null) {
    const p = parseVariant(param);
    const key = keyOn(p.device, p.role, v);
    if (grid.keys.has(key)) return key;
  }
  const d = defaultKey(v);
  return grid.keys.has(d) ? d : "";
}

/**
 * ?device= for a key (null: absent). The flow's own role on the primary device ("") is spelled "@<base>" when
 * the default is another role, so the link opens it and not the default.
 */
export function keyParam(key: string, v: Variants): string | null {
  if (key) return key;
  return v && defaultKey(v) !== "" ? variantKey("", v.base) : null;
}

// ---------------------------------------------------------------- the roles editor

export interface RolesDraft {
  ticked: string[];
  primary: string;
}

/**
 * The roles the editor lists: the project's sign-in accounts that sign in to the screen's app (an account names its
 * apps, or none for all: the board refuses the others), then the base and ticked roles that are not one.
 */
export function editorRoles(accounts: readonly { id: string; apps?: readonly string[] }[], v: ScreenRoles, app: string | null = null): string[] {
  const usable = accounts.filter((a) => signsInTo(a, app)).map((a) => a.id);
  return [...new Set([...usable, v.base, ...v.ticked])];
}

/** Whether an account signs in to an app (it names no apps, or names this one). */
export function signsInTo(account: { apps?: readonly string[] }, app: string | null): boolean {
  return !app || !account.apps?.length || account.apps.includes(app);
}

/** Tick or untick a role (in list order); the last ticked one stays, and unticking the primary hands it to the first left. */
export function toggleTick(d: RolesDraft, role: string, order: readonly string[]): RolesDraft {
  const on = d.ticked.includes(role);
  if (on && d.ticked.length === 1) return d;
  const set = new Set(on ? d.ticked.filter((r) => r !== role) : [...d.ticked, role]);
  const ticked = order.filter((r) => set.has(r));
  return { ticked, primary: ticked.includes(d.primary) ? d.primary : ticked[0] };
}

/** What Save sends: the ticks, and the primary (null when it is the flow's own role). */
export function rolesInput(d: RolesDraft, v: ScreenRoles): { roles: string[]; primaryRole: string | null } {
  return { roles: d.ticked, primaryRole: d.primary === v.base ? null : d.primary };
}

/**
 * The editor's starting draft: the owner's ticks and primary role (the one picked, also while it has no sign-in and
 * the board shows the base first).
 */
export function rolesDraft(v: ScreenRoles): RolesDraft {
  return { ticked: [...v.ticked], primary: v.primaryNoSignIn ?? v.primary };
}

/** The draft differs from what the screen has. */
export function rolesChanged(d: RolesDraft, v: ScreenRoles): boolean {
  if (d.primary !== (v.primaryNoSignIn ?? v.primary)) return true;
  return d.ticked.length !== v.ticked.length || d.ticked.some((r) => !v.ticked.includes(r));
}

// ---------------------------------------------------------------- merge suggestions (decision 12)

/** "owner-dashboard and member-dashboard look like one screen" (three or more: "a, b and c"). */
export function mergeText(m: RoleMerge): string {
  const ids = m.members.map((x) => x.screenId);
  const list = ids.length > 1 ? `${ids.slice(0, -1).join(", ")} and ${ids[ids.length - 1]}` : (ids[0] ?? m.into);
  return `${list} look like one screen`;
}

/** A suggestion's identity (what dismissing it remembers): the merged id and its members. */
export function mergeId(m: RoleMerge): string {
  return `${m.into}:${m.members.map((x) => x.screenId).sort().join(",")}`;
}
