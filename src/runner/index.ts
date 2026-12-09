// The runner module: RunnerService on ctx.services.runner (flows, tables, leases and the
// queue, dev servers, worktree setup, the Maestro / Playwright / custom runners), its
// HTTP routes and its MCP tools and resources.
import type { Module } from "../core/context.ts";
import { ACTIVE_RUN_STATUSES } from "../shared/types.ts";
import { registerRunnerMcp, runLogUri, TABLES_URI } from "./mcp.ts";
import { registerRunnerRoutes } from "./routes.ts";
import { RunnerServiceImpl } from "./service.ts";
import { registerStationRoutes } from "./station-routes.ts";
import { registerWarmRoutes } from "./warm-routes.ts";

let service: RunnerServiceImpl | null = null;
let unsubscribe: (() => void) | null = null;

export const module: Module = {
  name: "runner",
  init(ctx, router, mcp) {
    const runner = new RunnerServiceImpl(ctx, { onTablesChanged: () => mcp.resourceUpdated(TABLES_URI) });
    // Before any route is live: fail what the previous daemon left running.
    runner.recover();
    service = runner;
    ctx.services.runner = runner;
    registerRunnerRoutes(router, runner, ctx);
    registerWarmRoutes(router, runner);
    registerStationRoutes(router, runner, ctx);
    registerRunnerMcp(mcp, runner, ctx);
    unsubscribe = ctx.bus.subscribe((event) => {
      if (event.type === "run.updated" && !ACTIVE_RUN_STATUSES.includes(event.run.status)) mcp.resourceUpdated(runLogUri(event.run.id));
    });
  },
  async start() {
    await service?.start();
  },
  async stop() {
    unsubscribe?.();
    await service?.stop();
  },
};

export { RunnerServiceImpl } from "./service.ts";
