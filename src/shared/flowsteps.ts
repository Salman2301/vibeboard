// A flow's steps read against the board (docs/plans/screen-flows-and-store.md, "Screens and their flows" 2-4): the
// steps that lead to a screen, the board screen a goto lands on, and what a split of a journey flow writes. The
// server (arrows, get_screen, the split task) and the web (the version viewer, the lane menu) read them the same way.
// Pure (no node imports): the web imports it too.
import type { Flow, FlowStep, Screen } from "./types.ts";

/**
 * The flow's steps up to and including the first shot of the screen (`ids`: its id and aliases). For a journey flow
 * that is a prefix, the same cut Open makes; for a flow per screen, every step but what it does after its shot. In a
 * Playwright spec of several tests only the shot's own test counts (each starts on a fresh page): its steps, its
 * hooks first. When no shot names the screen (steps from older data, a screenshot named at run time) every step is
 * kept. `target` is the shot's index in the steps returned (-1: none), `after` how many steps its test takes after it.
 */
export function stepsTo(steps: readonly FlowStep[], ids: readonly string[]): { steps: FlowStep[]; target: number; after: number } {
  const at = steps.findIndex((s) => s.kind === "shot" && !!s.screenId && ids.includes(s.screenId));
  if (at < 0) return { steps: [...steps], target: -1, after: 0 };
  const test = steps[at]!.test;
  const own = (s: FlowStep) => s.test === test;
  const before = steps.slice(0, at + 1).filter(own);
  return { steps: before, target: before.length - 1, after: steps.slice(at + 1).filter(own).length };
}

/** A leading template for the base URL (`${baseURL}/x`, `{{BASE}}/x`, `$BASE_URL/x`): it stands for the origin. */
const BASE_TEMPLATE = /^(?:\$\{[^}]*\}|\{\{[^}]*\}\}|\$[A-Za-z_][A-Za-z0-9_]*)/;
const SCHEME = /^[a-z][a-z0-9+.-]*:\/\//i;
/** A relative path Playwright resolves against baseURL ("settings/profile"): no scheme, no host with a port. */
const RELATIVE = /^[\w.~%-]+(?:\/|$)/;

/**
 * The path a goto opens, without origin, query or hash and without a trailing slash; null when it is not a path
 * (an expression the parser could not read). A deep link of a custom scheme (`myapp://settings/profile`) is a path
 * from its host: `/settings/profile`, the way apps route them.
 */
export function urlPath(url: string): string | null {
  let s = url.trim().replace(BASE_TEMPLATE, "");
  if (!s) return null;
  if (SCHEME.test(s)) {
    try {
      const u = new URL(s);
      s = u.protocol === "http:" || u.protocol === "https:" || u.protocol === "file:" ? u.pathname : `/${u.host}${u.pathname}`;
    } catch {
      return null;
    }
  } else if (!s.startsWith("/")) {
    if (!RELATIVE.test(s)) return null;
    s = `/${s}`;
  }
  const path = s.split(/[?#]/, 1)[0] ?? "";
  const segments = path.split("/").filter(Boolean);
  return `/${segments.join("/")}`;
}

/** A route segment standing for one path segment: `:id`, `[id]`, `{id}`. */
const PARAM = /^(?::.+|\[[^.].*\]|\{.+\})$/;
/** A route segment standing for the rest of the path: `*`, `**`, `[...slug]`, `[[...slug]]`, `:path*`. */
const REST = /^(?:\*{1,2}|\[{1,2}\.\.\..+\]{1,2}|:.+[*+])$/;
/** A path segment the flow fills in at run time (`${id}`, `{{id}}`): it matches a route parameter only. */
const FILLED = /\$\{|\{\{/;

/**
 * How well a path matches a screen's route: -1 when it does not; otherwise higher for more literal segments in
 * common, so `/settings/profile` prefers a `/settings/profile` screen over a `/settings/:tab` one, and a route that
 * takes the whole path over a catch-all (`/` over `*`).
 */
export function routeScore(path: string, route: string): number {
  const p = path.split(/[?#]/, 1)[0]!.split("/").filter(Boolean);
  const r = route.split(/[?#]/, 1)[0]!.split("/").filter(Boolean);
  let score = 0;
  for (let i = 0; i < r.length; i++) {
    const seg = r[i]!;
    if (REST.test(seg)) return score;
    if (i >= p.length) return -1;
    if (PARAM.test(seg)) score += 2;
    else if (seg === p[i] && !FILLED.test(p[i]!)) score += 4;
    else return -1;
  }
  return p.length === r.length ? score + 1 : -1;
}

/** A screen a step may land on: a pass-through shot names its id (or an alias), a goto its route. */
export type ScreenRoute = Pick<Screen, "id" | "aliases" | "app" | "route"> & { removedAt?: string | null };

/**
 * The board screen a path lands on: the best route match among the screens of the app (removed ones and screens
 * without a route never match). A tie goes to a screen of `prefer` (the flow's own screens: a role's dashboard
 * when two roles share its route), then to the first in board order. Null when none matches.
 */
export function screenAtPath(path: string, screens: Iterable<Pick<ScreenRoute, "id" | "app" | "route" | "removedAt">>, opts: { app?: string; prefer?: ReadonlySet<string> } = {}): string | null {
  let best: { id: string; score: number; preferred: boolean } | null = null;
  for (const s of screens) {
    if (!s.route || s.removedAt || (opts.app && s.app !== opts.app)) continue;
    const route = urlPath(s.route) ?? s.route;
    const score = routeScore(path, route);
    if (score < 0) continue;
    const preferred = !!opts.prefer?.has(s.id);
    if (!best || score > best.score || (score === best.score && preferred && !best.preferred)) best = { id: s.id, score, preferred };
  }
  return best?.id ?? null;
}

/** What a split needs to know of a flow. */
export type SplitFlow = Pick<Flow, "id" | "screenIds" | "targetScreen" | "proposedBy" | "removedAt">;

/**
 * What Split into per-screen flows does with each screen `flow` takes, in order: nothing when another flow targets it
 * already (`targetedBy`), else it writes the screen its own flow. Only an applied flow counts as targeting a screen,
 * or one the splitting task (`taskId`) proposed itself: another task's proposal may never be applied.
 */
export function splitPlan<F extends SplitFlow>(flow: SplitFlow, flows: Iterable<F>, taskId: string | null = null): { screenId: string; targetedBy: F | null }[] {
  const others = [...flows].filter((f) => f.id !== flow.id && !f.removedAt && (!f.proposedBy || f.proposedBy === taskId));
  return [...new Set(flow.screenIds)].map((screenId) => ({ screenId, targetedBy: others.find((f) => f.targetScreen === screenId) ?? null }));
}

/** How many new flows a split of the plan writes: a flow is worth splitting when it is two or more. */
export const splitCount = (plan: readonly { targetedBy: unknown }[]): number => plan.filter((p) => !p.targetedBy).length;
