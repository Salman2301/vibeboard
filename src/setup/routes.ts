// HTTP routes of project setup (web/src/api/client.ts). Owner only: the setup names roles, branches and
// where test accounts come from.
import { HttpError } from "../core/context.ts";
import type { RequestCtx, Router } from "../core/context.ts";
import type { Author, ModelSelection, SetupConfirm, SetupPatch } from "../shared/types.ts";
import type { SetupServiceImpl } from "./service.ts";

type Body = Record<string, unknown>;

async function jsonBody(rc: RequestCtx): Promise<Body> {
  const body = await rc.body<unknown>();
  if (body == null) return {};
  if (typeof body !== "object" || Array.isArray(body)) throw new HttpError(400, "Expected a JSON object", "invalid_body");
  return body as Body;
}

function owner(rc: RequestCtx): Author {
  return { kind: "owner", name: rc.viewer.name || "Owner" };
}

function model(value: unknown): ModelSelection | null | undefined {
  if (value === undefined) return undefined;
  if (value === null) return null;
  const m = value as ModelSelection;
  if (typeof m !== "object" || typeof m.instanceId !== "string" || typeof m.model !== "string") throw new HttpError(400, "model must be {instanceId, model, options?}", "invalid_body");
  return { instanceId: m.instanceId, model: m.model, ...(Array.isArray(m.options) ? { options: m.options } : {}) };
}

export function registerSetupRoutes(router: Router, setup: SetupServiceImpl): void {
  const P = "/api/p/:project/setup";

  router.get(P, (rc) => setup.get(rc.project().id));

  router.patch(P, async (rc) => {
    const body = await jsonBody(rc);
    // Only what the owner edits by hand; state and the init task follow the setup's own steps.
    const patch: SetupPatch = {};
    if (body.roles !== undefined) patch.roles = body.roles as SetupPatch["roles"];
    if (body.environments !== undefined) patch.environments = body.environments as SetupPatch["environments"];
    if (body.budget !== undefined) patch.budget = body.budget as number;
    if (body.productionData !== undefined) patch.productionData = body.productionData as boolean;
    if (body.signUp !== undefined) patch.signUp = body.signUp as SetupPatch["signUp"];
    return setup.save(rc.project().id, patch);
  });

  // "Hide in captures" (the board): {selector, hide: false} takes one off the list again.
  router.post(`${P}/capture-hide`, async (rc) => {
    const body = await jsonBody(rc);
    if (body.hide !== undefined && typeof body.hide !== "boolean") throw new HttpError(400, "hide must be true or false", "invalid_body");
    return setup.setCaptureHide(rc.project().id, body.selector, body.hide !== false);
  });

  router.post(`${P}/initialize`, async (rc) => {
    const body = await jsonBody(rc);
    return setup.initialize(rc.project().id, { model: model(body.model) }, owner(rc));
  });

  // `vibeboard setup submit --task <id> <file>`: the init agent without MCP.
  router.post(`${P}/proposal`, async (rc) => {
    const project = rc.project();
    const body = await jsonBody(rc);
    if (typeof body.taskId !== "string" || !body.taskId) throw new HttpError(400, "taskId is required", "invalid_body");
    const ref = body.taskId.replace(/^#/, "");
    const tasks = setup.services.tasks;
    const task = /^\d+$/.test(ref) ? tasks.list(project.id).find((t) => t.number === Number(ref)) : tasks.get(ref);
    if (!task || task.projectId !== project.id) throw new HttpError(404, `No task ${body.taskId} in ${project.slug}`, "unknown_task");
    return setup.submitProposal(task.id, body.proposal as Parameters<SetupServiceImpl["submitProposal"]>[1]);
  });

  router.post(`${P}/confirm`, async (rc) => {
    const body = await jsonBody(rc);
    return setup.confirm(rc.project().id, body as unknown as SetupConfirm, owner(rc));
  });
}
