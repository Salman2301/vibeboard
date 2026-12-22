// The board module: ProjectsService, GitService and BoardService on ctx.services, their HTTP
// routes and MCP surface, the per-project git watchers and the T3 project link.
import type { Ctx, Module } from "../core/context.ts";
import { BoardServiceImpl, StateCache } from "./board.ts";
import { cancelClones } from "./clone.ts";
import { DesignService, registerDesignRoutes } from "./design-routes.ts";
import { BoardItems, registerBoardItemRoutes } from "./items.ts";
import { GitServiceImpl } from "./git.ts";
import { ImageStore } from "./images.ts";
import { registerMapsMcp } from "./maps-mcp.ts";
import { registerMapRoutes } from "./maps-routes.ts";
import { MapStore } from "./maps.ts";
import { PROJECTS_URI, boardUri, registerBoardMcp, screenImageUri, screenUri } from "./mcp.ts";
import { ProjectsServiceImpl } from "./projects.ts";
import { registerBoardRoutes } from "./routes.ts";
import { ProjectWatchers } from "./watcher.ts";

interface Running {
  ctx: Ctx;
  projects: ProjectsServiceImpl;
  watchers: ProjectWatchers;
  unsubscribe: (() => void)[];
}

let running: Running | null = null;

/** The last discovery error logged per project: the same one again (a project with no config) is not repeated. */
const discoveryErrors = new Map<string, string>();

/** Re-scan a project's flows so its lanes follow the files (needs the runner's discovery). */
function refreshFlows(ctx: Ctx, projectId: string): void {
  const runner = ctx.services.runner;
  if (!runner) return;
  runner.refreshFlows(projectId).then(
    () => discoveryErrors.delete(projectId),
    (err: Error) => {
      if (discoveryErrors.get(projectId) === err.message) return;
      discoveryErrors.set(projectId, err.message);
      ctx.log.warn("flow discovery failed", { projectId, error: err.message });
    },
  );
}

export const module: Module = {
  name: "board",
  init(ctx, router, mcp) {
    const images = new ImageStore(ctx.home);
    const maps = new MapStore(ctx.home);
    // The three services reference each other; each is created before any call reaches it.
    let board: BoardServiceImpl | null = null;
    let watchers: ProjectWatchers | null = null;
    const git: GitServiceImpl = new GitServiceImpl({
      project: (id) => projects.get(id),
      apps: (id) => projects.lastGoodConfig(id)?.apps ?? null,
      // The board's default matcher: a submodule's path counts when the globs reach inside it.
      affectedScreens: (id, files) => board?.affectedScreens(id, files) ?? [],
      warn: (msg, data) => ctx.log.warn(msg, data),
    });
    const states = new StateCache(git);
    const projects: ProjectsServiceImpl = new ProjectsServiceImpl(ctx, git, {
      activated(project) {
        watchers?.start(project);
        refreshFlows(ctx, project.id);
      },
      archived(project) {
        watchers?.stop(project.id);
      },
      configChanged(project) {
        // App inputs come from the config: the cached state's inputs keys are stale now.
        states.invalidate(project.id);
        ctx.bus.emit({ type: "board.changed", projectId: project.id, reason: "config" });
        mcp.resourceUpdated(boardUri(project.slug));
        refreshFlows(ctx, project.id);
      },
      stateOf: (id) => states.get(id),
    });
    board = new BoardServiceImpl({
      ctx,
      projects,
      git,
      images,
      maps,
      states,
      changed(project, reason, screenIds) {
        ctx.bus.emit({ type: "board.changed", projectId: project.id, reason });
        mcp.resourceUpdated(boardUri(project.slug));
        for (const id of new Set(screenIds ?? [])) {
          mcp.resourceUpdated(screenUri(project.slug, id));
          mcp.resourceUpdated(screenImageUri(project.slug, id));
        }
      },
    });
    watchers = new ProjectWatchers({
      ctx,
      projects,
      git,
      board,
      states,
      onState(project, state) {
        ctx.bus.emit({ type: "git.changed", projectId: project.id, git: state });
        mcp.resourceUpdated(boardUri(project.slug));
      },
    });

    ctx.services.projects = projects;
    ctx.services.git = git;
    ctx.services.board = board;
    registerBoardRoutes(router, { ctx, projects, git, board, images });
    registerBoardMcp(mcp, { ctx, projects, board, images });
    registerMapRoutes(ctx, router, maps);
    registerMapsMcp(ctx, mcp, maps);
    const designSystem = new DesignService({ ctx, projects, git, board, maps, states });
    registerDesignRoutes(router, designSystem);
    board.designSystem = (projectId) => designSystem.designSystem(projectId);
    registerBoardItemRoutes(router, new BoardItems(ctx));

    const unsubscribe = [
      ctx.bus.subscribe((event) => {
        if (event.type === "projects.changed") mcp.resourceUpdated(PROJECTS_URI);
      }),
    ];
    running = { ctx, projects, watchers, unsubscribe };
  },

  start() {
    if (!running) return;
    const { ctx, projects, watchers, unsubscribe } = running;
    for (const project of projects.list()) {
      projects.reloadConfig(project.id);
      watchers.start(project);
      // Flow files may have changed while the daemon was down.
      refreshFlows(ctx, project.id);
    }
    // Logos for projects added before the finder existed: in the background, the board does not wait.
    void projects.backfillIcons().catch((err: Error) => ctx.log.warn("logo lookup at startup failed", { error: err.message }));
    const t3 = ctx.services.t3;
    if (t3) {
      unsubscribe.push(
        t3.onStatus((status) => {
          if (status.connected) void projects.linkT3Projects();
        }),
      );
      if (t3.status().connected) void projects.linkT3Projects();
    }
  },

  async stop() {
    if (!running) return;
    running.watchers.stopAll();
    for (const off of running.unsubscribe) off();
    running = null;
    await cancelClones();
  },
};

export { BoardServiceImpl } from "./board.ts";
export { GitServiceImpl, GitError } from "./git.ts";
export { ProjectsServiceImpl } from "./projects.ts";
