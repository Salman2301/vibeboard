// Finding a running daemon from the CLI and the stdio MCP pipe: <home>/daemon.json plus a liveness check.
import { existsSync, readFileSync } from "node:fs";
import { homedir } from "node:os";
import { join, resolve } from "node:path";

export const DEFAULT_PORT = 4747;

export interface DaemonFile {
  port: number;
  pid: number;
  /** The MCP / API bearer token. */
  token: string;
  startedAt: string;
  version: string;
}

export interface DaemonLocation {
  port: number;
  token: string;
  /** http://127.0.0.1:<port> */
  origin: string;
  pid: number;
  version: string;
}

/** ~/.vibeboard unless $VIBEBOARD_HOME (or an explicit home) says otherwise. */
export function resolveHome(home?: string | null): string {
  if (home) return resolve(home);
  if (process.env.VIBEBOARD_HOME) return resolve(process.env.VIBEBOARD_HOME);
  return join(homedir(), ".vibeboard");
}

/** $VIBEBOARD_PORT, else 4747. */
export function resolvePort(port?: number | null): number {
  const value = port ?? (process.env.VIBEBOARD_PORT ? Number(process.env.VIBEBOARD_PORT) : DEFAULT_PORT);
  if (!Number.isInteger(value) || value < 0 || value > 65535) throw new Error(`Invalid port: ${process.env.VIBEBOARD_PORT ?? port}`);
  return value;
}

export function daemonFilePath(home: string): string {
  return join(home, "daemon.json");
}

export function readDaemonFile(home: string): DaemonFile | null {
  const path = daemonFilePath(home);
  if (!existsSync(path)) return null;
  try {
    const data = JSON.parse(readFileSync(path, "utf8")) as Partial<DaemonFile>;
    if (!Number.isInteger(data.port) || !Number.isInteger(data.pid) || typeof data.token !== "string") return null;
    return { port: data.port!, pid: data.pid!, token: data.token, startedAt: String(data.startedAt ?? ""), version: String(data.version ?? "") };
  } catch {
    return null;
  }
}

export function isProcessAlive(pid: number): boolean {
  try {
    process.kill(pid, 0);
    return true;
  } catch (err) {
    // EPERM: it exists but belongs to someone else.
    return (err as NodeJS.ErrnoException).code === "EPERM";
  }
}

/** GET /api/health: the vibeboard daemon's answer, or null for anything else (or nothing) on that origin. */
export async function probeHealth(origin: string, timeoutMs = 1500): Promise<{ ok: true; version: string } | null> {
  try {
    const res = await fetch(`${origin}/api/health`, { signal: AbortSignal.timeout(timeoutMs) });
    if (!res.ok) return null;
    const body = (await res.json()) as { ok?: unknown; version?: unknown };
    return body?.ok === true && typeof body.version === "string" ? { ok: true, version: body.version } : null;
  } catch {
    return null;
  }
}

/** The running daemon for `home`, or null when daemon.json is missing, stale, or the daemon does not answer. */
export async function findDaemon(home: string = resolveHome(), opts: { timeoutMs?: number } = {}): Promise<DaemonLocation | null> {
  const file = readDaemonFile(home);
  if (!file || !isProcessAlive(file.pid)) return null;
  const origin = `http://127.0.0.1:${file.port}`;
  const health = await probeHealth(origin, opts.timeoutMs);
  if (!health) return null;
  return { port: file.port, token: file.token, origin, pid: file.pid, version: health.version };
}
