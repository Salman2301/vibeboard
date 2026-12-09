// The warm-up (owner only): GET shows the slots, the base, the warm screens and the devices held at them; POST
// starts a warm-up in the background (the Prepare button, and a way to warm before the first comment) and answers
// with the status as it is; PUT /screens saves an app's warm picks ({ app, screens: (screenId | { screenId, role })[] },
// empty: back to the default).
import { HttpError, type Router } from "../core/context.ts";
import type { RunnerServiceImpl } from "./service.ts";

export function registerWarmRoutes(router: Router, runner: RunnerServiceImpl): void {
  router.get("/api/p/:project/warm", (rc) => runner.warmStatus(rc.project().id));
  router.post("/api/p/:project/warm/prepare", (rc) => {
    const project = rc.project();
    void runner.prewarm({ projectId: project.id }).catch(() => undefined);
    return runner.warmStatus(project.id);
  });
  router.put("/api/p/:project/warm/screens", async (rc) => {
    const body = await rc.body<{ app?: unknown; screens?: unknown }>();
    if (!body || typeof body !== "object") throw new HttpError(400, "Send {app, screens}", "invalid_body");
    return runner.setWarmScreens(rc.project().id, body);
  });
}
