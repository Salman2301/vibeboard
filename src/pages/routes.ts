// HTTP routes of the pages module, matching web/src/api/client.ts. Owner-only except the reads a guest
// link grants (8.8): the page list, a page's board and its frontier. A guest only ever sees explore
// pages and the work pages of their own comments' tasks; any other page is a 404.
import { HttpError } from "../core/context.ts";
import type { RequestCtx, Router } from "../core/context.ts";
import type { Author, FrontierInput, FrontierState, ModelSelection, Page, PageInput, PagePatch, PageScopeInput, Task } from "../shared/types.ts";
import { parsePageRef } from "./ref.ts";
import type { PagesServiceImpl } from "./service.ts";

type Body = Record<string, unknown>;

const FRONTIER_STATES: readonly FrontierState[] = ["open", "queued", "captured", "dismissed"];
const PATCH_KEYS = ["title", "branch", "production", "url", "budget", "order", "archivedAt", "settledAt", "hiddenApps"] as const;

async function jsonBody(rc: RequestCtx): Promise<Body> {
  const body = await rc.body<unknown>();
  if (body == null) return {};
  if (typeof body !== "object" || Array.isArray(body)) throw new HttpError(400, "Expected a JSON object", "invalid_body");
  return body as Body;
}

function owner(rc: RequestCtx): Author {
  return { kind: "owner", name: rc.viewer.name || "Owner" };
}

function str(value: unknown, name: string): string | undefined {
  if (value === undefined || value === null || value === "") return undefined;
  if (typeof value !== "string") throw new HttpError(400, `${name} must be a string`, "invalid_body");
  return value;
}

function strList(value: unknown, name: string): string[] | undefined {
  if (value === undefined || value === null) return undefined;
  if (!Array.isArray(value) || value.some((v) => typeof v !== "string")) throw new HttpError(400, `${name} must be a list of strings`, "invalid_body");
  return value as string[];
}

function model(value: unknown): ModelSelection | null | undefined {
  if (value === undefined) return undefined;
  if (value === null) return null;
  const m = value as ModelSelection;
  if (typeof m !== "object" || typeof m.instanceId !== "string" || typeof m.model !== "string") throw new HttpError(400, "model must be {instanceId, model, options?}", "invalid_body");
  return { instanceId: m.instanceId, model: m.model, ...(Array.isArray(m.options) ? { options: m.options } : {}) };
}

function states(rc: RequestCtx): FrontierState[] | undefined {
  const raw = rc.query.get("state");
  if (!raw) return undefined;
  const list = raw.split(",").map((s) => s.trim()).filter(Boolean);
  const bad = list.find((s) => !(FRONTIER_STATES as readonly string[]).includes(s));
  if (bad) throw new HttpError(400, `Unknown frontier state "${bad}"`, "invalid_query");
  return list as FrontierState[];
}

export function registerPageRoutes(router: Router, pages: PagesServiceImpl): void {
  const P = "/api/p/:project/pages";
  const PG = `${P}/:page`;

  /** The page of `:page` as this viewer may see it; 404 when hidden from a guest. */
  const pageOf = (rc: RequestCtx): Page => {
    const project = rc.project();
    const page = pages.get(project.id, parsePageRef(rc.params.page));
    if (!pages.mayView(page, rc.viewer)) throw new HttpError(404, `No page "${rc.params.page}" in ${project.name}`, "page_not_found");
    return page;
  };

  router.get(P, (rc) => pages.list(rc.project().id, rc.viewer, { archived: rc.query.get("archived") === "1" }), { access: "viewer" });

  router.post(P, async (rc) => {
    const body = await jsonBody(rc);
    return pages.create(rc.project().id, body as unknown as PageInput, owner(rc));
  });

  router.patch(PG, async (rc) => {
    const page = pageOf(rc);
    const body = await jsonBody(rc);
    const patch: PagePatch = {};
    for (const key of PATCH_KEYS) if (body[key] !== undefined) (patch as Record<string, unknown>)[key] = body[key];
    return pages.update(page.projectId, page.id, patch);
  });

  router.delete(PG, async (rc) => {
    const page = pageOf(rc);
    await pages.remove(page.projectId, page.id);
    return { ok: true };
  });

  router.get(`${PG}/board`, (rc) => pages.board(rc.project().id, parsePageRef(rc.params.page), { ref: rc.query.get("ref") || undefined, viewer: rc.viewer }), { access: "viewer" });

  router.put(`${PG}/scope`, async (rc) => {
    const page = pageOf(rc);
    const body = await jsonBody(rc);
    return pages.setScope(page.projectId, page.id, body as unknown as PageScopeInput, "owner");
  });

  router.post(`${PG}/capture`, async (rc) => {
    const page = pageOf(rc);
    const body = await jsonBody(rc);
    return pages.capture(page.projectId, page.id, { flowIds: strList(body.flowIds, "flowIds"), screenIds: strList(body.screenIds, "screenIds"), fetch: body.fetch === true }, owner(rc));
  });

  // ---------------------------------------------------------------- frontier

  router.get(
    `${PG}/frontier`,
    (rc) => {
      const page = pageOf(rc);
      const items = pages.frontier(page.projectId, page.id, { state: states(rc) });
      return rc.viewer.role === "guest" ? items.map((i) => ({ ...i, taskId: null })) : items;
    },
    { access: "viewer" },
  );

  // The owner's "add route", and `vibeboard frontier add --task <id>` for agents without MCP.
  router.post(`${PG}/frontier`, async (rc) => {
    const page = pageOf(rc);
    const body = await jsonBody(rc);
    if (!Array.isArray(body.items)) throw new HttpError(400, "items must be a list of {route, app?, role?, title?, reason?, priority?, screen?}", "invalid_body");
    const taskId = str(body.taskId, "taskId");
    let task: Task | null = null;
    if (taskId) {
      task = pages.ctx.services.tasks.get(taskId);
      if (task.projectId !== page.projectId) throw new HttpError(400, `Task ${taskId} belongs to another project.`, "invalid_body");
    }
    return pages.reportFrontier(page.projectId, page.id, body.items as FrontierInput[], task ? "agent" : "owner", task?.id ?? null);
  });

  router.patch("/api/p/:project/frontier/:id", async (rc) => {
    const body = await jsonBody(rc);
    return pages.updateFrontier(rc.project().id, rc.params.id, {
      state: body.state as FrontierState | undefined,
      priority: body.priority as number | undefined,
      taskId: body.taskId === null ? null : str(body.taskId, "taskId"),
    });
  });

  // ---------------------------------------------------------------- T3

  router.post(`${PG}/explore`, async (rc) => {
    const page = pageOf(rc);
    const body = await jsonBody(rc);
    if (body.budget !== undefined && body.budget !== null && typeof body.budget !== "number") throw new HttpError(400, "budget must be a number", "invalid_body");
    return pages.explore(
      page.projectId,
      page.id,
      { budget: (body.budget as number | null) ?? undefined, roles: strList(body.roles, "roles"), frontierIds: strList(body.frontierIds, "frontierIds"), text: str(body.text, "text"), model: model(body.model) },
      owner(rc),
    );
  });

  router.post(`${PG}/work`, async (rc) => {
    const page = pageOf(rc);
    const body = await jsonBody(rc);
    return pages.work(page.projectId, page.id, { text: str(body.text, "text"), model: model(body.model) }, owner(rc));
  });
}
