// Role variants of a screen (docs/plans/screen-flows-and-store.md, decisions 8-13), as pure functions over flows and
// screens: which roles a screen is captured as, how a flow runs to capture them, how a variant key reads for people,
// and which old role-named screens look like one screen. A flow that signs in as exactly one role (its base) can run as
// any other role: the runner passes that role's credentials under the base role's env names. A flow that signs in as
// no role or as several has no variants. No node imports: the web may read these the same way.
import { ACCOUNT_ID, type AppConfig } from "../shared/config.ts";
import { deviceName, resolveDevice } from "../shared/devices.ts";
import { urlPath } from "../shared/flowsteps.ts";
import type { Flow, FlowRolePlan, RoleMerge, Screen, ScreenRoles } from "../shared/types.ts";
import { parseVariant, ROLE_SEP } from "../shared/variants.ts";

/** A role id as accounts have it: lower-case letters, digits and "-", starting with a letter. */
export const ROLE_ID = ACCOUNT_ID;

/** What the role logic reads of a flow. */
export type RoleFlow = Pick<Flow, "id" | "roles" | "variantRoles" | "targetScreen">;
/** What the role logic reads of a screen. */
export type RoleScreen = Pick<Screen, "id" | "roles" | "primaryRole"> & { aliases?: readonly string[] };

const dedupe = <T>(items: readonly T[]): T[] => [...new Set(items)];

/** The role a flow is written with when it signs in as exactly one: the base of its variants. Null: no variants. */
export function baseRole(flow: Pick<Flow, "roles"> | null | undefined): string | null {
  return flow && Array.isArray(flow.roles) && flow.roles.length === 1 ? flow.roles[0] : null;
}

/**
 * The roles a screen is ticked for: the owner's ticks once edited (Screen.roles), else the roles its owner flow's
 * `vibeboard-roles:` header proposes, else just the base. Empty when the owner flow has no variants.
 */
export function effectiveTicks(screen: Pick<Screen, "roles">, owner: Pick<Flow, "roles" | "variantRoles"> | null | undefined): string[] {
  const base = baseRole(owner);
  if (!base) return [];
  if (screen.roles !== null && screen.roles !== undefined) return dedupe(screen.roles);
  const proposed = Array.isArray(owner?.variantRoles) ? owner.variantRoles : [];
  return proposed.length > 0 ? dedupe(proposed) : [base];
}

/** The role a screen shows by default and opens: the owner's pick, else the base. */
export function primaryRoleOf(screen: Pick<Screen, "primaryRole">, base: string): string {
  return screen.primaryRole || base;
}

/**
 * A screen's variants for the board (BoardScreen.variants): null when its owner flow has none. The primary role is
 * always captured (every device runs it), so it leads the ticked list even when the ticks leave it out.
 * `canSignIn(role)`: the role has an email and a password saved. A primary without them is not what the runs
 * capture (they run as the base instead, runner/roles.ts rolePasses): the base is the primary then, and
 * `primaryNoSignIn` keeps the owner's pick (still first in the ticked list, as the owner ticked it).
 */
export function screenRoles(screen: Pick<Screen, "roles" | "primaryRole">, owner: Pick<Flow, "roles" | "variantRoles"> | null | undefined, canSignIn?: (role: string) => boolean): ScreenRoles | null {
  const base = baseRole(owner);
  if (!base) return null;
  const wanted = primaryRoleOf(screen, base);
  const ticked = dedupe([wanted, ...effectiveTicks(screen, owner)]);
  const edited = screen.roles !== null && screen.roles !== undefined;
  if (wanted !== base && canSignIn && !canSignIn(wanted)) return { base, primary: base, ticked, edited, primaryNoSignIn: wanted };
  return { base, primary: wanted, ticked, edited };
}

/**
 * How a flow runs its role variants (decision 9): as its primary role on every capture device, then as each other
 * role ticked on any screen it owns, on the primary device only. The flow's primary is its target screen's (the
 * screen it is for), else the base. Null when there is nothing but the base to run: such a flow runs as before.
 */
export function flowRolePlan(flow: RoleFlow, owned: readonly RoleScreen[]): FlowRolePlan | null {
  const base = baseRole(flow);
  if (!base) return null;
  const ticked = dedupe(owned.flatMap((s) => effectiveTicks(s, flow)));
  const target = flow.targetScreen ? owned.find((s) => s.id === flow.targetScreen || (s.aliases ?? []).includes(flow.targetScreen as string)) : undefined;
  const primary = target ? primaryRoleOf(target, base) : base;
  const others = ticked.filter((r) => r !== primary);
  if (primary === base && others.length === 0) return null;
  return { flowId: flow.id, base, primary, others };
}

// ---------------------------------------------------------------- variant keys for people

/**
 * A variant key as people read it: "mobile", "desktop as member", "as member" (an app with one device). Null for the
 * primary device's base role of an app without devices, as deviceName has it: there is nothing to name.
 */
export function variantLabel(key: string, app?: Pick<AppConfig, "devices"> | null): string | null {
  const { device, role } = parseVariant(key);
  const name = deviceName(app ?? null, device);
  if (!role) return name;
  return name ? `${name} as ${role}` : `as ${role}`;
}

/**
 * The stored variant key a request names: a device ("mobile", "" or the app's first device = the primary), or a
 * device and a role ("mobile@member", "desktop@member" or "@member" for the primary device as member). Null when the
 * device part is not a device id or the role part is not a role id.
 */
export function resolveVariant(app: Pick<AppConfig, "devices" | "runner"> | null | undefined, arg: string): string | null {
  const text = arg.trim().toLowerCase();
  const { device, role } = parseVariant(text);
  const stored = device === "" ? "" : resolveDevice(app, device);
  if (stored === null) return null;
  if (!text.includes(ROLE_SEP)) return stored;
  return role && ROLE_ID.test(role) ? `${stored}${ROLE_SEP}${role}` : null;
}

// ---------------------------------------------------------------- merge suggestions (decision 12)

/** What a merge suggestion reads of a screen. */
export type MergeScreen = Pick<Screen, "id" | "app" | "route" | "flowId" | "removedAt" | "aliases">;

interface Candidate {
  screenId: string;
  role: string;
  /** The route compared ("" for none). */
  route: string;
  /** The screen already named `into`: it keeps its own history, so it leads. */
  existing: boolean;
}

/** A route as compared: its path without query, hash or trailing slash; "" for none. */
const routeKey = (route: string | null): string => (route ? (urlPath(route) ?? route.trim()) : "");

/** The role a screen id starts with ("member-dashboard" → member), the longest when role ids nest; null when none. */
function rolePrefix(id: string, rolesByLength: readonly string[]): { role: string; rest: string } | null {
  for (const role of rolesByLength) {
    if (id.startsWith(`${role}-`) && id.length > role.length + 1) return { role, rest: id.slice(role.length + 1) };
  }
  return null;
}

/**
 * Screens that differ only by a role prefix ("owner-dashboard", "member-dashboard": `roleIds` are the project's
 * account ids) and share a route (or both have none), offered as one screen with role variants. `into` is the shared
 * part. A screen already named `into` joins as the base when its owner flow signs in as one role the others do not
 * (its history keeps its plain keys); one that cannot be placed so, or a removed one, blocks the suggestion.
 * Otherwise the base is the member whose role the accounts list first.
 */
export function roleMergeSuggestions(screens: readonly MergeScreen[], flows: readonly Pick<Flow, "id" | "roles">[], roleIds: readonly string[]): RoleMerge[] {
  const roles = dedupe(roleIds.filter((r) => ROLE_ID.test(r)));
  const byLength = [...roles].sort((a, b) => b.length - a.length);
  const live = screens.filter((s) => !s.removedAt);
  const byId = new Map(live.map((s) => [s.id, s]));
  const aliased = new Set(screens.flatMap((s) => s.aliases ?? []));
  // Removed rows too: a removed screen's history under `into` would be folded in as newer than the members'.
  const named = new Set(screens.map((s) => s.id));
  const flowById = new Map(flows.map((f) => [f.id, f]));
  const groups = new Map<string, { app: string; rest: string; members: Candidate[] }>();
  for (const s of live) {
    const prefix = rolePrefix(s.id, byLength);
    if (!prefix) continue;
    const key = `${s.app}\0${prefix.rest}`;
    const group = groups.get(key) ?? { app: s.app, rest: prefix.rest, members: [] };
    group.members.push({ screenId: s.id, role: prefix.role, route: routeKey(s.route), existing: false });
    groups.set(key, group);
  }
  const out: RoleMerge[] = [];
  for (const { app, rest, members } of groups.values()) {
    // `into` must be free to name the merged screen: an old id of another screen would send its links elsewhere.
    if (aliased.has(rest)) continue;
    const existing = byId.get(rest);
    if (!existing && named.has(rest)) continue;
    if (existing) {
      if (existing.app !== app) continue;
      const role = baseRole(flowById.get(existing.flowId));
      // Its role must be one of the accounts too: a merge-roles launch refuses any other.
      if (!role || !roles.includes(role) || members.some((m) => m.role === role)) continue;
      members.push({ screenId: existing.id, role, route: routeKey(existing.route), existing: true });
    }
    const merge = mergeOf(rest, members, roles);
    if (merge) out.push(merge);
  }
  return out.sort((a, b) => a.into.localeCompare(b.into));
}

/** The members sharing one route (the existing screen's, else the largest set), base first; null under two. */
function mergeOf(into: string, members: Candidate[], roles: readonly string[]): RoleMerge | null {
  const byRoute = new Map<string, Candidate[]>();
  for (const m of members) byRoute.set(m.route, [...(byRoute.get(m.route) ?? []), m]);
  const existing = members.find((m) => m.existing);
  const pool = existing ? (byRoute.get(existing.route) ?? []) : [...byRoute.values()].reduce<Candidate[]>((best, set) => (set.length > best.length ? set : best), []);
  if (pool.length < 2) return null;
  const rank = (m: Candidate) => (m.existing ? -1 : roles.indexOf(m.role));
  const ordered = [...pool].sort((a, b) => rank(a) - rank(b) || a.screenId.localeCompare(b.screenId));
  const route = ordered[0].route;
  return { into, members: ordered.map((m) => ({ screenId: m.screenId, role: m.role })), reason: route ? `same route ${route}` : "same name" };
}
