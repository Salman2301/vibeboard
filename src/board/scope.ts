// Which screens a change touches, from what the board knows of each screen: the source files of the
// elements on its element map, its route, and the flows that take it. Pure helpers for scopeFor.
import { isAbsolute, relative, sep } from "node:path";

/** A route file's route: path segments, ":" for a dynamic segment, "*" for a catch-all. */
export interface FileRoute {
  segments: string[];
  /** A layout (or template, loading, error…): every route under it. */
  prefix: boolean;
}

const ROUTE_ROOT = /(?:^|\/)(app|pages)\/(.+)$/;
const CODE_EXT = /\.(?:[cm]?[jt]sx?|mdx?)$/;
/** Next app router files that apply to their segment and everything under it. */
const NEXT_SEGMENT_FILES = new Set(["layout", "template", "loading", "error", "not-found", "default"]);

/**
 * The route a file defines in a Next (app or pages dir) or Expo Router project, or null when it is not a
 * route file or defines the whole app (root layouts, _app, _document): app-wide is never a route match.
 * "src/app/(shop)/orders/[id]/page.tsx" → /orders/:  · "app/settings/_layout.tsx" → /settings/…
 */
export function routeOfFile(file: string): FileRoute | null {
  const m = ROUTE_ROOT.exec(file.replace(/\\/g, "/"));
  if (!m) {
    const t = TANSTACK_ROOT.exec(file.replace(/\\/g, "/"));
    return t ? tanstackRoute(t[1]) : null;
  }
  if (!CODE_EXT.test(m[2])) return null;
  const dir = m[1];
  const parts = m[2].split("/");
  const name = (parts.pop() as string).replace(CODE_EXT, "");
  let prefix = false;
  if (dir === "pages") {
    if (parts[0] === "api" || name.startsWith("_")) return null;
    if (name !== "index") parts.push(name);
  } else if (name === "page") {
    // Next app router: the folder is the route.
  } else if (NEXT_SEGMENT_FILES.has(name) || name === "_layout") {
    prefix = true;
  } else if (name === "route" || name.startsWith("+") || name.startsWith("_")) {
    // API handlers, Expo's +html / +not-found, private files.
    return null;
  } else if (name !== "index") {
    // Expo Router: the file is the route.
    parts.push(name);
  }
  const segments: string[] = [];
  for (const part of parts) {
    // Private folders hold no routes; route groups and parallel-route slots are not in the URL.
    if (part.startsWith("_")) return null;
    if (/^\(.*\)$/.test(part) || part.startsWith("@")) continue;
    if (/^\[\[?\.\.\..+\]\]?$/.test(part)) segments.push("*");
    else if (/^\[.+\]$/.test(part)) segments.push(":");
    else segments.push(part);
  }
  if (prefix && segments.length === 0) return null;
  return { segments, prefix };
}

const TANSTACK_ROOT = /(?:^|\/)routes\/(.+)$/;

/**
 * TanStack Router file routes (src/routes): dots and folders both nest, "$id" is a param, "$" a splat,
 * "_name" a pathless layout, "index"/"route" the folder itself, "-x" and "__root" are not routes.
 * "src/routes/posts.$postId.tsx" → /posts/:  · "src/routes/settings.billing.tsx" → /settings/billing
 */
function tanstackRoute(rest: string): FileRoute | null {
  if (!CODE_EXT.test(rest)) return null;
  const tokens = rest.replace(CODE_EXT, "").split("/").flatMap((p) => p.split("."));
  if (tokens[0] === "__root" || tokens.some((t) => t.startsWith("-"))) return null;
  if (tokens[tokens.length - 1] === "lazy") tokens.pop();
  const segments: string[] = [];
  for (const token of tokens) {
    if (token === "index" || token === "route" || token.startsWith("_") || /^\(.*\)$/.test(token)) continue;
    const t = token.replace(/_$/, "");
    if (t === "$") segments.push("*");
    else if (t.startsWith("$")) segments.push(":");
    else segments.push(t);
  }
  return { segments, prefix: false };
}

/** Whether a normalized screen route ("/orders/:id") is the file's route (or under it, for a layout). */
export function routeMatches(route: FileRoute, screenRoute: string): boolean {
  const screen = screenRoute.split("/").filter(Boolean);
  for (let i = 0; i < route.segments.length; i++) {
    const seg = route.segments[i];
    if (seg === "*") return true;
    if (i >= screen.length) return false;
    if (seg !== ":" && seg !== screen[i]) return false;
  }
  return route.prefix || screen.length === route.segments.length;
}

/**
 * An element map's `source` ("webpack-internal:///./src/app/page.tsx:12:5", "/abs/repo/src/x.tsx:3")
 * as a repo-relative path, without line and column; null when there is nothing left.
 */
export function sourceFile(source: string, root: string): string | null {
  let s = source.trim();
  s = s.replace(/^(?:webpack-internal:\/\/\/|webpack:\/\/[^/]*\/|file:\/\/)/, "");
  s = s.replace(/^\([^)]*\)\//, "");
  s = s.replace(/[?#].*$/, "").replace(/(?::\d+){1,2}$/, "");
  if (isAbsolute(s)) {
    const rel = relative(root, s);
    if (!rel.startsWith("..") && !isAbsolute(rel)) s = rel.split(sep).join("/");
  }
  s = s.replace(/^\.\//, "");
  return s || null;
}

/** The same file, allowing for a monorepo prefix on one side ("apps/web/src/x.tsx" and "src/x.tsx"). */
export function sameFile(a: string, b: string): boolean {
  if (a === b) return true;
  const [short, long] = a.length < b.length ? [a, b] : [b, a];
  return short.includes("/") && long.endsWith(`/${short}`);
}
