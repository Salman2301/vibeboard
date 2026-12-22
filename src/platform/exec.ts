// A small async process runner, injectable so tests never start real tools.
import { execFile } from "node:child_process";
import { accessSync, constants, statSync } from "node:fs";
import { delimiter, join } from "node:path";

export interface ExecResult {
  code: number | null;
  stdout: string;
  stderr: string;
}

export type Exec = (cmd: string, args: string[], opts?: { timeoutMs?: number; env?: NodeJS.ProcessEnv }) => Promise<ExecResult>;

/** Never rejects: a missing binary or a timeout comes back as a non-zero result. */
export const execCommand: Exec = (cmd, args, opts = {}) =>
  new Promise((resolve) => {
    execFile(cmd, args, { timeout: opts.timeoutMs ?? 10_000, env: opts.env ?? process.env, maxBuffer: 4 * 1024 * 1024, encoding: "utf8", windowsHide: true }, (err, stdout, stderr) => {
      const code = err ? (typeof (err as { code?: unknown }).code === "number" ? ((err as { code: number }).code) : null) : 0;
      resolve({ code, stdout: String(stdout ?? ""), stderr: String(stderr ?? "") || (err && code === null ? err.message : "") });
    });
  });

/** Absolute path of an executable on PATH (or one of `extra`), else null. */
export function findExecutable(name: string, extra: string[] = [], pathEnv = process.env.PATH ?? ""): string | null {
  const candidates = [...pathEnv.split(delimiter).filter(Boolean).map((dir) => join(dir, name)), ...extra];
  for (const candidate of candidates) {
    try {
      if (!statSync(candidate).isFile()) continue;
      accessSync(candidate, constants.X_OK);
      return candidate;
    } catch {}
  }
  return null;
}
