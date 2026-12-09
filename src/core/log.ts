// The daemon's logger: one line per entry to stderr and <home>/logs/daemon.log, rotated by size.
import { closeSync, existsSync, fstatSync, mkdirSync, openSync, renameSync, rmSync, writeSync } from "node:fs";
import { join } from "node:path";
import { inspect } from "node:util";
import type { Logger } from "./context.ts";

export type LogLevel = "debug" | "info" | "warn" | "error";

const LEVELS: Record<LogLevel, number> = { debug: 10, info: 20, warn: 30, error: 40 };

export interface LoggerOptions {
  /** Lowest level written (default info, or debug when VIBEBOARD_DEBUG is set). */
  level?: LogLevel;
  /** Also write to stderr (default true). */
  stderr?: boolean;
  /** Rotate once the file reaches this size (default 5 MB). */
  maxBytes?: number;
  /** Rotated files kept: daemon.log.1 … daemon.log.<keep> (default 3). */
  keep?: number;
}

export interface FileLogger extends Logger {
  readonly path: string;
  close(): void;
}

export function logPath(home: string): string {
  return join(home, "logs", "daemon.log");
}

export function createLogger(home: string, opts: LoggerOptions = {}): FileLogger {
  const path = logPath(home);
  const minLevel = LEVELS[opts.level ?? (process.env.VIBEBOARD_DEBUG ? "debug" : "info")];
  const toStderr = opts.stderr ?? true;
  const maxBytes = opts.maxBytes ?? 5 * 1024 * 1024;
  const keep = Math.max(1, opts.keep ?? 3);
  mkdirSync(join(home, "logs"), { recursive: true, mode: 0o700 });

  let fd: number | null = openSync(path, "a", 0o600);
  let size = fstatSync(fd).size;

  const rotate = () => {
    if (fd !== null) closeSync(fd);
    rmSync(`${path}.${keep}`, { force: true });
    for (let i = keep - 1; i >= 1; i--) if (existsSync(`${path}.${i}`)) renameSync(`${path}.${i}`, `${path}.${i + 1}`);
    renameSync(path, `${path}.1`);
    fd = openSync(path, "a", 0o600);
    size = 0;
  };

  const write = (level: LogLevel, msg: string, data: unknown) => {
    if (LEVELS[level] < minLevel) return;
    const line = `${new Date().toISOString()} ${level.toUpperCase().padEnd(5)} ${msg}${formatData(data)}\n`;
    if (toStderr) process.stderr.write(line);
    if (fd === null) return;
    try {
      const bytes = Buffer.byteLength(line);
      if (size > 0 && size + bytes > maxBytes) rotate();
      writeSync(fd!, line);
      size += bytes;
    } catch (err) {
      // Logging must never take the daemon down (disk full, file removed).
      if (toStderr) process.stderr.write(`log write failed: ${(err as Error).message}\n`);
    }
  };

  return {
    path,
    debug: (msg, data) => write("debug", msg, data),
    info: (msg, data) => write("info", msg, data),
    warn: (msg, data) => write("warn", msg, data),
    error: (msg, data) => write("error", msg, data),
    close() {
      if (fd !== null) closeSync(fd);
      fd = null;
    },
  };
}

function formatData(data: unknown): string {
  if (data === undefined) return "";
  if (data instanceof Error) return ` ${data.stack ?? data.message}`;
  if (typeof data === "string") return ` ${data}`;
  try {
    return ` ${JSON.stringify(data, errorReplacer)}`;
  } catch {
    return ` ${inspect(data, { depth: 4, breakLength: Infinity })}`;
  }
}

function errorReplacer(_key: string, value: unknown): unknown {
  return value instanceof Error ? { message: value.message, stack: value.stack } : value;
}
