// HTTP routes of the Git panel's working tree (docs/plans/git-and-code.md, API): status, diffs, stage, unstage, hunks,
// discard and its undo, ignore, the commit message suggestion, commit, push and pull, on the page's checkout (workTree; the
// client never sends a checkout path). All owner-only (the router's default access): they read code and paths and
// write to the owner's checkouts. Reads are GET, every write a POST. Registered from the pages module beside
// registerPageGitRoutes, whose `POST …/git/:action` (fetch, update, stash, unstash, ff-base) these static paths outrank.
// registerGitRefRoutes (step A3): stash, branches and submodules of the page's checkout, and the project's worktrees
// (project level: `/api/p/:project/git/worktrees…`), owner-only the same way. registerCheckoutGitRoutes (step A4): the
// status and submodules of a checkout the CLI names by path (`?checkout=`, checked to be one of the project's; default
// the main checkout), read-only and owner-only.
import { HttpError, type Ctx, type RequestCtx, type Router } from "../core/context.ts";
import type { PullMode } from "../shared/gitfix.ts";
import type { Author, DiffSide, DiscardSide, Page, Project, WorkCheckout } from "../shared/types.ts";
import { checkoutAt, mainWorkTree, workTree } from "./checkout.ts";
import { createBranch, listBranches, listStashes, listSubmodules, stashAction, stashPush, switchBranch, updateSubmodules, type StashAction } from "./gitrefs.ts";
import { applyHunk, checkoutStatus, commit, commitMessage, discard, ignore, pull, push, stage, undoDiscard, unstage, workingDiff, workingStatus, type HunkAction, type IgnorePattern, type PathsOrAll } from "./gitwork.ts";
import { parsePageRef } from "./ref.ts";
import { addWorktree, listWorktrees, removeWorktree, worktreeBoard } from "./worktrees.ts";

export type Body = Record<string, unknown>;

/** The request body as a JSON object ({} when empty); 400 invalid_body otherwise. */
export function asBody(body: unknown): Body {
  if (body === undefined || body === null) return {};
  if (typeof body !== "object" || Array.isArray(body)) throw new HttpError(400, "The request body must be a JSON object.", "invalid_body");
  return body as Body;
}

/** A string field (undefined when missing or null); 400 invalid_body when it is something else, or missing and required. */
export function str(body: Body, key: string, opts: { required?: boolean } = {}): string | undefined {
  const value = body[key];
  if (value === undefined || value === null) {
    if (opts.required) throw new HttpError(400, `${key} is required.`, "invalid_body");
    return undefined;
  }
  if (typeof value !== "string") throw new HttpError(400, `${key} must be a string.`, "invalid_body");
  return value;
}

/** A boolean field (undefined when missing or null); 400 invalid_body when it is something else. */
export function flag(body: Body, key: string): boolean | undefined {
  const value = body[key];
  if (value === undefined || value === null) return undefined;
  if (typeof value !== "boolean") throw new HttpError(400, `${key} must be true or false.`, "invalid_body");
  return value;
}

function paths(body: Body): string[] {
  const value = body.paths;
  if (!Array.isArray(value) || value.some((p) => typeof p !== "string")) throw new HttpError(400, "paths must be a list of repository paths.", "invalid_body");
  return value as string[];
}

/** `{ all: true }` or `{ paths: [...] }`. */
function pathsOrAll(body: Body): PathsOrAll {
  if (flag(body, "all") === true) return { all: true };
  return { paths: paths(body) };
}

/** The page's project and checkout (workTree): the client names the page, never a path. */
export async function pageCheckout(ctx: Ctx, rc: RequestCtx): Promise<{ project: Project; wc: WorkCheckout }> {
  const project = rc.project();
  const pages = ctx.services.pages;
  if (!pages) throw new HttpError(501, "Pages are not available in this daemon.", "not_built");
  const page: Page = pages.get(project.id, parsePageRef(rc.params.page));
  return { project, wc: await workTree(ctx, project, page) };
}

/** The owner making the request, as the author of what it starts. */
export function owner(rc: RequestCtx): Author {
  return { kind: "owner", name: rc.viewer.name || "Owner" };
}

/** Registers the Git panel's working-tree routes (all owner-only). */
export function registerGitWorkRoutes(ctx: Ctx, router: Router): void {
  const at = (rc: RequestCtx) => pageCheckout(ctx, rc);
  const base = "/api/p/:project/pages/:page/git";

  router.get(`${base}/status`, async (rc) => {
    const { project, wc } = await at(rc);
    return workingStatus(ctx, project, wc);
  });
  router.get(`${base}/diff`, async (rc) => {
    const { project, wc } = await at(rc);
    return workingDiff(ctx, project, wc, { path: rc.query.get("path") ?? "", side: (rc.query.get("side") ?? "") as DiffSide });
  });
  router.post(`${base}/stage`, async (rc) => {
    const body = asBody(await rc.body());
    const { project, wc } = await at(rc);
    return stage(ctx, project, wc, pathsOrAll(body));
  });
  router.post(`${base}/unstage`, async (rc) => {
    const body = asBody(await rc.body());
    const { project, wc } = await at(rc);
    return unstage(ctx, project, wc, pathsOrAll(body));
  });
  router.post(`${base}/discard`, async (rc) => {
    const body = asBody(await rc.body());
    const { project, wc } = await at(rc);
    return discard(ctx, project, wc, { paths: paths(body), side: str(body, "side", { required: true }) as DiscardSide, confirm: flag(body, "confirm") });
  });
  router.post(`${base}/undo-discard`, async (rc) => {
    const body = asBody(await rc.body());
    const { project, wc } = await at(rc);
    return undoDiscard(ctx, project, wc, { ref: str(body, "ref", { required: true }) as string, paths: paths(body) });
  });
  router.post(`${base}/hunk`, async (rc) => {
    const body = asBody(await rc.body());
    const { project, wc } = await at(rc);
    return applyHunk(ctx, project, wc, {
      path: str(body, "path", { required: true }) as string,
      side: str(body, "side", { required: true }) as DiffSide,
      hunk: str(body, "hunk", { required: true }) as string,
      action: str(body, "action", { required: true }) as HunkAction,
      confirm: flag(body, "confirm"),
    });
  });
  router.post(`${base}/ignore`, async (rc) => {
    const body = asBody(await rc.body());
    const { project, wc } = await at(rc);
    return ignore(ctx, project, wc, { path: str(body, "path", { required: true }) as string, pattern: str(body, "pattern", { required: true }) as IgnorePattern, local: flag(body, "local") });
  });
  router.get(`${base}/commit-message`, async (rc) => {
    const { project, wc } = await at(rc);
    const amend = rc.query.get("amend");
    return commitMessage(ctx, project, wc, { amend: amend === "1" || amend === "true" });
  });
  router.post(`${base}/commit`, async (rc) => {
    const body = asBody(await rc.body());
    const { project, wc } = await at(rc);
    return commit(ctx, project, wc, { message: str(body, "message"), amend: flag(body, "amend"), confirm: flag(body, "confirm") });
  });
  router.post(`${base}/push`, async (rc) => {
    const body = asBody(await rc.body());
    const { project, wc } = await at(rc);
    return push(ctx, project, wc, { confirm: flag(body, "confirm") });
  });
  router.post(`${base}/pull`, async (rc) => {
    const body = asBody(await rc.body());
    const { project, wc } = await at(rc);
    return pull(ctx, project, wc, { mode: str(body, "mode") as PullMode | undefined, confirm: flag(body, "confirm") });
  });
}

/** Registers the stash, branch, submodule and worktree routes (all owner-only). */
export function registerGitRefRoutes(ctx: Ctx, router: Router): void {
  const at = (rc: RequestCtx) => pageCheckout(ctx, rc);
  const base = "/api/p/:project/pages/:page/git";

  router.get(`${base}/stashes`, async (rc) => {
    const { project, wc } = await at(rc);
    return listStashes(ctx, project, wc);
  });
  router.post(`${base}/stashes`, async (rc) => {
    const body = asBody(await rc.body());
    const { project, wc } = await at(rc);
    return stashPush(ctx, project, wc, { message: str(body, "message"), untracked: flag(body, "untracked") });
  });
  router.post(`${base}/stashes/:sha/:action`, async (rc) => {
    const body = asBody(await rc.body());
    const { project, wc } = await at(rc);
    return stashAction(ctx, project, wc, { sha: rc.params.sha, action: rc.params.action as StashAction, confirm: flag(body, "confirm") });
  });
  router.get(`${base}/branches`, async (rc) => {
    const { project, wc } = await at(rc);
    return listBranches(ctx, project, wc);
  });
  router.post(`${base}/branches`, async (rc) => {
    const body = asBody(await rc.body());
    const { project, wc } = await at(rc);
    return createBranch(ctx, project, wc, { name: str(body, "name", { required: true }) as string, from: str(body, "from"), switch: flag(body, "switch") });
  });
  router.post(`${base}/switch`, async (rc) => {
    const body = asBody(await rc.body());
    const { project, wc } = await at(rc);
    return switchBranch(ctx, project, wc, { branch: str(body, "branch", { required: true }) as string });
  });
  router.get(`${base}/submodules`, async (rc) => {
    const { project, wc } = await at(rc);
    return listSubmodules(ctx, project, wc);
  });
  router.post(`${base}/submodules/update`, async (rc) => {
    const body = asBody(await rc.body());
    const { project, wc } = await at(rc);
    const all = flag(body, "all") === true;
    return updateSubmodules(ctx, project, wc, { ...(all ? { all } : { paths: paths(body) }), init: flag(body, "init"), recursive: flag(body, "recursive"), confirm: flag(body, "confirm") });
  });

  const worktrees = "/api/p/:project/git/worktrees";
  router.get(worktrees, (rc) => listWorktrees(ctx, rc.project()));
  router.post(worktrees, async (rc) => {
    const body = asBody(await rc.body());
    return addWorktree(ctx, rc.project(), { branch: str(body, "branch", { required: true }) as string, create: flag(body, "create"), from: str(body, "from"), path: str(body, "path"), openBoard: flag(body, "openBoard") }, owner(rc));
  });
  router.post(`${worktrees}/board`, async (rc) => {
    const body = asBody(await rc.body());
    return worktreeBoard(ctx, rc.project(), str(body, "path", { required: true }) as string, owner(rc));
  });
  router.post(`${worktrees}/remove`, async (rc) => {
    const body = asBody(await rc.body());
    return removeWorktree(ctx, rc.project(), { path: str(body, "path", { required: true }) as string, force: flag(body, "force"), confirm: flag(body, "confirm") });
  });
}

/** Registers the reads of a checkout named by path (`?checkout=`, default the main checkout) for the CLI (owner-only). */
export function registerCheckoutGitRoutes(ctx: Ctx, router: Router): void {
  const at = async (rc: RequestCtx): Promise<{ project: Project; wc: WorkCheckout }> => {
    const project = rc.project();
    const path = rc.query.get("checkout");
    return { project, wc: path ? await checkoutAt(ctx, project, path) : mainWorkTree(project) };
  };

  router.get("/api/p/:project/git/status", async (rc) => {
    const { project, wc } = await at(rc);
    return checkoutStatus(ctx, project, wc);
  });
  router.get("/api/p/:project/git/submodules", async (rc) => {
    const { project, wc } = await at(rc);
    return listSubmodules(ctx, project, wc);
  });
}
