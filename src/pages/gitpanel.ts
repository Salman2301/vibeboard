// A page's git panel. The checkout its actions run in is the newest live task's worktree (work pages), else
// the page's own vibeboard worktree. Actions (DESIGN-pages §8.1, §8.4, §8.7): fetch (remote-tracking refs only),
// update (page worktree → pageCheckout, task → the rebase prompt), a vibeboard stash of a task worktree at
// refs/vibeboard/pages/<page>/stash/<n> (never `git stash`: refs/stash is shared by every worktree), unstash, and
// ff-base after a merge on GitHub. Plus the read-only file explorer: changed files, diffs, tree and file
// content of the page's head; and the commit graph (lazygit-style: HEAD, its upstream and the base branch up to
// the fork point laid out in lanes, local vs pushed) with each commit's files and diffs. Nothing here writes to the main checkout
// except ff-base's `merge --ff-only`, which git refuses when it would overwrite local edits.
import { spawn } from "node:child_process";
import { existsSync } from "node:fs";
import { lstat, open, readdir, unlink } from "node:fs/promises";
import { isAbsolute, join, resolve, sep } from "node:path";
import { HttpError, type Ctx } from "../core/context.ts";
import { now, toJson } from "../core/util.ts";
import type { ChangedFile, FileContent, FileDiff, GitCommitDetail, GitGraph, GitGraphRow, GitRefInfo, GitRefKind, Id, Page, PageFiles, PageGitAction, PageGitInfo, PageTree, Project, Task, TaskState } from "../shared/types.ts";
import { parseNameStatus, parsePorcelainV2, workingFiles } from "../board/git-parse.ts";
import { inCheckout, realpathOr, runGit, type GitResult } from "../board/git.ts";

/** File content and diffs past these sizes are cut. */
export const MAX_FILE_BYTES = 512 * 1024;
export const MAX_DIFF_CHARS = 1_500_000;
/** Binary when a NUL byte shows up this early (git's own heuristic). */
export const BINARY_SNIFF_BYTES = 8000;
const QUIESCE_TIMEOUT_MS = 60_000;
const FETCH_TIMEOUT_MS = 60_000;
/** A task's stash can be taken and restored only while vibeboard is not driving it (capture, apply) and it is not over. */
const STASH_STATES: readonly TaskState[] = ["working", "needs-you", "review", "no-changes"];
/** Hooks off for the resets vibeboard runs in task worktrees (a post-checkout hook must not install or build). */
const NO_HOOKS = ["-c", "core.hooksPath=/dev/null"];
/** Plain text diffs: no colour, no external diff or textconv driver from the repo's config. */
const DIFF_FLAGS = ["--no-color", "--no-ext-diff", "--no-textconv"];

export const stashPrefix = (pageId: Id): string => `refs/vibeboard/pages/${pageId}/stash/`;

/** kv key marking a task held by a stash: turn-end and heal skip it. The value is the JSON string "1". */
export const heldKey = (taskId: Id): string => `task-held:${taskId}`;

export function isHeld(ctx: Ctx, taskId: Id): boolean {
  return ctx.db.prepare("SELECT 1 FROM kv WHERE key = ?").get(heldKey(taskId)) !== undefined;
}

function setHeld(ctx: Ctx, taskId: Id, held: boolean): void {
  if (held) ctx.db.prepare("INSERT INTO kv (key, value, updated_at) VALUES (?, ?, ?) ON CONFLICT(key) DO UPDATE SET value = excluded.value, updated_at = excluded.updated_at").run(heldKey(taskId), toJson("1"), now());
  else ctx.db.prepare("DELETE FROM kv WHERE key = ?").run(heldKey(taskId));
}

// ------------------------------------------------------------------ where a page's git lives

/** Where a page's git lives: what where() answers (checkout.ts workTree() builds on it). */
export interface PageWhere {
  /** The checkout actions run in: the newest live task's worktree, else the page worktree; null = none. */
  checkout: string | null;
  owner: "task" | "page" | null;
  task: Task | null;
  /** Read when there is no checkout: refs/vibeboard/pr/<n>, or the page's branch (local, else origin's). */
  ref: string | null;
  /** The base branch the page is compared with, and the ref it resolves to (local first); null when neither exists. */
  base: string;
  baseRef: string | null;
}

/** The newest live task's worktree (work pages), else the page's own worktree, else the ref to read; plus the base to compare with. */
export async function where(ctx: Ctx, project: Project, page: Page): Promise<PageWhere> {
  const root = project.root;
  const task = page.kind === "work" ? newestLiveTask(ctx, page) : null;
  // A PR task lands on the PR's head branch, so a PR page compares with the base page's branch instead.
  let base = task && !page.pr ? task.targetBranch : project.baseBranch;
  if ((!task || page.pr) && page.basePageId) {
    try {
      base = ctx.services.pages?.get(project.id, page.basePageId).branch ?? base;
    } catch {
      // The base page is gone: compare with the project's base branch.
    }
  }
  const baseRef = (await revParse(root, `refs/heads/${base}`)) ? `refs/heads/${base}` : (await revParse(root, `refs/remotes/origin/${base}`)) ? `refs/remotes/origin/${base}` : null;
  if (task?.worktreePath) return { checkout: task.worktreePath, owner: "task", task, ref: null, base, baseRef };
  if (page.checkout && existsSync(page.checkout)) return { checkout: realpathOr(page.checkout), owner: "page", task: null, ref: null, base, baseRef };
  let ref: string | null = null;
  if (page.pr && (await revParse(root, prRef(page.pr.number)))) ref = prRef(page.pr.number);
  else if (page.branch && isSafeBranch(page.branch)) {
    ref = (await revParse(root, `refs/heads/${page.branch}`)) ? `refs/heads/${page.branch}` : (await revParse(root, `refs/remotes/origin/${page.branch}`)) ? `refs/remotes/origin/${page.branch}` : null;
  }
  return { checkout: null, owner: null, task: null, ref, base, baseRef };
}

/** The page's newest task that is not over and still has its worktree on disk. */
function newestLiveTask(ctx: Ctx, page: Page): Task | null {
  for (const id of [...page.taskIds].reverse()) {
    let task: Task;
    try {
      task = ctx.services.tasks.get(id);
    } catch {
      continue;
    }
    if (["applied", "discarded", "failed"].includes(task.state)) continue;
    if (task.worktreePath && existsSync(task.worktreePath)) return { ...task, worktreePath: realpathOr(task.worktreePath) };
  }
  return null;
}

const prRef = (n: number): string => `refs/vibeboard/pr/${n}`;

/** Why this task's worktree may not be stashed (null: it may). Never the main checkout, never a thread vibeboard did not launch. */
export function stashRefusal(project: Project, task: Task): string | null {
  if (task.mode !== "worktree" || !task.worktreePath) return `Task #${task.number} works in your own checkout: vibeboard never stashes it.`;
  if (realpathOr(task.worktreePath) === realpathOr(project.root)) return `Task #${task.number}'s worktree is the main checkout: vibeboard never stashes it.`;
  // launch and sendComment give the worktree a vibeboard/ branch; a bound thread's worktree is someone else's.
  if (!task.branch?.startsWith("vibeboard/")) return `Task #${task.number} is bound to a T3 thread vibeboard did not launch: stash it in T3.`;
  if (!STASH_STATES.includes(task.state)) return `Task #${task.number} is ${task.state}: try again when it is idle or waiting for you.`;
  return null;
}

// ------------------------------------------------------------------ info

export async function pageGitInfo(ctx: Ctx, project: Project, page: Page): Promise<PageGitInfo> {
  const w = await where(ctx, project, page);
  const root = project.root;
  let head: string | null = null;
  let branch: string | null = null;
  let dirty: ChangedFile[] = [];
  if (w.checkout) {
    const status = await porcelain(w.checkout);
    head = status.head;
    branch = status.branch ?? (w.owner === "page" ? page.branch : null);
    dirty = workingFiles(status.entries);
  } else if (w.ref) {
    head = await revParse(root, w.ref);
    branch = w.ref.startsWith("refs/vibeboard/") ? null : w.ref.replace(/^refs\/(heads|remotes\/origin)\//, "");
  }
  let ahead = 0;
  let behind = 0;
  if (head && w.baseRef) {
    const counts = await runGit(root, ["rev-list", "--left-right", "--count", `${w.baseRef}...${head}`]);
    if (counts.code === 0) [behind, ahead] = counts.stdout.trim().split(/\s+/).map(Number);
  }
  const thread = w.task?.threadId ? (ctx.services.t3?.thread(w.task.threadId) ?? w.task.thread) : null;
  return {
    checkout: w.checkout,
    owner: w.owner,
    branch,
    head,
    base: w.base,
    ahead,
    behind,
    baseBehindRemote: await baseBehindRemote(root, w.base),
    dirty,
    stashes: await listStashes(root, page.id),
    threadWorking: !!thread && (thread.state === "working" || !!thread.activeRunId),
    canStash: w.owner === "task" && !!w.task && stashRefusal(project, w.task) === null && dirty.length > 0,
  };
}

/** Commits origin/<base> has that the local <base> lacks (what ff-base would bring); 0 when either is missing. */
async function baseBehindRemote(root: string, base: string): Promise<number> {
  if (!isSafeBranch(base)) return 0;
  const r = await runGit(root, ["rev-list", "--count", `refs/heads/${base}..refs/remotes/origin/${base}`]);
  return r.code === 0 ? Number(r.stdout.trim()) || 0 : 0;
}

/** This page's stashes, newest first. */
async function listStashes(root: string, pageId: Id): Promise<PageGitInfo["stashes"]> {
  const prefix = stashPrefix(pageId);
  const r = await runGit(root, ["for-each-ref", "--format=%(refname)%00%(contents:subject)%00%(creatordate:iso-strict)", prefix]);
  if (r.code !== 0) return [];
  return r.stdout
    .split("\n")
    .filter(Boolean)
    .map((line) => {
      const [ref, message, createdAt] = line.split("\0");
      return { ref, message, createdAt: createdAt || null };
    })
    .filter((s) => /^\d+$/.test(s.ref.slice(prefix.length)))
    .sort((a, b) => Number(b.ref.slice(prefix.length)) - Number(a.ref.slice(prefix.length)));
}

// ------------------------------------------------------------------ actions

const queues = new Map<string, Promise<unknown>>();

/** One action at a time per key (a page; ff-base: the project). */
function serial<T>(key: string, fn: () => Promise<T>): Promise<T> {
  const next = (queues.get(key) ?? Promise.resolve()).catch(() => undefined).then(fn);
  queues.set(key, next);
  void next
    .finally(() => {
      if (queues.get(key) === next) queues.delete(key);
    })
    .catch(() => undefined);
  return next;
}

export async function pageGitAction(ctx: Ctx, project: Project, page: Page, action: PageGitAction): Promise<PageGitInfo> {
  switch (action) {
    case "fetch":
      await serial(page.id, async () => fetchPage(project, page, await where(ctx, project, page)));
      break;
    case "update":
      await serial(page.id, async () => update(ctx, project, page, await where(ctx, project, page)));
      break;
    case "stash":
      await serial(page.id, async () => stash(ctx, project, page, await where(ctx, project, page)));
      break;
    case "unstash":
      await serial(page.id, async () => unstash(ctx, project, page, await where(ctx, project, page)));
      break;
    case "ff-base":
      // Only to bring in this page's own merge (§8.7); otherwise it would move a base branch the page never changed.
      if (page.pr?.state !== "merged" && page.status !== "merged") {
        throw new HttpError(409, "Fast-forward is for after this page's pull request merged on GitHub.", "not_merged");
      }
      await serial(`ff-base:${project.id}`, async () => ffBase(ctx, project, await where(ctx, project, page)));
      break;
    default:
      throw new HttpError(400, `Unknown git action "${String(action)}" (fetch, update, stash, unstash, ff-base).`, "invalid_action");
  }
  return pageGitInfo(ctx, project, page);
}

/** `git fetch origin` into remote-tracking refs (and the PR's refs/vibeboard/pr/<n>): never a local branch, never tags. */
async function fetchPage(project: Project, page: Page, w: PageWhere): Promise<void> {
  const specs = [trackingSpec(w.base)];
  // The base page shows the main checkout on whatever branch the owner switched it to: that branch's origin one too.
  const branches = new Set([page.branch, page.kind === "explore" && page.base ? await originUpstream(project.root) : null]);
  // Task branches (vibeboard/…) live only here; an environment or PR branch is on origin.
  for (const b of branches) if (b && b !== w.base && isSafeBranch(b) && !b.startsWith("vibeboard/")) specs.push(trackingSpec(b));
  if (page.pr) specs.push(`+refs/pull/${page.pr.number}/head:${prRef(page.pr.number)}`);
  await fetchOrigin(project.root, specs);
}

/** The origin branch the checkout's current branch tracks ("feature/x" of origin/feature/x); null when none or on another remote. */
async function originUpstream(root: string): Promise<string | null> {
  const r = await runGit(root, ["rev-parse", "--abbrev-ref", "--symbolic-full-name", "@{upstream}"]);
  const name = r.code === 0 ? r.stdout.trim() : "";
  return name.startsWith("origin/") ? name.slice("origin/".length) : null;
}

function trackingSpec(branch: string): string {
  if (!isSafeBranch(branch)) throw new HttpError(400, `"${branch}" is not a branch name vibeboard fetches.`, "invalid_branch");
  return `+refs/heads/${branch}:refs/remotes/origin/${branch}`;
}

/** One fetch per refspec, so a branch origin lacks does not sink the others; fails only when none came. */
async function fetchOrigin(root: string, specs: string[]): Promise<void> {
  const remote = await runGit(root, ["remote", "get-url", "origin"]);
  if (remote.code !== 0) throw new HttpError(409, "This repository has no origin remote to fetch from.", "no_origin");
  const failures: string[] = [];
  for (const spec of specs) {
    const r = await runGit(root, ["fetch", "--quiet", "--no-tags", "--no-write-fetch-head", "origin", spec], { timeoutMs: FETCH_TIMEOUT_MS });
    if (r.code !== 0) failures.push(lastLine(r.stderr) || `exit ${r.code}`);
  }
  if (failures.length === specs.length) throw new HttpError(409, `git fetch origin failed: ${failures[0]}`, "fetch_failed");
}

/** Page worktree: fetch and move to the branch's new tip. Task: the rebase prompt for its latest try (there is no pull). */
async function update(ctx: Ctx, project: Project, page: Page, w: PageWhere): Promise<void> {
  if (w.owner === "task" && w.task) {
    const last = w.task.iterations.at(-1);
    if (!last) throw new HttpError(409, `Task #${w.task.number} has no try yet: nothing to rebase.`, "no_try");
    await ctx.services.tasks.askRebase(w.task.id, last.n);
    return;
  }
  if (page.kind === "explore" && page.base) throw new HttpError(409, "The base page shows your own checkout: vibeboard never pulls into it.", "base_page");
  if (page.kind === "explore" && page.worktree) throw new HttpError(409, "This page shows your own worktree: vibeboard never pulls into it.", "worktree_page");
  if (w.owner !== "page" && !page.pr && !(page.kind === "explore" && page.branch)) {
    throw new HttpError(409, "This page has no worktree to update yet.", "no_checkout");
  }
  await ctx.services.runner.pageCheckout(project.id, page.id, { fetch: true });
}

/**
 * Park a task's uncommitted work: hold the task, stop its thread (holdQueue), snapshot the worktree (untracked
 * files included) to refs/vibeboard/pages/<page>/stash/<n>, then reset that worktree to HEAD. Ignored files
 * (node_modules, .env) stay. Held is set first so the interrupted turn's end does not capture a half-reset tree.
 */
async function stash(ctx: Ctx, project: Project, page: Page, w: PageWhere): Promise<void> {
  const task = w.task;
  if (w.owner !== "task" || !task?.worktreePath) throw new HttpError(409, "Stash works on the worktree of a task on this page.", "no_task");
  const refusal = stashRefusal(project, task);
  if (refusal) throw new HttpError(409, refusal, "not_stashable");
  const wt = task.worktreePath;
  const wasHeld = isHeld(ctx, task.id);
  let stashed = false;
  setHeld(ctx, task.id, true);
  try {
    const { t3, tasks, git } = ctx.services;
    if (task.threadId) {
      // A no-op when no run is active; fails (T3 offline) rather than stash under a running agent.
      await t3.interrupt(task.threadId, { holdQueue: true });
      await t3.waitIdle(task.threadId, QUIESCE_TIMEOUT_MS).catch(() => {
        throw new HttpError(409, "The agent did not stop within a minute: stop it in T3 and stash again.", "agent_busy");
      });
    }
    const state = tasks.get(task.id).state;
    if (state === "capturing" || state === "applying") throw new HttpError(409, `Task #${task.number} is ${state}: stash again when it is done.`, "not_stashable");
    const snapshot = await git.state(project.id, wt);
    if (snapshot.quality === "unknown" || !snapshot.tree) throw new HttpError(409, "Could not read the worktree's state, so nothing was stashed.", "git_unknown");
    // Untracked files over 5 MB are not in the snapshot: `clean` would lose them.
    if (snapshot.quality === "partial") throw new HttpError(409, "The worktree has untracked files over 5 MB that a stash cannot keep: move or ignore them first.", "too_large");
    if (!snapshot.dirty) throw new HttpError(409, "The worktree has no changes to stash.", "clean");
    const n = (await listStashes(project.root, page.id)).reduce((max, s) => Math.max(max, Number(s.ref.slice(stashPrefix(page.id).length))), 0) + 1;
    await git.snapshot(wt, `${stashPrefix(page.id)}${n}`, `Stash ${n}: task #${task.number} on ${page.title}`, { tree: snapshot.tree, parent: snapshot.head });
    stashed = true;
    await mustRun(wt, [...NO_HOOKS, "checkout", "-f", "-q", "HEAD"], "checkout");
    await mustRun(wt, ["clean", "-fdq"], "clean");
  } catch (error) {
    if (!wasHeld && !stashed) setHeld(ctx, task.id, false);
    throw error;
  }
}

/**
 * Restore the newest stash into a clean worktree: the files it changed come back as uncommitted edits (untracked
 * ones untracked again, deleted ones deleted), then its ref goes. If HEAD moved since, only stashes that do not
 * touch the files the new commits changed are restored. The task stays held while other stashes remain.
 */
async function unstash(ctx: Ctx, project: Project, page: Page, w: PageWhere): Promise<void> {
  const task = w.task;
  if (w.owner !== "task" || !task?.worktreePath) throw new HttpError(409, "Unstash works on the worktree of a task on this page.", "no_task");
  const refusal = stashRefusal(project, task);
  if (refusal) throw new HttpError(409, refusal, "not_stashable");
  const wt = task.worktreePath;
  const stashes = await listStashes(project.root, page.id);
  const latest = stashes[0];
  if (!latest) throw new HttpError(409, "This page has no stash to restore.", "no_stash");
  const status = await porcelain(wt);
  if (status.entries.length > 0) throw new HttpError(409, "The worktree has changes: stash or discard them before restoring a stash.", "dirty");
  const snap = await revParse(wt, latest.ref);
  const parent = snap ? await revParse(wt, `${snap}^`) : null;
  if (!snap || !parent || !status.head) throw new HttpError(409, `${latest.ref} cannot be read.`, "bad_stash");
  const changes = parseNameStatus(await mustRun(wt, ["diff-tree", "-r", "-z", "--no-renames", "--name-status", parent, snap], "diff-tree"));
  if (status.head !== parent) {
    const moved = new Set((await mustRun(wt, ["diff-tree", "-r", "-z", "--no-renames", "--name-only", parent, status.head], "diff-tree")).split("\0").filter(Boolean));
    const overlap = changes.map((c) => c.path).filter((p) => moved.has(p));
    if (overlap.length) throw new HttpError(409, `Commits since the stash changed ${overlap.slice(0, 5).join(", ")}${overlap.length > 5 ? "…" : ""}: restore it by hand from ${latest.ref}.`, "stash_conflict");
  }
  const restore = changes.filter((c) => c.kind !== "deleted").map((c) => c.path);
  if (restore.length) {
    await mustRun(wt, [...NO_HOOKS, "checkout", snap, "--pathspec-from-file=-", "--pathspec-file-nul"], "checkout", { input: `${restore.join("\0")}\0`, env: { GIT_LITERAL_PATHSPECS: "1" } });
    // Put the index back to HEAD without stat data. `reset` would record the restored files' sizes and mtimes on
    // HEAD's entries, and a modified file of the same size would then look unchanged to git status (and turn-end).
    await mustRun(wt, ["read-tree", "HEAD"], "read-tree");
  }
  for (const c of changes.filter((c) => c.kind === "deleted")) await unlink(join(wt, c.path)).catch(() => undefined);
  await mustRun(project.root, ["update-ref", "-d", latest.ref, snap], "update-ref");
  if (stashes.length === 1) setHeld(ctx, task.id, false);
}

/**
 * After "Merge PR on GitHub": fetch origin/<base>, then fast-forward the local <base> to it: `merge --ff-only
 * --no-autostash` in the checkout that has <base> (git refuses to overwrite local edits), else a CAS update-ref.
 * Refuses when local <base> has commits origin lacks.
 */
async function ffBase(ctx: Ctx, project: Project, w: PageWhere): Promise<void> {
  const root = project.root;
  const base = w.base;
  await fetchOrigin(root, [trackingSpec(base)]);
  const remote = await revParse(root, `refs/remotes/origin/${base}`);
  if (!remote) throw new HttpError(409, `origin has no ${base} branch.`, "no_remote_branch");
  const local = await revParse(root, `refs/heads/${base}`);
  if (!local) throw new HttpError(409, `There is no local ${base} branch to fast-forward.`, "no_branch");
  if (local === remote) return;
  if ((await runGit(root, ["merge-base", "--is-ancestor", local, remote])).code !== 0) {
    throw new HttpError(409, `Local ${base} has commits origin/${base} does not: that is not a fast-forward. Merge or rebase it yourself.`, "not_ff");
  }
  const checkout = (await ctx.services.git.worktrees(root)).find((t) => t.branch === base)?.path ?? null;
  if (checkout) {
    // After the owner's other actions in that checkout (a commit whose hooks still run), not during them.
    const r = await inCheckout(checkout, () => runGit(checkout, ["merge", "--ff-only", "--no-autostash", "--no-edit", remote], { env: { GIT_MERGE_AUTOEDIT: "no" } }));
    if (r.code !== 0) throw new HttpError(409, `git refused to fast-forward ${base} in ${checkout}: ${lastLine(r.stderr) || lastLine(r.stdout)}`, "ff_refused");
  } else {
    const r = await runGit(root, ["update-ref", "-m", `vibeboard: fast-forward ${base} to origin/${base}`, `refs/heads/${base}`, remote, local]);
    if (r.code !== 0) throw new HttpError(409, `${base} moved while fast-forwarding: try again.`, "ff_refused");
  }
  ctx.log.info("pages: fast-forwarded the base branch", { projectId: project.id, base, from: local, to: remote, via: checkout ? "ff-only" : "update-ref" });
}

// ------------------------------------------------------------------ files

interface PageHead {
  w: PageWhere;
  /** The head commit (a task worktree's HEAD; its uncommitted edits are read from disk). */
  sha: string;
  /** Where the base and the head meet; null when they share no history (or there is no base). */
  mergeBase: string | null;
  /** The branch, else the short sha. */
  label: string;
}

async function pageHead(ctx: Ctx, project: Project, page: Page): Promise<PageHead | null> {
  const w = await where(ctx, project, page);
  let sha: string | null = null;
  let branch: string | null = null;
  if (w.checkout) {
    const status = await porcelain(w.checkout);
    sha = status.head;
    branch = status.branch ?? (w.owner === "page" ? page.branch : null);
  } else if (w.ref) {
    sha = await revParse(project.root, w.ref);
    branch = w.ref.startsWith("refs/vibeboard/") ? null : w.ref.replace(/^refs\/(heads|remotes\/origin)\//, "");
  }
  if (!sha) return null;
  const mb = w.baseRef ? await runGit(project.root, ["merge-base", w.baseRef, sha]) : null;
  let mergeBase = mb?.code === 0 ? mb.stdout.trim() || null : null;
  // A PR merged with a merge commit is already inside the base, so base...head is empty: compare with where it
  // branched off instead (the merge commit's first parent).
  if (page.pr && w.baseRef && mergeBase === sha) mergeBase = (await mergedFrom(project.root, w.baseRef, sha)) ?? mergeBase;
  return { w, sha, mergeBase, label: branch ?? sha.slice(0, 7) };
}

/** The merge base of `head` and the first parent of the merge commit on `base` that brought `head` in, if any. */
async function mergedFrom(cwd: string, base: string, head: string): Promise<string | null> {
  // Fetch merge commits and their parents in one git call instead of spawning rev-list per merge.
  const merges = await runGit(cwd, ["rev-list", "--ancestry-path", "--merges", "--reverse", "--parents", `${head}..${base}`]);
  if (merges.code !== 0) return null;
  for (const line of merges.stdout.split("\n").filter(Boolean).slice(0, 200)) {
    const [, first, ...rest] = line.trim().split(" ");
    if (!first || !rest.includes(head)) continue;
    const fork = await runGit(cwd, ["merge-base", first, head]);
    return fork.code === 0 ? fork.stdout.trim() || null : null;
  }
  return null;
}

/** What the change touches: base...head (committed), plus the task worktree's uncommitted files. */
export async function pageFiles(ctx: Ctx, project: Project, page: Page): Promise<PageFiles> {
  const head = await pageHead(ctx, project, page);
  if (!head) return { base: (await where(ctx, project, page)).base, head: "", files: [] };
  const cwd = head.w.checkout ?? project.root;
  const files: ChangedFile[] = [];
  const from = head.mergeBase ?? (await emptyTree(cwd));
  if (from !== head.sha) {
    const out = await mustRun(cwd, ["diff-tree", "-r", "-z", "-M", "--name-status", from, head.sha], "diff-tree");
    for (const f of parseNameStatus(out)) files.push({ path: f.path, kind: f.kind, where: "committed" });
  }
  if (head.w.owner === "task" && head.w.checkout) files.push(...workingFiles((await porcelain(head.w.checkout)).entries));
  return { base: head.w.base, head: head.label, files };
}

/** One file's unified diff from the merge base to the head (a task worktree: to its working tree). */
export async function pageFileDiff(ctx: Ctx, project: Project, page: Page, path: string): Promise<FileDiff> {
  const rel = safePath(path);
  const head = await pageHead(ctx, project, page);
  if (!head) throw new HttpError(409, "This page has no code to compare yet.", "no_head");
  const cwd = head.w.checkout ?? project.root;
  const from = head.mergeBase ?? (await emptyTree(cwd));
  const literal = { env: { GIT_LITERAL_PATHSPECS: "1" } };
  let diff: string;
  if (head.w.owner === "task" && head.w.checkout) {
    diff = await mustRun(cwd, ["diff", ...DIFF_FLAGS, from, "--", rel], "diff", literal);
    const tracked = (await runGit(cwd, ["ls-files", "--error-unmatch", "--", rel], literal)).code === 0;
    if (!diff && !tracked && existsSync(join(cwd, rel))) {
      // An untracked file: its whole content is new (exit 1 = differences found).
      diff = (await runGit(cwd, ["diff", ...DIFF_FLAGS, "--no-index", "--", "/dev/null", rel])).stdout;
    }
  } else {
    diff = await mustRun(cwd, ["diff", ...DIFF_FLAGS, from, head.sha, "--", rel], "diff", literal);
  }
  return fileDiff(rel, diff);
}

/** A diff for the explorer: binary files come back empty, long ones (or ones git was stopped on: cut) cut at MAX_DIFF_CHARS. */
function fileDiff(rel: string, diff: string, cut = false): FileDiff {
  const binary = /^Binary files .* differ$/m.test(diff);
  if (binary) return { path: rel, diff: "", binary };
  if (!cut && diff.length <= MAX_DIFF_CHARS) return { path: rel, diff, binary };
  return { path: rel, diff: `${diff.slice(0, MAX_DIFF_CHARS)}\n… diff truncated (${cut ? "over " : ""}${Math.round(diff.length / 1024)} KB)\n`, binary };
}

/**
 * The checkout whose files the explorer reads from disk (uncommitted edits included): a task's worktree, the main
 * checkout for the base page, the owner's worktree for a worktree page; null: read the head from git.
 */
function diskCheckout(project: Project, page: Page, w: PageWhere): string | null {
  if (w.owner === "task" && w.checkout) return w.checkout;
  if (page.kind === "explore" && page.base) return realpathOr(project.root);
  if (page.worktree && w.owner === "page" && w.checkout) return w.checkout;
  return null;
}

/** One directory of the page's code: the working tree from disk when there is one (ignored files left out), else `git ls-tree` of its head. */
export async function pageTree(ctx: Ctx, project: Project, page: Page, path?: string | null): Promise<PageTree> {
  const rel = safePath(path, { allowRoot: true });
  const head = await pageHead(ctx, project, page);
  if (!head) throw new HttpError(409, "This page has no code to browse yet.", "no_head");
  const disk = diskCheckout(project, page, head.w);
  const entries = disk ? await workingTreeEntries(disk, rel) : await treeEntries(head.w.checkout ?? project.root, head.sha, rel);
  entries.sort((a, b) => (a.type === b.type ? a.path.localeCompare(b.path) : a.type === "dir" ? -1 : 1));
  return { ref: head.label, entries };
}

async function treeEntries(cwd: string, sha: string, rel: string): Promise<PageTree["entries"]> {
  const r = await runGit(cwd, ["ls-tree", "-z", "--long", rel ? `${sha}:${rel}` : `${sha}^{tree}`]);
  if (r.code !== 0) throw new HttpError(404, `No directory ${rel || "/"} at ${sha.slice(0, 7)}.`, "not_found");
  const entries: PageTree["entries"] = [];
  for (const record of r.stdout.split("\0").filter(Boolean)) {
    // <mode> SP <type> SP <object> SP+ <size> TAB <name>
    const tab = record.indexOf("\t");
    const [, type, , size] = record.slice(0, tab).split(/\s+/);
    const name = record.slice(tab + 1);
    // Submodules (commit entries) cannot be browsed here.
    if (type !== "blob" && type !== "tree") continue;
    entries.push({ path: rel ? `${rel}/${name}` : name, type: type === "tree" ? "dir" : "file", size: type === "blob" ? Number(size) : null });
  }
  return entries;
}

async function workingTreeEntries(checkout: string, rel: string): Promise<PageTree["entries"]> {
  const dir = insideOrThrow(checkout, join(checkout, rel));
  const names = await readdir(dir, { withFileTypes: true }).catch(() => {
    throw new HttpError(404, `No directory ${rel || "/"} in the worktree.`, "not_found");
  });
  const children = names.filter((d) => d.name !== ".git").map((d) => ({ path: rel ? `${rel}/${d.name}` : d.name, dir: d.isDirectory() }));
  if (!children.length) return [];
  const check = await runGit(checkout, ["check-ignore", "-z", "--stdin"], { input: children.map((c) => (c.dir ? `${c.path}/` : c.path)).join("\0") + "\0" });
  const ignored = new Set(check.stdout.split("\0").map((p) => p.replace(/\/$/, "")));
  const entries: PageTree["entries"] = [];
  for (const c of children) {
    if (ignored.has(c.path)) continue;
    const size = c.dir ? null : await lstat(join(checkout, c.path)).then((s) => s.size, () => null);
    entries.push({ path: c.path, type: c.dir ? "dir" : "file", size });
  }
  return entries;
}

/** A file of the page's code (from disk when the page has a working tree, see diskCheckout), capped at 512 KB; binary files come back empty. */
export async function pageFile(ctx: Ctx, project: Project, page: Page, path: string): Promise<FileContent> {
  const rel = safePath(path);
  const head = await pageHead(ctx, project, page);
  if (!head) throw new HttpError(409, "This page has no code to read yet.", "no_head");
  let bytes: Buffer;
  let size: number;
  const disk = diskCheckout(project, page, head.w);
  if (disk) {
    const file = insideOrThrow(disk, join(disk, rel));
    const stat = await lstat(file).catch(() => null);
    if (!stat) throw new HttpError(404, `No file ${rel} in the worktree.`, "not_found");
    if (!stat.isFile()) throw new HttpError(400, `${rel} is not a file.`, "not_a_file");
    size = stat.size;
    const handle = await open(file, "r");
    try {
      const buffer = Buffer.alloc(Math.min(size, MAX_FILE_BYTES));
      const { bytesRead } = await handle.read(buffer, 0, buffer.length, 0);
      bytes = buffer.subarray(0, bytesRead);
    } finally {
      await handle.close();
    }
  } else {
    const cwd = head.w.checkout ?? project.root;
    const object = `${head.sha}:${rel}`;
    const type = await runGit(cwd, ["cat-file", "-t", object]);
    if (type.code !== 0) throw new HttpError(404, `No file ${rel} at ${head.label}.`, "not_found");
    if (type.stdout.trim() !== "blob") throw new HttpError(400, `${rel} is not a file.`, "not_a_file");
    size = Number((await mustRun(cwd, ["cat-file", "-s", object], "cat-file")).trim());
    bytes = (await readCapped(cwd, ["cat-file", "blob", object], MAX_FILE_BYTES)).bytes;
  }
  const binary = bytes.subarray(0, BINARY_SNIFF_BYTES).includes(0);
  return { path: rel, content: binary ? "" : bytes.toString("utf8"), binary, truncated: size > MAX_FILE_BYTES };
}

// ------------------------------------------------------------------ commit graph

const GRAPH_LIMIT = 80;
const GRAPH_MAX = 300;
/** Unpushed commits looked for at most; older ones past it show as pushed. */
const LOCAL_SCAN = 5000;
/** sha, parents, author, date, subject: the subject last, it may hold anything but the separators. */
const GRAPH_FORMAT = "%H%x1f%P%x1f%an%x1f%aI%x1f%s%x1e";

export type LaneRow = Pick<GitGraphRow, "lane" | "up" | "down">;

/**
 * Lay out commits (newest first, no parent before its children: `git log --topo-order`) in lanes. `lanes[c]` is the
 * commit column c's line is heading for (null = free). A commit takes the first lane heading for it, else a free or
 * new one; every lane heading for it ends at its dot, the others pass by. Its first parent carries on in its lane,
 * unless a lane to its left already heads there (then it joins that one: lines merge leftwards, so the base's line
 * stays put); further parents join the lane heading for them, else open a free or new one. Down edges: the lines
 * passing by, then one per parent in parent order. Parents past the last commit still get their line down.
 */
export function layoutLanes(commits: { sha: string; parents: string[] }[]): LaneRow[] {
  const lanes: (string | null)[] = [];
  const free = (): number => (lanes.includes(null) ? lanes.indexOf(null) : lanes.length);
  return commits.map(({ sha, parents }) => {
    const up = lanes.flatMap((next, c) => (next === null ? [] : [c]));
    const lane = lanes.includes(sha) ? lanes.indexOf(sha) : free();
    for (const c of up) if (lanes[c] === sha) lanes[c] = null;
    const down = up.filter((c) => lanes[c] !== null).map((c) => ({ from: c, to: c }));
    parents.forEach((parent, i) => {
      let to = lanes.indexOf(parent);
      if (i === 0 && (to === -1 || to > lane)) to = lane;
      else if (to === -1) to = free();
      lanes[to] = parent;
      down.push({ from: lane, to });
    });
    while (lanes.length && lanes[lanes.length - 1] === null) lanes.pop();
    return { lane, up, down };
  });
}

interface GraphSource {
  w: PageWhere;
  /** The checkout read, uncommitted work included: the page's, else the main checkout for the base page. */
  checkout: string | null;
  /** Where git runs: the checkout, else the main checkout (every worktree shares refs and objects). */
  cwd: string;
  head: string | null;
  branch: string | null;
  working: ChangedFile[] | null;
  /** The head's upstream: the rev git reads it by (`@{u}`, `<branch>@{u}`) and its name ("origin/fix/x"). */
  upstream: { rev: string; name: string } | null;
}

async function graphSource(ctx: Ctx, project: Project, page: Page): Promise<GraphSource> {
  const w = await where(ctx, project, page);
  // The base page is the main checkout's board: its graph is that checkout's, whatever branch it is on.
  const checkout = w.checkout ?? (page.kind === "explore" && page.base ? realpathOr(project.root) : null);
  const cwd = checkout ?? project.root;
  if (checkout) {
    const status = await porcelain(checkout);
    // A page worktree is detached (pagecheckout.ts): its branch's upstream stands in for HEAD's.
    const pageBranch = !status.branch && w.owner === "page" && page.branch && isSafeBranch(page.branch) ? page.branch : null;
    const upstream = !status.head ? null : pageBranch ? await branchUpstream(cwd, pageBranch) : await upstreamOf(cwd, "@{u}");
    return { w, checkout, cwd, head: status.head, branch: status.branch ?? (w.owner === "page" ? page.branch : null), working: workingFiles(status.entries), upstream };
  }
  const head = w.ref ? await revParse(cwd, w.ref) : null;
  if (!w.ref || !head) return { w, checkout, cwd, head: null, branch: null, working: null, upstream: null };
  const local = w.ref.startsWith("refs/heads/") ? w.ref.slice("refs/heads/".length) : null;
  return {
    w,
    checkout,
    cwd,
    head,
    branch: w.ref.startsWith("refs/vibeboard/") ? null : w.ref.replace(/^refs\/(heads|remotes\/origin)\//, ""),
    working: null,
    upstream: local ? await upstreamOf(cwd, `${local}@{u}`) : null,
  };
}

async function upstreamOf(cwd: string, rev: string): Promise<GraphSource["upstream"]> {
  const r = await runGit(cwd, ["rev-parse", "--abbrev-ref", "--symbolic-full-name", rev]);
  const name = r.code === 0 ? r.stdout.trim() : "";
  return name ? { rev, name } : null;
}

/** A branch's upstream (`<branch>@{u}`); with no local branch, origin's branch of that name. */
async function branchUpstream(cwd: string, branch: string): Promise<GraphSource["upstream"]> {
  if (await revParse(cwd, `refs/heads/${branch}`)) return upstreamOf(cwd, `${branch}@{u}`);
  const remote = `refs/remotes/origin/${branch}`;
  return (await revParse(cwd, remote)) ? { rev: remote, name: `origin/${branch}` } : null;
}

/**
 * The page's commit graph: the working tree's files, then the commits of HEAD (else the page's ref), its upstream
 * and the base branch up to the fork point, newest first, decorated and laid out in lanes. limit: 1–300.
 */
export async function pageGitGraph(ctx: Ctx, project: Project, page: Page, limit?: number): Promise<GitGraph> {
  const count = limit !== undefined && Number.isFinite(limit) ? Math.min(GRAPH_MAX, Math.max(1, Math.floor(limit))) : GRAPH_LIMIT;
  const src = await graphSource(ctx, project, page);
  const { cwd, head, upstream } = src;
  let ahead = 0;
  let behind = 0;
  if (head && upstream) {
    const counts = await runGit(cwd, ["rev-list", "--left-right", "--count", `${upstream.rev}...${head}`]);
    if (counts.code === 0) [behind, ahead] = counts.stdout.trim().split(/\s+/).map(Number);
  }
  // The base only as far as the fork point: its newer commits would sit above HEAD. No head: the base itself.
  const fork = head && src.w.baseRef ? await runGit(cwd, ["merge-base", head, src.w.baseRef]) : null;
  const base = head ? (fork?.code === 0 ? fork.stdout.trim() || null : null) : src.w.baseRef;
  const tips = [...new Set([head, upstream?.rev, base].filter((t): t is string => !!t))];
  let rows: GitGraphRow[] = [];
  let hasMore = false;
  if (tips.length) {
    const out = await mustRun(cwd, ["log", "--topo-order", "--no-show-signature", "--no-color", `--format=${GRAPH_FORMAT}`, `--max-count=${count + 1}`, ...tips, "--"], "log");
    const commits = out
      .split("\x1e")
      .map((rec) => rec.replace(/^\n/, ""))
      .filter((rec) => rec !== "")
      .map((rec) => {
        const [sha, parents, author, date, subject] = rec.split("\x1f");
        return { sha, parents: parents ? parents.split(" ") : [], author, date, subject };
      });
    hasMore = commits.length > count;
    const shown = commits.slice(0, count);
    const [refs, local] = await Promise.all([decorations(cwd, src.w.baseRef), localCommits(cwd, tips)]);
    // HEAD only where there is a checkout; a page read from a ref has none.
    if (src.checkout && head) refs.set(head, [{ name: "HEAD", kind: "head" }, ...(refs.get(head) ?? [])]);
    const lanes = layoutLanes(shown);
    rows = shown.map((c, i) => ({ ...c, refs: refs.get(c.sha) ?? [], state: local.has(c.sha) ? "local" : "pushed", ...lanes[i] }));
  }
  return { checkout: src.checkout, branch: src.branch, head, upstream: upstream?.name ?? null, ahead, behind, base: src.w.base, working: src.working, rows, hasMore };
}

/** sha → its local branches (the page's base: kind "base"), remote branches and tags. refs/vibeboard, refs/stash and the like are left out. */
async function decorations(cwd: string, baseRef: string | null): Promise<Map<string, GitGraphRow["refs"]>> {
  const refs = new Map<string, GitGraphRow["refs"]>();
  const r = await runGit(cwd, ["for-each-ref", "--format=%(objectname)%00%(*objectname)%00%(refname)", "refs/heads", "refs/remotes", "refs/tags"]);
  if (r.code !== 0) return refs;
  for (const line of r.stdout.split("\n").filter(Boolean)) {
    const [object, peeled, refname] = line.split("\0");
    if (refname.startsWith("refs/remotes/") && refname.endsWith("/HEAD")) continue;
    const kind: GitRefKind = refname === baseRef ? "base" : refname.startsWith("refs/heads/") ? "branch" : refname.startsWith("refs/remotes/") ? "remote" : "tag";
    // An annotated tag names its tag object: the commit is the peeled one.
    const sha = peeled || object;
    refs.set(sha, [...(refs.get(sha) ?? []), { name: refname.replace(/^refs\/(heads|remotes|tags)\//, ""), kind }]);
  }
  return refs;
}

/** What is on the remote: its remote-tracking branches and the PR heads fetched from it (refs/vibeboard/pr/<n>). */
const ON_REMOTE = ["--remotes", "--glob=refs/vibeboard/pr/*"];

/** The commits of `tips` nothing on the remote has: not pushed yet. */
async function localCommits(cwd: string, tips: string[]): Promise<Set<string>> {
  const r = await runGit(cwd, ["rev-list", `--max-count=${LOCAL_SCAN}`, ...tips, "--not", ...ON_REMOTE, "--"]);
  return new Set(r.code === 0 ? r.stdout.split("\n").filter(Boolean) : []);
}

/** One commit of the page's repository: its message, and the files it changed since its first parent. */
export async function pageCommit(ctx: Ctx, project: Project, page: Page, sha: string): Promise<GitCommitDetail> {
  const cwd = (await where(ctx, project, page)).checkout ?? project.root;
  const commit = await commitSha(cwd, sha);
  const out = await mustRun(cwd, ["log", "-1", "--no-show-signature", "--no-color", "--format=%P%x1f%an%x1f%aI%x1f%s%x1f%b", commit, "--"], "log");
  const [parentList, author, date, subject, ...body] = out.split("\x1f");
  const parents = parentList ? parentList.split(" ") : [];
  const from = parents[0] ?? (await emptyTree(cwd));
  const changed = parseNameStatus(await mustRun(cwd, ["diff-tree", "-r", "-z", "-M", "--name-status", from, commit], "diff-tree"));
  // Any commit it has that nothing on the remote has means it is not pushed.
  const local = await runGit(cwd, ["rev-list", "-n", "1", commit, "--not", ...ON_REMOTE, "--"]);
  return {
    sha: commit,
    parents,
    subject,
    body: body.join("\x1f").trim(),
    author,
    date,
    state: local.code === 0 && local.stdout.trim() ? "local" : "pushed",
    files: changed.map((f) => ({ path: f.path, kind: f.kind, where: "committed" })),
  };
}

/**
 * One file's diff in a commit, against its first parent (a root commit: the empty tree). A renamed file is diffed
 * from its old path, so a pure rename shows no lines. Read capped: history can hold huge text files.
 */
export async function pageCommitDiff(ctx: Ctx, project: Project, page: Page, sha: string, path: string): Promise<FileDiff> {
  const rel = safePath(path);
  const cwd = (await where(ctx, project, page)).checkout ?? project.root;
  const commit = await commitSha(cwd, sha);
  const from = (await revParse(cwd, `${commit}^`)) ?? (await emptyTree(cwd));
  // R<score> NUL old NUL new NUL, per rename.
  const renames = (await mustRun(cwd, ["diff-tree", "-r", "-z", "-M", "--diff-filter=R", "--name-status", from, commit], "diff-tree")).split("\0");
  const i = renames.findIndex((p, k) => k % 3 === 2 && p === rel);
  const paths = i > 0 ? [renames[i - 1], rel] : [rel];
  const r = await readCapped(cwd, ["diff", "-M", ...DIFF_FLAGS, from, commit, "--", ...paths], MAX_DIFF_CHARS, { GIT_LITERAL_PATHSPECS: "1" });
  if (r.code !== 0 && !r.truncated) throw new HttpError(409, `git diff failed: ${lastLine(r.stderr) || `exit ${r.code}`}`, "git_failed");
  return fileDiff(rel, r.bytes.toString("utf8"), r.truncated);
}

/** The full sha of a commit given as 4–64 hex digits; 404 for anything else (a ref name, a tree, an unknown sha). */
async function commitSha(cwd: string, sha: string): Promise<string> {
  if (!sha) throw new HttpError(400, "sha is required", "invalid_sha");
  const missing = new HttpError(404, `No commit ${sha.slice(0, 64)} in this repository.`, "not_found");
  if (!/^[0-9a-f]{4,64}$/i.test(sha)) throw missing;
  const type = await runGit(cwd, ["cat-file", "-t", sha]);
  if (type.code !== 0 || type.stdout.trim() !== "commit") throw missing;
  const full = await revParse(cwd, sha);
  // git reads a hex-looking ref name ("2024", "cafe") before an object id: only a sha of the commit itself counts.
  if (!full || !full.startsWith(sha.toLowerCase())) throw missing;
  return full;
}

// ------------------------------------------------------------------ editor and refs

/**
 * Open a file (or folder) through T3's shell.openInEditor. A relative path is taken from the page's checkout
 * (else the main checkout); any path must resolve inside the page's or task's checkout or the main checkout.
 */
export async function openInEditor(ctx: Ctx, project: Project, page: Page | null, input: { path: string; line?: number; reveal?: boolean; editor?: string }): Promise<void> {
  const roots = [realpathOr(project.root)];
  if (page) {
    const w = await where(ctx, project, page);
    if (w.checkout) roots.unshift(realpathOr(w.checkout));
  }
  const target = isAbsolute(input.path) ? resolve(input.path) : join(roots[0], safePath(input.path, { allowRoot: true }));
  if (!existsSync(target)) throw new HttpError(404, `${input.path} does not exist.`, "not_found");
  const real = realpathOr(target);
  if (!roots.some((root) => isInside(root, real))) throw new HttpError(400, "vibeboard opens only files inside this page's checkout or the project.", "outside_checkout");
  const t3 = ctx.services.t3;
  if (!t3.status().connected) throw new HttpError(503, "T3 is not connected: it opens files in your editor.", "t3_offline");
  await t3.openInEditor(real, { editor: input.editor, line: input.line, reveal: input.reveal });
}

/** Branches for pickers: T3's vcs.listRefs, else local git (refs/heads, refs/remotes). */
export async function gitRefs(ctx: Ctx, project: Project, query?: string | null): Promise<GitRefInfo[]> {
  const q = query?.trim() ?? "";
  const t3 = ctx.services.t3;
  if (t3?.status().connected) {
    try {
      return (await t3.listRefs(project.root, q || undefined)).map((r) => ({ name: r.name, current: r.current, isRemote: r.isRemote }));
    } catch (error) {
      ctx.log.debug("pages: T3 could not list branches, reading git", { error: (error as Error).message });
    }
  }
  const r = await runGit(project.root, ["for-each-ref", "--sort=-committerdate", "--format=%(HEAD)%00%(refname)", "refs/heads", "refs/remotes"]);
  if (r.code !== 0) throw new HttpError(409, `git could not list branches: ${lastLine(r.stderr)}`, "git_failed");
  const needle = q.toLowerCase();
  const refs: GitRefInfo[] = [];
  for (const line of r.stdout.split("\n").filter(Boolean)) {
    const [head, refname] = line.split("\0");
    if (refname.endsWith("/HEAD")) continue;
    const isRemote = refname.startsWith("refs/remotes/");
    const name = refname.replace(/^refs\/(heads|remotes)\//, "");
    if (needle && !name.toLowerCase().includes(needle)) continue;
    refs.push({ name, current: head === "*", isRemote });
    if (refs.length >= 200) break;
  }
  return refs;
}

// ------------------------------------------------------------------ helpers

/**
 * True for a path part that is, or that a file system may fold onto, `.git`: any case, Unicode-compatible forms,
 * ignorable code points (HFS+), trailing dots and spaces, and the 8.3 name `git~1` (NTFS), as git itself refuses.
 */
export function isGitName(part: string): boolean {
  const folded = part
    .normalize("NFKC")
    .replace(/\p{Default_Ignorable_Code_Point}/gu, "")
    .toLowerCase()
    .replace(/[. ]+$/, "");
  return folded === ".git" || folded === "git~1";
}

/**
 * A repo-relative path from a request: no absolute paths, no `..`, no `.git`; "" only when allowRoot.
 * Throws HttpError(400).
 */
export function safePath(input: string | null | undefined, opts: { allowRoot?: boolean } = {}): string {
  const raw = input ?? "";
  if (/[\0\r\n]/.test(raw)) throw new HttpError(400, "Invalid path.", "invalid_path");
  if (raw.startsWith("/") || raw.startsWith("\\") || /^[A-Za-z]:/.test(raw)) throw new HttpError(400, "Give a path relative to the repository.", "invalid_path");
  const parts = raw.split(/[\\/]/).filter((p) => p !== "" && p !== ".");
  if (parts.includes("..")) throw new HttpError(400, "Paths may not leave the repository (..).", "invalid_path");
  if (parts.some(isGitName)) throw new HttpError(400, "vibeboard does not read inside .git.", "invalid_path");
  if (!parts.length && !opts.allowRoot) throw new HttpError(400, "path is required", "invalid_path");
  return parts.join("/");
}

/** A branch name vibeboard may put in a refspec. */
function isSafeBranch(branch: string): boolean {
  return /^[\w][\w./-]*$/.test(branch) && !branch.includes("..") && !branch.endsWith("/") && !branch.endsWith(".lock");
}

function isInside(root: string, path: string): boolean {
  return path === root || path.startsWith(root.endsWith(sep) ? root : `${root}${sep}`);
}

/** The real path of `path`, refused (400) when a symlink takes it out of `root`. */
export function insideOrThrow(root: string, path: string): string {
  const real = realpathOr(path);
  if (!isInside(realpathOr(root), real)) throw new HttpError(400, "That path leads outside the worktree.", "outside_checkout");
  return real;
}

async function porcelain(checkout: string): Promise<ReturnType<typeof parsePorcelainV2>> {
  const r = await runGit(checkout, ["status", "--porcelain=v2", "-z", "--branch", "--untracked-files=all", "--ignore-submodules=dirty"]);
  if (r.code !== 0) throw new HttpError(409, `git status failed in ${checkout}: ${lastLine(r.stderr)}`, "git_failed");
  return parsePorcelainV2(r.stdout);
}

async function revParse(cwd: string, ref: string): Promise<string | null> {
  const r = await runGit(cwd, ["rev-parse", "--verify", "-q", `${ref}^{commit}`]);
  return r.code === 0 ? r.stdout.trim() || null : null;
}

async function emptyTree(cwd: string): Promise<string> {
  return (await mustRun(cwd, ["hash-object", "-t", "tree", "--stdin"], "hash-object", { input: "" })).trim();
}

async function mustRun(cwd: string, args: string[], what: string, opts: { env?: Record<string, string>; input?: string } = {}): Promise<string> {
  const r: GitResult = await runGit(cwd, args, opts);
  if (r.code !== 0) throw new HttpError(409, `git ${what} failed: ${lastLine(r.stderr) || `exit ${r.code}`}`, "git_failed");
  return r.stdout;
}

function lastLine(text: string): string {
  return text.trim().split("\n").filter(Boolean).slice(-1)[0]?.trim() ?? "";
}

/**
 * git's stdout as bytes, stopped once more than `max` bytes came (blobs and diffs can be large): truncated then.
 * code is git's exit code (not meaningful once truncated: git was killed).
 */
export function readCapped(cwd: string, args: string[], max: number, extraEnv: Record<string, string> = {}): Promise<{ bytes: Buffer; truncated: boolean; code: number; stderr: string }> {
  return new Promise((resolvePromise, reject) => {
    const env: NodeJS.ProcessEnv = { ...process.env, GIT_TERMINAL_PROMPT: "0", GIT_OPTIONAL_LOCKS: "0", ...extraEnv };
    // Inherited repo overrides would redirect the read (as in board/git.ts).
    for (const key of ["GIT_DIR", "GIT_WORK_TREE", "GIT_INDEX_FILE", "GIT_COMMON_DIR"]) delete env[key];
    const child = spawn("git", args, { cwd, env, stdio: ["ignore", "pipe", "pipe"], windowsHide: true });
    const chunks: Buffer[] = [];
    const err: Buffer[] = [];
    let size = 0;
    child.stdout.on("data", (chunk: Buffer) => {
      if (size > max) return;
      chunks.push(chunk);
      size += chunk.length;
      if (size > max) child.kill();
    });
    child.stderr.on("data", (chunk: Buffer) => err.push(chunk));
    child.on("error", reject);
    child.on("close", (code) => resolvePromise({ bytes: Buffer.concat(chunks).subarray(0, max), truncated: size > max, code: code ?? -1, stderr: Buffer.concat(err).toString("utf8") }));
  });
}
