// GitService: read the exact state of a checkout without touching the user's index,
// working tree or branches. Every git write here is plumbing (commit-tree, update-ref
// with an expected old value) on refs/vibeboard/*. runGit runs vibeboard's own git (C locale,
// optional locks off); userGit runs git for an explicit owner action (a commit, a stash, a switch
// from the board) with the owner's own environment, so hooks and signing behave as in a terminal, one at a
// time per checkout (inCheckout).
//
// Submodules (docs/plans/git-and-code.md, decision 10): a gitlink counts as an input of an app when one
// of the app's include globs reaches inside it (globs.ts coversPath). Its commit is in the inputs key
// (git's diff-tree never lists `libs/ui` for `libs/ui/**`, so its ls-tree entry is appended), and so is
// its own working tree when it has edits (computeState, one level deep), which also marks the state
// dirty. Repos without such submodules keep byte-identical keys.
import { spawn, type ChildProcess } from "node:child_process";
import { copyFile, readFile, rename, stat, unlink, utimes } from "node:fs/promises";
import { existsSync, realpathSync } from "node:fs";
import type { Socket } from "node:net";
import { basename, dirname, join, resolve } from "node:path";
import type { AppConfig } from "../shared/config.ts";
import type { BranchInfo, ChangedFile, CommitRef, GitState, GitWorktree, Id, Project } from "../shared/types.ts";
import type { GitService } from "../core/context.ts";
import { readHead, readRef } from "../core/git-head.ts";
import { now, sha256 } from "../core/util.ts";
import { coversPath, toPathspecs } from "./globs.ts";
import { LOG_FORMAT, parseLog, parseNameStatus, parsePorcelainV2, parseWorktrees, workingFiles } from "./git-parse.ts";
import type { StatusEntry } from "./git-parse.ts";

/** Untracked files larger than this are left out of the working tree hash (state "partial"). */
export const MAX_UNTRACKED_BYTES = 5 * 1024 * 1024;

// Internal refs only: never signed (commit.gpgSign would prompt, e.g. through a password manager's SSH agent, on every run).
const VIBEBOARD_IDENT = { GIT_AUTHOR_NAME: "vibeboard", GIT_AUTHOR_EMAIL: "vibeboard@local", GIT_COMMITTER_NAME: "vibeboard", GIT_COMMITTER_EMAIL: "vibeboard@local" };

export class GitError extends Error {
  exitCode: number | null;
  stderr: string;
  args: string[];
  cwd: string;
  constructor(cwd: string, args: string[], exitCode: number | null, stderr: string) {
    const detail = stderr.trim().split("\n").filter(Boolean).slice(-1)[0] ?? "";
    const expired = /bad object|not a valid object|unable to read tree|bad revision/i.test(stderr);
    super(expired ? `git ${args[0]}: history expired (${detail})` : `git ${args[0]} failed${exitCode == null ? "" : ` (exit ${exitCode})`}: ${detail}`);
    this.name = "GitError";
    this.exitCode = exitCode;
    this.stderr = stderr;
    this.args = args;
    this.cwd = cwd;
  }
}

export interface GitResult {
  code: number;
  stdout: string;
  stderr: string;
}

/** Inherited repo overrides (e.g. a daemon started from a hook) would redirect every call. */
const REPO_OVERRIDES = ["GIT_DIR", "GIT_WORK_TREE", "GIT_INDEX_FILE", "GIT_COMMON_DIR", "GIT_PREFIX", "GIT_OBJECT_DIRECTORY"];

function inheritedEnv(): NodeJS.ProcessEnv {
  const env: NodeJS.ProcessEnv = { ...process.env };
  for (const key of REPO_OVERRIDES) delete env[key];
  return env;
}

function gitEnv(extra?: Record<string, string>): NodeJS.ProcessEnv {
  // Optional locks off: `status` must never refresh (rewrite) the user's index.
  return { ...inheritedEnv(), GIT_TERMINAL_PROMPT: "0", GIT_OPTIONAL_LOCKS: "0", LC_ALL: "C", ...extra };
}

/** The owner's environment: no locale or lock override (hooks and signing see what a terminal sees), never an editor. */
function userEnv(extra?: Record<string, string>): NodeJS.ProcessEnv {
  return { ...inheritedEnv(), GIT_TERMINAL_PROMPT: "0", GIT_EDITOR: "true", ...extra };
}

/** Owner actions may run hooks, a signing prompt or a fetch: minutes, not seconds. */
export const USER_GIT_TIMEOUT_MS = 10 * 60_000;

/** After git exits, how long a hook's background job (`npm install &`) may hold git's pipes before the run settles without it. */
const PIPE_GRACE_MS = 500;
/** On a timeout, from SIGTERM (git removes its lock files, its hooks stop) to SIGKILL of whatever is left. */
const KILL_GRACE_MS = 5_000;
/** git runs in a process group of its own, so a timeout reaches its hooks, signing and fetches too (not on Windows). */
const OWN_GROUP = process.platform !== "win32";

/** Following a git run while it lasts: what it writes to stderr (its progress), and a signal that stops it. */
export interface GitWatch {
  onStderr?: (text: string) => void;
  signal?: AbortSignal;
}

/**
 * Spawn git and collect its output; resolves whatever the exit code, rejects only when git cannot be started.
 * Past the timeout, or when `watch.signal` aborts, git's process group gets SIGTERM, then SIGKILL (code -1, a note on
 * stderr). The run settles when git exits (within PIPE_GRACE_MS): a background job a hook started keeps running, and
 * what it writes later is dropped.
 */
function spawnGit(cwd: string, args: string[], env: NodeJS.ProcessEnv, input: string | Buffer | undefined, timeoutMs: number, watch: GitWatch = {}): Promise<GitResult> {
  return new Promise((resolvePromise, reject) => {
    const child = spawn("git", args, { cwd, env, stdio: ["pipe", "pipe", "pipe"], detached: OWN_GROUP, windowsHide: true });
    const out: Buffer[] = [];
    const err: Buffer[] = [];
    let settled = false;
    let stopped = false;
    let drain: NodeJS.Timeout | undefined;
    const stop = () => {
      stopped = true;
      signalGit(child, "SIGTERM");
      setTimeout(() => signalGit(child, "SIGKILL"), KILL_GRACE_MS).unref();
    };
    const timer = setTimeout(stop, timeoutMs);
    if (watch.signal?.aborted) stop();
    else watch.signal?.addEventListener("abort", stop, { once: true });
    const finish = (code: number | null) => {
      if (settled) return;
      settled = true;
      clearTimeout(timer);
      clearTimeout(drain);
      watch.signal?.removeEventListener("abort", stop);
      // Pipes a background job still holds must not keep the process alive.
      for (const pipe of [child.stdout, child.stderr]) (pipe as Partial<Socket>).unref?.();
      const stderr = Buffer.concat(err).toString("utf8");
      const why = watch.signal?.aborted ? "was cancelled" : `was stopped after ${duration(timeoutMs)}`;
      const note = stopped ? `${stderr && !stderr.endsWith("\n") ? "\n" : ""}git ${args[0] ?? ""} ${why}.\n` : "";
      resolvePromise({ code: stopped ? -1 : (code ?? -1), stdout: Buffer.concat(out).toString("utf8"), stderr: stderr + note });
    };
    child.stdout.on("data", (c: Buffer) => {
      if (!settled) out.push(c);
    });
    child.stderr.on("data", (c: Buffer) => {
      if (settled) return;
      err.push(c);
      watch.onStderr?.(c.toString("utf8"));
    });
    child.on("error", (e) => {
      if (settled) return;
      settled = true;
      clearTimeout(timer);
      watch.signal?.removeEventListener("abort", stop);
      reject(new GitError(cwd, args, null, e.message));
    });
    child.on("exit", (code) => {
      // git is done: no timeout or cancel from here on. What it wrote is read within the grace (setImmediate: after a poll).
      clearTimeout(timer);
      watch.signal?.removeEventListener("abort", stop);
      drain = setTimeout(() => setImmediate(() => finish(code)), PIPE_GRACE_MS);
    });
    child.on("close", (code) => finish(code));
    child.stdin.on("error", () => {});
    child.stdin.end(input ?? "");
  });
}

/** Signal git's process group (its hooks and helpers), or git alone without groups; nothing when it has ended. */
function signalGit(child: ChildProcess, signal: NodeJS.Signals): void {
  try {
    if (OWN_GROUP && child.pid) process.kill(-child.pid, signal);
    else child.kill(signal);
  } catch {
    // The group has ended.
  }
}

const duration = (ms: number): string => (ms < 1000 ? `${ms} ms` : ms < 60_000 ? `${Math.round(ms / 1000)} s` : `${Math.round(ms / 60_000)} min`);

/** Run git, never rejecting on a non-zero exit (only when git cannot be started). */
export function runGit(cwd: string, args: string[], opts: { env?: Record<string, string>; input?: string; timeoutMs?: number } = {}): Promise<GitResult> {
  return spawnGit(cwd, args, gitEnv(opts.env), opts.input, opts.timeoutMs ?? 120_000);
}

/**
 * Run git on the owner's behalf (commit, push, stash, switch, worktree add/remove, submodule update, add/restore/apply):
 * the daemon's environment minus repo overrides, `GIT_TERMINAL_PROMPT=0`, `GIT_EDITOR=true`, no locale or lock
 * override, so hooks, signing and every config apply as in a terminal. Never rejects on a non-zero exit (runGit's
 * contract): git's refusal is a result to show (gitOutput). Default timeout 10 minutes.
 */
export function userGit(cwd: string, args: string[], opts: { input?: string | Buffer; timeoutMs?: number; env?: Record<string, string> } & GitWatch = {}): Promise<GitResult> {
  return spawnGit(cwd, args, userEnv(opts.env), opts.input, opts.timeoutMs ?? USER_GIT_TIMEOUT_MS, opts);
}

/**
 * stdout and stderr of a git run (hook output included), joined and trimmed, cut to `max` characters with markers.
 * Cut, stderr keeps its end (git's refusal and a hook's failure come last) and at least half the room; stdout its start.
 */
export function gitOutput(r: GitResult, max = 64 * 1024): string {
  const out = r.stdout.trim();
  const err = r.stderr.trim();
  const text = [out, err].filter(Boolean).join("\n");
  if (text.length <= max) return text;
  const errRoom = Math.min(err.length, Math.max(Math.ceil(max / 2), max - out.length));
  const outRoom = max - errRoom;
  const head = out.length > outRoom ? `${out.slice(0, outRoom).trimEnd()}\n… (cut)` : out;
  const tail = err.length > errRoom ? `… (cut)\n${err.slice(err.length - errRoom).trimStart()}` : err;
  return [head, tail].filter(Boolean).join("\n");
}

// ------------------------------------------------------------------ one owner action at a time

const checkoutQueues = new Map<string, Promise<unknown>>();

/**
 * Run `fn` after the owner actions already queued on this checkout (keyed by its real path): one at a time per
 * checkout. Every write to a checkout on the owner's behalf goes through it (Git panel actions, code saves, ff-base);
 * Apply's landing does not, and meets them at git's index.lock instead (the one that loses says so).
 */
export function inCheckout<T>(path: string, fn: () => Promise<T>): Promise<T> {
  const key = realpathOr(path);
  const next = (checkoutQueues.get(key) ?? Promise.resolve()).catch(() => undefined).then(fn);
  checkoutQueues.set(key, next);
  void next
    .finally(() => {
      if (checkoutQueues.get(key) === next) checkoutQueues.delete(key);
    })
    .catch(() => undefined);
  return next;
}

async function mustGit(cwd: string, args: string[], opts: { env?: Record<string, string>; input?: string; okCodes?: number[] } = {}): Promise<string> {
  const r = await runGit(cwd, args, opts);
  if (!(opts.okCodes ?? [0]).includes(r.code)) throw new GitError(cwd, args, r.code, r.stderr);
  return r.stdout;
}

/** Fails loudly on refs that git would read as options. */
function safeRef(ref: string): string {
  if (!ref || ref.startsWith("-") || /[\0\n]/.test(ref)) throw new GitError("", ["rev-parse", ref], 128, `invalid ref: ${ref}`);
  return ref;
}

export function realpathOr(path: string): string {
  try {
    return realpathSync(path);
  } catch {
    return resolve(path);
  }
}

/** Small LRU-ish cache: drops the oldest entries past `max`. */
class BoundedCache<V> {
  private map = new Map<string, V>();
  private max: number;
  constructor(max: number) {
    this.max = max;
  }
  get(key: string): V | undefined {
    return this.map.get(key);
  }
  set(key: string, value: V): void {
    this.map.delete(key);
    this.map.set(key, value);
    if (this.map.size > this.max) this.map.delete(this.map.keys().next().value as string);
  }
}

interface CheckoutPaths {
  gitDir: string;
  commonDir: string;
  index: string;
  vibeboardIndex: string;
  top: string;
}

/** What the git service needs from the rest of the board module. */
export interface GitDeps {
  project(projectId: Id): Project;
  /** The project's configured apps, or null when the config is missing/invalid. */
  apps(projectId: Id): Record<string, AppConfig> | null;
  affectedScreens(projectId: Id, files: string[]): string[];
  warn?(msg: string, data?: unknown): void;
}

/** A lock on vibeboard's own index older than this was left by a git that died (its `add -A` takes seconds). */
export const STALE_LOCK_MS = 10 * 60_000;

/**
 * Removes `<git dir>/vibeboard-index.lock` when it is older than STALE_LOCK_MS. A git killed mid-write leaves it,
 * and every later `add` into that index then fails ("Another git process seems to be running"), so the checkout's
 * git state stays unknown for good. The index is vibeboard's own copy, never the repo's real index.
 */
export async function removeStaleLock(lock: string, maxAgeMs = STALE_LOCK_MS): Promise<boolean> {
  const info = await stat(lock).catch(() => null);
  if (!info || Date.now() - info.mtimeMs < maxAgeMs) return false;
  await unlink(lock).catch(() => {});
  return true;
}

export class GitServiceImpl implements GitService {
  private deps: GitDeps;
  private paths = new Map<string, CheckoutPaths>();
  private emptyTrees = new Map<string, string>();
  private queues = new Map<string, { tail: Promise<unknown>; queued: Promise<GitState> | null }>();
  private ancestors = new BoundedCache<boolean>(5000);
  private listings = new BoundedCache<string>(500);
  private diffs = new BoundedCache<string[]>(300);
  /** Facts about commits, which never change: a commit's tree, and how a branch relates to its base. */
  private commitTrees = new BoundedCache<string>(500);
  private relations = new BoundedCache<{ mergeBase: string | null; ahead: number; behind: number; files: ChangedFile[] }>(100);
  /** What git status listed when a state was computed. */
  private statusOf = new WeakMap<GitState, StatusEntry[]>();
  /** Submodule paths per tree (.gitmodules at that tree), and per .gitmodules blob. */
  private treeSubmodules = new BoundedCache<string[]>(500);
  private blobSubmodules = new BoundedCache<string[]>(100);
  /** Per checkout, from its newest state: every submodule path, and the checked-out ones under some app's inputs. */
  private seenSubmodules = new Map<string, { all: string[]; inputs: string[] }>();

  constructor(deps: GitDeps) {
    this.deps = deps;
  }

  exec(cwd: string, args: string[], opts?: { env?: Record<string, string>; input?: string; okCodes?: number[] }): Promise<string> {
    return mustGit(cwd, args, opts);
  }

  // ------------------------------------------------------------ state

  /**
   * Serialized per checkout; callers that arrive while a computation is queued share it,
   * so every caller gets a state computed after its call started.
   */
  state(projectId: Id, checkout?: string): Promise<GitState> {
    const project = this.deps.project(projectId);
    const co = realpathOr(checkout ?? project.root);
    const slot = this.slot(co);
    if (slot.queued) return slot.queued;
    const next = slot.tail.then(() => {
      slot.queued = null;
      return this.computeState(co, this.deps.apps(projectId), project.root);
    });
    slot.queued = next;
    slot.tail = next.catch(() => undefined);
    return next;
  }

  private slot(checkout: string): { tail: Promise<unknown>; queued: Promise<GitState> | null } {
    let q = this.queues.get(checkout);
    if (!q) {
      q = { tail: Promise.resolve(), queued: null };
      this.queues.set(checkout, q);
    }
    return q;
  }

  /** Run after every queued state computation of this checkout (they share the vibeboard index). */
  private exclusive<T>(checkout: string, fn: () => Promise<T>): Promise<T> {
    const slot = this.slot(checkout);
    const next = slot.tail.then(fn);
    slot.tail = next.catch(() => undefined);
    return next;
  }

  /** The state of `checkout` with inputs keys for `apps`; never throws (quality "unknown" instead). */
  async computeState(checkout: string, apps: Record<string, AppConfig> | null, mainRoot: string): Promise<GitState> {
    let head: string | null = null;
    let branch: string | null = null;
    try {
      const paths = await this.checkoutPaths(checkout);
      const status = await runGit(checkout, ["status", "--porcelain=v2", "-z", "--branch", "--untracked-files=all", "--ignore-submodules=dirty"]);
      if (status.code !== 0) throw new GitError(checkout, ["status"], status.code, status.stderr);
      const parsed = parsePorcelainV2(status.stdout);
      head = parsed.head;
      branch = parsed.branch;
      const headTree = head ? await this.treeOf(checkout, head) : await this.emptyTree(checkout);
      let tree = headTree;
      let quality: GitState["quality"] = "ok";
      if (parsed.entries.length > 0) {
        const written = await this.writeWorkingTree(checkout, paths, parsed.entries);
        tree = written.tree;
        if (written.skipped > 0) quality = "partial";
      }
      const inputs: Record<string, string> = {};
      const edited = apps && Object.keys(apps).length > 0 ? await this.editedSubmodules(checkout, tree, apps) : new Map<string, string>();
      for (const [appId, app] of Object.entries(apps ?? {})) inputs[appId] = await this.inputsKey(checkout, tree, app, mainRoot, edited);
      const dirtySubmodules = edited.size > 0 ? { dirtySubmodules: [...edited.keys()] } : {};
      const state: GitState = { checkout, head, branch, tree, dirty: tree !== headTree || edited.size > 0, quality, inputs, ...dirtySubmodules, anchor: null, at: now() };
      this.statusOf.set(state, parsed.entries);
      return state;
    } catch (err) {
      this.deps.warn?.(`git state of ${checkout} is unknown`, { error: (err as Error).message });
      return { checkout, head, branch, tree: "", dirty: true, quality: "unknown", inputs: {}, anchor: null, at: now() };
    }
  }

  private async treeOf(cwd: string, commit: string): Promise<string> {
    let tree = this.commitTrees.get(commit);
    if (!tree) this.commitTrees.set(commit, (tree = (await mustGit(cwd, ["rev-parse", `${commit}^{tree}`])).trim()));
    return tree;
  }

  private async checkoutPaths(checkout: string): Promise<CheckoutPaths> {
    const cached = this.paths.get(checkout);
    if (cached) return cached;
    const out = await mustGit(checkout, ["rev-parse", "--path-format=absolute", "--git-dir", "--git-common-dir", "--git-path", "index", "--git-path", "vibeboard-index", "--show-toplevel"]);
    const [gitDir, commonDir, index, vibeboardIndex, top] = out.trim().split("\n");
    const paths = { gitDir, commonDir, index, vibeboardIndex, top };
    this.paths.set(checkout, paths);
    return paths;
  }

  private async emptyTree(cwd: string): Promise<string> {
    const key = (await this.checkoutPaths(cwd)).commonDir;
    let tree = this.emptyTrees.get(key);
    if (!tree) {
      tree = (await mustGit(cwd, ["hash-object", "-t", "tree", "--stdin"], { input: "" })).trim();
      this.emptyTrees.set(key, tree);
    }
    return tree;
  }

  /** `add -A` into the persistent vibeboard index, then `write-tree`. Throws on any failure. */
  private async writeWorkingTree(checkout: string, paths: CheckoutPaths, entries: StatusEntry[]): Promise<{ tree: string; skipped: number }> {
    await this.syncVibeBoardIndex(paths);
    const large = await this.largeUntracked(checkout, entries);
    const env = { GIT_INDEX_FILE: paths.vibeboardIndex };
    const pathspec = [":/", ...large.map((p) => `:(top,exclude,literal)${p}`)];
    await mustGit(checkout, ["-c", "core.fsmonitor=false", "add", "-A", "--", ...pathspec], { env });
    const tree = (await mustGit(checkout, ["write-tree"], { env })).trim();
    if (!/^[0-9a-f]{40,64}$/.test(tree)) throw new GitError(checkout, ["write-tree"], 0, `unexpected output: ${tree}`);
    return { tree, skipped: large.length };
  }

  /** Copy the real index over ours when ours is missing or older (keeps stat data between calls). */
  private async syncVibeBoardIndex(paths: CheckoutPaths): Promise<void> {
    await removeStaleLock(`${paths.vibeboardIndex}.lock`);
    const real = await stat(paths.index).catch(() => null);
    const ours = await stat(paths.vibeboardIndex).catch(() => null);
    if (!real) {
      if (ours) await unlink(paths.vibeboardIndex);
      return;
    }
    if (ours && ours.mtimeMs >= real.mtimeMs) return;
    const tmp = `${paths.vibeboardIndex}.${process.pid}.tmp`;
    await copyFile(paths.index, tmp);
    // Keep the real index's mtime: git trusts an entry's stat data only when the entry is older than the index
    // file, so a fresh mtime would hide a same-size edit made in the second the real index was written.
    await utimes(tmp, real.atime, real.mtime);
    await rename(tmp, paths.vibeboardIndex);
  }

  private async largeUntracked(checkout: string, entries: StatusEntry[]): Promise<string[]> {
    const untracked = entries.filter((e) => e.type === "untracked" && !e.path.endsWith("/")).map((e) => e.path);
    const large: string[] = [];
    for (let i = 0; i < untracked.length; i += 64) {
      const batch = untracked.slice(i, i + 64);
      const sizes = await Promise.all(batch.map((p) => stat(join(checkout, p)).then((s) => s.size, () => 0)));
      sizes.forEach((size, k) => {
        if (size > MAX_UNTRACKED_BYTES) large.push(batch[k]);
      });
    }
    return large;
  }

  /**
   * The app's inputs key for a tree: the listing (mode, blob, path) of every file under the app's
   * input globs plus the content hash of its env files. `ls-tree` does not take glob pathspecs, so
   * the listing is a diff-tree against the empty tree, which yields the same entries.
   */
  async inputsKey(checkout: string, tree: string, app: AppConfig, mainRoot: string, edited?: ReadonlyMap<string, string>): Promise<string> {
    const specs = toPathspecs(app.inputs ?? []);
    const cacheKey = `${tree}\0${specs.join("\0")}`;
    let listing = this.listings.get(cacheKey);
    if (listing === undefined) {
      listing = specs.length === 0 ? "" : await mustGit(checkout, ["diff-tree", "-r", "--no-renames", "-z", await this.emptyTree(checkout), tree, "--", ...specs]);
      if (specs.length > 0) listing += await this.gitlinkListing(checkout, tree, app.inputs ?? [], listing);
      this.listings.set(cacheKey, listing);
    }
    // The working tree of each edited submodule under the inputs (computeState's working state only, never cached).
    const subs = [...(edited ?? [])].filter(([path]) => coversPath(path, app.inputs ?? [])).sort(([a], [b]) => (a < b ? -1 : a > b ? 1 : 0));
    const subPart = subs.length > 0 ? `\0sub\0${subs.map(([path, subTree]) => `${path}\0${subTree}`).join("\0")}` : "";
    const envParts: string[] = [];
    for (const file of app.envFiles ?? []) {
      const content = (await readFile(join(checkout, file)).catch(() => null)) ?? (await readFile(join(mainRoot, file)).catch(() => null));
      envParts.push(`${file}\0${content ? sha256(content) : "missing"}`);
    }
    return sha256(`${listing}${subPart}\0env\0${envParts.join("\n")}`);
  }

  /**
   * The gitlinks of `tree` under the inputs that the diff-tree listing lacks (`libs/ui/**` never lists `libs/ui`),
   * as `ls-tree -z` entries; "" when there are none (repos without submodules: the listing is unchanged).
   */
  private async gitlinkListing(checkout: string, tree: string, inputs: readonly string[], listing: string): Promise<string> {
    const missing = (await this.submodulesAt(checkout, tree)).filter((path) => coversPath(path, inputs) && !listing.includes(`\0${path}\0`));
    if (missing.length === 0) return "";
    const out = await mustGit(checkout, ["ls-tree", "--full-tree", "-z", tree, "--", ...missing], { env: { GIT_LITERAL_PATHSPECS: "1" } });
    const entries = out.split("\0").filter((entry) => entry.startsWith("160000 "));
    return entries.length > 0 ? `${entries.join("\0")}\0` : "";
  }

  /** Submodule paths of a tree, from its .gitmodules (git's own parser); [] without one. Cached by tree and by blob. */
  async submodulesAt(checkout: string, tree: string): Promise<string[]> {
    const cached = this.treeSubmodules.get(tree);
    if (cached) return cached;
    const blob = (await runGit(checkout, ["rev-parse", "--verify", "-q", `${tree}:.gitmodules`])).stdout.trim();
    let paths: string[] = [];
    if (/^[0-9a-f]{40,64}$/.test(blob)) {
      const known = this.blobSubmodules.get(blob);
      if (known) paths = known;
      else {
        // -z: "submodule.<name>.path\n<value>" records, so a path may hold any character.
        const r = await runGit(checkout, ["config", "--blob", blob, "-z", "--get-regexp", "^submodule\\..*\\.path$"]);
        paths = r.code === 0 ? [...new Set(r.stdout.split("\0").map((rec) => rec.slice(rec.indexOf("\n") + 1)).filter((p) => p !== "" && !p.startsWith("/") && !p.split("/").includes("..")))] : [];
        this.blobSubmodules.set(blob, paths);
      }
    }
    this.treeSubmodules.set(tree, paths);
    return paths;
  }

  /**
   * The checked-out submodules of `tree` under some app's inputs that have edits inside, with their own working tree
   * (computeState on the submodule, one level deep; its own vibeboard index lives in its git dir). Remembers what it
   * saw for knownSubmodules and inputSubmodules.
   */
  private async editedSubmodules(checkout: string, tree: string, apps: Record<string, AppConfig>): Promise<Map<string, string>> {
    const all = await this.submodulesAt(checkout, tree);
    const inputs = all.filter((path) => Object.values(apps).some((app) => coversPath(path, app.inputs ?? [])) && existsSync(join(checkout, path, ".git")));
    this.seenSubmodules.set(checkout, { all, inputs });
    const edited = new Map<string, string>();
    for (const path of inputs) {
      const dir = realpathOr(join(checkout, path));
      const sub = await this.exclusive(dir, () => this.computeState(dir, null, dir));
      if (sub.quality === "unknown") this.deps.warn?.(`git state of the submodule ${path} in ${checkout} is unknown`, {});
      else if (sub.dirty) edited.set(path, sub.tree);
    }
    return edited;
  }

  /** Every submodule path of the newest state computed for `checkout` ([] before one): what path matchers treat as folders. */
  knownSubmodules(checkout: string): string[] {
    return this.seenSubmodules.get(realpathOr(checkout))?.all ?? [];
  }

  /** The checked-out submodules under some app's inputs, as of the newest state of `checkout` (the watcher polls their HEADs). */
  inputSubmodules(checkout: string): string[] {
    return this.seenSubmodules.get(realpathOr(checkout))?.inputs ?? [];
  }

  /** Inputs key of a commit or tree-ish (e.g. "<sha>^{tree}"). */
  async inputsKeyAt(checkout: string, treeish: string, app: AppConfig, mainRoot: string): Promise<string> {
    const tree = await this.revParse(checkout, treeish.endsWith("^{tree}") ? treeish : `${treeish}^{tree}`);
    if (!tree) throw new GitError(checkout, ["rev-parse", treeish], 128, `unknown tree: ${treeish}`);
    return this.inputsKey(checkout, tree, app, mainRoot);
  }

  // ------------------------------------------------------------ anchors and snapshots

  async anchor(checkout: string, state: GitState, runId: Id): Promise<string> {
    if (state.quality === "unknown" || !state.tree) throw new GitError(checkout, ["commit-tree"], null, "cannot anchor an unknown git state");
    const ref = `refs/vibeboard/runs/${runId}`;
    // Fixed dates: a retried anchor produces the same commit, so the CAS below is idempotent.
    const env = { ...VIBEBOARD_IDENT, GIT_AUTHOR_DATE: state.at, GIT_COMMITTER_DATE: state.at };
    const args = ["commit-tree", "--no-gpg-sign", state.tree, ...(state.head ? ["-p", state.head] : []), "-m", `vibeboard run ${runId}`];
    const sha = (await mustGit(checkout, args, { env })).trim();
    const r = await runGit(checkout, ["update-ref", ref, sha, ""]);
    if (r.code !== 0) {
      const existing = await this.revParse(checkout, ref);
      if (existing !== sha) throw new GitError(checkout, ["update-ref", ref], r.code, r.stderr);
    }
    return ref;
  }

  async unanchor(checkout: string, runId: Id): Promise<void> {
    const ref = `refs/vibeboard/runs/${runId}`;
    const existing = await this.revParse(checkout, ref);
    if (existing) await mustGit(checkout, ["update-ref", "-d", ref, existing]);
  }

  /**
   * Commit a tree at `ref` with compare-and-swap. `expected` is the value the ref must hold
   * ("" = must not exist); by default the value read just before writing.
   */
  async snapshot(checkout: string, ref: string, message: string, opts: { tree?: string; parent?: string | null; expected?: string } = {}): Promise<{ sha: string; tree: string }> {
    safeRef(ref);
    if (!ref.startsWith("refs/")) throw new GitError(checkout, ["update-ref", ref], null, `snapshot refs must be full refs (refs/...): ${ref}`);
    const co = realpathOr(checkout);
    let tree = opts.tree;
    if (!tree) {
      const state = await this.exclusive(co, () => this.computeState(co, null, co));
      if (state.quality === "unknown") throw new GitError(co, ["write-tree"], null, "could not read the working tree state");
      tree = state.tree;
    }
    const parent = opts.parent === undefined ? await this.revParse(co, "HEAD") : opts.parent;
    const current = await this.revParse(co, ref);
    const expected = opts.expected ?? current ?? "";
    if (current && current === (expected || null)) {
      const same = await this.commitMatches(co, current, tree, parent);
      if (same) return { sha: current, tree };
    }
    const sha = (await mustGit(co, ["commit-tree", "--no-gpg-sign", tree, ...(parent ? ["-p", parent] : []), "-m", message], { env: VIBEBOARD_IDENT })).trim();
    await mustGit(co, ["update-ref", "-m", "vibeboard snapshot", ref, sha, expected]);
    return { sha, tree };
  }

  private async commitMatches(cwd: string, commit: string, tree: string, parent: string | null): Promise<boolean> {
    const r = await runGit(cwd, ["show", "-s", "--format=%T %P", commit]);
    if (r.code !== 0) return false;
    const [t, ...parents] = r.stdout.trim().split(" ").filter(Boolean);
    const resolvedTree = (await this.revParse(cwd, `${tree}^{tree}`)) ?? tree;
    return t === resolvedTree && parents.length === (parent ? 1 : 0) && (!parent || parents[0] === parent);
  }

  // ------------------------------------------------------------ queries

  async branchInfo(projectId: Id, checkout?: string): Promise<BranchInfo> {
    const project = this.deps.project(projectId);
    const co = realpathOr(checkout ?? project.root);
    const state = await this.state(projectId, co);
    const base = project.baseBranch;
    const baseSha = (await this.refCommit(co, `refs/heads/${base}`)) ?? (await this.refCommit(co, `refs/remotes/origin/${base}`));
    const { mergeBase, ahead, behind, files: committed } = state.head && baseSha ? await this.relation(co, baseSha, state.head) : { mergeBase: null, ahead: 0, behind: 0, files: [] };
    const files = [...committed, ...workingFiles(this.statusOf.get(state) ?? [])];
    const affectedScreens = this.deps.affectedScreens(projectId, [...new Set(files.map((f) => f.path))]);
    return { branch: state.branch, head: state.head, base, mergeBase, ahead, behind, dirty: state.dirty, files, affectedScreens };
  }

  private async refCommit(cwd: string, ref: string): Promise<string | null> {
    const read = readRef(cwd, safeRef(ref));
    return read === undefined ? this.revParse(cwd, ref) : read;
  }

  /** How `head` relates to `base` (both commits): where they part, the commits on each side, the files changed on head's. */
  private async relation(cwd: string, base: string, head: string): Promise<{ mergeBase: string | null; ahead: number; behind: number; files: ChangedFile[] }> {
    if (base === head) return { mergeBase: head, ahead: 0, behind: 0, files: [] };
    const key = `${base}..${head}`;
    const known = this.relations.get(key);
    if (known) return known;
    const [mb, counts] = await Promise.all([runGit(cwd, ["merge-base", head, base]), runGit(cwd, ["rev-list", "--left-right", "--count", `${base}...${head}`])]);
    const mergeBase = mb.code === 0 ? mb.stdout.trim() : null;
    const [behind, ahead] = counts.code === 0 ? counts.stdout.trim().split(/\s+/).map(Number) : [0, 0];
    const files: ChangedFile[] = [];
    if (mergeBase && mergeBase !== head) {
      const out = await mustGit(cwd, ["diff-tree", "-r", "-z", "--name-status", "-M", mergeBase, head]);
      for (const f of parseNameStatus(out)) files.push({ path: f.path, kind: f.kind, where: "committed" });
    }
    const relation = { mergeBase, ahead, behind, files };
    if (mb.code === 0 && counts.code === 0) this.relations.set(key, relation);
    return relation;
  }

  async changedBetween(cwd: string, a: string, b: string): Promise<string[]> {
    if (a === b) return [];
    const key = `${a}..${b}`;
    const cached = this.diffs.get(key);
    if (cached) return cached;
    const out = await mustGit(cwd, ["diff-tree", "-r", "--no-renames", "--name-only", "-z", safeRef(a), safeRef(b)]);
    const files = out.split("\0").filter(Boolean);
    this.diffs.set(key, files);
    return files;
  }

  async commitForTree(cwd: string, tree: string): Promise<string | null> {
    if (!tree) return null;
    const r = await runGit(cwd, ["log", "--branches", "HEAD", "--date-order", "-n", "400", "--format=%H %T"]);
    if (r.code !== 0) return null;
    for (const line of r.stdout.split("\n")) {
      const [sha, t] = line.split(" ");
      if (t === tree) return sha;
    }
    return null;
  }

  /** The newest of the last `limit` commits on `ref` whose app inputs key equals `key`. */
  async commitForInputs(cwd: string, ref: string, app: AppConfig, key: string, mainRoot: string, limit = 30): Promise<string | null> {
    const r = await runGit(cwd, ["log", safeRef(ref), "-n", String(limit), "--format=%H %T"]);
    if (r.code !== 0) return null;
    for (const line of r.stdout.split("\n").filter(Boolean)) {
      const [sha, tree] = line.split(" ");
      if ((await this.inputsKey(cwd, tree, app, mainRoot)) === key) return sha;
    }
    return null;
  }

  async worktrees(cwd: string): Promise<GitWorktree[]> {
    return parseWorktrees(await mustGit(cwd, ["worktree", "list", "--porcelain", "-z"]));
  }

  async log(projectId: Id, opts: { ref?: string; limit?: number; path?: string[] } = {}): Promise<CommitRef[]> {
    const project = this.deps.project(projectId);
    const limit = Math.min(Math.max(1, Math.floor(opts.limit ?? 50)), 1000);
    const args = ["log", `--format=${LOG_FORMAT}`, "--decorate=short", "-n", String(limit), safeRef(opts.ref ?? "HEAD"), "--", ...(opts.path ?? [])];
    const r = await runGit(project.root, args);
    if (r.code !== 0) {
      if (/does not have any commits|unknown revision/i.test(r.stderr) && !opts.ref) return [];
      throw new GitError(project.root, args, r.code, r.stderr);
    }
    return parseLog(r.stdout);
  }

  async resolveRef(projectId: Id, ref: string): Promise<string | null> {
    const project = this.deps.project(projectId);
    return this.revParse(project.root, `${safeRef(ref)}^{commit}`);
  }

  async locate(path: string): Promise<{ mainRoot: string; checkout: string } | null> {
    let dir = realpathOr(path);
    const s = await stat(dir).catch(() => null);
    if (s && !s.isDirectory()) dir = dirname(dir);
    const r = await runGit(dir, ["rev-parse", "--path-format=absolute", "--show-toplevel", "--git-common-dir"]).catch(() => null);
    if (!r || r.code !== 0) return null;
    const [checkout, commonDir] = r.stdout.trim().split("\n");
    if (!checkout) return null;
    let mainRoot = basename(commonDir) === ".git" ? dirname(commonDir) : null;
    if (!mainRoot) {
      const list = await this.worktrees(checkout).catch(() => []);
      mainRoot = list[0]?.path ?? checkout;
    }
    return { mainRoot: realpathOr(mainRoot), checkout: realpathOr(checkout) };
  }

  /** `merge-base --is-ancestor` (cached; both sides are immutable commits). */
  async isAncestor(cwd: string, ancestor: string, descendant: string): Promise<boolean> {
    const key = `${ancestor}..${descendant}`;
    const cached = this.ancestors.get(key);
    if (cached !== undefined) return cached;
    const r = await runGit(cwd, ["merge-base", "--is-ancestor", safeRef(ancestor), safeRef(descendant)]);
    const result = r.code === 0;
    if (r.code === 0 || r.code === 1) this.ancestors.set(key, result);
    return result;
  }

  async revParse(cwd: string, ref: string): Promise<string | null> {
    const r = await runGit(cwd, ["rev-parse", "--verify", "-q", safeRef(ref)]);
    return r.code === 0 ? r.stdout.trim() || null : null;
  }

  /** HEAD and branch in one cheap call (the watcher polls this). */
  async headAndBranch(cwd: string): Promise<{ head: string | null; branch: string | null }> {
    const read = readHead(cwd);
    if (read) return read.sha ? { head: read.sha, branch: read.branch } : { head: null, branch: null };
    const r = await runGit(cwd, ["rev-parse", "HEAD", "--abbrev-ref", "HEAD"]);
    if (r.code !== 0) return { head: null, branch: null };
    const [head, branch] = r.stdout.trim().split("\n");
    return { head: head || null, branch: branch && branch !== "HEAD" ? branch : null };
  }
}
