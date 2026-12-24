// Every process the runner starts goes through a ProcessAdapter, so tests can fake
// simctl, maestro, lsof, ps and the dev servers without touching real devices.
import { spawn as nodeSpawn, spawnSync } from "node:child_process";
import { closeSync, openSync } from "node:fs";
import { shellFor } from "../platform/shell.ts";

export interface ExecResult {
  /** null when killed by a signal (cancel, timeout). 127 when the binary could not start. */
  code: number | null;
  signal: string | null;
  stdout: string;
  stderr: string;
  timedOut: boolean;
  /** Spawn error (ENOENT…), null when the process ran. */
  error: string | null;
}

export interface ExecOptions {
  cwd?: string;
  env?: Record<string, string | undefined>;
  timeoutMs?: number;
  input?: string;
  /** Aborting kills the whole process group. */
  signal?: AbortSignal;
  onLine?: (line: string, stream: "stdout" | "stderr") => void;
  /** Called with the pid as soon as the process exists (to track its process group). */
  onSpawn?: (pid: number) => void;
  /** Keep at most this many chars of stdout/stderr (the tail). Default 4 MB. */
  maxBuffer?: number;
}

export interface SpawnOptions {
  cwd?: string;
  env?: Record<string, string | undefined>;
  /** stdout and stderr are appended to this file. */
  logFile: string;
}

export interface ProcHandle {
  pid: number | null;
  done: Promise<{ code: number | null; signal: string | null }>;
}

export interface ProcessInfo {
  pid: number;
  ppid: number;
  pgid: number;
  command: string;
}

export interface ProcessAdapter {
  /** Run to completion in its own process group. Never rejects. */
  exec(file: string, args: string[], opts?: ExecOptions): Promise<ExecResult>;
  /** Start a long-lived detached process (dev servers) with output to a log file. */
  spawn(file: string, args: string[], opts: SpawnOptions): ProcHandle;
  alive(pid: number): boolean;
  /** Signal a whole process group (the leader's pid). */
  killGroup(pid: number, signal?: NodeJS.Signals): void;
  kill(pid: number, signal?: NodeJS.Signals): void;
}

const KILL_GRACE_MS = 5000;

/**
 * Set when vibeboard itself was started by an Electron app's Node (T3 Code launches MCP servers that
 * way). Children must not inherit it: an Electron app's dev server (vite-plugin-electron) would
 * then start Electron as plain Node, which crashes and takes the dev server down.
 */
const PARENT_ONLY = ["ELECTRON_RUN_AS_NODE"];

/** The env a child gets: the given env (else vibeboard's own) without unset values or PARENT_ONLY names. */
export function cleanEnv(env: Record<string, string | undefined> | undefined): NodeJS.ProcessEnv {
  const out: NodeJS.ProcessEnv = {};
  for (const [k, v] of Object.entries(env ?? process.env)) if (v !== undefined && !PARENT_ONLY.includes(k)) out[k] = v;
  return out;
}

class LineSplitter {
  private rest = "";
  private readonly emit: (line: string) => void;
  constructor(emit: (line: string) => void) {
    this.emit = emit;
  }
  push(chunk: string): void {
    const text = this.rest + chunk;
    const lines = text.split(/\r?\n/);
    this.rest = lines.pop() ?? "";
    for (const line of lines) this.emit(line);
  }
  flush(): void {
    if (this.rest) this.emit(this.rest);
    this.rest = "";
  }
}

/**
 * Commands run in a process group of their own, so cancel and Free end their children too. Not on Windows: there
 * a detached command has no console at all, so each console program it starts (git's launcher starting git,
 * docker's plugins) opens a window of its own, even with windowsHide. Undetached, they share one hidden console.
 */
const OWN_GROUP = process.platform !== "win32";

function signalGroup(pid: number, signal: NodeJS.Signals): void {
  // Windows has no process groups or signals: end the whole tree (a dev server's shell and the server it started).
  if (process.platform === "win32") {
    try {
      spawnSync("taskkill", ["/PID", String(pid), "/T", "/F"], { stdio: "ignore", timeout: 10_000, windowsHide: true });
    } catch {}
    return;
  }
  try {
    process.kill(-pid, signal);
  } catch {
    try {
      process.kill(pid, signal);
    } catch {}
  }
}

class TailBuffer {
  private readonly max: number;
  private chunks: string[] = [];
  private len = 0;

  constructor(max: number) {
    this.max = max;
  }

  push(chunk: string): void {
    if (!chunk) return;
    if (this.max <= 0) return;
    if (chunk.length >= this.max) {
      this.chunks = [chunk.slice(-this.max)];
      this.len = this.max;
      return;
    }
    this.chunks.push(chunk);
    this.len += chunk.length;
    // Compact lazily so noisy builds stay O(N) instead of O(N^2) string copying.
    while (this.chunks.length > 1 && this.len - this.chunks[0].length >= this.max) {
      this.len -= this.chunks.shift()!.length;
    }
    if (this.len > this.max * 2) {
      const joined = this.chunks.join("").slice(-this.max);
      this.chunks = [joined];
      this.len = joined.length;
    }
  }

  value(): string {
    if (!this.chunks.length) return "";
    const joined = this.chunks.length === 1 ? this.chunks[0] : this.chunks.join("");
    return joined.length > this.max ? joined.slice(-this.max) : joined;
  }
}

export const realProcesses: ProcessAdapter = {
  exec(file, args, opts = {}) {
    return new Promise((resolve) => {
      const max = opts.maxBuffer ?? 4 * 1024 * 1024;
      const stdout = new TailBuffer(max);
      const stderr = new TailBuffer(max);
      let settled = false;
      let timedOut = false;
      let killTimer: NodeJS.Timeout | null = null;
      let timeout: NodeJS.Timeout | null = null;
      const finish = (result: Omit<ExecResult, "stdout" | "stderr" | "timedOut">) => {
        if (settled) return;
        settled = true;
        if (timeout) clearTimeout(timeout);
        if (killTimer) clearTimeout(killTimer);
        opts.signal?.removeEventListener("abort", onAbort);
        resolve({ ...result, stdout: stdout.value(), stderr: stderr.value(), timedOut });
      };
      let child: ReturnType<typeof nodeSpawn>;
      try {
        child = nodeSpawn(file, args, {
          cwd: opts.cwd,
          env: cleanEnv(opts.env),
          detached: OWN_GROUP,
          windowsHide: true,
          stdio: [opts.input !== undefined ? "pipe" : "ignore", "pipe", "pipe"],
        });
      } catch (err) {
        resolve({ code: 127, signal: null, stdout: "", stderr: String(err), timedOut: false, error: String(err) });
        return;
      }
      const stop = () => {
        if (child.pid == null) return;
        signalGroup(child.pid, "SIGTERM");
        killTimer = setTimeout(() => child.pid != null && signalGroup(child.pid, "SIGKILL"), KILL_GRACE_MS);
      };
      const onAbort = () => stop();
      if (opts.signal) {
        if (opts.signal.aborted) queueMicrotask(stop);
        else opts.signal.addEventListener("abort", onAbort, { once: true });
      }
      if (opts.timeoutMs) {
        timeout = setTimeout(() => {
          timedOut = true;
          stop();
        }, opts.timeoutMs);
      }
      if (child.pid != null) opts.onSpawn?.(child.pid);
      const outLines = new LineSplitter((l) => opts.onLine?.(l, "stdout"));
      const errLines = new LineSplitter((l) => opts.onLine?.(l, "stderr"));
      child.stdout?.setEncoding("utf8");
      child.stderr?.setEncoding("utf8");
      child.stdout?.on("data", (chunk: string) => {
        stdout.push(chunk);
        outLines.push(chunk);
      });
      child.stderr?.on("data", (chunk: string) => {
        stderr.push(chunk);
        errLines.push(chunk);
      });
      if (opts.input !== undefined) {
        child.stdin?.on("error", () => {});
        child.stdin?.end(opts.input);
      }
      child.on("error", (err) => finish({ code: 127, signal: null, error: err.message }));
      child.on("close", (code, signal) => {
        outLines.flush();
        errLines.flush();
        finish({ code, signal, error: null });
      });
    });
  },

  spawn(file, args, opts) {
    const fd = openSync(opts.logFile, "a");
    let child: ReturnType<typeof nodeSpawn>;
    try {
      child = nodeSpawn(file, args, { cwd: opts.cwd, env: cleanEnv(opts.env), detached: OWN_GROUP, windowsHide: true, stdio: ["ignore", fd, fd] });
    } finally {
      closeSync(fd);
    }
    child.unref();
    const done = new Promise<{ code: number | null; signal: string | null }>((resolve) => {
      child.on("error", () => resolve({ code: 127, signal: null }));
      child.on("exit", (code, signal) => resolve({ code, signal }));
    });
    return { pid: child.pid ?? null, done };
  },

  alive(pid) {
    try {
      process.kill(pid, 0);
      return true;
    } catch (err) {
      return (err as NodeJS.ErrnoException).code === "EPERM";
    }
  },

  killGroup(pid, signal = "SIGTERM") {
    signalGroup(pid, signal);
  },

  kill(pid, signal = "SIGTERM") {
    try {
      process.kill(pid, signal);
    } catch {}
  },
};

export { shellFor };

/** Run a shell command line (config templates) through this machine's shell (shellFor). */
export function sh(procs: ProcessAdapter, command: string, opts?: ExecOptions): Promise<ExecResult> {
  const shell = shellFor(command);
  return procs.exec(shell.file, shell.args, opts);
}

/** `ps` for every process: pid, ppid, process group, full command line. */
export async function listProcesses(procs: ProcessAdapter): Promise<ProcessInfo[]> {
  const res = await procs.exec("ps", ["-Ao", "pid=,ppid=,pgid=,command="], { timeoutMs: 10_000 });
  if (res.code !== 0) return [];
  const out: ProcessInfo[] = [];
  for (const line of res.stdout.split("\n")) {
    const m = /^\s*(\d+)\s+(\d+)\s+(\d+)\s+(.*)$/.exec(line);
    if (m) out.push({ pid: Number(m[1]), ppid: Number(m[2]), pgid: Number(m[3]), command: m[4] });
  }
  return out;
}

/** Stop a process group politely, then for good after a grace period. */
export async function stopGroup(procs: ProcessAdapter, pid: number, graceMs = KILL_GRACE_MS): Promise<void> {
  if (!procs.alive(pid)) return;
  procs.killGroup(pid, "SIGTERM");
  const deadline = Date.now() + graceMs;
  while (Date.now() < deadline) {
    await new Promise((r) => setTimeout(r, 100));
    if (!procs.alive(pid)) return;
  }
  procs.killGroup(pid, "SIGKILL");
}

export function tailLines(text: string, n: number): string[] {
  const lines = text.split(/\r?\n/).filter((l) => l.trim() !== "");
  return lines.slice(-n);
}

/** What a failing tool prints around its real error: npm's config warnings, Node's runtime warnings. */
const NOISE = /^(npm warn |\(node:\d+\) (\[[\w-]+\] )?\w*Warning: |\(Use `node --trace-)/i;

/**
 * The last n lines without that noise, the first error-looking one moved to the front: a run's
 * error is the first line of this, so it should be the cause, not a warning printed before it.
 */
export function errorTail(text: string, n: number): string[] {
  const lines = tailLines(text, Number.MAX_SAFE_INTEGER).filter((l) => !NOISE.test(l.trim()));
  const tail = lines.slice(-n);
  const i = tail.findIndex((l) => /\berror\b|cannot|not found|failed|missing|denied/i.test(l));
  if (i > 0) tail.unshift(...tail.splice(i, 1));
  return tail;
}
