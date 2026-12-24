// HTTP routes of the runner (see web/src/api/client.ts). Runs are visible to guests of
// their project in a projection without logs, paths, thread ids or the checkout; tables,
// logs, dev servers and every action are owner-only.
import { createReadStream, existsSync } from "node:fs";
import { pipeline } from "node:stream/promises";
import { HttpError, type Ctx, type RequestCtx, type Router } from "../core/context.ts";
import { PLATFORMS, type Account, type Author, type Id, type Platform, type Run, type Viewer } from "../shared/types.ts";
import type { VibeBoardConfig } from "../shared/config.ts";
import { parsePageRef } from "../pages/ref.ts";
import { accountsFile, listAccounts, removeAccount, saveAccount } from "./accounts.ts";
import { helperFiles } from "./helpers.ts";
import { scrubPaths } from "./redact.ts";
import type { RunnerServiceImpl } from "./service.ts";

/** What a guest may see of a run. */
export function runForViewer(run: Run, viewer: Viewer): Run {
  if (viewer.role === "owner") return run;
  return {
    ...run,
    checkout: "",
    taskId: null,
    threadId: null,
    logTail: [],
    // Field by field: a new GitState field (dirtySubmodules: repo paths) stays out until it is listed.
    git: run.git ? { checkout: "", head: run.git.head, branch: run.git.branch, tree: run.git.tree, dirty: run.git.dirty, quality: run.git.quality, inputs: run.git.inputs, anchor: null, at: run.git.at } : null,
    requestedBy: { kind: run.requestedBy.kind, name: run.requestedBy.name },
    error: run.error ? scrubPaths(run.error) : null,
    retryReasons: run.retryReasons.map(scrubPaths),
    progress: { ...run.progress, step: run.progress.step ? scrubPaths(run.progress.step) : null },
    failure: run.failure ? { ...run.failure, step: scrubPaths(run.failure.step), imageUrl: null } : null,
  };
}

function maySee(viewer: Viewer, projectId: Id): boolean {
  return viewer.projectIds === "all" || viewer.projectIds.includes(projectId);
}

export function ownerAuthor(viewer: Viewer): Author {
  return { kind: "owner", name: viewer.name || "Owner" };
}

const str = (v: unknown): string | undefined => (typeof v === "string" && v.trim() ? v.trim() : undefined);

function strList(v: unknown, field: string): string[] | undefined {
  if (v === undefined || v === null) return undefined;
  if (!Array.isArray(v) || v.some((x) => typeof x !== "string" || !x.trim())) throw new HttpError(400, `${field} must be a list of strings.`, "bad_request");
  return v.map((x: string) => x.trim());
}

function flag(q: URLSearchParams, name: string): boolean | undefined {
  const v = q.get(name);
  if (v === null) return undefined;
  return v === "1" || v === "true";
}

function limitOf(q: URLSearchParams): number | undefined {
  const n = Number(q.get("limit"));
  return Number.isFinite(n) && n > 0 ? Math.min(n, 500) : undefined;
}

async function body(rc: RequestCtx): Promise<Record<string, unknown>> {
  const b = await rc.body<unknown>();
  if (b === null || b === undefined) return {};
  if (typeof b !== "object" || Array.isArray(b)) throw new HttpError(400, "The body must be a JSON object.", "bad_request");
  return b as Record<string, unknown>;
}

export function registerRunnerRoutes(router: Router, runner: RunnerServiceImpl, ctx: Ctx): void {
  // ---------------------------------------------------------------- runs

  router.get(
    "/api/p/:project/runs",
    (rc) => {
      const project = rc.project();
      const runs = runner.runs(project.id, { active: flag(rc.query, "active"), limit: limitOf(rc.query), flowId: str(rc.query.get("flow")), taskId: str(rc.query.get("task")) });
      return runs.map((r) => runForViewer(r, rc.viewer));
    },
    { access: "viewer" },
  );

  router.post("/api/p/:project/runs", async (rc) => {
    const project = rc.project();
    const b = await body(rc);
    // `taskId` / `checkout`: the CLI fallback for agents without MCP (`vibeboard capture --task <id>`,
    // or run inside a task worktree). The web app sends neither.
    const taskId = str(b.taskId);
    if (taskId) {
      const task = ctx.services.tasks.get(taskId);
      if (task.projectId !== project.id) throw new HttpError(404, "Task not found in this project.", "not_found");
      if (!task.worktreePath && task.mode === "worktree") throw new HttpError(409, `Task #${task.number} has no worktree yet.`, "task_not_ready");
      return runner.capture({
        projectId: project.id,
        checkout: task.worktreePath ?? undefined,
        app: str(b.app),
        flowIds: strList(b.flowIds, "flowIds"),
        screenIds: strList(b.screenIds, "screenIds"),
        devices: strList(b.devices, "devices"),
        trigger: "task",
        priority: "task",
        taskId: task.id,
        threadId: task.threadId,
        t3RunId: task.thread?.activeRunId ?? null,
        requestedBy: { kind: "agent", name: task.thread?.modelLabel ?? "Agent", threadId: task.threadId ?? undefined },
      });
    }
    // The CLI from one of the owner's own worktrees: shots go on that worktree's page (as for the MCP capture).
    const checkout = str(b.checkout);
    const page = checkout && checkout !== project.root ? await ctx.services.pages?.worktreePageFor?.(project.id, checkout).catch(() => null) : null;
    return runner.capture({
      projectId: project.id,
      ...(page ? { pageId: page.id, flowsFrom: "checkout" as const } : { checkout }),
      app: str(b.app),
      flowIds: strList(b.flowIds, "flowIds"),
      screenIds: strList(b.screenIds, "screenIds"),
      devices: strList(b.devices, "devices"),
      trigger: b.uncommitted === true ? "uncommitted" : "manual",
      priority: "manual",
      requestedBy: ownerAuthor(rc.viewer),
    });
  });

  // "Capture all": refresh the flows and run every one. /explore is its old name (Explore is now the T3 task).
  router.post("/api/p/:project/capture-all", (rc) => runner.explore(rc.project().id, ownerAuthor(rc.viewer)));
  router.post("/api/p/:project/explore", (rc) => runner.explore(rc.project().id, ownerAuthor(rc.viewer)));

  // ---------------------------------------------------------------- sign-in accounts (owner only; passwords never sent back)

  const configOf = (projectId: Id): VibeBoardConfig | null => {
    try {
      return ctx.services.projects.config(projectId);
    } catch {
      // A broken config still lists the roles added on the board.
      return null;
    }
  };

  /** The roles with the flows that sign in as each; every lane's "needs sign-in" brought up to date. */
  const withFlows = (projectId: Id, accounts: Account[]): Account[] => {
    let byRole = new Map<string, string[]>();
    try {
      byRole = runner.signInWaits(projectId);
    } catch {}
    return accounts.map((a) => ({ ...a, flowIds: byRole.get(a.id) ?? [] }));
  };

  router.get("/api/p/:project/accounts", (rc) => {
    const project = rc.project();
    return withFlows(project.id, listAccounts(configOf(project.id), accountsFile(ctx.home, project.id)));
  });

  router.put("/api/p/:project/accounts/:role", async (rc) => {
    const project = rc.project();
    const b = await body(rc);
    const text = (key: string): string | undefined => {
      const v = b[key];
      if (v === undefined || v === null) return undefined;
      if (typeof v !== "string") throw new HttpError(400, `${key} must be a string.`, "bad_request");
      return v;
    };
    const saved = saveAccount(configOf(project.id), accountsFile(ctx.home, project.id), rc.params.role, {
      title: text("title"),
      description: text("description"),
      email: text("email"),
      password: text("password"),
      apps: b.apps === undefined ? undefined : (strList(b.apps, "apps") ?? []),
    });
    return withFlows(project.id, [saved])[0];
  });

  router.delete("/api/p/:project/accounts/:role", (rc) => {
    const project = rc.project();
    removeAccount(configOf(project.id), accountsFile(ctx.home, project.id), rc.params.role);
    withFlows(project.id, []);
    return { ok: true };
  });

  router.get("/api/runs", (rc) => runner.runs(null, { active: flag(rc.query, "active"), limit: limitOf(rc.query) }));

  router.get(
    "/api/runs/:id",
    async (rc) => {
      const run = await runner.runWithTail(rc.params.id);
      if (!maySee(rc.viewer, run.projectId)) throw new HttpError(404, "Run not found.", "not_found");
      return runForViewer(run, rc.viewer);
    },
    { access: "viewer" },
  );

  router.get("/api/runs/:id/log", async (rc) => {
    const path = runner.logPath(rc.params.id);
    if (!existsSync(path)) throw new HttpError(404, "This run has no log yet.", "not_found");
    rc.res.writeHead(200, { "content-type": "text/plain; charset=utf-8", "cache-control": "no-store", "x-content-type-options": "nosniff" });
    await pipeline(createReadStream(path), rc.res).catch(() => {});
    return undefined;
  });

  router.post("/api/runs/:id/cancel", (rc) => runner.cancel(rc.params.id));

  // ---------------------------------------------------------------- open a screen to test it (owner only)

  router.post("/api/p/:project/screens/:screen/open", async (rc) => {
    const project = rc.project();
    const b = await body(rc);
    if (b.side != null && b.side !== "before" && b.side !== "after") throw new HttpError(400, 'side must be "before" or "after".', "bad_request");
    const page = str(b.page);
    return runner.openScreen(
      project.id,
      rc.params.screen,
      { page: page ? parsePageRef(page) : undefined, side: (b.side as "before" | "after" | null) ?? undefined, flowId: str(b.flowId), device: str(b.device), role: str(b.role) },
      ownerAuthor(rc.viewer),
    );
  });

  router.post("/api/runs/:id/done", (rc) => runner.done(rc.params.id));

  // ---------------------------------------------------------------- tables

  router.get("/api/tables", () => runner.tables());

  router.post("/api/tables", async (rc) => {
    const b = await body(rc);
    const platform = b.platform as Platform;
    if (!PLATFORMS.includes(platform)) throw new HttpError(400, `platform must be one of ${PLATFORMS.join(", ")}.`, "bad_request");
    const count = Number(b.count ?? 1);
    if (!Number.isInteger(count)) throw new HttpError(400, "count must be a whole number.", "bad_request");
    return runner.createTables({ platform, count, deviceType: str(b.deviceType) ?? null, projectId: str(b.projectId) ?? null });
  });

  router.patch("/api/tables/:id", async (rc) => {
    const b = await body(rc);
    const patch: { projectId?: Id | null; name?: string } = {};
    if ("projectId" in b) {
      if (b.projectId !== null && !str(b.projectId)) throw new HttpError(400, "projectId must be a project id or null.", "bad_request");
      patch.projectId = b.projectId === null ? null : (str(b.projectId) as string);
    }
    if ("name" in b) {
      if (typeof b.name !== "string") throw new HttpError(400, "name must be a string.", "bad_request");
      patch.name = b.name;
    }
    return runner.updateTable(rc.params.id, patch);
  });

  router.delete("/api/tables/:id", (rc) => runner.removeTable(rc.params.id));

  router.post("/api/tables/:id/free", (rc) => {
    runner.freeTable(rc.params.id, "freed by the owner");
    return runner.tables();
  });

  router.get("/api/tables/:id/thumbnail.png", async (rc) => {
    const png = await runner.tableThumbnail(rc.params.id);
    if (!png) throw new HttpError(404, "No screen to show for this table.", "not_found");
    rc.res.writeHead(200, { "content-type": "image/png", "content-length": String(png.length), "cache-control": "no-store" });
    rc.res.end(png);
    return undefined;
  });

  router.post("/api/devservers/stop", async (rc) => {
    const b = await body(rc);
    const checkout = str(b.checkout);
    if (!checkout) throw new HttpError(400, "checkout is required.", "bad_request");
    await runner.stopDevServers(checkout);
    return runner.tables();
  });

  // ---------------------------------------------------------------- flows, helpers, worktrees

  router.post("/api/p/:project/flows/refresh", (rc) => runner.refreshFlows(rc.project().id));

  router.get("/api/p/:project/helpers", (rc) => {
    const project = rc.project();
    let config = null;
    try {
      config = runner.config(project);
    } catch {}
    return { files: helperFiles(config) };
  });

  router.post("/api/p/:project/worktree-setup", async (rc) => {
    const project = rc.project();
    const b = await body(rc);
    const checkout = str(b.checkout);
    if (!checkout) throw new HttpError(400, "checkout is required.", "bad_request");
    const log: string[] = [];
    const result = await runner.worktreeSetup(project.id, checkout, (line) => {
      log.push(line);
      if (log.length > 200) log.shift();
    });
    return { ok: true, ...result, log };
  });
}

