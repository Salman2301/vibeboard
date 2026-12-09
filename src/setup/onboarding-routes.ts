// Routes of the Get started checklist (owner only).
import { HttpError } from "../core/context.ts";
import type { RequestCtx, Router } from "../core/context.ts";
import type { OnboardingService } from "./onboarding.ts";

async function jsonBody(rc: RequestCtx): Promise<Record<string, unknown>> {
  const body = await rc.body<unknown>();
  if (body == null) return {};
  if (typeof body !== "object" || Array.isArray(body)) throw new HttpError(400, "Expected a JSON object", "invalid_body");
  return body as Record<string, unknown>;
}

export function registerOnboardingRoutes(router: Router, onboarding: OnboardingService): void {
  const P = "/api/p/:project/onboarding";
  router.get(P, (rc) => onboarding.get(rc.project().id));
  router.post(`${P}/run`, async (rc) => onboarding.run(rc.project().id, await jsonBody(rc), { kind: "owner", name: rc.viewer.name || "Owner" }));
  router.post(`${P}/skip`, async (rc) => {
    const body = await jsonBody(rc);
    return onboarding.skip(rc.project().id, body.step, body.skip !== false);
  });
}
