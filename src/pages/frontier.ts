// The frontier of an explore page: routes known but not captured yet ("Not explored yet"). Items are
// stored by (page, app, role, normalized route), but a route is one item whatever the role (role variants,
// docs/plans/screen-flows-and-store.md decision 13): a report of the same route as another role merges into the
// item there, its role a hint in the reason. "captured" is never stored, it is derived on read.
import { HttpError } from "../core/context.ts";
import { titleFromId } from "../core/util.ts";
import { normalizeRoute } from "../board/maps.ts";
import type { FrontierInput, FrontierItem } from "../shared/types.ts";

/** Routes an explore agent (or a link crawl) must never be sent to: they sign out, delete or change state. */
export const DESTRUCTIVE_ROUTE = /(log-?out|sign-?out|delete|remove|destroy|cancel|unsubscribe|impersonate|reset)/i;
/** Link items (from element maps) kept per page: enough to explore from, never a crawl dump. */
export const MAX_LINK_ITEMS = 200;
export const DEFAULT_PRIORITY = 50;
/** Links are only hints: below what an agent or the setup reports. */
export const LINK_PRIORITY = 30;
const MAX_TITLE = 120;
const MAX_REASON = 500;

export const PUBLIC_ROLE = "public";

/** A frontier input made whole: normalized route, app and role resolved, title and priority defaulted. */
export interface CleanInput {
  app: string;
  role: string;
  route: string;
  title: string;
  reason: string | null;
  priority: number;
  fromScreen: string | null;
  screenId: string | null;
}

export interface InputContext {
  /** The project's apps (board sections), in config order. */
  apps: string[];
  /** The app of a screen id, null when unknown. */
  appOf(screenId: string): string | null;
}

/** "/settings/:id/billing" → "Billing"; "/" → "Home". */
export function routeTitle(route: string): string {
  const last = route
    .split("/")
    .filter((s) => s && s !== ":id")
    .pop();
  return last ? titleFromId(last) : "Home";
}

const clampPriority = (n: unknown): number => (typeof n === "number" && Number.isFinite(n) ? Math.max(0, Math.min(100, Math.round(n))) : DEFAULT_PRIORITY);

const text = (v: unknown, max: number): string | null => (typeof v === "string" && v.trim() ? v.trim().slice(0, max) : null);

/**
 * Validate and complete one reported item. The app defaults to the screen's app, then to the only app of the
 * project; the role to "public". Throws HttpError(400) with a message the reporter can act on.
 */
export function cleanInput(input: FrontierInput, ctx: InputContext): CleanInput {
  if (!input || typeof input !== "object") throw new HttpError(400, "Each frontier item must be an object with a route.", "invalid_body");
  if (typeof input.route !== "string" || !input.route.trim()) throw new HttpError(400, "Each frontier item needs a route (a path such as /settings/billing).", "invalid_body");
  const route = normalizeRoute(input.route);
  const screenId = text(input.screen, 200);
  const fromScreen = text(input.fromScreen, 200);
  const app = text(input.app, 100) ?? (screenId && ctx.appOf(screenId)) ?? (fromScreen && ctx.appOf(fromScreen)) ?? (ctx.apps.length === 1 ? ctx.apps[0] : null);
  if (!app) throw new HttpError(400, `Say which app ${route} is in (app: ${ctx.apps.join(", ") || "none configured"}).`, "invalid_body");
  if (ctx.apps.length && !ctx.apps.includes(app)) throw new HttpError(400, `Unknown app "${app}" (apps: ${ctx.apps.join(", ")}).`, "invalid_body");
  const role = (text(input.role, 60) ?? PUBLIC_ROLE).toLowerCase();
  return {
    app,
    role,
    route,
    title: text(input.title, MAX_TITLE) ?? routeTitle(route),
    reason: text(input.reason, MAX_REASON),
    priority: clampPriority(input.priority),
    fromScreen,
    screenId,
  };
}

/** Items in the order a report of their route merges into them: open first, then queued, then dismissed; oldest first. */
const MERGE_ORDER: Record<FrontierItem["state"], number> = { open: 0, queued: 1, captured: 2, dismissed: 3 };

/**
 * The item a reported route merges into: the page's item for the same app, role and route, else one for the same
 * app and route as another role (open before queued before dismissed, then the oldest). Null: the route is new.
 * Run before inserting, so the stored (page, app, role, route) key stays unique and a route stays one item.
 */
export function sameRouteItem(items: FrontierItem[], input: Pick<CleanInput, "app" | "role" | "route">): FrontierItem | null {
  const same = items.filter((i) => i.app === input.app && i.route === input.route);
  const exact = same.find((i) => i.role === input.role);
  if (exact) return exact;
  return [...same].sort((a, b) => MERGE_ORDER[a.state] - MERGE_ORDER[b.state] || a.createdAt.localeCompare(b.createdAt) || a.id.localeCompare(b.id))[0] ?? null;
}

const ROLE_HINT = /\s*\(also as ([^()]*)\)$/;

/** The reason with a role added to its "(also as …)" hint once: "Admins manage plans (also as member, viewer)". */
export function withRoleHint(reason: string | null, role: string): string {
  const text = reason ?? "";
  const hint = ROLE_HINT.exec(text);
  const roles = hint ? hint[1].split(",").map((r) => r.trim()).filter(Boolean) : [];
  if (roles.includes(role)) return text;
  const suffix = `(also as ${[...roles, role].join(", ")})`;
  const body = (hint ? text.slice(0, hint.index) : text).trim();
  return body ? `${body.slice(0, Math.max(0, MAX_REASON - suffix.length - 1)).trimEnd()} ${suffix}` : suffix;
}

/**
 * A report as it merges into `existing`: the same role as is (priority, title, screen merge as usual); another role
 * keeps the item's role and title and adds the reported role to its reason's hint (its own reason is about the
 * same route, so the item's stays).
 */
export function asReportOf(existing: FrontierItem, input: CleanInput): CleanInput {
  if (existing.role === input.role) return input;
  return { ...input, role: existing.role, title: existing.title, reason: withRoleHint(existing.reason, input.role) };
}

/** What a page's screens say about its frontier: which screens have a pick, and every screen's route. */
export interface CaptureIndex {
  /** Canonical ids of the screens with a pick on the page. */
  captured: Set<string>;
  /** Normalized route → canonical screen ids with that route. */
  routes: Map<string, string[]>;
  /** Old id → canonical id. */
  aliasOf: Map<string, string>;
}

export function captureIndex(screens: { id: string; route: string | null; aliases: string[] }[], captured: Iterable<string>): CaptureIndex {
  const aliasOf = new Map<string, string>();
  const routes = new Map<string, string[]>();
  for (const s of screens) {
    for (const a of s.aliases) aliasOf.set(a, s.id);
    if (!s.route) continue;
    const route = normalizeRoute(s.route);
    routes.set(route, [...(routes.get(route) ?? []), s.id]);
  }
  const canonical = new Set<string>();
  for (const id of captured) canonical.add(aliasOf.get(id) ?? id);
  return { captured: canonical, routes, aliasOf };
}

/** True when the item's screen, or a screen with its route, has a pick on the page. */
export function isCaptured(item: Pick<FrontierItem, "screenId" | "route">, index: CaptureIndex): boolean {
  if (item.screenId && index.captured.has(index.aliasOf.get(item.screenId) ?? item.screenId)) return true;
  return (index.routes.get(item.route) ?? []).some((id) => index.captured.has(id));
}

/** The item as read: open and queued items whose screen has been captured read as captured (dismissed stays). */
export function withDerivedState(item: FrontierItem, index: CaptureIndex): FrontierItem {
  return item.state !== "dismissed" && isCaptured(item, index) ? { ...item, state: "captured" } : item;
}

/** Highest priority first, then oldest. */
export function byPriority(a: FrontierItem, b: FrontierItem): number {
  return b.priority - a.priority || a.createdAt.localeCompare(b.createdAt) || a.id.localeCompare(b.id);
}

/**
 * The same-origin paths of a screen's links worth exploring: normalized, deduplicated, never destructive,
 * never the screen itself or a route the board already has a screen for.
 */
export function linkRoutes(links: string[], opts: { own: string | null; known: Set<string> }): string[] {
  const own = opts.own ? normalizeRoute(opts.own) : null;
  const out = new Set<string>();
  for (const link of links) {
    if (typeof link !== "string" || !link.trim() || DESTRUCTIVE_ROUTE.test(link)) continue;
    // Element maps keep paths only; anything else (mailto:, another origin) is not a route of the app.
    if (!link.startsWith("/") || link.startsWith("//")) continue;
    const route = normalizeRoute(link);
    if (route === own || opts.known.has(route)) continue;
    out.add(route);
  }
  return [...out];
}
