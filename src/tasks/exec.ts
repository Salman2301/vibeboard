// Async process runner for the tasks module: git plumbing that needs stderr and exit codes
// (merge-tree, ff-only merges, pushes), and the optional `gh` CLI for pull requests.
import { spawn } from "node:child_process";

export interface ExecResult {
  code: number;
  stdout: string;
  stderr: string;
}

export interface ExecOptions {
  env?: Record<string, string>;
  input?: string;
  timeoutMs?: number;
}

export type Exec = (cmd: string, args: string[], cwd: string, opts?: ExecOptions) => Promise<ExecResult>;

export const exec: Exec = (cmd, args, cwd, opts = {}) =>
  new Promise((resolvePromise) => {
    const child = spawn(cmd, args, {
      cwd,
      env: { ...process.env, GIT_TERMINAL_PROMPT: "0", GIT_MERGE_AUTOEDIT: "no", GIT_EDITOR: "true", LC_ALL: "C", ...opts.env },
      stdio: ["pipe", "pipe", "pipe"],
      windowsHide: true,
    });
    const out: Buffer[] = [];
    const err: Buffer[] = [];
    const timer = setTimeout(() => child.kill("SIGKILL"), opts.timeoutMs ?? 120_000);
    child.stdout.on("data", (c: Buffer) => out.push(c));
    child.stderr.on("data", (c: Buffer) => err.push(c));
    child.on("error", (e) => {
      clearTimeout(timer);
      resolvePromise({ code: 127, stdout: "", stderr: e.message });
    });
    child.on("close", (code, signal) => {
      clearTimeout(timer);
      const stderr = Buffer.concat(err).toString("utf8");
      resolvePromise({ code: code ?? -1, stdout: Buffer.concat(out).toString("utf8"), stderr: signal ? `${stderr}\nkilled by ${signal}` : stderr });
    });
    child.stdin.on("error", () => {});
    child.stdin.end(opts.input ?? "");
  });

export class CommandError extends Error {
  result: ExecResult;
  constructor(what: string, result: ExecResult) {
    super(`${what} failed (exit ${result.code}): ${lastLine(result.stderr) || lastLine(result.stdout)}`);
    this.name = "CommandError";
    this.result = result;
  }
}

export function lastLine(text: string): string {
  return text.trim().split("\n").filter(Boolean).slice(-1)[0]?.trim() ?? "";
}

/** git in `cwd`; resolves the result whatever the exit code. */
export function git(cwd: string, args: string[], opts?: ExecOptions): Promise<ExecResult> {
  return exec("git", args, cwd, opts);
}

/** git in `cwd`; rejects unless the exit code is in okCodes (default 0). Returns stdout. */
export async function mustGit(cwd: string, args: string[], opts: ExecOptions & { okCodes?: number[] } = {}): Promise<string> {
  const r = await git(cwd, args, opts);
  if (!(opts.okCodes ?? [0]).includes(r.code)) throw new CommandError(`git ${args[0]}`, r);
  return r.stdout;
}

/** The sha a ref points at, or null. */
export async function revParse(cwd: string, ref: string): Promise<string | null> {
  const r = await git(cwd, ["rev-parse", "--verify", "--quiet", `${ref}^{commit}`]);
  return r.code === 0 ? r.stdout.trim() : null;
}

/** The tree of a commit (or a tree id), or null. */
export async function treeOf(cwd: string, rev: string): Promise<string | null> {
  const r = await git(cwd, ["rev-parse", "--verify", "--quiet", `${rev}^{tree}`]);
  return r.code === 0 ? r.stdout.trim() : null;
}

/** `git merge-base --is-ancestor a b`: true / false, null when git could not tell (missing object). */
export async function isAncestor(cwd: string, a: string, b: string): Promise<boolean | null> {
  const r = await git(cwd, ["merge-base", "--is-ancestor", a, b]);
  if (r.code === 0) return true;
  if (r.code === 1) return false;
  return null;
}

let ghPresent: boolean | null = null;
export async function hasGh(): Promise<boolean> {
  if (ghPresent === null) ghPresent = (await exec("gh", ["--version"], process.cwd(), { timeoutMs: 10_000 })).code === 0;
  return ghPresent;
}
