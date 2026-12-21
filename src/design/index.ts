// The design module (docs/plans/design-canvas.md): the design canvas's frames as DesignService on
// ctx.services.design, their HTTP routes and their MCP tools and resource.
import type { Module } from "../core/context.ts";
import { designUri, registerDesignMcp } from "./mcp.ts";
import { registerDesignRoutes } from "./routes.ts";
import { DesignStore } from "./store.ts";

export const module: Module = {
  name: "design",
  init(ctx, router, mcp) {
    const store = new DesignStore(ctx, {
      onChange(projectId) {
        try {
          mcp.resourceUpdated(designUri(ctx.services.projects.get(projectId).slug));
        } catch {
          // The project went away: nobody follows its canvas.
        }
      },
    });
    ctx.services.design = store;
    registerDesignRoutes(ctx, router, store);
    registerDesignMcp(ctx, mcp, store);
  },
};

export { DesignStore } from "./store.ts";
