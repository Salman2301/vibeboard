// The checkout a page's Git panel and code editor act on, and who may change it (docs/plans/git-and-code.md,
// decisions 2 and 5). The base page is the main checkout and a worktree page the owner's own worktree: both
// writable, since an owner's click there is the owner asking. A live task's worktree belongs to its agent (reply
// on the task, or apply its try) and a page worktree is reset by vibeboard to its branch tip: both read-only, with
// the reason shown; so is a worktree page on a T3 thread's worktree (its agent works there). Owner actions run one at
// a time per checkout (inCheckout). callerCheckout says where an MCP caller works, for the tools that act on the
// caller's own checkout, and callerWorkTree whether its git tools may change it (step A4). checkoutAt is a checkout of
// the project named by its path (the CLI's --checkout), seen as the Git panel would. ownWorktree is the one check of
// "the owner's own worktree of this project" (a worktree page's checkout, now and when it is created, and the
// worktree routes).
import { existsSync } from "node:fs";
import { homedir } from "node:os";
import { basename, isAbsolute, join } from "node:path";
import { HttpError, type Ctx } from "../core/context.ts";
import { realpathOr } from "../board/git.ts";
import { isInside, vibeboardCheckout } from "../runner/pagecheckout.ts";
import type { Page, Project, Task, WorkCheckout } from "../shared/types.ts";
import { where } from "./gitpanel.ts";

export type { WorkCheckout, WorkCheckoutKind } from "../shared/types.ts";

// ------------------------------------------------------------------ which checkout

/** explore: bound to the owner's own worktree at `checkout` (a worktree page). */
export function isWorktreePage(page: Pick<Page, "kind" | "worktree">): boolean {
  return page.kind === "explore" && page.worktree === true;
}

/** The checkout a page's Git panel and code editor act on: its path, kind, whether the owner may change it and why not. */
export async function workTree(ctx: Ctx, project: Project, page: Page): Promise<WorkCheckout> {
  const main = realpathOr(project.root);
  if (page.kind === "explore" && page.base) return mainCheckout(main, null);
  // Writable only while its checkout is still the owner's own worktree of this project.
  if (isWorktreePage(page)) {
    if (!page.checkout) return noCheckout("This page has no checkout yet.");
    const own = await ownWorktree(ctx, project, page.checkout);
    if (own.reason !== null) return noCheckout(own.reason);
    if (t3Worktree(ctx, own.path)) return { path: own.path, kind: "worktree", writable: false, reason: "A T3 thread works in this worktree: change it there (its board here is read-only).", task: null, label: `T3 thread's worktree ${basename(own.path)}` };
    return { path: own.path, kind: "worktree", writable: true, reason: null, task: null, label: `your worktree ${basename(own.path)}` };
  }
  const w = await where(ctx, project, page);
  // A root-mode task works in the main checkout itself.
  if (w.checkout && realpathOr(w.checkout) === main) return mainCheckout(main, w.task);
  if (w.owner === "task" && w.checkout && w.task) {
    const n = w.task.number;
    return { path: w.checkout, kind: "task", writable: false, reason: `Thread #${n} works in this worktree: reply on the thread, or apply its try.`, task: w.task, label: `Thread #${n}'s worktree` };
  }
  if (w.owner === "page" && w.checkout) {
    return {
      path: w.checkout,
      kind: "page",
      writable: false,
      reason: "vibeboard keeps this page's worktree on its branch tip: open your own worktree's board to change code.",
      task: null,
      label: "page worktree",
    };
  }
  return noCheckout("This page has no checkout yet.");
}

function mainCheckout(path: string, task: Task | null): WorkCheckout {
  return { path, kind: "main", writable: true, reason: null, task, label: "main checkout" };
}

/** The project's main checkout as a WorkCheckout (the project-level worktree actions answer its status). */
export function mainWorkTree(project: Project): WorkCheckout {
  return mainCheckout(realpathOr(project.root), null);
}

/**
 * `path` as one of the owner's own worktrees of this project (its top folder, real path), or why it is not one: it must
 * exist, be a worktree of the project (git.locate's main root), and be neither the main checkout, nor one of
 * vibeboard's own checkouts (a page worktree, a warm checkout, a verify worktree), nor a live task's worktree.
 */
export async function ownWorktree(ctx: Ctx, project: Project, path: string): Promise<{ path: string; reason: null } | { path: null; reason: string }> {
  const no = (reason: string) => ({ path: null, reason });
  if (!existsSync(path)) return no(`Your worktree ${path} is gone: open the board of a worktree that exists.`);
  const located = await ctx.services.git.locate(path).catch(() => null);
  if (!located || realpathOr(located.mainRoot) !== realpathOr(project.root)) return no(`${path} is not a worktree of ${project.name}.`);
  const top = realpathOr(located.checkout);
  if (top !== realpathOr(path)) return no(`${path} is inside the worktree ${top}: name the worktree's own folder.`);
  if (top === realpathOr(project.root)) return no(`${path} is the main checkout: its board is the base page.`);
  const vibeboards = vibeboardCheckout(ctx.home, project.id, top);
  if (vibeboards === "page") return no(`${path} is a vibeboard page worktree: vibeboard keeps it on its page's branch tip.`);
  if (vibeboards) return no(`${path} is a checkout vibeboard keeps for its captures (it resets and removes it): open the board of one of your own worktrees.`);
  const task = ctx.services.tasks?.byCheckout?.(top) ?? null;
  if (task && task.mode === "worktree" && task.worktreePath && realpathOr(task.worktreePath) === top) return no(`Thread #${task.number} works in ${path}: reply on the thread, or apply its try.`);
  return { path: top, reason: null };
}

/** True when a T3 thread works in `path`: one of T3's threads (while connected), or any folder under ~/.t3/worktrees. */
export function t3Worktree(ctx: Ctx, path: string): boolean {
  if (isInside(path, join(homedir(), ".t3", "worktrees"))) return true;
  try {
    const t3 = ctx.services.t3;
    if (!t3?.status().connected) return false;
    const real = realpathOr(path);
    return t3.threads().some((t) => typeof t.worktreePath === "string" && realpathOr(t.worktreePath) === real);
  } catch {
    return false;
  }
}

function noCheckout(reason: string): WorkCheckout {
  return { path: null, kind: "none", writable: false, reason, task: null, label: "no checkout" };
}

/** The checkout's path when the owner may change it; else 409 with its reason (no_checkout, read_only_checkout). */
export function requireWritable(wc: WorkCheckout): string {
  if (wc.writable && wc.path) return wc.path;
  if (wc.kind === "none" || !wc.path) throw new HttpError(409, wc.reason ?? "This page has no checkout yet.", "no_checkout");
  throw new HttpError(409, wc.reason ?? `The ${wc.label} is read-only here.`, "read_only_checkout");
}

// ------------------------------------------------------------------ one action at a time

// The queue lives beside userGit, so gitpanel's ff-base (which where() comes from) shares it without an import cycle.
export { inCheckout } from "../board/git.ts";

// ------------------------------------------------------------------ MCP callers

/** Where an MCP caller works: its task's worktree, else the checkout around its cwd (in this project), else the main checkout. */
export async function callerCheckout(ctx: Ctx, project: Project, task: Task | null, cwd: string | null): Promise<string> {
  if (task?.worktreePath && existsSync(task.worktreePath)) return task.worktreePath;
  if (!cwd) return project.root;
  const located = await ctx.services.git.locate(cwd).catch(() => null);
  if (located && realpathOr(located.mainRoot) === realpathOr(project.root)) return located.checkout;
  return project.root;
}

const VIBEBOARD_PAGE_REASON = "This is a vibeboard page worktree: vibeboard resets it to its page's branch tip, so nothing changed here is kept. Change code in your own checkout.";
const VIBEBOARD_OWN_REASON = "vibeboard keeps this checkout for its captures and resets or removes it: change code in your own checkout.";

/**
 * The checkout an MCP caller's git tools act on (callerCheckout) and whether they may change it. The caller is the
 * agent of the checkout it works in, so the main checkout, its task's worktree and any other worktree of the project
 * are writable; never vibeboard's own checkouts (a page worktree is reset to its branch tip, a warm checkout is
 * vibeboard's). With a known cwd, writes land only in the checkout around it: a task_id naming another checkout's task
 * (or naming any task from a cwd outside the project) and the main checkout from a cwd outside the project are
 * read-only. `named`: the caller passed task_id; a task found from the cwd alone (a running root-mode task covers every
 * folder under the main checkout, a worktree nested there too) yields to the checkout the cwd is in. Read-only
 * checkouts are still read. 400 other_project for a named task of another project.
 */
export async function callerWorkTree(ctx: Ctx, project: Project, task: Task | null, cwd: string | null, named = true): Promise<WorkCheckout> {
  if (task && named && task.projectId !== project.id) throw new HttpError(400, `Task #${task.number} is not a task of ${project.name}: pass its own project, or leave task_id out.`, "other_project");
  const main = realpathOr(project.root);
  const located = cwd ? await ctx.services.git.locate(cwd).catch(() => null) : null;
  const here = located && realpathOr(located.mainRoot) === main ? realpathOr(located.checkout) : null;
  const yields = task !== null && !named && (task.projectId !== project.id || (here !== null && realpathOr(await callerCheckout(ctx, project, task, cwd)) !== here));
  const picked = yields ? null : task;
  const path = realpathOr(await callerCheckout(ctx, project, picked, cwd));
  const own = picked?.worktreePath && realpathOr(picked.worktreePath) === path ? picked : null;
  let wc: WorkCheckout;
  if (path === main) wc = mainCheckout(main, picked?.mode === "root" ? picked : null);
  else if (own) wc = { path, kind: "task", writable: true, reason: null, task: own, label: `Thread #${own.number}'s worktree` };
  else wc = { path, kind: "worktree", writable: true, reason: null, task: null, label: `${t3Worktree(ctx, path) ? "T3 thread's worktree" : "worktree"} ${basename(path)}` };
  const readOnly = (reason: string, patch: Partial<WorkCheckout> = {}): WorkCheckout => ({ ...wc, ...patch, writable: false, reason });
  const vibeboards = path === main ? null : vibeboardCheckout(ctx.home, project.id, path);
  if (vibeboards === "page") return readOnly(VIBEBOARD_PAGE_REASON, { kind: "page", label: "page worktree" });
  // A station is the worktree of the thread working in it; any other vibeboard checkout is vibeboard's alone.
  if (vibeboards && !(vibeboards === "warm" && own)) return readOnly(VIBEBOARD_OWN_REASON, { kind: "page", label: "vibeboard checkout" });
  if (cwd && !here) return readOnly(`Your directory ${cwd} is not in a checkout of ${project.name}${picked && named ? ` (task_id names Task #${picked.number})` : ""}: the git tools change only the checkout you work in. Use git in your own checkout, or ask the user.`);
  if (here && here !== path) return readOnly(`task_id names Task #${picked?.number}, whose worktree is ${path}, but you work in ${here}: the git tools change only the checkout you work in.`);
  return wc;
}

/**
 * A checkout of the project named by an absolute path inside it (`vibeboard git status --checkout`), as the Git panel
 * sees it: the main checkout and the owner's own worktrees writable; a live task's worktree, a T3 thread's and
 * vibeboard's own checkouts read-only with the reason. 400 not_a_checkout when the path is in none of the project's.
 */
export async function checkoutAt(ctx: Ctx, project: Project, path: string): Promise<WorkCheckout> {
  const main = realpathOr(project.root);
  const located = isAbsolute(path) && !/[\0\r\n]/.test(path) && existsSync(path) ? await ctx.services.git.locate(path).catch(() => null) : null;
  if (!located || realpathOr(located.mainRoot) !== main) throw new HttpError(400, `${path} is not a checkout of ${project.name}: give the absolute path of its main checkout or of one of its worktrees.`, "not_a_checkout");
  const top = realpathOr(located.checkout);
  if (top === main) return mainCheckout(main, null);
  const vibeboards = vibeboardCheckout(ctx.home, project.id, top);
  const readOnly = (kind: WorkCheckout["kind"], label: string, reason: string, task: Task | null = null): WorkCheckout => ({ path: top, kind, writable: false, reason, task, label });
  if (vibeboards === "page") return readOnly("page", "page worktree", VIBEBOARD_PAGE_REASON);
  const task = ctx.services.tasks?.byCheckout?.(top) ?? null;
  const tasks = !!task && task.mode === "worktree" && !!task.worktreePath && realpathOr(task.worktreePath) === top;
  // A station with a thread in it is that thread's worktree (below); an empty one is vibeboard's alone.
  if (vibeboards && !(vibeboards === "warm" && tasks)) return readOnly("page", "vibeboard checkout", VIBEBOARD_OWN_REASON);
  if (task && tasks) {
    return readOnly("task", `Thread #${task.number}'s worktree`, `Thread #${task.number} works in this worktree: reply on the thread, or apply its try.`, task);
  }
  if (t3Worktree(ctx, top)) return readOnly("worktree", `T3 thread's worktree ${basename(top)}`, "A T3 thread works in this worktree: change it there.");
  return { path: top, kind: "worktree", writable: true, reason: null, task: null, label: `your worktree ${basename(top)}` };
}
