// HTTP routes of the code viewer (docs/plans/git-and-code.md, API; step B2): read a file of the page's checkout, save
// it (PUT, compare-and-swap; 409 file_changed carries `details: CodeConflict`), find a component's definitions and
// refine an element map's site for opening (code.ts). All owner-only (the router's default access): they read and
// write code and paths. The client names the page, never a checkout path; the PUT is CSRF-checked by the daemon like
// every write. Registered from the pages module.
import { HttpError, type Ctx, type RequestCtx, type Router } from "../core/context.ts";
import type { Page, Project } from "../shared/types.ts";
import { findComponent, locateCode, readCode, readTaskCode, saveCode } from "./code.ts";
import { asBody, flag, owner, str } from "./gitwork-routes.ts";
import { parsePageRef } from "./ref.ts";

/** The project and the page the request names. */
function pageAt(ctx: Ctx, rc: RequestCtx): { project: Project; page: Page } {
  const project = rc.project();
  const pages = ctx.services.pages;
  if (!pages) throw new HttpError(501, "Pages are not available in this daemon.", "not_built");
  return { project, page: pages.get(project.id, parsePageRef(rc.params.page)) };
}

/** A query flag: 1 / true. */
function queryFlag(rc: RequestCtx, key: string): boolean {
  const value = rc.query.get(key);
  return value === "1" || value === "true";
}

/** A positive line number from the query; undefined when absent, 400 invalid_line otherwise. */
function queryLine(rc: RequestCtx): number | undefined {
  const value = rc.query.get("line");
  if (value === null || value === "") return undefined;
  if (!/^\d+$/.test(value) || Number(value) < 1) throw new HttpError(400, "line must be a line number (1 or more).", "invalid_line");
  return Number(value);
}

/** Registers the code viewer's routes (all owner-only). */
export function registerCodeRoutes(ctx: Ctx, router: Router): void {
  const base = "/api/p/:project/pages/:page/code";

  router.get(base, (rc) => {
    const { project, page } = pageAt(ctx, rc);
    return readCode(ctx, project, page, rc.query.get("path") ?? "");
  });
  router.put(base, async (rc) => {
    const body = asBody(await rc.body());
    if (!("base" in body)) throw new HttpError(400, "base is required: the hash the file was read with, or null for a new file.", "invalid_body");
    const fileBase = body.base;
    if (fileBase !== null && typeof fileBase !== "string") throw new HttpError(400, "base must be the hash the file was read with, or null for a new file.", "invalid_body");
    const input = { path: str(body, "path", { required: true }) as string, content: str(body, "content", { required: true }) as string, base: fileBase, force: flag(body, "force") };
    const { project, page } = pageAt(ctx, rc);
    return saveCode(ctx, project, page, input, owner(rc));
  });
  // A thread's worktree, read-only: how a try's diff opens its file (the board's checkout is never shown instead).
  router.get("/api/tasks/:id/code", (rc) => readTaskCode(ctx.services.tasks.get(rc.params.id), rc.query.get("path") ?? ""));
  router.get(`${base}/find`, (rc) => {
    const { project, page } = pageAt(ctx, rc);
    return findComponent(ctx, project, page, rc.query.get("name") ?? "");
  });
  router.get(`${base}/locate`, (rc) => {
    const line = queryLine(rc);
    const { project, page } = pageAt(ctx, rc);
    return locateCode(ctx, project, page, { path: rc.query.get("path") ?? "", line, name: rc.query.get("name") || null, approx: queryFlag(rc, "approx") });
  });
}
