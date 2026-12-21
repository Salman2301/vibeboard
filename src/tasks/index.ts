// The tasks module: TasksService (ctx.services.tasks) and PromptsService (ctx.services.prompts),
// their HTTP routes and MCP surface. start() subscribes to T3 (thread states, run ends,
// reconnects), resumes unfinished applies and re-arms cleanups.
import type { Module } from "../core/context.ts";
import { TaskCore, errorText, isFinal } from "./core.ts";
import { registerTaskMcp, taskUri } from "./mcp.ts";
import { PromptsServiceImpl } from "./prompts-service.ts";
import { registerTaskRoutes } from "./routes.ts";
import { TasksServiceImpl } from "./service.ts";
import { TaskStore } from "./store.ts";

let service: TasksServiceImpl | null = null;
const unsubscribe: (() => void)[] = [];

export const module: Module = {
  name: "tasks",
  init(ctx, router, mcp) {
    const store = new TaskStore(ctx.db);
    const core = new TaskCore(ctx, store);
    const prompts = new PromptsServiceImpl(ctx, store, (name, projectId, commentId) => core.vars.previewVars(name, projectId, commentId, store.peekNextNumber(projectId)));
    core.prompts = prompts;
    core.onChange = (task) => {
      try {
        mcp.resourceUpdated(taskUri(ctx.services.projects.get(task.projectId).slug, task.id));
      } catch {
        // The project went away; nothing to notify.
      }
    };
    const tasks = new TasksServiceImpl(core);
    service = tasks;
    ctx.services.tasks = tasks;
    ctx.services.prompts = prompts;
    registerTaskRoutes(router, tasks, prompts);
    registerTaskMcp(mcp, tasks, prompts);
  },

  start() {
    const tasks = service;
    if (!tasks) return;
    const { ctx } = tasks.core;
    const { t3 } = ctx.services;
    unsubscribe.push(
      t3.onThread((thread, previous) => {
        try {
          tasks.onThread(thread, previous);
        } catch (error) {
          ctx.log.warn("tasks: thread update failed", { threadId: thread.threadId, error: errorText(error) });
        }
      }),
      t3.onRunEnded((threadId, runId) => tasks.onRunEnded(threadId, runId)),
      // The station follows the runner: a task's run moved, or a table or warm slot changed.
      ctx.bus.subscribe((event) => {
        if (event.type === "run.updated" && event.run.taskId) tasks.core.stationsChanged(event.run.taskId);
        else if (event.type === "tables.updated" || event.type === "stations.changed") tasks.core.stationsChanged();
      }),
      // A station came free: the threads waiting for one take it.
      ctx.services.runner.stations?.onFreed(() => void tasks.core.stationing.drain().catch((error) => ctx.log.warn("tasks: stations: waiting threads failed", { error: errorText(error) }))) ?? (() => {}),
      t3.onStatus((status) => {
        if (status.connected) void tasks.flushOutbox().catch((error) => ctx.log.warn("tasks: outbox flush failed", { error: errorText(error) }));
      }),
    );
    tasks.applier.retarget();
    tasks.applier.resumeAll();
    tasks.applier.rescheduleCleanups();
    tasks.applier.startTimers();
    tasks.healer.rearm();
    void tasks.core.stationing.reconcile().catch((error) => ctx.log.warn("tasks: stations: reconcile failed", { error: errorText(error) }));
    void tasks.flushOutbox().catch(() => undefined);
    // Threads whose turn ended while the daemon was down: reconcile from the current snapshot.
    for (const task of tasks.list(null)) {
      if (isFinal(task.state) || !task.threadId) continue;
      const thread = t3.thread(task.threadId);
      if (thread) tasks.onThread(thread, null);
    }
    tasks.turns.resumeCaptures();
  },

  stop() {
    for (const off of unsubscribe.splice(0)) off();
    service?.core.stopStations();
    service?.applier.stopTimers();
    service?.healer.stop();
  },
};

export { TasksServiceImpl } from "./service.ts";
export { PromptsServiceImpl } from "./prompts-service.ts";
