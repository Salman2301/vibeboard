// The setup module: SetupService on ctx.services.setup (project setup: the init task's proposal, the
// owner's confirmation, roles, environments and budget in <home>/projects/<id>/setup.json), its HTTP
// routes and MCP surface. start() watches for projects added while the daemon runs: their setup starts
// at "new", so Add project leads to the setup page.
import type { Ctx, Module } from "../core/context.ts";
import type { Id } from "../shared/types.ts";
import { registerSetupMcp } from "./mcp.ts";
import { OnboardingService } from "./onboarding.ts";
import { registerOnboardingRoutes } from "./onboarding-routes.ts";
import { registerSetupRoutes } from "./routes.ts";
import { registerSeedMcp, registerSeedRoutes, SeedService } from "./seed.ts";
import { SetupServiceImpl } from "./service.ts";

let started: { ctx: Ctx; setup: SetupServiceImpl } | null = null;
let unsubscribe: (() => void) | null = null;

export const module: Module = {
  name: "setup",
  init(ctx, router, mcp) {
    const setup = new SetupServiceImpl(ctx);
    started = { ctx, setup };
    ctx.services.setup = setup;
    registerSetupRoutes(router, setup);
    registerSetupMcp(mcp, setup);
    // Auto-seed with AI (Sign-ins): the seed task and its submit_accounts tool (./seed.ts).
    const seed = new SeedService(ctx);
    registerSeedRoutes(router, seed);
    registerSeedMcp(mcp, seed);
    // Get started: the five-step checklist and "Do the rest for me" (./onboarding.ts).
    registerOnboardingRoutes(router, new OnboardingService(ctx, setup, seed));
  },

  start() {
    if (!started) return;
    const { ctx, setup } = started;
    const { projects } = ctx.services;
    const known = new Set<Id>(projects.list({ includeArchived: true }).map((p) => p.id));
    unsubscribe = ctx.bus.subscribe((event) => {
      if (event.type !== "projects.changed") return;
      for (const project of projects.list({ includeArchived: true })) {
        if (known.has(project.id)) continue;
        known.add(project.id);
        try {
          setup.markNew(project.id);
        } catch (error) {
          ctx.log.warn("setup: could not start the setup of a new project", { projectId: project.id, error: String(error) });
        }
      }
    });
  },

  stop() {
    unsubscribe?.();
    unsubscribe = null;
  },
};

export { SetupServiceImpl } from "./service.ts";
