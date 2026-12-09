// Route table, request context and access control for the daemon's HTTP API.
import type { IncomingMessage, ServerResponse } from "node:http";
import { HttpError, type Access, type Ctx, type Handler, type RequestCtx, type RouteOptions, type Router } from "../core/context.ts";
import type { Project, Viewer } from "../shared/types.ts";
import { isAnonymous } from "./viewer.ts";

export const MAX_BODY_BYTES = 50 * 1024 * 1024;

export type Method = "GET" | "POST" | "PUT" | "PATCH" | "DELETE";

interface Route {
  method: Method;
  path: string;
  segments: string[];
  /** Static segments before params, position by position: more specific routes win. */
  rank: number[];
  handler: Handler;
  access: Access;
}

export type RouteMatch =
  | { kind: "found"; route: { path: string; access: Access; handler: Handler }; params: Record<string, string> }
  | { kind: "method-not-allowed"; allowed: Method[] }
  | { kind: "not-found" };

export class HttpRouter implements Router {
  #routes: Route[] = [];

  get(path: string, handler: Handler, opts?: RouteOptions): void {
    this.add("GET", path, handler, opts);
  }
  post(path: string, handler: Handler, opts?: RouteOptions): void {
    this.add("POST", path, handler, opts);
  }
  put(path: string, handler: Handler, opts?: RouteOptions): void {
    this.add("PUT", path, handler, opts);
  }
  patch(path: string, handler: Handler, opts?: RouteOptions): void {
    this.add("PATCH", path, handler, opts);
  }
  delete(path: string, handler: Handler, opts?: RouteOptions): void {
    this.add("DELETE", path, handler, opts);
  }

  add(method: Method, path: string, handler: Handler, opts: RouteOptions = {}): void {
    if (!path.startsWith("/")) throw new Error(`Route path must start with "/": ${path}`);
    const segments = splitPath(path);
    const names = segments.filter((s) => s.startsWith(":")).map((s) => s.slice(1));
    if (new Set(names).size !== names.length) throw new Error(`Duplicate parameter in route ${path}`);
    const clash = this.#routes.find((r) => r.method === method && r.segments.length === segments.length && r.segments.every((s, i) => sameShape(s, segments[i])));
    if (clash) throw new Error(`Route ${method} ${path} is already registered (as ${clash.path})`);
    this.#routes.push({ method, path, segments, rank: segments.map((s) => (s.startsWith(":") ? 0 : 1)), handler, access: opts.access ?? "owner" });
  }

  /** `pathname` as it arrived (still percent-encoded): "%2F" inside a segment stays in that param. */
  match(method: string, pathname: string): RouteMatch {
    const wanted = method === "HEAD" ? "GET" : method;
    const parts = splitPath(pathname);
    let best: { route: Route; params: Record<string, string> } | null = null;
    const allowed = new Set<Method>();
    for (const route of this.#routes) {
      const params = matchSegments(route.segments, parts);
      if (!params) continue;
      allowed.add(route.method);
      if (route.method !== wanted) continue;
      if (!best || compareRank(route.rank, best.route.rank) > 0) best = { route, params };
    }
    if (best) return { kind: "found", route: best.route, params: best.params };
    if (allowed.size) return { kind: "method-not-allowed", allowed: [...allowed] };
    return { kind: "not-found" };
  }

  routes(): { method: Method; path: string; access: Access }[] {
    return this.#routes.map(({ method, path, access }) => ({ method, path, access }));
  }
}

function splitPath(path: string): string[] {
  return path.split("/").filter((s, i, all) => s !== "" || (i > 0 && i < all.length - 1));
}

function sameShape(a: string, b: string): boolean {
  return a.startsWith(":") && b.startsWith(":") ? true : a === b;
}

function matchSegments(pattern: string[], parts: string[]): Record<string, string> | null {
  if (pattern.length !== parts.length) return null;
  const params: Record<string, string> = {};
  for (let i = 0; i < pattern.length; i++) {
    const seg = pattern[i];
    if (seg.startsWith(":")) {
      if (!parts[i]) return null;
      try {
        params[seg.slice(1)] = decodeURIComponent(parts[i]);
      } catch {
        return null;
      }
    } else if (seg !== parts[i]) return null;
  }
  return params;
}

function compareRank(a: number[], b: number[]): number {
  for (let i = 0; i < Math.min(a.length, b.length); i++) if (a[i] !== b[i]) return a[i] - b[i];
  return 0;
}

// ------------------------------------------------------------------ request context

export class RequestContext implements RequestCtx {
  readonly req: IncomingMessage;
  readonly res: ServerResponse;
  readonly url: URL;
  readonly params: Record<string, string>;
  readonly query: URLSearchParams;
  readonly viewer: Viewer;
  #ctx: Ctx;
  #raw: Promise<Buffer> | null = null;
  #json: Promise<unknown> | null = null;
  #project: Project | null = null;

  constructor(ctx: Ctx, req: IncomingMessage, res: ServerResponse, url: URL, params: Record<string, string>, viewer: Viewer) {
    this.#ctx = ctx;
    this.req = req;
    this.res = res;
    this.url = url;
    this.params = params;
    this.query = url.searchParams;
    this.viewer = viewer;
  }

  raw(): Promise<Buffer> {
    this.#raw ??= readBody(this.req, MAX_BODY_BYTES);
    return this.#raw;
  }

  body<T = unknown>(): Promise<T> {
    this.#json ??= this.raw().then((buf) => {
      const text = buf.toString("utf8").trim();
      if (!text) return {};
      try {
        return JSON.parse(text) as unknown;
      } catch {
        throw new HttpError(400, "The request body is not valid JSON.", "bad_json");
      }
    });
    return this.#json as Promise<T>;
  }

  project(): Project {
    if (this.#project) return this.#project;
    const ref = this.params.project;
    if (!ref) throw new HttpError(400, "This route has no project.", "no_project");
    const projects = this.#ctx.services.projects;
    if (!projects) throw new HttpError(503, "Projects are not available yet.", "starting");
    const project = projects.get(ref);
    if (!viewerMaySee(this.viewer, project.id)) throw new HttpError(404, "Project not found.", "not_found");
    this.#project = project;
    return project;
  }
}

export function viewerMaySee(viewer: Viewer, projectId: string): boolean {
  return viewer.projectIds === "all" || viewer.projectIds.includes(projectId);
}

/** Throws when the viewer may not use a route with this access level. */
export function checkAccess(access: Access, rc: RequestCtx): void {
  const { viewer } = rc;
  if (access === "public" || viewer.role === "owner") return;
  if (isAnonymous(viewer)) throw new HttpError(401, "Open your guest link again, or unlock owner mode.", "unauthenticated");
  if (access === "owner") throw new HttpError(403, "Only the owner can do this.", "owner_only");
  // Routes without :project filter what they return per viewer themselves.
  if (rc.params.project !== undefined) rc.project();
  if (access === "commenter" && !viewer.canComment) throw new HttpError(403, "This link can view but not comment.", "view_only");
}

export function readBody(req: IncomingMessage, limit: number): Promise<Buffer> {
  return new Promise((resolve, reject) => {
    const declared = Number(req.headers["content-length"]);
    if (Number.isFinite(declared) && declared > limit) {
      req.resume();
      reject(tooLarge(limit));
      return;
    }
    const chunks: Buffer[] = [];
    let size = 0;
    let failed = false;
    req.on("data", (chunk: Buffer) => {
      if (failed) return;
      size += chunk.length;
      if (size > limit) {
        failed = true;
        chunks.length = 0;
        reject(tooLarge(limit));
        return;
      }
      chunks.push(chunk);
    });
    req.on("end", () => {
      if (!failed) resolve(Buffer.concat(chunks, size));
    });
    req.on("error", (err) => {
      if (!failed) reject(new HttpError(400, `Could not read the request body: ${err.message}`, "bad_body"));
    });
  });
}

function tooLarge(limit: number): HttpError {
  return new HttpError(413, `The request body is larger than ${Math.round(limit / 1024 / 1024)} MB.`, "too_large");
}
