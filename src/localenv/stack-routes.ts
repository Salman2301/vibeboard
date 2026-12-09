// Routes of the local stack (owner only): which stack the project is connected to, adopting another checkout's
// stack, stopping it, running migrations and cleaning up fresh sign-up accounts. Stopping, migrating and cleaning
// up need confirm: true.
import { HttpError } from "../core/context.ts";
import type { RequestCtx, Router } from "../core/context.ts";
import type { LocalEnvServiceImpl } from "./service.ts";

async function jsonBody(rc: RequestCtx): Promise<Record<string, unknown>> {
  const body = await rc.body<unknown>();
  if (body == null) return {};
  if (typeof body !== "object" || Array.isArray(body)) throw new HttpError(400, "Expected a JSON object", "invalid_body");
  return body as Record<string, unknown>;
}

export function registerStackRoutes(router: Router, localEnv: LocalEnvServiceImpl): void {
  const P = "/api/p/:project/local-env";

  router.get(`${P}/stack`, (rc) => localEnv.stack(rc.project().id, { fresh: rc.query.get("fresh") === "1" }));
  router.get("/api/local-env/stacks", () => localEnv.stacks());

  router.put(`${P}/adopt`, async (rc) => {
    const body = await jsonBody(rc);
    if (body.composeProject !== null && typeof body.composeProject !== "string") throw new HttpError(400, "composeProject must be a compose project name or null", "invalid_body");
    return localEnv.adopt(rc.project().id, body.composeProject as string | null);
  });

  router.post(`${P}/stop-other`, async (rc) => localEnv.stopOther(rc.project().id, await jsonBody(rc)));

  router.post(`${P}/migrate`, async (rc) => {
    const body = await jsonBody(rc);
    return localEnv.start(rc.project().id, "migrate", { confirm: body.confirm });
  });

  router.post(`${P}/cleanup-signups`, async (rc) => {
    const body = await jsonBody(rc);
    const res = await localEnv.cleanupSignups(rc.project().id, { confirm: body.confirm });
    if (res.skipped) throw new HttpError(409, res.skipped, "cleanup_skipped");
    return { cleaned: res.cleaned, left: res.left };
  });
}
