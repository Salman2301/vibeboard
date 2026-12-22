// Finding, starting and talking to the vibeboard daemon from the CLI and the stdio MCP pipe.
import { spawn } from "node:child_process";
import { closeSync, mkdirSync, openSync, statSync, unlinkSync } from "node:fs";
import { join } from "node:path";
import { sleep } from "../core/util.ts";
import { BIN_PATH } from "./paths.ts";

export interface DaemonEndpoint {
  port: number;
  token: string;
  origin: string;
}

/** Reads <home>/daemon.json through the platform's discovery (loaded lazily: `vibeboard mcp` stays light). */
export async function findDaemon(home: string): Promise<DaemonEndpoint | null> {
  const { findDaemon: discover } = await import("../daemon/discover.ts");
  return discover(home);
}

/** Held while one process starts the daemon, so several agents starting at once spawn it once. */
const STARTING_LOCK = "daemon.starting";
const STALE_LOCK_MS = 30_000;

function takeLock(path: string): boolean {
  try {
    closeSync(openSync(path, "wx"));
    return true;
  } catch {
    try {
      if (Date.now() - statSync(path).mtimeMs < STALE_LOCK_MS) return false;
      unlinkSync(path);
      closeSync(openSync(path, "wx"));
      return true;
    } catch {
      return false;
    }
  }
}

function releaseLock(path: string): void {
  try {
    unlinkSync(path);
  } catch {}
}

/** `vibeboard serve --no-open`, detached, output appended to <home>/logs/daemon.log. */
export function spawnDaemon(home: string): void {
  mkdirSync(join(home, "logs"), { recursive: true });
  const log = openSync(join(home, "logs", "daemon.log"), "a");
  try {
    const child = spawn(process.execPath, [BIN_PATH, "serve", "--no-open"], {
      detached: true,
      windowsHide: true,
      stdio: ["ignore", log, log],
      cwd: home,
      env: { ...process.env, VIBEBOARD_HOME: home },
    });
    child.unref();
  } finally {
    closeSync(log);
  }
}

/**
 * The running daemon, or (with spawn) start it and wait up to timeoutMs for it.
 * Resolves null when it is not running and could not be started in time.
 */
export async function ensureDaemon(home: string, opts: { spawn?: boolean; timeoutMs?: number; onStart?: () => void } = {}): Promise<DaemonEndpoint | null> {
  const found = await findDaemon(home).catch(() => null);
  if (found || opts.spawn === false) return found;
  mkdirSync(home, { recursive: true });
  const lock = join(home, STARTING_LOCK);
  const owner = takeLock(lock);
  try {
    if (owner) {
      opts.onStart?.();
      spawnDaemon(home);
    }
    const deadline = Date.now() + (opts.timeoutMs ?? 20_000);
    while (Date.now() < deadline) {
      await sleep(250);
      const endpoint = await findDaemon(home).catch(() => null);
      if (endpoint) return endpoint;
    }
    return null;
  } finally {
    if (owner) releaseLock(lock);
  }
}

export class DaemonError extends Error {
  status: number;
  code: string | undefined;
  constructor(status: number, message: string, code?: string) {
    super(message);
    this.status = status;
    this.code = code;
  }
}

/** The daemon has no such route (an older daemon, or a module that is not loaded), not a missing record. */
export function isMissingRoute(err: unknown): boolean {
  return err instanceof DaemonError && (err.status === 405 || (err.status === 404 && err.message.startsWith("No API route")));
}

/** JSON over HTTP to the daemon with its bearer token. */
export class DaemonClient {
  origin: string;
  token: string;

  constructor(endpoint: { origin: string; token: string }) {
    this.origin = endpoint.origin;
    this.token = endpoint.token;
  }

  async request<T>(method: string, path: string, body?: unknown, opts: { timeoutMs?: number } = {}): Promise<T> {
    const headers: Record<string, string> = { authorization: `Bearer ${this.token}`, accept: "application/json" };
    if (body !== undefined) headers["content-type"] = "application/json";
    let res: Response;
    try {
      res = await fetch(`${this.origin}${path}`, {
        method,
        headers,
        body: body === undefined ? undefined : JSON.stringify(body),
        signal: AbortSignal.timeout(opts.timeoutMs ?? 60_000),
      });
    } catch (err) {
      throw new DaemonError(0, `Cannot reach the vibeboard daemon at ${this.origin}: ${err instanceof Error ? err.message : String(err)}`);
    }
    const text = await res.text();
    let data: unknown = null;
    try {
      data = text ? JSON.parse(text) : null;
    } catch {
      data = text;
    }
    if (!res.ok) {
      const err = data && typeof data === "object" ? (data as { error?: string; code?: string }) : {};
      throw new DaemonError(res.status, err.error ?? `${method} ${path} failed (HTTP ${res.status})`, err.code);
    }
    return data as T;
  }

  get<T>(path: string): Promise<T> {
    return this.request<T>("GET", path);
  }

  post<T>(path: string, body?: unknown, opts?: { timeoutMs?: number }): Promise<T> {
    return this.request<T>("POST", path, body ?? {}, opts);
  }
}
