// The comments module: CommentsService on ctx.services.comments, its HTTP routes and MCP surface.
import type { Module } from "../core/context.ts";
import { commentUris, registerCommentMcp } from "./mcp.ts";
import { registerCommentRoutes } from "./routes.ts";
import { CommentsServiceImpl } from "./service.ts";

let service: CommentsServiceImpl | null = null;

export const module: Module = {
  name: "comments",
  init(ctx, router, mcp) {
    const comments: CommentsServiceImpl = new CommentsServiceImpl(ctx, {
      onChange(projectId, commentId) {
        for (const uri of commentUris(comments, projectId, commentId)) mcp.resourceUpdated(uri);
      },
    });
    service = comments;
    ctx.services.comments = comments;
    registerCommentRoutes(router, comments);
    registerCommentMcp(mcp, comments);
  },
  async stop() {
    // Let in-flight forwards record forwardedAt before the database closes.
    await service?.idle();
  },
};

export { CommentsServiceImpl } from "./service.ts";
