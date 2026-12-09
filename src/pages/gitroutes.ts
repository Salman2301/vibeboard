// HTTP routes of a page's git panel, commit graph, file explorer, PR and issue, plus open-in-editor and the
// branch picker's refs (web/src/api/client.ts). All owner-only: they read paths and code, launch editors and
// write to GitHub. The pages module registers them with registerPageGitRoutes.
import { HttpError, type Ctx, type RequestCtx, type Router } from "../core/context.ts";
import type { IssueInfo, Page, PageGitAction, PrAction, PrDetail, Project } from "../shared/types.ts";
import { gitRefs, openInEditor, pageCommit, pageCommitDiff, pageFile, pageFileDiff, pageFiles, pageGitAction, pageGitGraph, pageGitInfo, pageTree } from "./gitpanel.ts";
import { prAction, prDetail, prInfo, resolveIssue } from "./github.ts";
import { parsePageRef } from "./ref.ts";

const GIT_ACTIONS: readonly PageGitAction[] = ["fetch", "update", "stash", "unstash", "ff-base"];
const PR_ACTIONS: readonly PrAction[] = ["merge", "ready", "update-branch", "close"];
const MERGE_METHODS = ["merge", "squash", "rebase"] as const;

function field(body: unknown, key: string): unknown {
  return body && typeof body === "object" && !Array.isArray(body) ? (body as Record<string, unknown>)[key] : undefined;
}

function optionalString(body: unknown, key: string): string | undefined {
  const value = field(body, key);
  if (value === undefined || value === null || value === "") return undefined;
  if (typeof value !== "string") throw new HttpError(400, `${key} must be a string`, "invalid_body");
  return value;
}

export function registerPageGitRoutes(ctx: Ctx, router: Router): void {
  const pageOf = (project: Project, ref: string): Page => {
    const pages = ctx.services.pages;
    if (!pages) throw new HttpError(501, "Pages are not available in this daemon.", "not_built");
    return pages.get(project.id, parsePageRef(ref));
  };
  const at = (rc: RequestCtx): { project: Project; page: Page } => {
    const project = rc.project();
    return { project, page: pageOf(project, rc.params.page) };
  };

  router.get("/api/p/:project/pages/:page/git", (rc) => {
    const { project, page } = at(rc);
    return pageGitInfo(ctx, project, page);
  });
  router.get("/api/p/:project/pages/:page/git/graph", (rc) => {
    const { project, page } = at(rc);
    const limit = rc.query.get("limit");
    return pageGitGraph(ctx, project, page, limit ? Number(limit) : undefined);
  });
  router.get("/api/p/:project/pages/:page/git/commit", (rc) => {
    const { project, page } = at(rc);
    return pageCommit(ctx, project, page, rc.query.get("sha") ?? "");
  });
  router.get("/api/p/:project/pages/:page/git/commit/diff", (rc) => {
    const { project, page } = at(rc);
    return pageCommitDiff(ctx, project, page, rc.query.get("sha") ?? "", rc.query.get("path") ?? "");
  });
  router.post("/api/p/:project/pages/:page/git/:action", (rc) => {
    const action = rc.params.action as PageGitAction;
    if (!GIT_ACTIONS.includes(action)) throw new HttpError(400, `Unknown git action "${rc.params.action}" (${GIT_ACTIONS.join(", ")}).`, "invalid_action");
    const { project, page } = at(rc);
    return pageGitAction(ctx, project, page, action);
  });

  router.get("/api/p/:project/pages/:page/files", (rc) => {
    const { project, page } = at(rc);
    return pageFiles(ctx, project, page);
  });
  router.get("/api/p/:project/pages/:page/files/diff", (rc) => {
    const { project, page } = at(rc);
    return pageFileDiff(ctx, project, page, rc.query.get("path") ?? "");
  });
  router.get("/api/p/:project/pages/:page/tree", (rc) => {
    const { project, page } = at(rc);
    return pageTree(ctx, project, page, rc.query.get("path"));
  });
  router.get("/api/p/:project/pages/:page/file", (rc) => {
    const { project, page } = at(rc);
    return pageFile(ctx, project, page, rc.query.get("path") ?? "");
  });

  router.get("/api/p/:project/pages/:page/pr", async (rc) => {
    const { project, page } = at(rc);
    if (!page.pr) return null;
    const detail = await prDetail(ctx, project, page.pr.number);
    notePr(ctx, project, page, detail);
    return detail;
  });
  router.post("/api/p/:project/pages/:page/pr/:action", async (rc) => {
    const action = rc.params.action as PrAction;
    if (!PR_ACTIONS.includes(action)) throw new HttpError(400, `Unknown pull request action "${rc.params.action}" (${PR_ACTIONS.join(", ")}).`, "invalid_action");
    const method = optionalString(await rc.body(), "mergeMethod");
    if (method !== undefined && !(MERGE_METHODS as readonly string[]).includes(method)) throw new HttpError(400, "mergeMethod must be merge, squash or rebase", "invalid_body");
    const { project, page } = at(rc);
    if (!page.pr) throw new HttpError(409, "This page has no pull request.", "no_pr");
    await prAction(ctx, project, page.pr.number, action, method as (typeof MERGE_METHODS)[number] | undefined);
    ctx.log.info("pages: pull request action", { projectId: project.id, pageId: page.id, number: page.pr.number, action });
    const detail = await prDetail(ctx, project, page.pr.number);
    notePr(ctx, project, page, detail);
    return detail;
  });

  router.get("/api/p/:project/pages/:page/issue", async (rc) => {
    const { project, page } = at(rc);
    if (!page.issue) return null;
    const issue = await resolveIssue(ctx, project, page.issue.number);
    noteIssue(ctx, project, page, issue);
    return issue;
  });

  router.post("/api/p/:project/open-in-editor", async (rc) => {
    const body = await rc.body();
    const project = rc.project();
    const path = optionalString(body, "path");
    if (path === undefined) throw new HttpError(400, "path is required", "invalid_body");
    const line = field(body, "line");
    if (line !== undefined && line !== null && !(Number.isInteger(line) && (line as number) > 0)) throw new HttpError(400, "line must be a positive integer", "invalid_body");
    const reveal = field(body, "reveal");
    if (reveal !== undefined && reveal !== null && typeof reveal !== "boolean") throw new HttpError(400, "reveal must be a boolean", "invalid_body");
    const pageRef = optionalString(body, "page");
    const page = pageRef ? pageOf(project, pageRef) : null;
    await openInEditor(ctx, project, page, { path, line: (line as number | null) ?? undefined, reveal: reveal === true, editor: optionalString(body, "editor") });
    return { ok: true };
  });

  router.get("/api/p/:project/git/refs", (rc) => gitRefs(ctx, rc.project(), rc.query.get("q")));
}

/** Keep the page's PR summary (nav status, "merged" banner) in step with what GitHub said. */
function notePr(ctx: Ctx, project: Project, page: Page, detail: PrDetail | null): void {
  if (!detail || !page.pr) return;
  const info = prInfo(detail);
  if (JSON.stringify(info) === JSON.stringify(page.pr)) return;
  try {
    ctx.services.pages?.update(project.id, page.id, { pr: info });
  } catch (error) {
    ctx.log.debug("pages: could not note the pull request on its page", { pageId: page.id, error: (error as Error).message });
  }
}

function noteIssue(ctx: Ctx, project: Project, page: Page, issue: IssueInfo | null): void {
  if (!issue || !page.issue) return;
  const ref = { number: issue.number, url: issue.url, title: issue.title, state: issue.state };
  if (JSON.stringify(ref) === JSON.stringify({ number: page.issue.number, url: page.issue.url, title: page.issue.title, state: page.issue.state })) return;
  try {
    ctx.services.pages?.update(project.id, page.id, { issue: ref });
  } catch (error) {
    ctx.log.debug("pages: could not note the issue on its page", { pageId: page.id, error: (error as Error).message });
  }
}
