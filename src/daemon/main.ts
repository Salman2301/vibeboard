// The vibeboard daemon: one per machine. Builds the context, mounts MCP, loads every module in order,
// listens on 127.0.0.1 and advertises itself in <home>/daemon.json.
import { mkdirSync, rmSync } from "node:fs";
import { createServer, type IncomingMessage, type Server, type ServerResponse } from "node:http";
import type { AddressInfo } from "node:net";
import { module as boardModule } from "../board/index.ts";
import { module as commentsModule } from "../comments/index.ts";
import { module as designModule } from "../design/index.ts";
import { createEventBus } from "../core/bus.ts";
import type { Ctx, McpRegistry, Module, Services } from "../core/context.ts";
import { openDb } from "../core/db.ts";
import { createLogger } from "../core/log.ts";
import type { Viewer } from "../shared/types.ts";
import { registerMcpRoutes } from "../mcp/routes.ts";
import { createMcpServer } from "../mcp/server.ts";
import { ensureMcpToken, writeSecretJson } from "../platform/credentials.ts";
import { module as platformModule } from "../platform/index.ts";
import { OwnerSessions } from "../platform/owner.ts";
import { VIBEBOARD_VERSION } from "../platform/version.ts";
import { module as pagesModule } from "../pages/index.ts";
import { module as runnerModule } from "../runner/index.ts";
import { module as setupModule } from "../setup/index.ts";
import { module as localEnvModule } from "../localenv/index.ts";
import { module as shareModule } from "../share/index.ts";
import { module as t3Module } from "../t3/index.ts";
import { module as tasksModule } from "../tasks/index.ts";
import { daemonFilePath, findDaemon, readDaemonFile, resolveHome, resolvePort, type DaemonFile } from "./discover.ts";
import { HttpRouter } from "./router.ts";
import { DaemonHttp } from "./server.ts";
import { DEFAULT_WEB_ROOT } from "./static.ts";

/** The contract of src/mcp/server.ts. */
export interface McpServer {
  registry: McpRegistry;
  handle(req: IncomingMessage, res: ServerResponse, viewer: Viewer): Promise<void>;
  /** Ends every MCP session and its timers (shutdown). */
  close?(): void;
}
export type McpServerFactory = (ctx: Ctx) => McpServer | Promise<McpServer>;

/**
 * Every module, in init order: settings and sharing first, then projects/git/board, then the
 * modules that use them. tasks comes after t3 (it subscribes to T3's thread, run-end and status
 * events in start()); pages and setup come after tasks (they launch and follow tasks). The MCP endpoint (/mcp) and its HTTP routes (/api/mcp/*) are mounted by
 * startDaemon itself, before any module, so every module can register tools in init.
 */
export const MODULES: readonly Module[] = [platformModule, shareModule, boardModule, commentsModule, runnerModule, t3Module, tasksModule, pagesModule, setupModule, localEnvModule, designModule];

const MODULE_STOP_TIMEOUT_MS = 10_000;
const DEFAULT_VITE_URL = "http://localhost:5173";

export interface DaemonOptions {
  home?: string;
  port?: number;
  dev?: boolean;
  host?: string;
  /** Replace the module list (tests). */
  modules?: Module[];
  /** Replace src/mcp/server.ts (tests). */
  createMcpServer?: McpServerFactory;
  webRoot?: string;
  viteUrl?: string;
  /** Install SIGINT/SIGTERM and unhandled-rejection handlers (default true; tests pass false). */
  handleSignals?: boolean;
  logToStderr?: boolean;
}

export interface Daemon {
  ctx: Ctx;
  port: number;
  origin: string;
  token: string;
  server: Server;
  stop(): Promise<void>;
}

export class DaemonStartError extends Error {
  code: "ALREADY_RUNNING" | "PORT_IN_USE";
  origin: string | null;
  constructor(code: "ALREADY_RUNNING" | "PORT_IN_USE", message: string, origin: string | null = null) {
    super(message);
    this.code = code;
    this.origin = origin;
  }
}

export async function startDaemon(opts: DaemonOptions = {}): Promise<Daemon> {
  const home = resolveHome(opts.home);
  mkdirSync(home, { recursive: true, mode: 0o700 });
  const running = await findDaemon(home);
  if (running) throw new DaemonStartError("ALREADY_RUNNING", `vibeboard is already running at ${running.origin} (pid ${running.pid}).`, running.origin);

  const host = opts.host ?? "127.0.0.1";
  const dev = opts.dev ?? false;
  const log = createLogger(home, { stderr: opts.logToStderr ?? true });
  let handle: (req: IncomingMessage, res: ServerResponse) => void = (_req, res) => {
    res.writeHead(503, { "content-type": "application/json; charset=utf-8" });
    res.end(JSON.stringify({ error: "vibeboard is starting, try again in a moment.", code: "starting" }));
  };
  const server = createServer((req, res) => handle(req, res));
  server.requestTimeout = 0; // SSE and MCP streams stay open.
  server.headersTimeout = 30_000;

  try {
    await listen(server, resolvePort(opts.port), host);
  } catch (err) {
    log.close();
    throw err;
  }
  const port = (server.address() as AddressInfo).port;
  const origin = `http://${host === "0.0.0.0" || host === "::" ? "127.0.0.1" : host.includes(":") ? `[${host}]` : host}:${port}`;

  let ready = false;
  const started: Module[] = [];
  let db: Ctx["db"] | null = null;
  let http: DaemonHttp | null = null;
  let mcp: McpServer | null = null;
  const cleanups: (() => void)[] = [];

  const shutdown = async () => {
    ready = false;
    http?.closeStreams();
    for (const m of [...started].reverse()) {
      try {
        await withTimeout(Promise.resolve(m.stop?.()), MODULE_STOP_TIMEOUT_MS, `${m.name} stop`);
      } catch (err) {
        log.error(`module ${m.name} did not stop cleanly`, err);
      }
    }
    try {
      mcp?.close?.();
    } catch (err) {
      log.error("the MCP server did not close cleanly", err);
    }
    await closeServer(server);
    const file = readDaemonFile(home);
    if (file?.pid === process.pid) rmSync(daemonFilePath(home), { force: true });
    for (const cleanup of cleanups) cleanup();
    try {
      db?.close();
    } catch {}
    log.info("vibeboard stopped");
    log.close();
  };

  try {
    db = openDb(home);
    const bus = createEventBus({ log });
    const token = ensureMcpToken(home);
    const ctx: Ctx = { db, home, port, origin, dev, bus, log, services: {} as Services };
    const router = new HttpRouter();
    mcp = await (opts.createMcpServer ?? createMcpServer)(ctx);
    http = new DaemonHttp({
      ctx,
      router,
      bus,
      viewer: { sessions: new OwnerSessions(db), mcpToken: token, guestViewer: (t) => ctx.services.share?.viewerForToken(t) ?? null },
      mcp,
      webRoot: opts.webRoot ?? DEFAULT_WEB_ROOT,
      viteUrl: opts.viteUrl ?? process.env.VIBEBOARD_VITE_URL ?? DEFAULT_VITE_URL,
      isReady: () => ready,
    });
    handle = http.handle;

    // Settings → MCP (stdio command, HTTP endpoint, per-client install). Tests that replace the
    // module list (opts.modules) get them too; they only read files under ctx.home.
    registerMcpRoutes(ctx, router);

    const modules = opts.modules ?? [...MODULES];
    const registry = mcp.registry;
    for (const m of modules) {
      await m.init(ctx, router, registry);
      started.push(m);
    }
    for (const m of modules) await m.start?.();

    ready = true;
    const file: DaemonFile = { port, pid: process.pid, token, startedAt: new Date().toISOString(), version: VIBEBOARD_VERSION };
    writeSecretJson(daemonFilePath(home), file);
    log.info(`vibeboard ${VIBEBOARD_VERSION} listening on ${origin} (home ${home}; modules: ${modules.map((m) => m.name).join(", ")})`);
    if (dev) log.info(`dev mode: open the web app at ${opts.viteUrl ?? process.env.VIBEBOARD_VITE_URL ?? DEFAULT_VITE_URL} (it proxies /api and /mcp to ${origin})`);

    let stopping: Promise<void> | null = null;
    const stop = () => (stopping ??= shutdown());
    if (opts.handleSignals ?? true) installProcessHandlers(log, stop, cleanups);
    return { ctx, port, origin, token, server, stop };
  } catch (err) {
    log.error("vibeboard failed to start", err);
    await shutdown().catch(() => {});
    throw err;
  }
}

function listen(server: Server, port: number, host: string): Promise<void> {
  return new Promise((resolve, reject) => {
    const onError = async (err: NodeJS.ErrnoException) => {
      server.off("listening", onListening);
      if (err.code !== "EADDRINUSE") return reject(err);
      const origin = `http://127.0.0.1:${port}`;
      const ours = await isVibeBoard(origin);
      if (ours) reject(new DaemonStartError("ALREADY_RUNNING", `vibeboard is already running at ${origin}.`, origin));
      else reject(new DaemonStartError("PORT_IN_USE", `Port ${port} is in use by another program. Stop it, or start vibeboard on another port with VIBEBOARD_PORT=<port>.`));
    };
    const onListening = () => {
      server.off("error", onError);
      resolve();
    };
    server.once("error", onError);
    server.once("listening", onListening);
    server.listen(port, host);
  });
}

/** Another vibeboard (running or still starting) answers on this origin. */
async function isVibeBoard(origin: string): Promise<boolean> {
  try {
    const res = await fetch(`${origin}/api/health`, { signal: AbortSignal.timeout(1500) });
    const body = (await res.json()) as { ok?: unknown; version?: unknown; code?: unknown };
    return (res.ok && body?.ok === true && typeof body.version === "string") || (res.status === 503 && body?.code === "starting");
  } catch {
    return false;
  }
}

function closeServer(server: Server): Promise<void> {
  return new Promise((resolve) => {
    if (!server.listening) return resolve();
    server.close(() => resolve());
    server.closeIdleConnections();
    // Streams (SSE, MCP) were ended already; anything left is cut after a short grace.
    setTimeout(() => server.closeAllConnections(), 1000).unref();
  });
}

function withTimeout<T>(promise: Promise<T>, ms: number, label: string): Promise<T> {
  let timer: ReturnType<typeof setTimeout>;
  const timeout = new Promise<never>((_, reject) => {
    timer = setTimeout(() => reject(new Error(`${label} timed out after ${ms} ms`)), ms);
    timer.unref();
  });
  return Promise.race([promise, timeout]).finally(() => clearTimeout(timer));
}

function installProcessHandlers(log: Ctx["log"], stop: () => Promise<void>, cleanups: (() => void)[]): void {
  const onSignal = (signal: NodeJS.Signals) => {
    log.info(`${signal}: stopping`);
    stop().then(
      () => process.exit(0),
      (err) => {
        log.error("shutdown failed", err);
        process.exit(1);
      },
    );
  };
  // A module's stray promise must not take the whole daemon down.
  const onRejection = (reason: unknown) => log.error("unhandled promise rejection", reason);
  process.once("SIGINT", onSignal);
  process.once("SIGTERM", onSignal);
  process.on("unhandledRejection", onRejection);
  cleanups.push(() => {
    process.off("SIGINT", onSignal);
    process.off("SIGTERM", onSignal);
    process.off("unhandledRejection", onRejection);
  });
}
