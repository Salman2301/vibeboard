// The project's worktrees (docs/plans/git-and-code.md, step A3; decision 7 and "Smaller decisions"): every
// `git worktree list` entry labelled by whose it is, a new worktree for a branch (beside the repo by default), the
// board of one (its worktree page), and removal with the refusals that keep other owners' worktrees safe. Project
// level: the main checkout's git runs them, as the owner's own git (userGit), one at a time with its other actions.
//
// Whose a worktree is, first match wins: the main checkout · inside vibeboard's pages dir: a page worktree (vibeboard
// resets it; archive its page instead) · another of vibeboard's own (a warm checkout captures run in, a temporary verify
// worktree, anything in vibeboard's home): "vibeboard", never removed from here · a task's worktreePath (tasks.list,
// live and ended): "task" when vibeboard named its branch (vibeboard/…), else "t3-bound" (a T3 thread bound to the
// task) · a T3 thread's worktree (one of T3's threads, or any folder under ~/.t3/worktrees) · else the owner's own
// ("user"). `pageId` is the board that shows it: the base page, the page, its worktree page once opened, else a task's
// work page.
import { existsSync, readdirSync, statSync } from "node:fs";
import { homedir } from "node:os";
import { basename, dirname, isAbsolute, join } from "node:path";
import { HttpError, type Ctx } from "../core/context.ts";
import { now } from "../core/util.ts";
import { realpathOr, runGit, userGit } from "../board/git.ts";
import { parsePorcelainV2 } from "../board/git-parse.ts";
import { isInside, realOrNearest, vibeboardCheckout } from "../runner/pagecheckout.ts";
import type { Author, GitActionResult, GitWorktree, Page, Project, Task, WorktreeAdded, WorktreeEntry, WorktreeKind } from "../shared/types.ts";
import { inCheckout, mainWorkTree } from "./checkout.ts";
import { branchName, gitmodules } from "./gitrefs.ts";
import { confirmed, result, revParse } from "./gitwork.ts";

/** Worktrees whose status is read at once (dirty, ahead / behind). */
const STATUS_CONCURRENCY = 4;
const STATUS_TIMEOUT_MS = 30_000;
const FINAL_STATES: readonly Task["state"][] = ["applied", "discarded", "failed"];
/** git's refusals of a remove that --force overrides (English git; state decides too, see removeWorktree). */
const FORCE_HINT = /modified or untracked files|use --force|containing submodules/i;

// ------------------------------------------------------------------ list

/** Every worktree of the project (bare entries left out), labelled, with dirty and ahead / behind from a quick status. */
export async function listWorktrees(ctx: Ctx, project: Project): Promise<WorktreeEntry[]> {
  return (await labelled(ctx, project)).map((l) => l.entry);
}

/** The worktrees with, for each that may not be removed, the HTTP code of that refusal. */
async function labelled(ctx: Ctx, project: Project): Promise<{ entry: WorktreeEntry; refusal: Refusal | null }[]> {
  const list = (await ctx.services.git.worktrees(project.root)).filter((w) => !w.bare);
  const owners = ownersOf(ctx, project);
  const out = list.map((w) => {
    const entry = classify(owners, w);
    const refused = refusal(entry, owners);
    entry.removeRefusal = refused?.reason ?? null;
    return { entry, refusal: refused };
  });
  await mapLimit(out, STATUS_CONCURRENCY, async ({ entry }) => Object.assign(entry, await quickStatus(entry)));
  return out;
}

interface Owners {
  main: string;
  home: string;
  projectId: string;
  base: Page | null;
  pages: Page[];
  /** Real worktree path → its task (a live one before ended ones, then the newest). */
  tasks: Map<string, Task>;
  /** Real worktree paths of T3's threads; null while T3 is not connected. Folders under t3Dir are T3's either way. */
  threads: Set<string> | null;
  t3Dir: string;
  forTask(taskId: string): Page | null;
}

function ownersOf(ctx: Ctx, project: Project): Owners {
  const pages = ctx.services.pages;
  let all: Page[] = [];
  let base: Page | null = null;
  try {
    all = pages?.list(project.id, undefined, { archived: true }) ?? [];
    base = pages?.basePage(project.id) ?? null;
  } catch (error) {
    ctx.log.debug("worktrees: could not read the pages", { error: (error as Error).message });
  }
  const tasks = new Map<string, Task>();
  let list: Task[] = [];
  try {
    list = ctx.services.tasks?.list(project.id) ?? [];
  } catch {
    list = [];
  }
  const rank = (t: Task) => (FINAL_STATES.includes(t.state) ? 0 : 1);
  for (const task of list) {
    if (task.mode !== "worktree" || !task.worktreePath) continue;
    const key = realpathOr(task.worktreePath);
    const known = tasks.get(key);
    if (!known || rank(task) > rank(known) || (rank(task) === rank(known) && task.createdAt > known.createdAt)) tasks.set(key, task);
  }
  let threads: Set<string> | null = null;
  const t3 = ctx.services.t3;
  try {
    if (t3?.status().connected) threads = new Set(t3.threads().flatMap((t) => (t.worktreePath ? [realpathOr(t.worktreePath)] : [])));
  } catch {
    threads = null;
  }
  return {
    main: realpathOr(project.root),
    home: ctx.home,
    projectId: project.id,
    base,
    pages: all,
    tasks,
    threads,
    t3Dir: join(homedir(), ".t3", "worktrees"),
    forTask: (taskId) => {
      try {
        return pages?.forTask(taskId) ?? null;
      } catch {
        return null;
      }
    },
  };
}

function classify(owners: Owners, w: GitWorktree): WorktreeEntry {
  const path = realpathOr(w.path);
  const entry: WorktreeEntry = {
    path,
    branch: w.branch,
    head: w.head,
    detached: w.detached,
    locked: w.locked,
    prunable: w.prunable,
    kind: "user",
    label: "your worktree",
    taskId: null,
    taskNumber: null,
    pageId: null,
    pageSlug: null,
    dirty: null,
    ahead: null,
    behind: null,
    removeRefusal: null,
  };
  const board = (page: Page | null | undefined) => {
    entry.pageId = page?.id ?? null;
    entry.pageSlug = page?.slug ?? null;
  };
  const own = owners.pages.find((p) => p.worktree && p.checkout !== null && realpathOr(p.checkout) === path) ?? null;
  const vibeboards = path === owners.main ? null : vibeboardCheckout(owners.home, owners.projectId, path);
  if (path === owners.main) {
    set(entry, "main", "main checkout");
    board(owners.base);
  } else if (vibeboards === "page") {
    const page = owners.pages.find((p) => p.id === basename(path)) ?? null;
    set(entry, "page", `vibeboard page ${page?.slug ?? basename(path)}`);
    board(page);
  } else if (vibeboards) {
    set(entry, "vibeboard", vibeboards === "warm" ? "vibeboard warm checkout" : vibeboards === "verify" ? "vibeboard verify worktree" : "vibeboard checkout");
  } else if (owners.tasks.has(path)) {
    const task = owners.tasks.get(path) as Task;
    const ended = FINAL_STATES.includes(task.state) ? ` (${task.state})` : "";
    const named = task.branch?.startsWith("vibeboard/") === true;
    set(entry, named ? "task" : "t3-bound", named ? `Task #${task.number}${ended}` : `Task #${task.number} (T3 thread)${ended}`);
    entry.taskId = task.id;
    entry.taskNumber = task.number;
    board(own ?? owners.forTask(task.id));
  } else if (owners.threads?.has(path) || isInside(path, owners.t3Dir)) {
    set(entry, "t3", "T3 thread");
    board(own);
  } else board(own);
  return entry;
}

function set(entry: WorktreeEntry, kind: WorktreeKind, label: string): void {
  entry.kind = kind;
  entry.label = label;
}

interface Refusal {
  reason: string;
  code: string;
}

/** Why Remove is refused, and its HTTP code (null: it may be removed). */
function refusal(entry: WorktreeEntry, owners: Owners): Refusal | null {
  if (entry.kind === "main") return { reason: "This is the main checkout: it is never removed from the board.", code: "main_checkout" };
  if (entry.kind === "page") return { reason: "vibeboard keeps this worktree for its page: archive the page instead.", code: "page_worktree" };
  if (entry.kind === "vibeboard") return { reason: "vibeboard keeps this checkout for its captures and removes it itself: it is not one of your worktrees.", code: "vibeboard_worktree" };
  const task = entry.taskId ? [...owners.tasks.values()].find((t) => t.id === entry.taskId) : null;
  if (task && !FINAL_STATES.includes(task.state)) return { reason: `Task #${task.number} works in this worktree: apply or discard Task #${task.number} first.`, code: "task_worktree" };
  if (entry.kind === "t3" || entry.kind === "t3-bound") return { reason: "A T3 thread works in this worktree: remove it in T3.", code: "t3_worktree" };
  if (entry.locked) return { reason: `This worktree is locked${entry.locked === "locked" ? "" : ` (${entry.locked})`}: unlock it first (git worktree unlock).`, code: "locked" };
  return null;
}

/** dirty and ahead / behind from `git status --porcelain=v2 --branch` in the worktree; nulls when its folder is missing. */
async function quickStatus(entry: WorktreeEntry): Promise<Pick<WorktreeEntry, "dirty" | "ahead" | "behind">> {
  const none = { dirty: null, ahead: null, behind: null };
  if (entry.prunable || !existsSync(join(entry.path, ".git"))) return none;
  const r = await runGit(entry.path, ["status", "--porcelain=v2", "--branch", "-z", "--untracked-files=normal"], { timeoutMs: STATUS_TIMEOUT_MS }).catch(() => null);
  if (!r || r.code !== 0) return none;
  const status = parsePorcelainV2(r.stdout);
  return { dirty: status.entries.length > 0, ahead: status.branch ? status.ahead : null, behind: status.branch ? status.behind : null };
}

async function mapLimit<T>(items: T[], limit: number, fn: (item: T) => Promise<unknown>): Promise<void> {
  let next = 0;
  await Promise.all(
    Array.from({ length: Math.min(limit, items.length) }, async () => {
      while (next < items.length) await fn(items[next++]);
    }),
  );
}

// ------------------------------------------------------------------ add

/** `<repo parent>/<repo folder>-<branch slug>`, the slug lowercase [a-z0-9-]. */
export function defaultWorktreePath(root: string, branch: string): string {
  const slug =
    branch
      .toLowerCase()
      .replace(/[^a-z0-9]+/g, "-")
      .replace(/^-+|-+$/g, "") || "worktree";
  return join(dirname(realpathOr(root)), `${basename(realpathOr(root))}-${slug}`);
}

/**
 * `git worktree add [-b <branch>] <path> [<from> | <branch>]` from the main checkout: a new branch (`create`, from
 * `from` or HEAD) or an existing one (local, or on exactly one remote: git's tracking DWIM). The path (default
 * defaultWorktreePath) must be absolute, must not exist or be an empty folder, and must not be inside the repo or any
 * of its worktrees or vibeboard's own folder (400 bad_path). 409 branch_in_worktree when the branch is checked out
 * elsewhere. With openBoard, the new worktree's board (worktree page) is created too.
 */
export async function addWorktree(ctx: Ctx, project: Project, input: { branch: string; create?: boolean; from?: string | null; path?: string | null; openBoard?: boolean }, by: Author): Promise<WorktreeAdded> {
  const root = realpathOr(project.root);
  const branch = await branchName(root, input.branch);
  const create = input.create === true;
  const from = input.from === undefined || input.from === null || input.from === "" ? null : fromArg(input.from);
  if (from && !create) throw new HttpError(400, "from is for a new branch (create: true): an existing branch is checked out at its own tip.", "invalid_body");
  const path = input.path === undefined || input.path === null || input.path === "" ? defaultWorktreePath(root, branch) : pathArg(input.path, "path must be an absolute folder path.");
  return inCheckout(root, async () => {
    await checkNewPath(ctx, project, path);
    if (create) {
      if (await revParse(root, `refs/heads/${branch}`)) throw new HttpError(409, `There is a branch ${branch} already: add a worktree for it without create.`, "branch_exists");
      if (!(await revParse(root, from ?? "HEAD"))) throw new HttpError(400, `${from ?? "HEAD"} is not a commit here: name a branch, tag or commit.`, "bad_ref");
    } else if (await revParse(root, `refs/heads/${branch}`)) {
      const used = (await ctx.services.git.worktrees(root)).find((w) => w.branch === branch);
      if (used) throw new HttpError(409, `${branch} is checked out in ${used.path}: open that worktree, or add one for a new branch.`, "branch_in_worktree");
    } else if (!(await onOneRemote(root, branch))) {
      throw new HttpError(404, `There is no branch ${branch} here or on exactly one remote: fetch, or create it.`, "unknown_branch");
    }
    const args = create ? ["worktree", "add", "-b", branch, path, from ?? "HEAD"] : ["worktree", "add", path, branch];
    const r = await userGit(root, args);
    const answer = await result(ctx, project, mainWorkTree(project), r);
    if (r.code !== 0) return { result: answer, worktree: null, page: null };
    const worktree = (await listWorktrees(ctx, project)).find((w) => w.path === realpathOr(path)) ?? null;
    let page: Page | null = null;
    if (input.openBoard === true && worktree) page = await worktreeBoard(ctx, project, worktree.path, by);
    return { result: answer, worktree, page };
  });
}

/** 400 bad_path unless `path` does not exist (or is an empty folder) and lies outside the repo, its worktrees and vibeboard's home. */
async function checkNewPath(ctx: Ctx, project: Project, path: string): Promise<void> {
  if (existsSync(path)) {
    const st = statSync(path);
    if (!st.isDirectory() || readdirSync(path).length > 0) throw new HttpError(400, `${path} exists already: pick a new folder (or an empty one).`, "bad_path");
  }
  const target = realOrNearest(path);
  const inside = (dir: string) => target === realOrNearest(dir) || isInside(target, dir);
  if (inside(project.root)) throw new HttpError(400, `${path} is inside the repository: put the worktree beside it.`, "bad_path");
  const other = (await ctx.services.git.worktrees(project.root)).find((w) => existsSync(w.path) && inside(w.path));
  if (other) throw new HttpError(400, `${path} is inside the worktree ${realpathOr(other.path)}: put it beside the repository.`, "bad_path");
  if (inside(ctx.home)) throw new HttpError(400, `${path} is inside vibeboard's own folder: put the worktree beside the repository.`, "bad_path");
}

/** An absolute path from a request, without control characters (git would make a folder with a newline in its name). */
function pathArg(value: unknown, message: string): string {
  if (typeof value !== "string" || !isAbsolute(value) || /[\0-\x1f\x7f]/.test(value)) throw new HttpError(400, message, "bad_path");
  return value;
}

function fromArg(value: unknown): string {
  if (typeof value !== "string" || !value.trim() || value.trim().startsWith("-") || /[\0-\x1f\x7f\s]/.test(value.trim())) throw new HttpError(400, "from must be a branch, tag or commit.", "bad_ref");
  return value.trim();
}

/** True when exactly one remote has a branch of this name (git worktree add then creates a tracking branch). */
async function onOneRemote(root: string, branch: string): Promise<boolean> {
  const r = await runGit(root, ["for-each-ref", "--format=%(refname)", "refs/remotes"]);
  if (r.code !== 0) return false;
  return r.stdout.split("\n").filter((ref) => new RegExp(`^refs/remotes/[^/]+/${escapeRegExp(branch)}$`).test(ref)).length === 1;
}

const escapeRegExp = (text: string): string => text.replace(/[.*+?^${}()|[\]\\]/g, "\\$&");

// ------------------------------------------------------------------ board

/**
 * The worktree page of one of the owner's own worktrees of this project: found (brought back from the archive) or
 * created by the pages service, which checks the path (400 not_worktree: not one of this project's, the main
 * checkout, a page worktree, a live task's).
 */
export async function worktreeBoard(ctx: Ctx, project: Project, path: string, by: Author): Promise<Page> {
  const pages = ctx.services.pages;
  if (!pages) throw new HttpError(501, "Pages are not available in this daemon.", "not_built");
  return pages.create(project.id, { kind: "explore", worktree: pathArg(path, "path must be the absolute path of a worktree.") }, by);
}

// ------------------------------------------------------------------ remove

/**
 * `git worktree remove [--force] <path>` (needs confirm; --force once, only with force: true). Refused (409) for the
 * main checkout, a page worktree (archive the page), another of vibeboard's own checkouts, a live task's worktree
 * (apply or discard it), a T3 thread's (remove it in T3) and a locked one (unlock it); 409 checkout_busy while a
 * capture runs there. Queued behind the main checkout's actions and the worktree's own. Its dev servers are stopped
 * first. git's refusal of a dirty worktree (or one with checked-out submodules) is `ok: false` with `needsForce`; once
 * removed, its worktree page is archived.
 */
export async function removeWorktree(ctx: Ctx, project: Project, input: { path: string; force?: boolean; confirm?: boolean }): Promise<GitActionResult> {
  confirmed(input.confirm, "Removing a worktree deletes its folder: send confirm: true (the board asks first).");
  const path = pathArg(input.path, "path must be the absolute path of a worktree.");
  const force = input.force === true;
  const root = realpathOr(project.root);
  return inCheckout(root, async () => {
    const target = realpathOr(path);
    const found = (await labelled(ctx, project)).find((l) => l.entry.path === target);
    if (!found) throw new HttpError(404, `${path} is not a worktree of ${project.name}.`, "not_found");
    const { entry } = found;
    if (found.refusal) throw new HttpError(409, found.refusal.reason, found.refusal.code);
    // A commit or submodule update running in the worktree (queued on its own path) ends first.
    return inCheckout(entry.path, async () => {
      if (ctx.services.runner?.busyCheckout?.(project.id, entry.path)) throw new HttpError(409, "A capture is running in this worktree: remove it once it ends.", "checkout_busy");
      if (existsSync(entry.path)) await ctx.services.runner?.stopDevServers(entry.path).catch((error: Error) => ctx.log.warn("worktrees: could not stop the dev servers of a worktree", { path: entry.path, error: error.message }));
      const r = await userGit(root, ["worktree", "remove", ...(force ? ["--force"] : []), entry.path]);
      const needsForce = r.code !== 0 && !force && existsSync(entry.path) && (FORCE_HINT.test(`${r.stdout}\n${r.stderr}`) || (await forceWouldRemove(entry)));
      if (r.code === 0 && entry.pageId && entry.kind !== "main" && entry.kind !== "page") archiveWorktreePage(ctx, project, entry.pageId);
      return result(ctx, project, mainWorkTree(project), r, needsForce ? { needsForce: true } : {});
    });
  });
}

/** What git refuses to remove without --force, read from the worktree (not from git's message, which may be translated): edits, or a checked-out submodule. */
async function forceWouldRemove(entry: WorktreeEntry): Promise<boolean> {
  if ((await quickStatus(entry)).dirty === true) return true;
  if (!existsSync(join(entry.path, ".gitmodules"))) return false;
  return (await gitmodules(entry.path)).some((s) => existsSync(join(entry.path, s.path, ".git")));
}

/** Archive the worktree page of a removed worktree (only a worktree page: a task's work page stays). */
function archiveWorktreePage(ctx: Ctx, project: Project, pageId: string): void {
  try {
    const page = ctx.services.pages?.get(project.id, pageId);
    if (page?.worktree && !page.archivedAt) ctx.services.pages?.update(project.id, page.id, { archivedAt: now() });
  } catch (error) {
    ctx.log.warn("worktrees: could not archive the board of a removed worktree", { pageId, error: (error as Error).message });
  }
}
