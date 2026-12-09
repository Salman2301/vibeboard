// Git for tests: isolation from the user's git config (a machine that signs commits through an SSH agent: an
// unisolated commit hangs or fails), a repo-local identity, and the fixtures git tests build on: worktrees,
// submodules, an SSH signing key, hooks, and an assertion for HttpError refusals. Everything stays in temp dirs.
import assert from "node:assert/strict";
import { execFileSync } from "node:child_process";
import { chmodSync, mkdirSync, mkdtempSync, realpathSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { HttpError } from "../../src/core/context.ts";
import { createTempRepo, type TempRepo } from "./ctx.ts";

const ISOLATION = { GIT_CONFIG_GLOBAL: "/dev/null", GIT_CONFIG_NOSYSTEM: "1" };
const IDENTITY = { GIT_AUTHOR_NAME: "vibeboard test", GIT_AUTHOR_EMAIL: "test@vibeboard.local", GIT_COMMITTER_NAME: "vibeboard test", GIT_COMMITTER_EMAIL: "test@vibeboard.local" };
const REPO_OVERRIDES = ["GIT_DIR", "GIT_WORK_TREE", "GIT_INDEX_FILE", "GIT_COMMON_DIR"];

/**
 * Make every git this test process runs (the code under test included) ignore the user's global and system config.
 * Call at the top of a test file. Also drops SSH_AUTH_SOCK: ssh-keygen asks the agent first when signing.
 */
export function isolateGit(): void {
  Object.assign(process.env, ISOLATION);
  delete process.env.SSH_AUTH_SOCK;
}

function testEnv(): NodeJS.ProcessEnv {
  const env: NodeJS.ProcessEnv = { ...process.env, ...ISOLATION, ...IDENTITY };
  for (const key of REPO_OVERRIDES) delete env[key];
  delete env.SSH_AUTH_SOCK;
  return env;
}

/** git in `cwd`, isolated and with the test identity; stdout without its trailing newline. Throws on a non-zero exit. */
export function gitIn(cwd: string, ...args: string[]): string {
  return execFileSync("git", args, { cwd, encoding: "utf8", env: testEnv(), stdio: ["ignore", "pipe", "pipe"] }).trimEnd();
}

/** Repo-local identity and commit.gpgsign=false, for commits the code under test makes (it reads the repo's config). */
export function identity(repo: string): void {
  gitIn(repo, "config", "user.name", IDENTITY.GIT_AUTHOR_NAME);
  gitIn(repo, "config", "user.email", IDENTITY.GIT_AUTHOR_EMAIL);
  gitIn(repo, "config", "commit.gpgsign", "false");
}

export interface WorktreeOpts {
  /** Start point (default HEAD). */
  from?: string;
  /** Check out the existing `branch` instead of creating it. */
  existing?: boolean;
  /** Where to put it (must not exist); default a new temp dir. */
  path?: string;
  /** Lock it, with this reason (true: without one). */
  lock?: string | true;
}

/** A worktree of `repo` on a new branch (`branch` null: detached); `path` is its real path. */
export function addWorktree(repo: string, branch: string | null, opts: WorktreeOpts = {}): { path: string; cleanup: () => void } {
  const parent = opts.path ? null : realpathSync(mkdtempSync(join(tmpdir(), "vibeboard-wt-")));
  const path = opts.path ?? join(parent as string, "wt");
  if (branch === null) gitIn(repo, "worktree", "add", "-q", "--detach", path, opts.from ?? "HEAD");
  else if (opts.existing) gitIn(repo, "worktree", "add", "-q", path, branch);
  else gitIn(repo, "worktree", "add", "-q", "-b", branch, path, ...(opts.from ? [opts.from] : []));
  if (opts.lock !== undefined) gitIn(repo, "worktree", "lock", ...(typeof opts.lock === "string" ? ["--reason", opts.lock] : []), path);
  const real = realpathSync(path);
  return {
    path: real,
    cleanup: () => {
      rmSync(parent ?? real, { recursive: true, force: true });
      try {
        gitIn(repo, "worktree", "prune");
      } catch {
        // The repo is gone already.
      }
    },
  };
}

/**
 * A second temp repo (`files`, one commit) added to `repo` as a submodule at `path`, and that commit made in `repo`.
 * `sub` is the source repo; the checked-out submodule is `<repo>/<path>`.
 */
export function addSubmodule(repo: string, path: string, files: Record<string, string> = { "lib.txt": "lib\n" }): { sub: TempRepo; cleanup: () => void } {
  const sub = createTempRepo(files);
  // A local path is a file:// transport, which git refuses for submodules by default.
  gitIn(repo, "-c", "protocol.file.allow=always", "submodule", "add", "-q", sub.root, path);
  gitIn(repo, "commit", "-q", "-m", `add submodule ${path}`);
  return { sub, cleanup: sub.cleanup };
}

/**
 * An ed25519 key without a passphrase at `<dir>/signing-key`; returns its path. For SSH signing in a temp repo:
 * repo-local `gpg.format=ssh`, `user.signingkey=<path>`, `commit.gpgsign=true` (and isolateGit(), for the agent).
 */
export function signingKey(dir: string): string {
  const key = join(dir, "signing-key");
  execFileSync("ssh-keygen", ["-q", "-t", "ed25519", "-N", "", "-C", "vibeboard-test", "-f", key], { stdio: "ignore" });
  return key;
}

/** An executable `<hooks>/<name>` running `body` (sh); the hooks dir is the repo's common one, so worktrees share it. */
export function writeHook(repo: string, name: string, body: string): string {
  const hooks = gitIn(repo, "rev-parse", "--path-format=absolute", "--git-path", "hooks");
  mkdirSync(hooks, { recursive: true });
  const file = join(hooks, name);
  writeFileSync(file, `#!/bin/sh\n${body}\n`);
  chmodSync(file, 0o755);
  return file;
}

/** A hook that prints `stderr` to stderr and exits 1 (a failing pre-commit, commit-msg, pre-push…). */
export function failingHook(repo: string, name: string, stderr: string): string {
  return writeHook(repo, name, `cat >&2 <<'VIBEBOARD_HOOK_END'\n${stderr}\nVIBEBOARD_HOOK_END\nexit 1`);
}

/** Asserts that `promiseOrFn` fails with an HttpError of this status (and code); returns the error. */
export async function rejects(promiseOrFn: Promise<unknown> | (() => unknown), status: number, code?: string): Promise<HttpError> {
  try {
    await (typeof promiseOrFn === "function" ? promiseOrFn() : promiseOrFn);
  } catch (error) {
    if (!(error instanceof HttpError)) throw error;
    assert.equal(error.status, status, `expected HTTP ${status}, got ${error.status}: ${error.message}`);
    if (code !== undefined) assert.equal(error.code, code, `expected ${code}, got ${error.code}: ${error.message}`);
    return error;
  }
  assert.fail(`expected HTTP ${status}${code ? ` ${code}` : ""}, but it succeeded`);
}
