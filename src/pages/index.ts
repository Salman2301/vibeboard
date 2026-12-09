// The pages module: PagesService on ctx.services.pages (the explore and work boards of the project nav,
// their scope and frontier), its HTTP routes (the Git panel's and the code viewer's among them) and MCP
// surface (with the git tools agents use on their own checkout). start() follows tasks: every live
// comment / ask task without a page gets its own `task-<n>` work page (backfilled at start), tasks
// launched for a page are attached to it, ended tasks give their queued frontier back, and `task-<n>`
// pages archive themselves a week after their task ended.
import type { Module } from "../core/context.ts";
import type { Task } from "../shared/types.ts";
import { registerCodeRoutes } from "./code-routes.ts";
import { registerGitFixRoutes } from "./gitfix-routes.ts";
import { registerPageGitRoutes } from "./gitroutes.ts";
import { registerGitWorkMcp } from "./gitwork-mcp.ts";
import { registerCheckoutGitRoutes, registerGitRefRoutes, registerGitWorkRoutes } from "./gitwork-routes.ts";
import { registerPagesMcp } from "./mcp.ts";
import { registerPageRoutes } from "./routes.ts";
import { PagesServiceImpl } from "./service.ts";

const ARCHIVE_SWEEP_MS = 3600_000;

let service: PagesServiceImpl | null = null;
const unsubscribe: (() => void)[] = [];
let sweep: NodeJS.Timeout | null = null;

export function createPagesService(ctx: Parameters<Module["init"]>[0]): PagesServiceImpl {
  return new PagesServiceImpl(ctx);
}

export const module: Module = {
  name: "pages",
  init(ctx, router, mcp) {
    const pages = createPagesService(ctx);
    service = pages;
    ctx.services.pages = pages;
    registerPageRoutes(router, pages);
    registerPageGitRoutes(ctx, router);
    registerGitWorkRoutes(ctx, router);
    registerGitRefRoutes(ctx, router);
    registerGitFixRoutes(ctx, router);
    registerCheckoutGitRoutes(ctx, router);
    registerCodeRoutes(ctx, router);
    registerPagesMcp(mcp, pages);
    registerGitWorkMcp(ctx, mcp);
  },

  start() {
    const pages = service;
    if (!pages) return;
    const { ctx } = pages;
    // Task events arrive mid-update in the tasks module: handled once it is done.
    const handle = (task: Task) =>
      setImmediate(() => {
        try {
          pages.onTaskUpdated(ctx.services.tasks.get(task.id));
        } catch (error) {
          ctx.log.warn("pages: could not follow a task", { taskId: task.id, error: (error as Error).message });
        }
      });
    unsubscribe.push(
      ctx.bus.subscribe((event) => {
        if (event.type === "task.updated") handle(event.task);
      }),
    );
    const archive = () => {
      try {
        pages.archiveEnded();
      } catch (error) {
        ctx.log.warn("pages: archiving ended task pages failed", { error: (error as Error).message });
      }
    };
    try {
      pages.backfill();
    } catch (error) {
      ctx.log.warn("pages: backfilling task pages failed", { error: (error as Error).message });
    }
    archive();
    sweep = setInterval(archive, ARCHIVE_SWEEP_MS);
    sweep.unref();
  },

  stop() {
    for (const off of unsubscribe.splice(0)) off();
    if (sweep) clearInterval(sweep);
    sweep = null;
    service = null;
  },
};

export { PagesServiceImpl } from "./service.ts";
