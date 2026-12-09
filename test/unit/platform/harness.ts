// Shared scaffolding for the platform tests: a DaemonHttp on an ephemeral port, raw HTTP requests
// (so tests can set Host and forwarded headers), and stub projects.
import { request as httpRequest, createServer, type IncomingHttpHeaders } from "node:http";
import type { AddressInfo } from "node:net";
import { createEventBus, type ReplayBus } from "../../../src/core/bus.ts";
import { HttpError, type ProjectsService } from "../../../src/core/context.ts";
import { HttpRouter } from "../../../src/daemon/router.ts";
import { DaemonHttp, type McpEndpoint } from "../../../src/daemon/server.ts";
import { OwnerSessions } from "../../../src/platform/owner.ts";
import type { Project } from "../../../src/shared/types.ts";
import type { TestCtx } from "../../helpers/ctx.ts";

export const MCP_TOKEN = "test-mcp-token-0123456789abcdefghijklmnop";

export function project(id: string, slug: string): Project {
  const at = new Date().toISOString();
  return { id, slug, name: slug, root: `/tmp/${slug}`, t3ProjectId: null, icon: null, color: "#888", baseBranch: "main", configError: null, createdAt: at, updatedAt: at, archivedAt: null };
}

export function stubProjects(projects: Project[]): ProjectsService {
  const get = (ref: string) => {
    const found = projects.find((p) => p.id === ref || p.slug === ref);
    if (!found) throw new HttpError(404, "Project not found.", "not_found");
    return found;
  };
  return { get, list: () => projects } as unknown as ProjectsService;
}

export interface TestServer {
  port: number;
  router: HttpRouter;
  bus: ReplayBus;
  sessions: OwnerSessions;
  http: DaemonHttp;
  close(): Promise<void>;
}

export async function startTestServer(
  ctx: TestCtx,
  opts: { mcp?: McpEndpoint | null; dev?: boolean; webRoot?: string; heartbeatMs?: number; ready?: () => boolean } = {},
): Promise<TestServer> {
  const bus = createEventBus({ startSeq: 0 });
  ctx.bus = bus;
  ctx.dev = opts.dev ?? false;
  const router = new HttpRouter();
  const sessions = new OwnerSessions(ctx.db);
  const http = new DaemonHttp({
    ctx,
    router,
    bus,
    viewer: { sessions, mcpToken: MCP_TOKEN, guestViewer: (t) => ctx.services.share?.viewerForToken(t) ?? null },
    mcp: opts.mcp ?? null,
    webRoot: opts.webRoot ?? "/nonexistent-web-root",
    viteUrl: "http://localhost:5173",
    isReady: opts.ready ?? (() => true),
    heartbeatMs: opts.heartbeatMs,
  });
  const server = createServer(http.handle);
  await new Promise<void>((resolve) => server.listen(0, "127.0.0.1", resolve));
  const port = (server.address() as AddressInfo).port;
  ctx.port = port;
  ctx.origin = `http://127.0.0.1:${port}`;
  return {
    port,
    router,
    bus,
    sessions,
    http,
    close: () =>
      new Promise((resolve) => {
        http.closeStreams();
        server.closeAllConnections();
        server.close(() => resolve());
      }),
  };
}

export interface Reply {
  status: number;
  headers: IncomingHttpHeaders;
  text: string;
  json: any;
}

export function send(port: number, method: string, path: string, opts: { headers?: Record<string, string>; body?: unknown } = {}): Promise<Reply> {
  const payload = opts.body === undefined ? undefined : Buffer.isBuffer(opts.body) ? opts.body : Buffer.from(typeof opts.body === "string" ? opts.body : JSON.stringify(opts.body));
  const headers: Record<string, string> = { host: `127.0.0.1:${port}`, ...opts.headers };
  if (payload) headers["content-length"] = String(payload.length);
  return new Promise((resolve, reject) => {
    const req = httpRequest({ host: "127.0.0.1", port, method, path, headers }, (res) => {
      const chunks: Buffer[] = [];
      res.on("data", (c: Buffer) => chunks.push(c));
      res.on("end", () => {
        const text = Buffer.concat(chunks).toString("utf8");
        let json: unknown = null;
        try {
          json = text ? JSON.parse(text) : null;
        } catch {}
        resolve({ status: res.statusCode ?? 0, headers: res.headers, text, json });
      });
    });
    req.on("error", reject);
    if (payload) req.write(payload);
    req.end();
  });
}

/** Headers a tunnel adds in front of the daemon. */
export const TUNNEL = { host: "demo.trycloudflare.com", "x-forwarded-for": "203.0.113.9", "x-forwarded-proto": "https" };

/** Reads an SSE stream until `count` data events arrived; returns them with their ids. */
export function readEvents(port: number, path: string, count: number, headers: Record<string, string> = {}): Promise<{ id: string | null; data: any }[]> {
  return new Promise((resolve, reject) => {
    const events: { id: string | null; data: any }[] = [];
    const req = httpRequest({ host: "127.0.0.1", port, method: "GET", path, headers: { host: `127.0.0.1:${port}`, accept: "text/event-stream", ...headers } }, (res) => {
      if (res.statusCode !== 200) {
        res.resume();
        return reject(new Error(`status ${res.statusCode}`));
      }
      let buffer = "";
      res.setEncoding("utf8");
      res.on("data", (chunk: string) => {
        buffer += chunk;
        let end: number;
        while ((end = buffer.indexOf("\n\n")) >= 0) {
          const block = buffer.slice(0, end);
          buffer = buffer.slice(end + 2);
          const data = block.split("\n").filter((l) => l.startsWith("data: ")).map((l) => l.slice(6)).join("\n");
          if (!data) continue;
          const id = block.split("\n").find((l) => l.startsWith("id: "))?.slice(4) ?? null;
          events.push({ id, data: JSON.parse(data) });
          if (events.length >= count) {
            req.destroy();
            resolve(events);
            return;
          }
        }
      });
      res.on("end", () => resolve(events));
    });
    req.on("error", (err) => (events.length >= count ? undefined : reject(err)));
    req.end();
  });
}
