// MCP surface of the runner: capture / wait_run (return within ~45 s, progress meanwhile),
// runs, tables, add_flow, and the run log and tables resources. MCP callers are the owner
// or the owner's agents, so logs are allowed here. A budgeted explore task is told what its
// proposed lanes spent of its budget, and warned once they go over it (a soft limit).
import { existsSync, realpathSync } from "node:fs";
import { readFile } from "node:fs/promises";
import { join } from "node:path";
import { HttpError, type Ctx, type McpCallCtx, type McpContent, type McpRegistry, type McpToolResult } from "../core/context.ts";
import { now, parseJson, toJson } from "../core/util.ts";
import { ACTIVE_RUN_STATUSES, type Id, type Run, type Task } from "../shared/types.ts";
import { warmLabel } from "../shared/station.ts";
import { appForPath, isAppFlow, parseFlowFile } from "./discovery.ts";
import { callerCheckout } from "../pages/checkout.ts";
import { parsePageRef } from "../pages/ref.ts";
import type { RunnerServiceImpl } from "./service.ts";

const WAIT_MS = 45_000;
const PROGRESS_EVERY_MS = 5000;
const MAX_IMAGES = 6;
const TAIL_LINES = 25;

export const TABLES_URI = "vibeboard://tables";
export const runLogUri = (runId: string): string => `vibeboard://runs/${runId}/log`;

const isActive = (run: Run): boolean => ACTIVE_RUN_STATUSES.includes(run.status);
const str = (v: unknown): string | undefined => (typeof v === "string" && v.trim() ? v.trim() : undefined);
const strs = (v: unknown): string[] | undefined => (Array.isArray(v) ? v.filter((x): x is string => typeof x === "string" && !!x.trim()) : undefined);

function realOrSelf(path: string): string {
  try {
    return realpathSync(path);
  } catch {
    return path;
  }
}

function json(data: Record<string, unknown>, text: string, extra: McpContent[] = []): McpToolResult {
  return { content: [{ type: "text", text }, ...extra], structuredContent: data };
}

// ---------------------------------------------------------------- explore budget

/** kv: the new screens a budgeted explore task's proposed lanes have captured (the tasks module shows it as Task.budgetUsed). */
export const budgetUsedKey = (taskId: Id): string => `task-budget-used:${taskId}`;

/** Whether a page is the base page (its shots are versions); an unknown page counts as the base. */
function isBasePage(ctx: Ctx, projectId: Id, pageId: Id | null): boolean {
  if (!pageId) return true;
  try {
    return ctx.services.pages?.get(projectId, pageId).base ?? true;
  } catch {
    return true;
  }
}

/** The screens the tasks module noted as known when it launched an explore task (kv explore-known:<id>), if it did. */
function knownAtLaunch(ctx: Ctx, taskId: Id): Set<string> | null {
  const row = ctx.db.prepare("SELECT value FROM kv WHERE key = ?").get(`explore-known:${taskId}`) as { value: string } | undefined;
  const ids = parseJson<unknown>(row?.value, null);
  return Array.isArray(ids) ? new Set(ids.filter((id): id is string => typeof id === "string")) : null;
}

/**
 * A budgeted explore task's spend, recorded under budgetUsedKey: the screens of the lanes it proposes
 * that had nothing on its page when it was launched (on the base page: no version yet), counted as the
 * tasks module counts Task.budgetUsed at turn end. Null for any other task.
 */
export function recordBudgetUse(ctx: Ctx, task: Task): { used: number; budget: number } | null {
  if (task.kind !== "explore" || task.budget == null) return null;
  const { board } = ctx.services;
  const base = isBasePage(ctx, task.projectId, task.pageId);
  const screens = [...new Set(board.flows(task.projectId).filter((f) => f.proposedBy === task.id).flatMap((f) => f.screenIds))];
  const noted = knownAtLaunch(ctx, task.id);
  const known = (screenId: string) =>
    noted ? noted.has(screenId) : board.shots(task.projectId, { screenId }).some((s) => s.createdAt < task.createdAt && !s.tainted && (base ? s.version != null : s.pageId === task.pageId));
  const used = screens.filter((id) => !known(id)).length;
  ctx.db
    .prepare("INSERT INTO kv (key, value, updated_at) VALUES (?, ?, ?) ON CONFLICT(key) DO UPDATE SET value = excluded.value, updated_at = excluded.updated_at")
    .run(budgetUsedKey(task.id), toJson(used), now());
  return { used, budget: task.budget };
}

/** The tool result with the caller's budget appended (explore tasks with a budget only). */
function withBudget(ctx: Ctx, task: Task | null, result: McpToolResult): McpToolResult {
  if (!task || result.isError) return result;
  let use: { used: number; budget: number } | null = null;
  try {
    use = recordBudgetUse(ctx, task);
  } catch (err) {
    ctx.log.warn("runner: could not count an explore task's budget", { taskId: task.id, error: (err as Error).message });
  }
  if (!use) return result;
  const over = use.used > use.budget;
  const text = over
    ? `Over budget: your proposed lanes capture ${use.used} new screens, and this explore's budget is ${use.budget}. Do not add flows or capture new screens any more: report what is left with report_frontier, then finish.`
    : `Budget: ${use.used} of ${use.budget} new screens used.`;
  return { ...result, content: [...result.content, { type: "text", text }], structuredContent: { ...(result.structuredContent ?? {}), budget: { ...use, over } } };
}

function activeT3Run(ctx: Ctx, task: Task): string | null {
  if (task.thread?.activeRunId) return task.thread.activeRunId;
  if (!task.threadId) return null;
  try {
    return ctx.services.t3.thread(task.threadId)?.activeRunId ?? null;
  } catch {
    return null;
  }
}

function slugOf(ctx: Ctx, projectId: string): string {
  try {
    return ctx.services.projects.get(projectId).slug;
  } catch {
    return projectId;
  }
}

function progressLine(run: Run, queuePos: number | null): string {
  const p = run.progress;
  if (run.status === "queued") return `${run.app}: queued${queuePos != null ? ` (${queuePos} ahead)` : ""}`;
  if (run.status === "leasing" || run.status === "preparing") return `${run.app}: preparing${p.step ? ` — ${p.step}` : ""}`;
  if (run.status === "running") {
    const flow = p.flowId ? p.flowId.split("/").pop() : null;
    return `${run.app}: flow ${Math.min(p.flowIndex + 1, Math.max(p.flowCount, 1))}/${Math.max(p.flowCount, 1)}${flow ? ` (${flow})` : ""}${p.step ? ` — ${p.step}` : ""}`;
  }
  return `${run.app}: ${run.status}`;
}

function runSummary(ctx: Ctx, run: Run, withTail: boolean): Record<string, unknown> {
  return {
    id: run.id,
    project: slugOf(ctx, run.projectId),
    app: run.app,
    status: run.status,
    trigger: run.trigger,
    priority: run.priority,
    flows: run.flowIds,
    checkout: run.checkout,
    taskId: run.taskId,
    pageId: run.pageId,
    interactive: run.interactive,
    tableId: run.tableId,
    tainted: run.tainted,
    progress: run.progress,
    attempt: run.attempt,
    retryReasons: run.retryReasons,
    shots: run.shotIds.length,
    newVersions: run.newVersions,
    error: run.error,
    failure: run.failure,
    git: run.git ? { head: run.git.head, branch: run.git.branch, dirty: run.git.dirty, tree: run.git.tree } : null,
    queuedAt: run.queuedAt,
    startedAt: run.startedAt,
    finishedAt: run.finishedAt,
    ...(withTail ? { logTail: run.logTail.slice(-TAIL_LINES) } : {}),
  };
}

function describeRun(ctx: Ctx, run: Run): string {
  const lines = [`Run ${run.id} · ${run.app} · ${run.status}${run.tainted ? " · TAINTED" : ""}`];
  const waiting = waitingForSignIn(ctx, run);
  if (waiting.length) lines.push(`Not run, waiting for a sign-in the owner has to save on the board (not a failure; do not change these flows or create accounts): ${waiting.join("; ")}`);
  if (run.status === "passed" || run.status === "failed") lines.push(`${run.shotIds.length} screenshot(s), ${run.newVersions} new version(s).`);
  if (run.tainted) lines.push("Files changed during the run: its shots are kept for viewing but are not versions or tries. Capture again once the files are settled.");
  if (run.failure) lines.push(`Failed in ${run.failure.flowId} at step ${run.failure.stepIndex}: ${run.failure.step}`);
  if (run.error) lines.push(run.error);
  if (run.retryReasons.length) lines.push(`Retried after: ${run.retryReasons.join("; ")}`);
  if (wantsTail(run) && run.logTail.length) lines.push("Log tail:", ...run.logTail.slice(-TAIL_LINES).map((l) => `  ${l}`));
  return lines.join("\n");
}

/** A failed run, or one that passed without a screenshot: the log says why (page at failure, unnamed attachments). */
function wantsTail(run: Run): boolean {
  return run.status === "failed" || (run.status === "passed" && !run.shotIds.length);
}

/** The run's flows that were held back for a sign-in: "name (roles)". */
function waitingForSignIn(ctx: Ctx, run: Run): string[] {
  try {
    return ctx.services.board
      .flows(run.projectId)
      .filter((f) => run.flowIds.includes(f.id) && f.health.needsSignIn && (!run.startedAt || f.health.needsSignIn.at >= run.startedAt))
      .map((f) => `${f.name} (${f.health.needsSignIn?.roles.join(", ")})`);
  } catch {
    return [];
  }
}

/** Text summary, the first screenshots as images, the rest as resource links. */
async function reportFinished(ctx: Ctx, runner: RunnerServiceImpl, runs: Run[]): Promise<McpToolResult> {
  const full = await Promise.all(runs.map((r) => runner.runWithTail(r.id)));
  const content: McpContent[] = [];
  const shots: Record<string, unknown>[] = [];
  let images = 0;
  for (const run of full) {
    const slug = slugOf(ctx, run.projectId);
    for (const shotId of run.shotIds) {
      let shot;
      try {
        shot = ctx.services.board.shot(shotId);
      } catch {
        continue;
      }
      // Shots of the primary device have device "": only the others are named.
      const label = `${shot.screenId}${shot.device ? ` on ${shot.device}` : ""}${shot.version != null ? ` v${shot.version}` : ""}`;
      shots.push({ id: shot.id, screen: shot.screenId, ...(shot.device ? { device: shot.device } : {}), version: shot.version, url: shot.url, tainted: shot.tainted, flaky: shot.flaky });
      const uri = `vibeboard://p/${slug}/shots/${shot.id}.png`;
      if (images < MAX_IMAGES) {
        try {
          const data = (await readFile(ctx.services.board.imagePath(shot.projectId, shot.imageHash))).toString("base64");
          content.push({ type: "text", text: label }, { type: "image", data, mimeType: "image/png" });
          images++;
          continue;
        } catch {}
      }
      content.push({ type: "resource_link", uri, name: label, mimeType: "image/png" });
    }
  }
  const text = full.map((r) => describeRun(ctx, r)).join("\n\n");
  return json({ status: full.every((r) => r.status === "passed") ? "passed" : "failed", runs: full.map((r) => runSummary(ctx, r, wantsTail(r))), shots }, text, content);
}

/** Wait up to `ms` for every run, sending progress notifications; report, or say how to keep waiting. */
async function waitAndReport(ctx: Ctx, runner: RunnerServiceImpl, runIds: string[], mc: McpCallCtx, ms: number, cancelOnAbort: boolean): Promise<McpToolResult> {
  const timeout = new AbortController();
  const timer = setTimeout(() => timeout.abort(), ms);
  const stopWaiting = () => timeout.abort();
  mc.signal.addEventListener("abort", stopWaiting, { once: true });
  const tick = () => {
    const runs = runIds.map((id) => runner.run(id));
    const queue = runner.tables().queue.map((q) => q.runId);
    const total = runs.reduce((n, r) => n + Math.max(r.progress.flowCount, 1), 0);
    const done = runs.reduce((n, r) => n + (isActive(r) ? (r.status === "running" ? r.progress.flowIndex : 0) : Math.max(r.progress.flowCount, 1)), 0);
    mc.progress(done, total, runs.map((r) => progressLine(r, queue.includes(r.id) ? queue.indexOf(r.id) : null)).join("; "));
  };
  tick();
  const ticker = setInterval(tick, PROGRESS_EVERY_MS);
  let finals: Run[];
  try {
    finals = await Promise.all(runIds.map((id) => runner.wait(id, undefined, timeout.signal)));
  } finally {
    clearTimeout(timer);
    clearInterval(ticker);
    mc.signal.removeEventListener("abort", stopWaiting);
  }
  if (mc.signal.aborted && cancelOnAbort) {
    // The caller gave up (interrupted turn): do not leave its capture driving a table.
    for (const run of finals) if (isActive(run)) runner.cancel(run.id);
  }
  if (finals.every((r) => !isActive(r))) return reportFinished(ctx, runner, finals);
  const still = finals.filter(isActive);
  const text = [
    `Still running after ${Math.round(ms / 1000)} s: ${still.map((r) => progressLine(r, null)).join("; ")}.`,
    `Call wait_run with run_id ${still.map((r) => `"${r.id}"`).join(" / ")} to keep waiting (each call waits up to 45 s).`,
  ].join("\n");
  return json({ status: "running", runs: finals.map((r) => runSummary(ctx, r, false)) }, text);
}

/** An open session's run once its screen is ready to test, it ended, the caller gave up, or `ms` passed. */
async function waitForReady(runner: RunnerServiceImpl, runId: string, mc: McpCallCtx, ms: number): Promise<Run> {
  const stop = new AbortController();
  const timer = setTimeout(() => stop.abort(), ms);
  const onAbort = () => stop.abort();
  mc.signal.addEventListener("abort", onAbort, { once: true });
  try {
    if (runner.run(runId).interactive) return runner.run(runId);
    return await runner.wait(
      runId,
      (run) => {
        mc.progress(run.interactive ? 1 : 0, 1, progressLine(run, null));
        if (run.interactive) stop.abort();
      },
      stop.signal,
    );
  } finally {
    clearTimeout(timer);
    mc.signal.removeEventListener("abort", onAbort);
  }
}

const runIdArg = { run_id: { type: "string", description: "The run id (from capture or list_runs)." } };
const projectArg = { project: { type: "string", description: "Project id or slug. Default: the project of the working directory." } };
const taskArg = { task_id: { type: "string", description: "The vibeboard task id. Default: the task whose worktree is the working directory." } };

export function registerRunnerMcp(mcp: McpRegistry, runner: RunnerServiceImpl, ctx: Ctx): void {
  mcp.tool({
    name: "capture",
    title: "Capture screens",
    description:
      "Run e2e flows from your checkout on a vibeboard table and put the screenshots on the board. Pass flows (repo-relative flow paths) or screens (screen ids), or neither to run every flow of the app(s). Returns within ~45 s: the result with the screenshots, or run ids to pass to wait_run. Verify UI changes only through this tool, never with device or browser tools of your own.",
    inputSchema: {
      type: "object",
      properties: {
        flows: { type: "array", items: { type: "string" }, description: "Flow ids: repo-relative paths of Maestro flows or Playwright specs." },
        screens: { type: "array", items: { type: "string" }, description: "Screen ids; the flows that take them are run." },
        app: { type: "string", description: "Only this app (a key of apps in vibeboard.config.json)." },
        devices: {
          type: "array",
          items: { type: "string" },
          description: 'Web apps: only these screen sizes (ids of apps.<id>.devices in vibeboard.config.json, e.g. ["mobile"]). Default: every device of the app.',
        },
        ...projectArg,
        ...taskArg,
      },
    },
    annotations: { readOnlyHint: false, destructiveHint: false, idempotentHint: false, openWorldHint: false },
    async handler(args, mc) {
      const project = mc.project(args.project);
      const task = mc.task(args.task_id);
      const checkout = await callerCheckout(ctx, project, task, mc.cwd);
      // From one of the owner's own worktrees (a T3 thread's branch, not a vibeboard task): its shots go on that
      // worktree's page, with the flows as they are there. Without a page they would not be kept anywhere.
      const page = !task && checkout !== project.root ? await ctx.services.pages?.worktreePageFor?.(project.id, checkout).catch(() => null) : null;
      const runs = await runner.capture({
        projectId: project.id,
        ...(page ? { pageId: page.id, flowsFrom: "checkout" as const } : { checkout }),
        app: str(args.app),
        flowIds: strs(args.flows),
        screenIds: strs(args.screens),
        devices: strs(args.devices),
        trigger: task ? "task" : "mcp",
        priority: task ? "task" : "manual",
        taskId: task?.id ?? null,
        threadId: task?.threadId ?? null,
        t3RunId: task ? activeT3Run(ctx, task) : null,
        requestedBy: mc.author,
      });
      const result = await waitAndReport(
        ctx,
        runner,
        runs.map((r) => r.id),
        mc,
        WAIT_MS,
        true,
      );
      return withBudget(ctx, task, result);
    },
  });

  mcp.tool({
    name: "open_screen",
    title: "Open a screen to test it",
    description:
      "For the owner to test by hand: replay a screen's flow up to that screen on a vibeboard table and leave the headed browser window, simulator or emulator there, signed in as the screen's primary role (or `role`). It stays open (holding the table) until Done testing on the board, the browser window closing, or the idle limit; cancel_run ends it early. Nothing is stored on the board. To check a change yourself use capture instead, never this.",
    inputSchema: {
      type: "object",
      properties: {
        screen: { type: "string", description: "The screen id." },
        page: { type: "string", description: 'The page the screen is shown on: "explore:<env>", "work:<slug>" or a page id. Default: the base page (the main checkout).' },
        device: { type: "string", description: "Web apps with devices: the screen size to open it at (an id of apps.<id>.devices, e.g. \"mobile\"). Default: the app's first device." },
        role: { type: "string", description: "The sign-in role to open it as (a role id, e.g. \"member\"), for a screen with role variants. Default: the screen's primary role." },
        ...projectArg,
      },
      required: ["screen"],
    },
    annotations: { readOnlyHint: false, destructiveHint: false, idempotentHint: false, openWorldHint: true },
    async handler(args, mc) {
      const project = mc.project(args.project);
      const page = str(args.page);
      const opened = await runner.openScreen(project.id, str(args.screen) as string, { page: page ? parsePageRef(page) : undefined, device: str(args.device), role: str(args.role) }, mc.author);
      const run = await waitForReady(runner, opened.id, mc, WAIT_MS);
      const table = run.tableId ? (runner.tables().tables.find((t) => t.id === run.tableId)?.name ?? run.tableId) : null;
      if (run.interactive) return json({ run: runSummary(ctx, run, false) }, `${str(args.screen)} is open${table ? ` on ${table}` : ""}: test it there. Run ${run.id} holds the table until Done testing on the board (or cancel_run).`);
      if (isActive(run)) return json({ run: runSummary(ctx, run, false) }, `Opening ${str(args.screen)}: ${progressLine(run, null)}. Run ${run.id}; get_run shows when it is ready (progress step "ready: test it now").`);
      return json({ run: runSummary(ctx, run, true) }, describeRun(ctx, await runner.runWithTail(run.id)));
    },
  });

  mcp.tool({
    name: "wait_run",
    title: "Wait for a run",
    description: "Wait up to 45 s for a run started by capture; returns its result with screenshots, or that it is still running (call again).",
    inputSchema: { type: "object", properties: { ...runIdArg, timeout_sec: { type: "number", description: "Seconds to wait, at most 45." } }, required: ["run_id"] },
    annotations: { readOnlyHint: true, idempotentHint: true },
    async handler(args, mc) {
      const runId = str(args.run_id) as string;
      runner.run(runId);
      const sec = typeof args.timeout_sec === "number" && args.timeout_sec > 0 ? Math.min(args.timeout_sec, 45) : 45;
      const result = await waitAndReport(ctx, runner, [runId], mc, sec * 1000, false);
      return withBudget(ctx, mc.task(), result);
    },
  });

  mcp.tool({
    name: "list_runs",
    title: "List runs",
    description: "Recent runs (newest first) of a project, or of every project when none is given or found from the working directory.",
    inputSchema: {
      type: "object",
      properties: {
        ...projectArg,
        active: { type: "boolean", description: "Only queued and running runs." },
        task_id: { type: "string", description: "Only this task's runs." },
        flow: { type: "string", description: "Only runs of this flow id." },
        limit: { type: "number", description: "At most this many (default 20)." },
      },
    },
    annotations: { readOnlyHint: true, idempotentHint: true },
    async handler(args, mc) {
      let projectId: string | null = null;
      try {
        projectId = mc.project(args.project).id;
      } catch (err) {
        if (str(args.project)) throw err;
      }
      const runs = runner.runs(projectId, { active: args.active === true, taskId: str(args.task_id), flowId: str(args.flow), limit: typeof args.limit === "number" ? args.limit : 20 });
      // A warm-up's session (trigger "warm") holds a device at a warm screen for the owner: named so, never read as a capture.
      const what = (r: Run): string => (r.trigger === "warm" ? `warm-up at ${warmLabel({ title: r.warm?.screenTitle ?? r.app, roleTitle: r.warm?.roleTitle })}, not a capture` : `${r.flowIds.length} flow(s)`);
      const text = runs.length ? runs.map((r) => `${r.id} · ${slugOf(ctx, r.projectId)} · ${r.app} · ${r.status}${r.tainted ? " (tainted)" : ""} · ${what(r)} · ${r.queuedAt}`).join("\n") : "No runs.";
      return json({ runs: runs.map((r) => runSummary(ctx, r, false)) }, text);
    },
  });

  mcp.tool({
    name: "get_run",
    title: "Get a run",
    description: "A run's status, progress, failure, git state and log tail.",
    inputSchema: { type: "object", properties: runIdArg, required: ["run_id"] },
    annotations: { readOnlyHint: true, idempotentHint: true },
    async handler(args) {
      const run = await runner.runWithTail(str(args.run_id) as string);
      return json({ run: runSummary(ctx, run, true) }, `${describeRun(ctx, run)}${!wantsTail(run) && run.logTail.length ? `\nLog tail:\n${run.logTail.slice(-TAIL_LINES).map((l) => `  ${l}`).join("\n")}` : ""}`);
    },
  });

  mcp.tool({
    name: "cancel_run",
    title: "Cancel a run",
    description: "Stop a queued or running run (its processes are killed and its table freed for the next run).",
    inputSchema: { type: "object", properties: runIdArg, required: ["run_id"] },
    annotations: { readOnlyHint: false, destructiveHint: true, idempotentHint: true },
    async handler(args) {
      const run = runner.cancel(str(args.run_id) as string);
      return json({ run: runSummary(ctx, run, false) }, `Run ${run.id}: ${run.status}.`);
    },
  });

  mcp.tool({
    name: "list_tables",
    title: "List tables",
    description: "Device tables (iOS simulators, Android emulators, browser slots) with who holds them, the run queue and the dev servers.",
    inputSchema: { type: "object", properties: {} },
    annotations: { readOnlyHint: true, idempotentHint: true },
    async handler() {
      const view = runner.tables();
      const lines = view.tables.map(
        (t) => `${t.id} · ${t.name} (${t.platform}, ${t.device.state}, ${t.health})${t.lease ? ` · held by ${t.lease.holder.label} since ${t.lease.acquiredAt}` : " · free"}`,
      );
      if (!lines.length) lines.push("No tables yet: the first capture creates them.");
      if (view.queue.length) lines.push("Queue:", ...view.queue.map((q, i) => `  ${i + 1}. ${q.label} (${q.priority})`));
      if (view.devServers.length) lines.push("Dev servers:", ...view.devServers.map((d) => `  ${d.name} :${d.port} ${d.state} · ${d.checkout}`));
      return json({ ...view }, lines.join("\n"));
    },
  });

  mcp.tool({
    name: "list_stations",
    title: "List stations",
    description:
      "The project's stations: the warm checkouts threads work in (dependencies installed, dev servers running). For each: the thread in it, what is checked out, whether the dependencies are current, its dev servers with their URLs, the devices in use, and the project's local stack. Your own thread's station is the checkout you work in.",
    inputSchema: { type: "object", properties: projectArg },
    annotations: { readOnlyHint: true, idempotentHint: true },
    async handler(args, mc) {
      const project = mc.project(args.project);
      const view = await runner.stations.view(project.id);
      if (!view.enabled) return json({ ...view }, `Stations are off for ${project.name}: each thread gets its own worktree.`);
      const lines = view.stations.map((s) => {
        const servers = s.servers.map((d) => `${d.name} ${d.url} (${d.state})`).join(", ");
        return `Station ${s.n} · ${s.line}${s.phase === "empty" ? "" : ` · dependencies: ${s.deps.text}${servers ? ` · ${servers}` : ""}`}${s.parked.length ? ` · parked: ${s.parked.map((p) => `#${p.number}`).join(", ")}` : ""}`;
      });
      if (view.waiting.length) lines.push(`Waiting for a station: ${view.waiting.map((w) => `#${w.number}`).join(", ")}`);
      lines.push(`Local stack: ${view.stack.text}`);
      return json({ ...view }, lines.join("\n"));
    },
  });

  mcp.tool({
    name: "release_table",
    title: "Release my table",
    description: "Give back the table your task holds between captures (it is also freed when your turn ends).",
    inputSchema: { type: "object", properties: taskArg },
    annotations: { readOnlyHint: false, destructiveHint: false, idempotentHint: true },
    async handler(args, mc) {
      const task = mc.task(args.task_id);
      if (!task) throw new HttpError(400, "release_table is for task agents (no task found for this working directory); the owner can use free_table.", "no_task");
      runner.releaseFor({ taskId: task.id, threadId: task.threadId ?? undefined }, "released by the agent");
      return json({ ok: true }, `Released the tables of task #${task.number}.`);
    },
  });

  mcp.tool({
    name: "free_table",
    title: "Free a table",
    description: "Owner action: stop whatever runs on a table, kill its leftover drivers and release it.",
    inputSchema: { type: "object", properties: { table_id: { type: "string", description: "The table id (from list_tables)." } }, required: ["table_id"] },
    annotations: { readOnlyHint: false, destructiveHint: true, idempotentHint: true },
    async handler(args) {
      runner.freeTable(str(args.table_id) as string, "freed over MCP");
      return json({ ok: true }, "Table freed.");
    },
  });

  mcp.tool({
    name: "add_flow",
    title: "Add a flow",
    description:
      "Register a new e2e flow file (a Maestro YAML flow or a Playwright spec under an app's flowsDir) so it becomes a lane on the board. From a task worktree the lane is shown as proposed until the task is applied. Then run it with capture.",
    inputSchema: {
      type: "object",
      properties: {
        path: { type: "string", description: "The flow file, relative to your checkout (or absolute inside it)." },
        app: { type: "string", description: "The app it belongs to (default: the app whose flowsDir contains it)." },
        ...projectArg,
        ...taskArg,
      },
      required: ["path"],
    },
    annotations: { readOnlyHint: false, destructiveHint: false, idempotentHint: true },
    async handler(args, mc) {
      const project = mc.project(args.project);
      const task = mc.task(args.task_id);
      const checkout = await callerCheckout(ctx, project, task, mc.cwd);
      const config = runner.config(project);
      const rel = runner.repoRelative(checkout, str(args.path) as string);
      if (!rel) throw new HttpError(400, `${String(args.path)} is not inside the checkout ${checkout}.`, "bad_request");
      if (!existsSync(join(checkout, rel))) throw new HttpError(404, `${rel} does not exist in ${checkout}.`, "not_found");
      const appKey = str(args.app) ?? appForPath(config, rel);
      if (!appKey || !config.apps[appKey]) {
        const dirs = Object.entries(config.apps).map(([k, a]) => `${k}: ${a.flowsDir}`).join(", ");
        throw new HttpError(400, `${rel} is not under any app's flowsDir (${dirs || "no apps"}).`, "bad_request");
      }
      const app = config.apps[appKey];
      if (!isAppFlow(app, rel)) throw new HttpError(400, `${rel} is not a flow of app ${appKey}: it must be under ${app.flowsDir} and match its include/exclude globs.`, "bad_request");
      const text = await readFile(join(checkout, rel), "utf8");
      const parsed = parseFlowFile({ root: checkout, appId: appKey, app, config, repoRelPath: rel, text });
      if (parsed.errors.length) throw new HttpError(400, `${rel} does not parse: ${parsed.errors.slice(0, 3).join("; ")}`, "bad_flow");
      const warnings: string[] = [];
      if (!parsed.screens.length) warnings.push(app.runner === "playwright" ? "it takes no screenshots: call shot(page, testInfo, \"<screen>\") from e2e/vibeboard.ts" : "it takes no screenshots: add `- takeScreenshot: <screen>` steps");
      if (app.runner === "maestro" && app.bundler && !text.includes("vibeboard/launch.yaml")) warnings.push("start it with `- runFlow: vibeboard/launch.yaml` (relative to the flow) so it opens this checkout's bundle");
      const { errors: _errors, subflows: _subflows, ...flow } = parsed;
      const inMain = realOrSelf(checkout) === realOrSelf(project.root);
      if (!inMain && task) {
        const flows = await runner.discoverFlows(project.id);
        if (!flows.some((f) => f.path === flow.path)) flows.push(flow);
        await ctx.services.board.syncFlows(project.id, flows, { taskId: task.id, flowIds: [flow.path] });
      } else {
        await runner.refreshFlows(project.id);
        if (!inMain) warnings.push("this checkout is not a vibeboard task worktree: the lane appears once the file is in the main checkout");
      }
      const screens = flow.screens.map((s) => s.screenId);
      const lines = [`Added flow ${flow.path} ("${flow.name}") to app ${appKey}${!inMain && task ? ` as proposed by task #${task.number}` : ""}.`];
      if (screens.length) lines.push(`Screens: ${screens.join(" → ")}.`);
      for (const w of warnings) lines.push(`Note: ${w}.`);
      lines.push(`Run it with capture {"flows": ["${flow.path}"]}.`);
      return withBudget(ctx, task, json({ flow: { id: flow.path, app: appKey, name: flow.name, screens, proposedBy: !inMain && task ? task.id : null }, warnings }, lines.join("\n")));
    },
  });

  mcp.resource({
    uri: "vibeboard://runs/{id}/log",
    name: "run-log",
    title: "Run log",
    description: "The full log of a run (secrets redacted).",
    mimeType: "text/plain",
    async list() {
      return runner.runs(null, { limit: 20 }).map((r) => ({ uri: runLogUri(r.id), name: `${r.app} run ${r.id} (${r.status})`, mimeType: "text/plain" }));
    },
    async read(uri, params) {
      const path = runner.logPath(params.id);
      const text = existsSync(path) ? await readFile(path, "utf8") : "";
      return [{ uri, mimeType: "text/plain", text }];
    },
  });

  mcp.resource({
    uri: TABLES_URI,
    name: "tables",
    title: "Tables",
    description: "Device tables, the run queue and the dev servers (live).",
    mimeType: "application/json",
    async read(uri) {
      return [{ uri, mimeType: "application/json", text: JSON.stringify(runner.tables(), null, 2) }];
    },
  });
}
