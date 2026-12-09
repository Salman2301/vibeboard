// HTTP routes of the local environment (Setup → Local environment; web/src/api/client.ts). Owner only (the
// router's default): they show commands, paths and env values, and run commands on this machine. Stopping and
// seeding need confirm: true (the card asks first). Actions start in the background; GET shows them running.
import { HttpError } from "../core/context.ts";
import type { RequestCtx, Router } from "../core/context.ts";
import type { Author, ModelSelection } from "../shared/types.ts";
import type { LocalEnvServiceImpl } from "./service.ts";

type Body = Record<string, unknown>;

async function jsonBody(rc: RequestCtx): Promise<Body> {
  const body = await rc.body<unknown>();
  if (body == null) return {};
  if (typeof body !== "object" || Array.isArray(body)) throw new HttpError(400, "Expected a JSON object", "invalid_body");
  return body as Body;
}

function model(value: unknown): ModelSelection | null | undefined {
  if (value === undefined) return undefined;
  if (value === null) return null;
  const m = value as ModelSelection;
  if (typeof m !== "object" || typeof m.instanceId !== "string" || typeof m.model !== "string") throw new HttpError(400, "model must be {instanceId, model, options?}", "invalid_body");
  return { instanceId: m.instanceId, model: m.model, ...(Array.isArray(m.options) ? { options: m.options } : {}) };
}

function owner(rc: RequestCtx): Author {
  return { kind: "owner", name: rc.viewer.name || "Owner" };
}

export function registerLocalEnvRoutes(router: Router, localEnv: LocalEnvServiceImpl): void {
  const P = "/api/p/:project/local-env";

  // ?fresh=1 asks Docker again instead of the few-seconds cache.
  router.get(P, (rc) => localEnv.status(rc.project().id, { fresh: rc.query.get("fresh") === "1" }));

  router.post(`${P}/up`, async (rc) => {
    const body = await jsonBody(rc);
    return localEnv.start(rc.project().id, "up", { confirm: body.confirm });
  });

  router.post(`${P}/down`, async (rc) => {
    const body = await jsonBody(rc);
    return localEnv.start(rc.project().id, "down", { confirm: body.confirm });
  });

  router.post(`${P}/seed`, async (rc) => {
    const body = await jsonBody(rc);
    return localEnv.start(rc.project().id, "seed", { confirm: body.confirm });
  });

  // ?lines=N (default 200, at most 2000).
  router.get(`${P}/logs`, (rc) => localEnv.logs(rc.project().id, Number(rc.query.get("lines") ?? 200)));

  // {use: true|false|null}: this machine's "use for captures" switch (null: follow localEnv.enabled).
  router.put(`${P}/use`, async (rc) => {
    const body = await jsonBody(rc);
    if (body.use !== null && typeof body.use !== "boolean") throw new HttpError(400, "use must be true, false or null", "invalid_body");
    return localEnv.setUse(rc.project().id, body.use as boolean | null);
  });

  router.post(`${P}/setup-task`, async (rc) => {
    const body = await jsonBody(rc);
    return localEnv.setupWithAi(rc.project().id, { model: model(body.model) }, owner(rc));
  });
}
