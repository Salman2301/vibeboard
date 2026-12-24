// TasksService: the comment → T3 → try → apply loop, assembled from the launcher, the turn
// tracker and the applier, plus the task drawer's superset actions on the T3 thread.
import { HttpError } from "../core/context.ts";
import type { LaunchArgs, SendTarget, TasksService } from "../core/context.ts";
import type { ApplyPlan, Author, Id, Iteration, ModelSelection, Reply, RuntimeMode, Task, TaskKind, TaskState, ThreadInfo, ThreadMessage, Viewer } from "../shared/types.ts";
import { Applier } from "./apply.ts";
import type { TaskCore } from "./core.ts";
import { errorText, isFinal, realpathOr } from "./core.ts";
import { releaseFrontier } from "./explore.ts";
import { Healer } from "./heal.ts";
import { initEnded } from "./init.ts";
import { Launcher } from "./launch.ts";
import { Turns } from "./turns.ts";

export class TasksServiceImpl implements TasksService {
  readonly core: TaskCore;
  readonly launcher: Launcher;
  readonly turns: Turns;
  readonly applier: Applier;
  readonly healer: Healer;

  constructor(core: TaskCore) {
    this.core = core;
    this.launcher = new Launcher(core);
    this.turns = new Turns(core);
    this.applier = new Applier(core);
    this.healer = new Healer(core, this.launcher);
    core.onEnded = (row) => {
      initEnded(core, row);
      releaseFrontier(core, row);
      // Discarded threads leave their station in finish(); a failed one is parked (or leaves, before it had a thread).
      if (row.state === "failed") void core.stationing.failed(row);
    };
    core.stationing.deliver = (taskId) => this.launcher.deliver(taskId);
  }

  // ------------------------------------------------------------ stations

  /** The owner parks a thread: its station is free for another one, its work is kept. */
  async parkStation(taskId: Id): Promise<Task> {
    await this.core.stationing.park(taskId);
    return this.core.task(taskId);
  }

  /** The owner brings a parked thread back to its station (the idle thread there is parked). */
  async resumeStation(taskId: Id): Promise<Task> {
    const row = this.core.row(taskId);
    if (!this.core.stationing.record(taskId)) throw new HttpError(409, `Thread #${row.number} has no station.`, "no_station");
    if (!(await this.core.stationing.ensureAttached(row))) throw new HttpError(409, `Its station is taken by a thread at work: thread #${row.number} comes back when that turn ends.`, "station_busy");
    return this.core.task(taskId);
  }

  // ------------------------------------------------------------ the loop

  sendComment(commentId: Id, target: SendTarget, by: Author): Promise<Task> {
    return this.launcher.sendComment(commentId, target, by);
  }

  launch(projectId: Id, kind: Exclude<TaskKind, "comment">, args: LaunchArgs, by: Author): Promise<Task> {
    return this.launcher.launch(projectId, kind, args, by);
  }

  forwardReply(commentId: Id, reply: Reply): Promise<void> {
    return this.launcher.forwardReply(commentId, reply);
  }

  submitIteration(input: { taskId: Id; label: string; summary: string }): Promise<Iteration> {
    return this.turns.submitIteration(input);
  }

  captureRest(taskId: Id, n: number): Promise<Iteration> {
    return this.turns.captureRest(taskId, n);
  }

  turnEnded(taskId: Id): Promise<void> {
    return this.turns.turnEnded(taskId);
  }

  planApply(taskId: Id, iteration: number): Promise<ApplyPlan> {
    return this.applier.planApply(taskId, iteration);
  }

  apply(input: { taskId: Id; iteration: number; mode: "merge" | "pr"; push: boolean; files?: string[]; overrideRegressions?: boolean; unsigned?: boolean }, by: Author): Promise<Task> {
    return this.applier.apply(input, by);
  }

  retryApply(taskId: Id, by: Author, opts: { unsigned?: boolean; overrideRegressions?: boolean } = {}): Promise<Task> {
    return this.applier.retry(taskId, by, opts);
  }

  tryBranch(taskId: Id, iteration: number): Promise<{ branch: string; sha: string }> {
    return this.applier.tryBranch(taskId, iteration);
  }

  askRebase(taskId: Id, iteration: number): Promise<void> {
    return this.applier.askRebase(taskId, iteration);
  }

  discard(taskId: Id, by: Author): Promise<Task> {
    this.healer.forget(taskId);
    return this.applier.discard(taskId, by);
  }

  finish(taskId: Id, outcome: "applied" | "discarded", note: string, by: Author): Promise<Task> {
    this.healer.forget(taskId);
    return this.applier.finish(taskId, outcome, note, by);
  }

  /** Send the `heal` prompt to a failed task's thread (or relaunch a refused launch), by hand. */
  heal(taskId: Id, input: { text?: string | null }, by: Author): Promise<Task> {
    return this.healer.heal(taskId, { request: input.text ?? null }, by);
  }

  /** Waiting launches, queued messages, and settles / archives that T3 missed while offline. */
  async flushOutbox(): Promise<void> {
    const core = this.core;
    if (!core.t3Connected()) return;
    await this.launcher.flushOutbox();
    for (const { key } of core.store.kvList<boolean>("settle-pending:")) {
      const row = core.store.task(key.slice("settle-pending:".length));
      if (row) await this.applier.settleThread(row);
      else core.store.kvDelete(key);
    }
    for (const { key } of core.store.kvList<boolean>("archive-pending:")) {
      const row = core.store.task(key.slice("archive-pending:".length));
      if (row?.threadId) {
        try {
          await core.services.t3.archive(row.threadId);
        } catch (error) {
          core.ctx.log.warn("tasks: could not archive a discarded task's thread", { taskId: row.id, error: errorText(error) });
          continue;
        }
      }
      core.store.kvDelete(key);
    }
  }

  // ------------------------------------------------------------ reads

  list(projectId: Id | null, filter: { state?: TaskState[]; commentId?: Id } = {}): Task[] {
    const rows = this.core.store.tasks(projectId, { states: filter.state, commentId: filter.commentId });
    if (!rows.length) return [];
    let tables: ReturnType<typeof this.core.services.runner.tables> | undefined;
    try {
      tables = this.core.services.runner.tables();
    } catch {}
    const warm = new Map<Id, ReturnType<typeof this.core.services.runner.warmStatus>>();
    return rows.map((row) => this.core.toTask(row, { tables, warm }));
  }

  get(taskId: Id): Task {
    return this.core.task(taskId);
  }

  byCheckout(path: string): Task | null {
    const target = realpathOr(path);
    const live = this.core.store.tasks(null).filter((t) => !isFinal(t.state));
    const inside = (dir: string | null) => {
      if (!dir) return false;
      const base = realpathOr(dir);
      return target === base || target.startsWith(`${base}/`);
    };
    // A parked thread's station holds another thread's code: the path is not its own.
    const worktreeTask = live.filter((t) => t.mode === "worktree" && !this.core.stationing.parked(t.id) && inside(t.worktreePath)).sort((a, b) => (b.worktreePath?.length ?? 0) - (a.worktreePath?.length ?? 0))[0];
    if (worktreeTask) return this.core.toTask(worktreeTask);
    // Root mode: the main checkout belongs to the user; attribute it only to a root task whose thread is running.
    const rootTask = live.find((t) => t.mode === "root" && inside(t.worktreePath) && this.core.thread(t.threadId)?.state === "working");
    return rootTask ? this.core.toTask(rootTask) : null;
  }

  byThread(threadId: string): Task | null {
    const rows = this.core.store.tasksByThread(threadId);
    const row = rows.find((t) => !isFinal(t.state)) ?? rows[0];
    return row ? this.core.toTask(row) : null;
  }

  async messages(taskId: Id): Promise<ThreadMessage[]> {
    const row = this.core.row(taskId);
    if (!row.threadId) return [];
    return this.core.services.t3.transcript(row.threadId);
  }

  // ------------------------------------------------------------ superset actions on the thread

  async say(taskId: Id, text: string, by: Author): Promise<void> {
    const row = this.core.row(taskId);
    const message = text.trim();
    if (!message) throw new HttpError(400, "Say something.", "empty");
    if (isFinal(row.state) || row.state === "applying") throw new HttpError(409, `Task #${row.number} is ${row.state}.`, "task_closed");
    await this.core.sendToThread(row, message, { key: this.core.newKey(`say-${row.id}`) });
    this.core.store.kvDelete(`capture-failed:${row.id}`);
    this.core.ctx.log.info("tasks: message sent to the thread", { taskId, by: by.name });
  }

  async setModel(taskId: Id, model: ModelSelection): Promise<Task> {
    if (!model?.instanceId || !model.model) throw new HttpError(400, "model needs instanceId and model", "invalid_model");
    const row = this.core.row(taskId);
    if (row.threadId) await this.core.services.t3.setModel(row.threadId, model);
    return this.core.update(taskId, { model });
  }

  async setRuntimeMode(taskId: Id, mode: RuntimeMode): Promise<Task> {
    const row = this.core.row(taskId);
    if (row.threadId) await this.core.services.t3.setRuntimeMode(row.threadId, mode);
    return this.core.update(taskId, { runtimeMode: mode });
  }

  async interrupt(taskId: Id): Promise<void> {
    const row = this.core.row(taskId);
    // Stopped by the owner: the task does not heal itself afterwards.
    this.healer.disableAuto(taskId);
    if (!row.threadId) {
      if (row.state === "waiting-t3" || row.state === "sending") {
        // Cancelling a launch that has not gone out yet.
        this.core.update(taskId, { state: "failed", error: "Cancelled before it reached T3." });
      }
      return;
    }
    await this.core.services.t3.interrupt(row.threadId);
  }

  async respond(taskId: Id, response: { requestId: string; decision?: "approve" | "deny"; text?: string }): Promise<void> {
    const row = this.core.row(taskId);
    if (!row.threadId) throw new HttpError(409, `Task #${row.number} has no T3 thread.`, "no_thread");
    if (!response?.requestId) throw new HttpError(400, "requestId is required", "invalid_body");
    await this.core.services.t3.respond(row.threadId, response.requestId, { decision: response.decision, text: response.text });
  }

  async retryPreparation(taskId: Id): Promise<void> {
    const row = this.core.row(taskId);
    if (!row.threadId) {
      if (row.state === "failed") await this.launcher.relaunch(taskId);
      else await this.launcher.deliver(taskId);
      return;
    }
    await this.core.services.t3.retryPreparation(row.threadId);
    this.core.update(taskId, { state: "preparing", error: null });
  }

  markSeen(taskId: Id, n: number): void {
    const row = this.core.row(taskId);
    if (!this.core.store.markSeen(row.id, n)) throw new HttpError(404, `Task #${row.number} has no try ${n}.`, "unknown_try");
    this.core.emit(row.id);
  }

  // ------------------------------------------------------------ events from T3

  onThread(thread: ThreadInfo, previous: ThreadInfo | null): void {
    this.turns.onThread(thread, previous);
    // A run that errored after a try leaves the task in review with the error: heal that too
    // (a task with no try turns failed, which the core reports to the healer itself).
    if (previous && thread.state === "error" && previous.state !== "error") {
      for (const row of this.core.store.tasksByThread(thread.threadId)) if (row.state !== "failed" && !isFinal(row.state) && row.error) this.healer.onFailed(row);
    }
    if (thread.pullRequestUrl && thread.pullRequestUrl !== previous?.pullRequestUrl) {
      for (const row of this.core.store.tasksByThread(thread.threadId)) this.applier.notePullRequestUrl(row, thread.pullRequestUrl);
      void this.applier.pollPullRequests().catch(() => undefined);
    }
  }

  onRunEnded(threadId: string, runId: string): void {
    this.turns.onRunEnded(threadId, runId);
  }

  // ------------------------------------------------------------ guests

  /** A guest sees a task only through their own comments: its state and its tries' screenshots. */
  forViewer(task: Task, viewer: Viewer): Task | null {
    if (viewer.role === "owner") return task;
    if (viewer.projectIds !== "all" && !viewer.projectIds.includes(task.projectId)) return null;
    const own = task.commentIds.filter((id) => {
      try {
        const comment = this.core.services.comments.get(id);
        return comment.author.kind === "guest" && viewer.guestId != null && comment.author.guestId === viewer.guestId;
      } catch {
        return false;
      }
    });
    if (!own.length) return null;
    return {
      ...task,
      commentIds: own,
      threadId: null,
      thread: null,
      forkRef: null,
      forkSha: null,
      branch: null,
      worktreePath: null,
      setupAt: null,
      error: null,
      model: null,
      tableId: null,
      station: null,
      apply: null,
      context: [],
      pageId: null,
      budget: null,
      budgetUsed: 0,
      heal: null,
      pr: task.pr ? { ...task.pr, url: "", checks: null } : null,
      appliedCommit: task.appliedCommit ? task.appliedCommit.slice(0, 7) : null,
      iterations: task.iterations.map((it) => ({ ...it, ref: "", sha: "", tree: "", summary: "", runIds: [], model: null, regressions: [], missing: [], behindBy: 0 })),
    };
  }
}
