// The daemon's HTTP front: viewer resolution, CSRF guard, API routes, /mcp, the live event stream,
// guest link landing and the web app.
import type { IncomingMessage, ServerResponse } from "node:http";
import { gzip } from "node:zlib";
import { promisify } from "node:util";
import type { ReplayBus } from "../core/bus.ts";
import { HttpError, type Ctx } from "../core/context.ts";
import { compressedJsonOf, jsonOf } from "../core/memo.ts";
import type { Viewer } from "../shared/types.ts";
import { appendSetCookie, clearCookie, serializeCookie, isHttpsRequest } from "./cookies.ts";
import { HttpRouter, RequestContext, checkAccess } from "./router.ts";
import { serveEvents } from "./sse.ts";
import { MIN_COMPRESSED, sendText, serveStatic, wantsCompressed } from "./static.ts";
import { ANONYMOUS_VIEWER, GUEST_COOKIE, isLocalHostHeader, isLoopbackAddress, resolveViewer, type ViewerDeps } from "./viewer.ts";

const gzipAsync = promisify(gzip);

/** What the daemon needs from the MCP server (src/mcp/server.ts). */
export interface McpEndpoint {
  handle(req: IncomingMessage, res: ServerResponse, viewer: Viewer): Promise<void>;
}

export interface DaemonHttpDeps {
  ctx: Ctx;
  router: HttpRouter;
  bus: ReplayBus;
  viewer: ViewerDeps;
  mcp: McpEndpoint | null;
  webRoot: string;
  /** Where the web app lives in --dev mode (Vite). */
  viteUrl: string;
  isReady(): boolean;
  heartbeatMs?: number;
}

const GUEST_COOKIE_MAX_AGE_SEC = 400 * 24 * 3600;
const UNSAFE_METHODS = new Set(["POST", "PUT", "PATCH", "DELETE"]);

export class DaemonHttp {
  #deps: DaemonHttpDeps;
  #streams = new Set<() => void>();

  constructor(deps: DaemonHttpDeps) {
    this.#deps = deps;
    this.#registerRoutes();
  }

  /** The node:http request listener. */
  readonly handle = (req: IncomingMessage, res: ServerResponse): void => {
    const started = performance.now();
    res.on("finish", () => {
      const ms = Math.round(performance.now() - started);
      this.#deps.ctx.log.debug(`${req.method} ${redactPath(req.url ?? "/")} ${res.statusCode} ${ms}ms`);
    });
    this.#handle(req, res).catch((err) => {
      this.#deps.ctx.log.error(`unhandled error on ${req.method} ${redactPath(req.url ?? "/")}`, err);
      if (!res.headersSent) sendJson(res, 500, { error: "Internal error", code: "internal" });
      else res.destroy();
    });
  };

  /** End every open event stream (shutdown). */
  closeStreams(): void {
    for (const close of [...this.#streams]) close();
  }

  async #handle(req: IncomingMessage, res: ServerResponse): Promise<void> {
    const { ctx, router } = this.#deps;
    res.setHeader("x-content-type-options", "nosniff");
    if (isHttpsRequest(req)) res.setHeader("strict-transport-security", "max-age=31536000; includeSubDomains");
    let url: URL;
    try {
      url = new URL(req.url ?? "/", "http://vibeboard.invalid");
    } catch {
      return sendJson(res, 400, { error: "Bad request URL", code: "bad_url" });
    }
    const { pathname } = url;
    const isApi = pathname === "/api" || pathname.startsWith("/api/");
    const isMcp = pathname === "/mcp" || pathname.startsWith("/mcp/");

    if (!this.#deps.isReady()) {
      if (isApi || isMcp) return sendJson(res, 503, { error: "vibeboard is starting, try again in a moment.", code: "starting" });
      return sendText(res, 503, "vibeboard is starting, reload in a moment.");
    }

    let viewer: Viewer;
    try {
      viewer = resolveViewer(req, res, this.#deps.viewer);
    } catch (err) {
      ctx.log.error("viewer resolution failed", err);
      viewer = ANONYMOUS_VIEWER;
    }

    if (UNSAFE_METHODS.has(req.method ?? "") && isCrossSite(req, this.#trustedOrigins(), ctx.dev)) {
      return sendJson(res, 403, { error: "Cross-site request refused.", code: "cross_site" });
    }

    if (isMcp) return this.#handleMcp(req, res, viewer);

    const match = router.match(req.method ?? "GET", pathname);
    if (match.kind === "found") {
      const rc = new RequestContext(ctx, req, res, url, match.params, viewer);
      try {
        checkAccess(match.route.access, rc);
        const result = await match.route.handler(rc);
        if (result !== undefined && !res.headersSent) sendJson(res, 200, result);
      } catch (err) {
        this.#sendError(req, res, err, viewer);
      }
      return;
    }
    if (isApi) {
      if (match.kind === "method-not-allowed") {
        res.setHeader("allow", match.allowed.join(", "));
        return sendJson(res, 405, { error: `${req.method} is not allowed on ${pathname}.`, code: "method_not_allowed" });
      }
      return sendJson(res, 404, { error: `No API route ${req.method} ${pathname}.`, code: "not_found" });
    }
    if (req.method !== "GET" && req.method !== "HEAD") return sendText(res, 404, "Not found");
    if (ctx.dev) {
      res.writeHead(302, { location: new URL(pathname + url.search, this.#deps.viteUrl).href, "cache-control": "no-store" });
      res.end();
      return;
    }
    await serveStatic(req, res, this.#deps.webRoot, pathname);
  }

  async #handleMcp(req: IncomingMessage, res: ServerResponse, viewer: Viewer): Promise<void> {
    const { mcp } = this.#deps;
    if (!["GET", "POST", "DELETE"].includes(req.method ?? "")) {
      res.setHeader("allow", "GET, POST, DELETE");
      return sendJson(res, 405, { error: "Use POST, GET or DELETE on /mcp.", code: "method_not_allowed" });
    }
    // Local clients need no token; anything else needs the bearer token from daemon.json.
    if (viewer.role !== "owner") {
      res.setHeader("www-authenticate", 'Bearer realm="vibeboard"');
      return sendJson(res, 401, { error: "The vibeboard MCP endpoint needs the bearer token from ~/.vibeboard/daemon.json.", code: "unauthenticated" });
    }
    if (!mcp) return sendJson(res, 503, { error: "The MCP server is not available.", code: "mcp_unavailable" });
    try {
      await mcp.handle(req, res, viewer);
    } catch (err) {
      this.#sendError(req, res, err, viewer);
    }
  }

  #sendError(req: IncomingMessage, res: ServerResponse, err: unknown, viewer: Viewer): void {
    const status = errorStatus(err);
    if (status >= 500) this.#deps.ctx.log.error(`${req.method} ${redactPath(req.url ?? "/")} failed`, err);
    if (res.headersSent) {
      res.destroy();
      return;
    }
    const message = err instanceof Error ? err.message : String(err);
    // Unexpected errors can carry paths and internals: guests get a generic message.
    const hide = status >= 500 && !(err instanceof HttpError) && viewer.role !== "owner";
    const code = err instanceof HttpError ? err.code : status >= 500 ? "internal" : undefined;
    const details = err instanceof HttpError ? err.details : undefined;
    sendJson(res, status, { error: hide ? "Internal error" : message || "Error", ...(code ? { code } : {}), ...(details ? { details } : {}) });
  }

  #trustedOrigins(): string[] {
    const publicUrl = safeShareStatus(this.#deps.ctx)?.publicUrl;
    if (!publicUrl) return [];
    try {
      return [new URL(publicUrl).origin.toLowerCase()];
    } catch {
      return [];
    }
  }

  #registerRoutes(): void {
    const { router, ctx, bus } = this.#deps;
    router.get(
      "/api/events",
      (rc) => {
        serveEvents(rc, {
          bus,
          heartbeatMs: this.#deps.heartbeatMs,
          taskForViewer: (task, viewer) => ctx.services.tasks?.forViewer?.(task, viewer) ?? null,
          stillValid: () => {
            const now = resolveViewer(rc.req, null, this.#deps.viewer);
            return now.role === rc.viewer.role && now.guestId === rc.viewer.guestId;
          },
          track: (close) => {
            this.#streams.add(close);
            return () => this.#streams.delete(close);
          },
        });
        return undefined;
      },
      { access: "viewer" },
    );

    router.get(
      "/g/:token",
      (rc) => {
        const { req, res } = rc;
        res.setHeader("referrer-policy", "no-referrer");
        res.setHeader("cache-control", "no-store");
        const guest = ctx.services.share?.viewerForToken(rc.params.token) ?? null;
        if (!guest) {
          clearCookie(req, res, GUEST_COOKIE);
          sendText(res, 404, "This guest link is invalid, expired or revoked. Ask the owner for a new one.");
          return undefined;
        }
        appendSetCookie(res, serializeCookie(GUEST_COOKIE, rc.params.token, { maxAgeSec: GUEST_COOKIE_MAX_AGE_SEC, secure: isHttpsRequest(req) }));
        res.writeHead(302, { location: guestLanding(ctx, guest, rc.query.get("to")) });
        res.end();
        return undefined;
      },
      { access: "public" },
    );
  }
}

/** `to` when it is a board of a project the link covers (a shared screen), else the single project's board, or Home when the link covers several. */
function guestLanding(ctx: Ctx, guest: Viewer, to: string | null = null): string {
  const ids = guest.projectIds === "all" ? [] : guest.projectIds;
  const slugs: string[] = [];
  for (const id of ids) {
    try {
      slugs.push(ctx.services.projects.get(id).slug);
    } catch {}
  }
  return landingPath(to, slugs) ?? (slugs.length === 1 ? `/p/${encodeURIComponent(slugs[0])}/board` : "/");
}

/**
 * A guest link's `?to=` as a path on this daemon: a board (`/p/<slug>/board`, or a page's `/p/<slug>/<kind>/<page>`)
 * of one of `slugs`, with an optional query; null for anything else (another origin, a scheme, `//`, `\`, a project
 * the link does not cover, any other route).
 */
export function landingPath(to: string | null, slugs: readonly string[]): string | null {
  // Printable ASCII only (it goes into a Location header), no backslash.
  if (!to || to.length > 2000 || /[^\x21-\x7e]|\\/.test(to) || to.startsWith("//")) return null;
  const m = /^\/p\/([^/?#]+)\/(board|(?:explore|work)\/[a-z0-9._-]+)(\?[^#]*)?$/.exec(to);
  if (!m) return null;
  let slug: string;
  try {
    slug = decodeURIComponent(m[1]);
  } catch {
    return null;
  }
  return slugs.includes(slug) ? to : null;
}

function safeShareStatus(ctx: Ctx) {
  try {
    return ctx.services.share?.status() ?? null;
  } catch {
    return null;
  }
}

/**
 * A browser request from another site (CSRF, DNS rebinding). Non-browser clients send no Origin and
 * pass; browsers must come from this daemon's own host, the tunnel's public host, or (in --dev) a
 * local dev server.
 */
export function isCrossSite(req: IncomingMessage, trustedOrigins: string[], dev: boolean): boolean {
  if (req.headers["sec-fetch-site"] === "cross-site") return true;
  const origin = req.headers.origin;
  if (!origin) return false;
  if (origin === "null") return true;
  let originUrl: URL;
  try {
    originUrl = new URL(origin);
  } catch {
    return true;
  }
  const normalizedOrigin = originUrl.origin.toLowerCase();
  const originHost = originUrl.host.toLowerCase();
  // Match exact configured publicUrl origins before checking the proxy scheme (some tunnels omit X-Forwarded-Proto).
  const trustedOriginSet = new Set<string>();
  const trustedHostSet = new Set<string>();
  for (const entry of trustedOrigins) {
    try {
      const u = new URL(entry);
      trustedOriginSet.add(u.origin.toLowerCase());
      trustedHostSet.add(u.host.toLowerCase());
    } catch {
      trustedHostSet.add(entry.toLowerCase());
    }
  }
  if (trustedOriginSet.has(normalizedOrigin)) return false;
  const forwardedHost = String(req.headers["x-forwarded-host"] ?? "").split(",")[0]?.trim().toLowerCase();
  if (forwardedHost && trustedHostSet.has(forwardedHost) && forwardedHost === originHost) {
    const expectedScheme = isHttpsRequest(req) ? "https:" : "http:";
    if (originUrl.protocol === expectedScheme) return false;
  }
  const reqHost = req.headers.host ? String(req.headers.host).toLowerCase() : "";
  if (reqHost && originHost === reqHost) {
    const expectedScheme = isHttpsRequest(req) ? "https:" : "http:";
    if (originUrl.protocol === expectedScheme) return false;
  }
  return !(dev && isLocalHostHeader(originHost) && isLoopbackAddress(req.socket.remoteAddress));
}

export function errorStatus(err: unknown): number {
  if (err instanceof HttpError) return err.status;
  const status = (err as { status?: unknown } | null)?.status;
  return typeof status === "number" && status >= 400 && status < 600 ? status : 500;
}

export function sendJson(res: ServerResponse, status: number, body: unknown): void {
  const text = jsonOf(body);
  const headers = { "content-type": "application/json; charset=utf-8", "cache-control": "no-store" };
  if (text.length >= MIN_COMPRESSED && res.req && wantsCompressed(res.req, "gzip")) {
    const compress = (raw: string) => gzipAsync(raw, { level: 4 });
    const promise = compressedJsonOf(body, "gzip", compress) ?? compress(text);
    promise.then(
      (bytes) => {
        if (res.headersSent || res.destroyed) return;
        res.writeHead(status, { ...headers, "content-encoding": "gzip", vary: "accept-encoding", "content-length": bytes.length });
        res.end(bytes);
      },
      () => {
        if (res.headersSent || res.destroyed) return;
        res.writeHead(status, headers);
        res.end(text);
      },
    );
    return;
  }
  res.writeHead(status, { ...headers, "content-length": Buffer.byteLength(text) });
  res.end(text);
}

/** Guest tokens must not reach the log. */
export function redactPath(path: string): string {
  return path.replace(/^\/g\/([^/?#]{0,6})[^/?#]*/, "/g/$1…");
}
