// Stations over HTTP (owner only, the router's default): a project's stations with the whole chain of each
// (code, dependencies, dev servers, stack, devices), every project's for the machine-wide page, and the two
// things the owner does from there: warm a free station on the latest base branch, and start the local stack.
// Parking and bringing back a thread are thread actions: POST /api/tasks/:id/park and /resume (src/tasks/routes.ts).
import type { Ctx, Router } from "../core/context.ts";
import type { StationsView } from "../shared/stations.ts";
import type { RunnerServiceImpl } from "./service.ts";

export function registerStationRoutes(router: Router, runner: RunnerServiceImpl, ctx: Ctx): void {
  router.get("/api/p/:project/stations", (rc) => runner.stations.view(rc.project().id));
  router.get("/api/stations", async () => {
    // A project whose config cannot be read has no stations to show; the others still do.
    const views = await Promise.all(ctx.services.projects.list().map((project) => runner.stations.view(project.id).catch(() => null)));
    return views.filter((view): view is StationsView => view !== null);
  });
  router.post("/api/p/:project/stations/warm", (rc) => {
    const project = rc.project();
    void runner.prewarm({ projectId: project.id }).catch(() => undefined);
    return runner.stations.view(project.id);
  });
  router.post("/api/p/:project/stations/stack/start", (rc) => {
    const project = rc.project();
    void runner.stations.startStack(project.id);
    return runner.stations.view(project.id);
  });
}
