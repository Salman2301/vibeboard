// Budgeted exploring (DESIGN-pages §2, §8.3): an explore task runs on the base page only, may capture
// `budget` new screens (screens with no version when it launched) and takes frontier items to capture
// first, which turn queued while it works and open again when it fails or is discarded.
import { HttpError } from "../core/context.ts";
import type { Ctx, LaunchArgs } from "../core/context.ts";
import { PUBLIC_ROLE } from "../runner/accounts.ts";
import { ACCOUNT_ID } from "../shared/config.ts";
import type { FrontierItem, Id, Page, Project } from "../shared/types.ts";
import type { TaskCore } from "./core.ts";
import { errorText } from "./core.ts";
import type { TaskRow } from "./store.ts";

export const DEFAULT_BUDGET = 20;
export const MAX_BUDGET = 500;
const MAX_FRONTIER = 200;

const argsKey = (taskId: Id): string => `task-args:${taskId}`;
const knownKey = (taskId: Id): string => `explore-known:${taskId}`;

/** What an explore launch was validated into. */
export interface ExploreLaunch {
  /** The base page (null while the project has no pages). */
  page: Page | null;
  budget: number;
  /** Only these roles ("public" for signed out); empty = every role. */
  roles: string[];
  /** Frontier items to capture first (open or queued ones). */
  frontier: FrontierItem[];
  /** Screens that had a version at launch: the others count against the budget. */
  known: string[];
}

/** Check an explore launch's page, budget, roles and frontier items (HttpError 400/404 when wrong). */
export async function exploreLaunch(ctx: Ctx, project: Project, args: LaunchArgs): Promise<ExploreLaunch> {
  const page = basePage(ctx, project, args.pageId);
  const budget = args.budget ?? page?.budget ?? setupOf(ctx, project.id)?.budget ?? DEFAULT_BUDGET;
  if (typeof budget !== "number" || !Number.isInteger(budget) || budget < 1 || budget > MAX_BUDGET) {
    throw new HttpError(400, `budget must be a whole number of new screens from 1 to ${MAX_BUDGET}.`, "invalid_budget");
  }
  const roles = exploreRoles(ctx, project, args.roles ?? []);
  const frontier = frontierItems(ctx, project, page, args.frontierIds ?? []);
  let known: string[] = [];
  try {
    known = (await ctx.services.board.board(project.id)).screens.filter((s) => s.versions > 0).map((s) => s.id);
  } catch (error) {
    ctx.log.warn("tasks: could not read the board for the explore budget", { project: project.slug, error: errorText(error) });
  }
  return { page, budget, roles, frontier, known };
}

/** The page an explore runs on: the given one, which must be the base page, else the base page. */
function basePage(ctx: Ctx, project: Project, pageId: Id | undefined): Page | null {
  const pages = ctx.services.pages;
  if (!pages) return null;
  let page: Page;
  try {
    page = pageId ? pages.get(project.id, pageId) : pages.basePage(project.id);
  } catch (error) {
    // Pages not built yet: the explore runs without one.
    if (error instanceof HttpError && error.code === "not_built") return null;
    if (!pageId) return null;
    throw error;
  }
  if (page.kind !== "explore" || !page.base) {
    throw new HttpError(400, `Explore runs on the base page (${project.baseBranch}) only: other environments run the base flows with Fetch & capture.`, "not_base_page");
  }
  return page;
}

function exploreRoles(ctx: Ctx, project: Project, roles: unknown): string[] {
  if (!Array.isArray(roles) || roles.some((r) => typeof r !== "string")) throw new HttpError(400, "roles must be a list of role ids", "invalid_body");
  const known = setupOf(ctx, project.id)?.roles.map((r) => r.id) ?? null;
  for (const role of roles as string[]) {
    if (role !== PUBLIC_ROLE && !ACCOUNT_ID.test(role)) throw new HttpError(400, `"${role}" is not a role id.`, "invalid_role");
    if (known && !known.includes(role)) throw new HttpError(400, `Unknown role "${role}" (the roles are ${known.join(", ")}).`, "unknown_role");
  }
  return [...new Set(roles as string[])];
}

function frontierItems(ctx: Ctx, project: Project, page: Page | null, ids: unknown): FrontierItem[] {
  if (!Array.isArray(ids) || ids.some((id) => typeof id !== "string")) throw new HttpError(400, "frontierIds must be a list of ids", "invalid_body");
  if (!ids.length) return [];
  if (ids.length > MAX_FRONTIER) throw new HttpError(400, `Give an explore at most ${MAX_FRONTIER} frontier items.`, "too_many_frontier");
  const pages = ctx.services.pages;
  if (!pages || !page) throw new HttpError(409, "Frontier items belong to the base page, and the project has no pages yet.", "no_pages");
  const byId = new Map(pages.frontier(project.id, page.id).map((item) => [item.id, item]));
  const unknown = (ids as string[]).filter((id) => !byId.has(id));
  if (unknown.length) throw new HttpError(404, `Unknown frontier item${unknown.length === 1 ? "" : "s"}: ${unknown.slice(0, 5).join(", ")}`, "unknown_frontier");
  return [...new Set(ids as string[])].map((id) => byId.get(id) as FrontierItem).filter((item) => item.state === "open" || item.state === "queued");
}

function setupOf(ctx: Ctx, projectId: Id) {
  try {
    return ctx.services.setup?.get(projectId) ?? null;
  } catch {
    return null;
  }
}

/** Kept with the task: the screens that were on the board when it launched. */
export function rememberKnown(core: TaskCore, taskId: Id, known: string[]): void {
  core.store.kvSet(knownKey(taskId), known);
}

/** The explore task took these items: queued with its id until it is applied, failed or discarded. */
export function queueFrontier(core: TaskCore, projectId: Id, items: FrontierItem[], taskId: Id): void {
  const pages = core.services.pages;
  for (const item of items) {
    try {
      pages?.updateFrontier(projectId, item.id, { state: "queued", taskId });
    } catch (error) {
      core.ctx.log.warn("tasks: could not queue a frontier item", { itemId: item.id, taskId, error: errorText(error) });
    }
  }
}

/** A failed or discarded explore hands its queued frontier items back (open again). */
export function releaseFrontier(core: TaskCore, row: TaskRow): void {
  const pages = core.services.pages;
  if (row.kind !== "explore" || !pages) return;
  try {
    const pageId = core.pageArgs(row.id).pageId ?? pages.basePage(row.projectId).id;
    for (const item of pages.frontier(row.projectId, pageId, { state: ["queued"] })) {
      if (item.taskId === row.id) pages.updateFrontier(row.projectId, item.id, { state: "open", taskId: null });
    }
  } catch (error) {
    core.ctx.log.warn("tasks: could not hand back the frontier items of a task", { taskId: row.id, error: errorText(error) });
  }
}

/**
 * Turn end of an explore task: how many new screens its proposed lanes capture (screens that had no
 * version at launch), kept with its launch args as `budgetUsed`.
 */
export function recordBudgetUsed(core: TaskCore, taskId: Id): void {
  const row = core.store.task(taskId);
  if (row?.kind !== "explore") return;
  const args = core.store.kvGet<{ budget?: number | null; budgetUsed?: number } & Record<string, unknown>>(argsKey(row.id), {});
  if (args.budget == null) return;
  const known = new Set(core.store.kvGet<string[]>(knownKey(row.id), []));
  const proposed = new Set(core.vars.flows(row.projectId).filter((f) => f.proposedBy === row.id).flatMap((f) => f.screenIds));
  const used = [...proposed].filter((screenId) => !known.has(screenId)).length;
  if (used === (args.budgetUsed ?? 0)) return;
  core.store.kvSet(argsKey(row.id), { ...args, budgetUsed: used });
  core.emit(row.id);
}

/** For a prompt override without {{budget}}: the budget rules, appended to the explore prompt. */
export function budgetFooter(budget: number): string {
  return `Budget: capture at most ${budget} new screens (screens the board does not have yet), the most valuable first. Report every other screen or route you find with the vibeboard tool report_frontier instead of capturing it.`;
}
