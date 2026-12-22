// The one way the local environment runs a command: docker for its status, the project's up/down/seed/logs
// commands for the rest. Injectable (tests pass a fake), with a timeout, and output captured and capped so a
// chatty `docker compose up` cannot fill memory. Commands run with the project root as cwd; Docker's usual
// install folders are added to PATH (the daemon may start without a login shell's PATH).
import { spawn } from "node:child_process";
import { homedir } from "node:os";
import { delimiter, join } from "node:path";
import { pnpmAllowBuilds } from "../core/util.ts";
import { shellFor } from "../platform/shell.ts";

/**
 * Commands run in a process group of their own, so a timeout ends their children too. Not on Windows: there a
 * detached command has no console, so each console program it starts (docker's plugins) opens a window of its own.
 */
const OWN_GROUP = process.platform !== "win32";

export interface RunOptions {
  cwd: string;
  timeoutMs: number;
  env?: Record<string, string>;
  /** Keep at most this many bytes of output (the end of it). Default 64 KB. */
  maxBytes?: number;
}

export interface RunResult {
  /** Exit code; 127 when the program is missing; null when killed (timeout). */
  code: number | null;
  /** stdout and stderr, interleaved as they came. */
  output: string;
  stdout: string;
  timedOut: boolean;
  truncated: boolean;
}

export type LocalEnvRunner = (file: string, args: string[], opts: RunOptions) => Promise<RunResult>;

export const DEFAULT_MAX_BYTES = 64 * 1024;

/** Where Docker Desktop, OrbStack, Colima and Homebrew put the docker CLI. */
export function dockerPath(base = process.env.PATH ?? ""): string {
  const extra = ["/usr/local/bin", "/opt/homebrew/bin", join(homedir(), ".docker", "bin"), join(homedir(), ".orbstack", "bin"), "/Applications/Docker.app/Contents/Resources/bin"];
  const parts = base.split(delimiter).filter(Boolean);
  for (const dir of extra) if (!parts.includes(dir)) parts.push(dir);
  return parts.join(delimiter);
}

/** Keep the end of the text within max bytes. */
export function capOutput(text: string, max: number): { text: string; truncated: boolean } {
  if (Buffer.byteLength(text) <= max) return { text, truncated: false };
  const buf = Buffer.from(text);
  return { text: buf.subarray(buf.length - max).toString("utf8").replace(/^[^\n]*\n/, ""), truncated: true };
}

export const runCommand: LocalEnvRunner = (file, args, opts) =>
  new Promise((resolve) => {
    const max = opts.maxBytes ?? DEFAULT_MAX_BYTES;
    let output = "";
    let stdout = "";
    let truncated = false;
    let timedOut = false;
    const keep = (chunk: Buffer, isOut: boolean) => {
      const text = chunk.toString("utf8");
      output += text;
      if (isOut) stdout += text;
      // Trim as it grows, with room to spare, so memory stays bounded.
      if (output.length > max * 2) {
        const capped = capOutput(output, max);
        output = capped.text;
        truncated = true;
      }
      if (stdout.length > max * 2) stdout = capOutput(stdout, max).text;
    };
    let child: ReturnType<typeof spawn>;
    try {
      child = spawn(file, args, { cwd: opts.cwd, env: { ...process.env, PATH: dockerPath(), ...opts.env }, stdio: ["ignore", "pipe", "pipe"], detached: OWN_GROUP, windowsHide: true });
    } catch (err) {
      resolve({ code: 126, output: `${file}: ${(err as Error).message}`, stdout: "", timedOut: false, truncated: false });
      return;
    }
    const signal = (sig: NodeJS.Signals) => {
      try {
        if (!child.pid) return;
        if (OWN_GROUP) process.kill(-child.pid, sig);
        else child.kill(sig);
      } catch {}
    };
    const kill = () => {
      signal("SIGTERM");
      setTimeout(() => signal("SIGKILL"), 3_000).unref();
    };
    const timer = setTimeout(() => {
      timedOut = true;
      kill();
    }, opts.timeoutMs);
    child.stdout?.on("data", (c: Buffer) => keep(c, true));
    child.stderr?.on("data", (c: Buffer) => keep(c, false));
    child.on("error", (err: NodeJS.ErrnoException) => {
      clearTimeout(timer);
      resolve({ code: err.code === "ENOENT" ? 127 : 126, output: err.code === "ENOENT" ? `${file}: command not found` : `${file}: ${err.message}`, stdout: "", timedOut: false, truncated: false });
    });
    child.on("close", (code) => {
      clearTimeout(timer);
      const capped = capOutput(output, max);
      resolve({ code: timedOut ? null : code, output: capped.text, stdout: capOutput(stdout, max).text, timedOut, truncated: truncated || capped.truncated });
    });
  });

/** A shell command line (the project's up/down/seed), run by this machine's shell (/bin/sh; Git's sh on Windows). */
export function shell(run: LocalEnvRunner, command: string, opts: RunOptions): Promise<RunResult> {
  // A project script run with pnpm 11 installs missing dependencies first, and fails on their build scripts.
  const sh = shellFor(command);
  return run(sh.file, sh.args, { ...opts, env: { ...pnpmAllowBuilds(opts.cwd), ...opts.env } });
}
