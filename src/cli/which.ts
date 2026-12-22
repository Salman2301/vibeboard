// Small process helpers for the CLI: PATH lookup without spawning, and an async exec that
// reports a missing binary as exit code 127 instead of throwing.
import { execFile } from "node:child_process";
import { accessSync, constants } from "node:fs";
import { delimiter, join } from "node:path";

export function which(command: string, path = process.env.PATH ?? ""): string | null {
  for (const dir of path.split(delimiter)) {
    if (!dir) continue;
    const candidate = join(dir, command);
    try {
      accessSync(candidate, constants.X_OK);
      return candidate;
    } catch {}
  }
  return null;
}

export interface ExecResult {
  code: number;
  stdout: string;
  stderr: string;
}

export type Exec = (command: string, args: string[], opts?: { cwd?: string; timeoutMs?: number }) => Promise<ExecResult>;

export const exec: Exec = (command, args, opts = {}) =>
  new Promise((resolve) => {
    try {
      execFile(command, args, { cwd: opts.cwd, timeout: opts.timeoutMs ?? 30_000, maxBuffer: 16 * 1024 * 1024, encoding: "utf8", windowsHide: true }, (err, stdout, stderr) => {
        const failure = err as (NodeJS.ErrnoException & { code?: string | number }) | null;
        if (failure?.code === "ENOENT") return resolve({ code: 127, stdout: "", stderr: `${command}: command not found` });
        const code = failure ? (typeof failure.code === "number" ? failure.code : 1) : 0;
        resolve({ code, stdout, stderr: stderr || (failure && code !== 0 ? failure.message : "") });
      });
    } catch (err) {
      // spawn can throw synchronously (a binary for another architecture, EACCES): "cannot execute".
      resolve({ code: 126, stdout: "", stderr: `${command}: ${err instanceof Error ? err.message : String(err)}` });
    }
  });
