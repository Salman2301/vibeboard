// A small history-API router. No dependencies.
//
//   const route = useRoute();                 // re-renders only when the *path* changes
//   const screen = useQueryParam("screen");   // re-renders only when that one param changes
//   navigate(paths.board(slug, { screen: screenId }));
//   setQuery({ screen: null, v: 3 });         // merge into the current query (replace by default)
//   <Link to={paths.tables()}>Tables</Link>
//
// The location lives in a tiny external store read through useSyncExternalStore, so a
// query change never re-renders components that only care about the path.
import { createElement, useSyncExternalStore, type AnchorHTMLAttributes, type MouseEvent, type ReactNode } from "react";
import type { PageKind } from "../../src/shared/types";

// ---------------------------------------------------------------- routes

export type SettingsSection = "overview" | "tables" | "prompts" | "runs" | "models" | "sharing" | "git" | "notifications" | "mcp";

export const SETTINGS_SECTIONS: readonly { id: SettingsSection; label: string; description: string }[] = [
  { id: "overview", label: "Overview", description: "T3 connection, MCP, tables and dev servers at a glance" },
  { id: "tables", label: "Tables", description: "Simulators and browser slots, pinning, idle timeouts, builds" },
  { id: "prompts", label: "Prompts", description: "Templates sent to T3, with model, variant and runtime mode" },
  { id: "runs", label: "Runs", description: "Retries, timeouts and visual diff thresholds" },
  { id: "models", label: "Models", description: "Default model, variant and runtime mode for new threads" },
  { id: "sharing", label: "Sharing", description: "Guest links, tunnel and owner passcode" },
  { id: "git", label: "Git", description: "Apply mode, push policy, cleanup and auto-recapture" },
  { id: "notifications", label: "Notifications", description: "Browser and macOS notifications" },
  { id: "mcp", label: "MCP", description: "Install the vibeboard MCP server for Claude Code, Codex and Claude Desktop" },
];

/** The sections of a project's setup page (/p/:slug/setup/:section), in page order. */
export type SetupSection = "start" | "initialize" | "environments" | "roles" | "sign-ins" | "local-env" | "database" | "budget";
export const SETUP_SECTIONS: readonly SetupSection[] = ["start", "initialize", "environments", "roles", "sign-ins", "local-env", "database", "budget"];

export type Route =
  | { name: "home" }
  | { name: "new" }
  /** page/pageKind null: the base explore page (/p/:slug, /p/:slug/board); else /p/:slug/explore/:page or /p/:slug/work/:page. */
  | { name: "board"; project: string; page: string | null; pageKind: PageKind | null }
  | { name: "setup"; project: string; section: SetupSection | null }
  /** A thread's own page: /p/:slug/tasks/:n, or its alias /p/:slug/threads/:n. */
  | { name: "task"; project: string; number: number }
  | { name: "projectRuns"; project: string }
  | { name: "mine"; project: string }
  /** The design canvas (docs/plans/design-canvas.md): /p/:slug/design. */
  | { name: "design"; project: string }
  | { name: "tables" }
  | { name: "runs" }
  | { name: "settings"; section: string | null }
  | { name: "inbox" }
  | { name: "notFound"; path: string };

/** The project slug of a route, if it is a per-project page. */
export function routeProject(route: Route): string | null {
  return "project" in route ? route.project : null;
}

const dec = (s: string): string => {
  try {
    return decodeURIComponent(s);
  } catch {
    return s;
  }
};

export function matchRoute(pathname: string): Route {
  const path = pathname.replace(/\/+$/, "") || "/";
  const parts = path.split("/").filter(Boolean).map(dec);
  if (parts.length === 0) return { name: "home" };
  const [a, b, c, d] = parts;
  if (a === "new" && parts.length === 1) return { name: "new" };
  // Stations; /tables is its old address.
  if ((a === "stations" || a === "tables") && parts.length === 1) return { name: "tables" };
  if (a === "runs" && parts.length === 1) return { name: "runs" };
  if (a === "inbox" && parts.length === 1) return { name: "inbox" };
  if (a === "settings" && parts.length <= 2) return { name: "settings", section: b ?? null };
  if (a === "p" && b) {
    if (parts.length === 2) return { name: "board", project: b, page: null, pageKind: null };
    if (c === "board" && parts.length === 3) return { name: "board", project: b, page: null, pageKind: null };
    if ((c === "explore" || c === "work") && d && parts.length === 4) return { name: "board", project: b, page: d, pageKind: c };
    if (c === "setup" && parts.length <= 4) return { name: "setup", project: b, section: d && (SETUP_SECTIONS as readonly string[]).includes(d) ? (d as SetupSection) : null };
    if (c === "runs" && parts.length === 3) return { name: "projectRuns", project: b };
    if (c === "mine" && parts.length === 3) return { name: "mine", project: b };
    if (c === "design" && parts.length === 3) return { name: "design", project: b };
    if ((c === "tasks" || c === "threads") && d && parts.length === 4 && /^\d+$/.test(d)) return { name: "task", project: b, number: Number(d) };
  }
  return { name: "notFound", path };
}

// ---------------------------------------------------------------- path builders

const enc = encodeURIComponent;

export type QueryValue = string | number | boolean | null | undefined;
export type QueryPatch = Record<string, QueryValue>;

/** Build "?a=1&b=2" from a record; null / undefined / "" / false are left out. */
export function toQueryString(params: QueryPatch = {}): string {
  const q = new URLSearchParams();
  for (const [k, v] of Object.entries(params)) {
    if (v === null || v === undefined || v === "" || v === false) continue;
    q.set(k, v === true ? "1" : String(v));
  }
  const s = q.toString();
  return s ? `?${s}` : "";
}

const BOARD_PANELS = ["comments", "tasks", "branch", "files", "git", "design"] as const;
export type BoardPanel = (typeof BOARD_PANELS)[number];

/**
 * Board query: what the board shows on top of the canvas.
 * - screen:  a screen id to fly to / select
 * - v:       a version number open in the version viewer (with `screen`)
 * - compare: the other side of a compare (a version number in the viewer, or a ref in time travel)
 * - ref:     time travel: show the board at this ref (branch, tag or sha)
 * - comment: a comment number whose thread is open
 * - task:    a task number whose review panel is open
 * - panel:   a side panel / phone sheet: "comments" | "tasks" | "branch"; the side panel's owner tabs "files" | "git"
 * - role:    explore pages: only the lanes of this sign-in role ("public" for signed out)
 * - devices: the capture devices the cards show, comma-separated ("desktop,mobile"); absent = each app's primary
 * - device:  the version viewer's device (a stored id: absent for the app's primary device)
 * - code:    owner: a repo-relative file open in the code viewer (with `line`)
 * - line:    the line the code viewer scrolls to and marks
 * - codefind: owner: the code viewer lists the definitions of this component name (no source in the map)
 * - review:  a thread number whose tries are open in the full-canvas review overlay
 * - codetask: owner: the code viewer reads `code` from this thread's worktree (a task id), not the page's checkout
 */
export interface BoardQuery {
  screen?: string | null;
  v?: number | null;
  compare?: string | number | null;
  ref?: string | null;
  comment?: number | null;
  task?: number | null;
  panel?: BoardPanel | null;
  role?: string | null;
  devices?: string | null;
  device?: string | null;
  code?: string | null;
  line?: number | null;
  codefind?: string | null;
  review?: number | null;
  codetask?: string | null;
}

export const paths = {
  home: (): string => "/",
  newProject: (): string => "/new",
  /** The base explore page. */
  board: (project: string, query: BoardQuery = {}): string => `/p/${enc(project)}/board${toQueryString(query as QueryPatch)}`,
  /** A page's board; the base page is paths.board. */
  page: (project: string, page: { kind: PageKind; slug: string; base?: boolean }, query: BoardQuery = {}): string =>
    page.base ? paths.board(project, query) : `/p/${enc(project)}/${page.kind}/${enc(page.slug)}${toQueryString(query as QueryPatch)}`,
  setup: (project: string, section?: SetupSection | null): string => `/p/${enc(project)}/setup${section ? `/${section}` : ""}`,
  task: (project: string, number: number): string => `/p/${enc(project)}/tasks/${number}`,
  /** The same page as paths.task, under the "thread" name the UI uses. */
  thread: (project: string, number: number): string => `/p/${enc(project)}/threads/${number}`,
  projectRuns: (project: string): string => `/p/${enc(project)}/runs`,
  mine: (project: string): string => `/p/${enc(project)}/mine`,
  /** The design canvas. */
  design: (project: string): string => `/p/${enc(project)}/design`,
  /** The Stations page (the route is still named "tables"; /tables answers too). */
  tables: (): string => "/stations",
  runs: (): string => "/runs",
  settings: (section?: SettingsSection | string | null): string => (section ? `/settings/${enc(section)}` : "/settings"),
  inbox: (): string => "/inbox",
};

/** The board of the page a route shows (the base page for every other project route), with `query`. */
export function routeBoardPath(route: Route, query: BoardQuery = {}): string | null {
  if (route.name === "board" && route.page && route.pageKind) return paths.page(route.project, { kind: route.pageKind, slug: route.page }, query);
  return "project" in route ? paths.board(route.project, query) : null;
}

/** Whether a route shows this page's board (`/p/:slug` and `/p/:slug/board` are the base page). */
export function routeShowsPage(route: Route, page: { kind: PageKind; slug: string; base: boolean }): boolean {
  if (route.name !== "board") return false;
  if (route.page === null) return page.base;
  return route.pageKind === page.kind && route.page === page.slug;
}

// ---------------------------------------------------------------- location store

interface Loc {
  pathname: string;
  search: string;
  hash: string;
}

// Every entry this app pushes carries its depth in history.state, so back() knows whether there is an
// in-app page to return to. history.length cannot tell: it counts other sites and forward entries too.
interface HistoryState {
  vbIdx: number;
  state?: unknown;
}

function readIdx(): number {
  const s = window.history.state as Partial<HistoryState> | null;
  return typeof s?.vbIdx === "number" ? s.vbIdx : 0;
}

let historyIdx = readIdx();
// A fresh tab (or a link from another site): mark this entry as the app's first.
if (typeof (window.history.state as Partial<HistoryState> | null)?.vbIdx !== "number") {
  window.history.replaceState({ vbIdx: 0, state: window.history.state ?? undefined } satisfies HistoryState, "");
}

const readLoc = (): Loc => ({ pathname: window.location.pathname, search: window.location.search, hash: window.location.hash });

let current: Loc = readLoc();
let currentParams = new URLSearchParams(current.search);
const listeners = new Set<() => void>();

function commit(): void {
  const next = readLoc();
  if (next.pathname === current.pathname && next.search === current.search && next.hash === current.hash) return;
  current = next;
  currentParams = new URLSearchParams(next.search);
  for (const l of [...listeners]) l();
}

window.addEventListener("popstate", () => {
  historyIdx = readIdx();
  commit();
});

function subscribe(listener: () => void): () => void {
  listeners.add(listener);
  return () => listeners.delete(listener);
}

export interface NavigateOptions {
  /** Replace the current history entry instead of pushing one. */
  replace?: boolean;
  state?: unknown;
}

/** Go to an app path ("/p/x/board?screen=y"). External URLs do a full navigation. */
export function navigate(to: string, opts: NavigateOptions = {}): void {
  const url = new URL(to, window.location.href);
  if (url.origin !== window.location.origin) {
    window.location.assign(url.href);
    return;
  }
  const next = url.pathname + url.search + url.hash;
  const now = current.pathname + current.search + current.hash;
  if (next === now) return;
  if (opts.replace) window.history.replaceState({ vbIdx: historyIdx, state: opts.state } satisfies HistoryState, "", next);
  else {
    historyIdx += 1;
    window.history.pushState({ vbIdx: historyIdx, state: opts.state } satisfies HistoryState, "", next);
  }
  commit();
}

/** The state passed to navigate() for the current entry. */
export function historyState(): unknown {
  return (window.history.state as Partial<HistoryState> | null)?.state;
}

/** Whether Back stays in the app (this tab pushed an entry before the current one). */
export function canGoBack(): boolean {
  return historyIdx > 0;
}

/** Go back one entry when it is an app page; otherwise (a fresh tab, a link from elsewhere) go to `fallback`. */
export function back(fallback = "/"): void {
  if (historyIdx > 0) window.history.back();
  else navigate(fallback, { replace: true });
}

/**
 * Merge `patch` into the current query. null / undefined / false / "" remove a key.
 * Replaces the history entry by default; pass { replace: false } for "openers" whose
 * Back should close them (opening the version viewer, a task panel...).
 */
export function setQuery(patch: QueryPatch, opts: NavigateOptions = { replace: true }): void {
  const q = new URLSearchParams(current.search);
  for (const [k, v] of Object.entries(patch)) {
    if (v === null || v === undefined || v === "" || v === false) q.delete(k);
    else q.set(k, v === true ? "1" : String(v));
  }
  const s = q.toString();
  navigate(current.pathname + (s ? `?${s}` : "") + current.hash, { replace: opts.replace ?? true, state: opts.state });
}

// ---------------------------------------------------------------- hooks

let routeCachePath = "";
let routeCache: Route = matchRoute(current.pathname);
routeCachePath = current.pathname;

function getRoute(): Route {
  if (current.pathname !== routeCachePath) {
    routeCachePath = current.pathname;
    routeCache = matchRoute(current.pathname);
  }
  return routeCache;
}

/** The matched route. Stable identity while the pathname is unchanged. */
export function useRoute(): Route {
  return useSyncExternalStore(subscribe, getRoute);
}

/** The pathname (re-renders on path changes only). */
export function usePathname(): string {
  return useSyncExternalStore(subscribe, () => current.pathname);
}

/** One query param; re-renders only when its value changes. */
export function useQueryParam(key: string): string | null {
  return useSyncExternalStore(subscribe, () => currentParams.get(key));
}

/** What `pick` makes of one query param; re-renders only when that changes. `pick` returns a primitive. */
export function useQueryPick<T extends string | number | boolean | null>(key: string, pick: (value: string | null) => T): T {
  return useSyncExternalStore(subscribe, () => pick(currentParams.get(key)));
}

const toInt = (s: string | null): number | null => (s !== null && /^-?\d+$/.test(s) ? Number(s) : null);

/** The board query, typed. Re-renders when any of its params change. */
export function useBoardQuery(): Required<BoardQuery> {
  const screen = useQueryParam("screen");
  const v = useQueryParam("v");
  const compare = useQueryParam("compare");
  const ref = useQueryParam("ref");
  const comment = useQueryParam("comment");
  const task = useQueryParam("task");
  const panel = useQueryParam("panel");
  const role = useQueryParam("role");
  const devices = useQueryParam("devices");
  const device = useQueryParam("device");
  const code = useQueryParam("code");
  const line = useQueryParam("line");
  const codefind = useQueryParam("codefind");
  const review = useQueryParam("review");
  const codetask = useQueryParam("codetask");
  return {
    screen,
    v: toInt(v),
    compare,
    ref,
    comment: toInt(comment),
    task: toInt(task),
    panel: BOARD_PANELS.find((p) => p === panel) ?? null,
    role,
    devices,
    device,
    code,
    line: toInt(line),
    codefind,
    review: toInt(review),
    codetask,
  };
}

// ---------------------------------------------------------------- <Link>

export interface LinkProps extends Omit<AnchorHTMLAttributes<HTMLAnchorElement>, "href"> {
  to: string;
  replace?: boolean;
  /** Set aria-current="page" when the current path matches: "exact" or "prefix". */
  match?: "exact" | "prefix";
  children?: ReactNode;
}

function isModifiedClick(e: MouseEvent): boolean {
  return e.metaKey || e.altKey || e.ctrlKey || e.shiftKey || e.button !== 0;
}

/** An <a> that navigates in-app (ctrl/cmd-click and middle-click still open a new tab). */
export function Link({ to, replace, match, onClick, target, children, ...rest }: LinkProps) {
  const pathname = usePathname();
  const toPath = to.split(/[?#]/)[0] || "/";
  const active = match === "exact" ? pathname === toPath : match === "prefix" ? pathname === toPath || pathname.startsWith(toPath.endsWith("/") ? toPath : `${toPath}/`) : false;
  return createElement(
    "a",
    {
      ...rest,
      href: to,
      target,
      "aria-current": active ? "page" : undefined,
      onClick: (e: MouseEvent<HTMLAnchorElement>) => {
        onClick?.(e);
        if (e.defaultPrevented || isModifiedClick(e) || (target && target !== "_self")) return;
        const url = new URL(to, window.location.href);
        if (url.origin !== window.location.origin) return;
        e.preventDefault();
        navigate(to, { replace });
      },
    },
    children,
  );
}
