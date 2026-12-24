// Shared state of the tasks module: the store, Task assembly, events, per-task serialization,
// system notes on comments, and messages to a task's thread (with an outbox while T3 is down).
import { realpathSync } from "node:fs";
import { resolve } from "node:path";
import { HttpError } from "../core/context.ts";
import type { Ctx, RunnerService } from "../core/context.ts";
import { now, uuid } from "../core/util.ts";
import type { TaskStation } from "../shared/station.ts";
import type { Author, Comment, Id, NotificationKind, Project, Run, Task, TaskContextRef, TaskHeal, TaskState, ThreadInfo } from "../shared/types.ts";
import { modelKey } from "./naming.ts";
import type { PromptsServiceImpl } from "./prompts-service.ts";
import { computeStation } from "./station.ts";
import { Stationing } from "./stationing.ts";
import type { TaskRow, TaskStore } from "./store.ts";
import { PromptVarsBuilder } from "./vars.ts";

export const FINAL_STATES: readonly TaskState[] = ["applied", "discarded", "failed"];
/** States in which the thread may take new instructions (replies, say, capture-failed). */
export const CONVERSING_STATES: readonly TaskState[] = ["preparing", "working", "needs-you", "capturing", "review", "no-changes", "answered"];
/** States where vibeboard itself drives the task and thread events must not change the state. */
export const VIBEBOARD_DRIVEN_STATES: readonly TaskState[] = ["capturing", "applying", "push-failed", "pr-open", "applied", "discarded"];

export const SYSTEM: Author = { kind: "system", name: "vibeboard" };

export interface Attachment3 {
  path: string;
  name: string;
  mime: string;
}

interface OutboxMessage {
  key: string;
  text: string;
  attachments: Attachment3[];
  queuedAt: string;
}

export const isFinal = (state: TaskState): boolean => FINAL_STATES.includes(state);

/** T3 answered and said no (as opposed to offline / timeout, where a retry may succeed). */
export function isDefiniteT3Error(error: unknown): boolean {
  const e = error as { definite?: unknown; code?: unknown } | null;
  if (e && typeof e.definite === "boolean") return e.definite;
  return typeof e?.code === "string" && ["t3_rejected", "t3_scope", "t3_auth", "t3_protocol", "t3_not_found"].includes(e.code);
}

export const errorText = (error: unknown): string => (error instanceof Error ? error.message : String(error));

export function realpathOr(path: string): string {
  try {
    return realpathSync(path);
  } catch {
    return resolve(path);
  }
}

export class TaskCore {
  readonly ctx: Ctx;
  readonly store: TaskStore;
  readonly vars: PromptVarsBuilder;
  prompts!: PromptsServiceImpl;
  /** Which thread works in which station (./stationing.ts). */
  readonly stationing: Stationing;
  /** Set by the module: tell MCP subscribers a task resource changed. */
  onChange: (task: Task) => void = () => {};
  /** Set by the healer: a task just turned failed. */
  onFailed: (row: TaskRow) => void = () => {};
  /** Set by the healer: the task's self-heal state. */
  healInfo: (row: TaskRow) => TaskHeal | null = () => null;
  /** Set by the service: a task just turned failed or discarded (its init setup and queued frontier items go back). */
  onEnded: (row: TaskRow) => void = () => {};
  readonly #chains = new Map<Id, Promise<unknown>>();
  /** The station each task last went out with (task.updated), so a change in it alone is noticed. */
  readonly #emittedStation = new Map<Id, string>();
  readonly #stationPending = new Set<Id | "*">();
  #stationTimer: NodeJS.Timeout | null = null;
  readonly #localEnv = new Map<Id, { at: number; value: TaskStation["localEnv"]; loading: boolean }>();

  constructor(ctx: Ctx, store: TaskStore) {
    this.ctx = ctx;
    this.store = store;
    this.vars = new PromptVarsBuilder(ctx);
    this.stationing = new Stationing(this);
  }

  get services() {
    return this.ctx.services;
  }

  row(taskId: Id): TaskRow {
    const row = this.store.task(taskId);
    if (!row) throw new HttpError(404, `Unknown task "${taskId}"`, "unknown_task");
    return row;
  }

  thread(threadId: string | null): ThreadInfo | null {
    if (!threadId) return null;
    try {
      return this.services.t3.thread(threadId);
    } catch {
      return null;
    }
  }

  toTask(row: TaskRow, cache?: { tables?: ReturnType<RunnerService["tables"]>; warm?: Map<Id, ReturnType<RunnerService["warmStatus"]>> }): Task {
    const iterations = this.store.iterations(row.id);
    const tableId = this.#tableOf(row);
    return {
      id: row.id,
      projectId: row.projectId,
      kind: row.kind,
      number: row.number,
      commentIds: this.store.commentIds(row.id),
      flowId: row.flowId,
      title: row.title,
      threadId: row.threadId,
      thread: this.thread(row.threadId),
      mode: row.mode,
      forkRef: row.forkRef,
      forkSha: row.forkSha,
      targetBranch: row.targetBranch,
      branch: row.branch,
      // Parked: its station holds another thread's code, so there is no folder of its own to read.
      worktreePath: this.stationing.parked(row.id) ? null : row.worktreePath,
      setupAt: row.setupAt,
      state: row.state,
      error: row.error,
      model: row.model,
      runtimeMode: row.runtimeMode,
      iterations,
      appliedIteration: row.appliedIteration,
      appliedCommit: row.appliedCommit,
      apply: this.store.latestJournal(row.id),
      pr: row.pr,
      context: this.context(row.id),
      ...this.pageArgs(row.id),
      heal: this.healInfo(row),
      tableId,
      station: this.station(row, { ...cache, tableId, tries: iterations.length }),
      createdAt: row.createdAt,
      updatedAt: row.updatedAt,
    };
  }

  /** The thread's one live line (see ./station.ts); null once it is applied or discarded. */
  station(
    row: TaskRow,
    opts?: {
      tables?: ReturnType<RunnerService["tables"]>;
      warm?: Map<Id, ReturnType<RunnerService["warmStatus"]>>;
      tableId?: Id | null;
      tries?: number;
    },
  ): TaskStation | null {
    if (row.state === "applied" || row.state === "discarded") return null;
    const live = ["sending", "waiting-t3", "preparing", "working", "needs-you", "capturing"].includes(row.state);
    const { runner } = this.services;
    let tablesView = opts?.tables;
    const getTables = () => {
      if (!tablesView) tablesView = runner.tables();
      return tablesView;
    };
    const getWarm = (projectId: Id) => {
      if (opts?.warm) {
        if (!opts.warm.has(projectId)) opts.warm.set(projectId, runner.warmStatus(projectId));
        return opts.warm.get(projectId)!;
      }
      return runner.warmStatus(projectId);
    };
    let runs: Run[] = [];
    let queue: ReturnType<typeof runner.tables>["queue"] = [];
    let warm: TaskStation["warm"] = null;
    if (live) {
      try {
        if (row.state === "capturing") {
          runs = runner.runs(row.projectId, { taskId: row.id, active: true, limit: 20 });
          queue = getTables().queue;
        }
        const slot = row.forkSha ? getWarm(row.projectId).slots.find((s: { sha: string | null }) => s.sha === row.forkSha) : undefined;
        if (slot) warm = { slot: slot.slot, ready: slot.ready, step: slot.step ?? null };
      } catch {
        // The runner is not up (tests, startup): no queue and no warm slot to show.
      }
    }
    const tableId = opts && "tableId" in opts ? (opts.tableId ?? null) : this.#tableOf(row);
    let table: { id: Id; name: string } | null = null;
    if (tableId) {
      try {
        const found = getTables().tables.find((t: { id: Id; name: string }) => t.id === tableId);
        if (found) table = { id: found.id, name: found.name };
      } catch {
        table = null;
      }
    }
    return computeStation({
      state: row.state,
      kind: row.kind,
      error: row.error,
      updatedAt: row.updatedAt,
      thread: this.thread(row.threadId),
      runs,
      queue,
      table,
      warm,
      localEnv: live ? this.#localEnvOf(row.projectId) : "off",
      tries: opts?.tries ?? this.store.iterations(row.id).length,
      desk: this.stationing.desk(row),
    });
  }

  /**
   * A run of a task, the tables or a warm slot changed: tell the clients of every live task whose station is not the
   * one they have. Batched, so a streaming run does not flood the stream.
   */
  stationsChanged(taskId?: Id): void {
    this.#stationPending.add(taskId ?? "*");
    if (this.#stationTimer) return;
    this.#stationTimer = setTimeout(() => {
      this.#stationTimer = null;
      const pending = [...this.#stationPending];
      this.#stationPending.clear();
      try {
        const rows = pending.includes("*") ? this.store.tasks(null).filter((r) => !isFinal(r.state)) : pending.map((id) => this.store.task(id as Id)).filter((r): r is TaskRow => !!r && !isFinal(r.state));
        let tablesView: ReturnType<typeof this.services.runner.tables> | undefined;
        try {
          tablesView = this.services.runner.tables();
        } catch {}
        const warmCache = new Map<Id, ReturnType<typeof this.services.runner.warmStatus>>();
        for (const row of rows) {
          if (JSON.stringify(this.station(row, { tables: tablesView, warm: warmCache })) !== this.#emittedStation.get(row.id)) this.emit(row.id);
        }
      } catch (error) {
        this.ctx.log.warn("tasks: station refresh failed", { error: errorText(error) });
      }
    }, 300);
    this.#stationTimer.unref();
  }

  stopStations(): void {
    if (this.#stationTimer) clearTimeout(this.#stationTimer);
    this.#stationTimer = null;
    this.#stationPending.clear();
  }

  /** The project's local stack for the station: up, down, or off (not used for captures, or nothing to start). Cached 5 s. */
  #localEnvOf(projectId: Id): TaskStation["localEnv"] {
    const cached = this.#localEnv.get(projectId);
    if (cached && (cached.loading || Date.now() - cached.at < 5000)) return cached.value;
    const entry = { at: Date.now(), value: cached?.value ?? ("off" as TaskStation["localEnv"]), loading: true };
    this.#localEnv.set(projectId, entry);
    const api = this.services.localEnv;
    if (!api) {
      entry.loading = false;
      return entry.value;
    }
    api
      .status(projectId)
      .then(async (status) => {
        // A stack with a start command but no compose file (vibeboard's own Postgres) shows in the stack's
        // containers, not in compose ps.
        const running = status.plan.compose.length ? status.services.some((s) => s.state === "running") : await api.stack(projectId).then((s) => s.total > 0 && s.up > 0, () => false);
        const next: TaskStation["localEnv"] = !status.useForCaptures || (!status.plan.up && !status.plan.compose.length) ? "off" : running ? "up" : "down";
        const changed = next !== entry.value;
        this.#localEnv.set(projectId, { at: Date.now(), value: next, loading: false });
        if (changed) this.stationsChanged();
      })
      .catch(() => this.#localEnv.set(projectId, { at: Date.now(), value: entry.value, loading: false }));
    return entry.value;
  }

  task(taskId: Id): Task {
    return this.toTask(this.row(taskId));
  }

  emit(taskId: Id): Task | null {
    const row = this.store.task(taskId);
    if (!row) return null;
    const task = this.toTask(row);
    this.#emittedStation.set(row.id, JSON.stringify(task.station ?? null));
    this.ctx.bus.emit({ type: "task.updated", projectId: row.projectId, task });
    try {
      this.onChange(task);
    } catch (error) {
      this.ctx.log.warn("tasks: change listener failed", { error: errorText(error) });
    }
    return task;
  }

  update(taskId: Id, patch: Parameters<TaskStore["updateTask"]>[1]): Task {
    const ending = patch.state === "failed" || patch.state === "discarded";
    const before = ending ? this.store.task(taskId)?.state : undefined;
    this.store.updateTask(taskId, patch);
    const task = this.emit(taskId) as Task;
    const row = ending && before !== patch.state ? this.store.task(taskId) : null;
    if (row) {
      if (row.state === "failed") this.#tell("failure", row.id, () => this.onFailed(row));
      this.#tell("end", row.id, () => this.onEnded(row));
    }
    return task;
  }

  /**
   * The branch a change made on `branch` lands on. A thread's own branch is only where its agent works: a comment on
   * one of its screenshots lands where that thread itself lands (the branch the owner looks at), not on it.
   */
  landingBranch(projectId: Id, branch: string): string {
    const owners = this.store.tasks(projectId).filter((t) => t.mode === "worktree" && t.branch !== null && t.branch !== t.targetBranch);
    const seen = new Set<string>();
    let at = branch;
    while (!seen.has(at)) {
      seen.add(at);
      at = owners.find((t) => t.branch === at)?.targetBranch ?? at;
    }
    return at;
  }

  #tell(what: string, taskId: Id, listener: () => void): void {
    try {
      listener();
    } catch (error) {
      this.ctx.log.warn(`tasks: ${what} listener failed`, { taskId, error: errorText(error) });
    }
  }

  /** What the task was started with from the task bar (kept with the job's launch args). */
  context(taskId: Id): TaskContextRef[] {
    return this.store.kvGet<{ context?: TaskContextRef[] }>(`task-args:${taskId}`, {}).context ?? [];
  }

  /** The page and explore budget the task was launched with (kept with the job's launch args; budgetUsed as of the last turn end). */
  pageArgs(taskId: Id): Pick<Task, "pageId" | "budget" | "budgetUsed"> {
    const args = this.store.kvGet<{ pageId?: Id | null; budget?: number | null; budgetUsed?: number }>(`task-args:${taskId}`, {});
    return { pageId: args.pageId ?? null, budget: args.budget ?? null, budgetUsed: args.budgetUsed ?? 0 };
  }

  /** The ref a task forked from instead of the main checkout (a PR head); Apply lands on its target branch, created from it when missing. */
  baseRef(taskId: Id): string | null {
    return this.store.kvGet<{ baseRef?: string | null }>(`task-args:${taskId}`, {}).baseRef ?? null;
  }

  /** Stashed from its work page (kv task-held:<id>, set by the page's git panel): turn ends and heals leave it alone. */
  held(taskId: Id): boolean {
    const value = this.store.kvGet<unknown>(`task-held:${taskId}`, null);
    return value !== null && value !== false;
  }

  /** Screens and flows the attached context points at: the turn-end capture covers them. */
  contextTargets(row: TaskRow): { screenIds: string[]; flowIds: string[] } {
    const refs = this.context(row.id);
    if (!refs.length) return { screenIds: [], flowIds: [] };
    const flows = this.vars.flows(row.projectId);
    const screenIds = new Set<string>();
    const flowIds = new Set<string>();
    for (const ref of refs) {
      if (ref.kind === "screen") screenIds.add(ref.id);
      else if (ref.kind === "flow") flowIds.add(ref.id);
      else if (ref.kind === "section") {
        for (const f of flows) if (f.app === ref.id && !f.quarantined) flowIds.add(f.id);
      } else if (ref.kind === "comment") {
        try {
          const screenId = this.services.comments.get(ref.id).screenId;
          if (screenId) screenIds.add(screenId);
        } catch {
          // Deleted comment.
        }
      }
    }
    return { screenIds: [...screenIds], flowIds: [...flowIds].filter((id) => flows.some((f) => f.id === id)) };
  }

  /** Run `fn` after every earlier serialized call for this task (turn ends, applies, discards). */
  serial<T>(taskId: Id, fn: () => Promise<T>): Promise<T> {
    const previous = this.#chains.get(taskId) ?? Promise.resolve();
    const next = previous.then(fn, fn);
    const settled = next.catch(() => undefined);
    this.#chains.set(taskId, settled);
    void settled.then(() => {
      if (this.#chains.get(taskId) === settled) this.#chains.delete(taskId);
    });
    return next;
  }

  project(row: { projectId: Id }): Project {
    return this.services.projects.get(row.projectId);
  }

  /** The checkout the task's agent works in; null while the thread is parked (its station holds another thread's code). */
  checkout(row: TaskRow): string | null {
    if (row.mode === "root") return this.project(row).root;
    if (this.stationing.parked(row.id)) return null;
    return row.worktreePath;
  }

  link(row: TaskRow): string {
    return `/p/${this.project(row).slug}/tasks/${row.number}`;
  }

  comments(row: TaskRow): Comment[] {
    const list: Comment[] = [];
    for (const id of this.store.commentIds(row.id)) {
      try {
        list.push(this.services.comments.get(id));
      } catch {
        // Deleted comments drop out of the task.
      }
    }
    return list;
  }

  /** A system note on each of the task's comments (best effort: a failure is logged, never thrown). */
  noteOnComments(row: TaskRow, text: string): void {
    for (const id of this.store.commentIds(row.id)) this.noteOnComment(id, text);
  }

  noteOnComment(commentId: Id, text: string): void {
    try {
      this.services.comments.reply(commentId, text, SYSTEM);
    } catch (error) {
      this.ctx.log.warn("tasks: could not add a note to a comment", { commentId, error: errorText(error) });
    }
  }

  notify(row: TaskRow, kind: NotificationKind, title: string, body: string): void {
    try {
      this.services.notify.notify({ projectId: row.projectId, kind, title, body, link: this.link(row) });
    } catch (error) {
      this.ctx.log.warn("tasks: notification failed", { taskId: row.id, error: errorText(error) });
    }
  }

  t3Connected(): boolean {
    try {
      return this.services.t3.status().connected;
    } catch {
      return false;
    }
  }

  modelLabel(row: TaskRow): string {
    const thread = this.thread(row.threadId);
    if (thread?.modelLabel) return thread.modelLabel;
    try {
      return this.services.t3.modelLabel(row.model) ?? (row.model ? modelKey(row.model) : "T3 default");
    } catch {
      return row.model ? modelKey(row.model) : "T3 default";
    }
  }

  /**
   * Send text to the task's thread. While T3 is offline (or the send's outcome is unknown) the
   * message waits in the task's outbox and goes out, in order, when T3 is back. A definite
   * rejection throws.
   */
  async sendToThread(row: TaskRow, text: string, opts: { key: string; attachments?: Attachment3[] }): Promise<"sent" | "queued"> {
    if (!row.threadId) throw new HttpError(409, `Task #${row.number} has no T3 thread yet`, "no_thread");
    const message: OutboxMessage = { key: opts.key, text, attachments: opts.attachments ?? [], queuedAt: now() };
    // A parked thread comes back to its station first; while a thread at work has that station, the message waits.
    if (!(await this.stationing.ensureAttached(row))) {
      this.#queue(row.id, message);
      return "queued";
    }
    this.stationing.prepare(row);
    const queue = this.#outbox(row.id);
    if (queue.length || !this.t3Connected()) {
      this.#queue(row.id, message);
      if (this.t3Connected()) await this.flushMessages(row.id);
      return this.#outbox(row.id).some((m) => m.key === message.key) ? "queued" : "sent";
    }
    try {
      await this.services.t3.sendMessage(row.threadId, text, { idempotencyKey: message.key, attachments: message.attachments });
      return "sent";
    } catch (error) {
      if (isDefiniteT3Error(error)) throw error;
      this.#queue(row.id, message);
      this.ctx.log.warn("tasks: T3 did not take a message, queued it", { taskId: row.id, error: errorText(error) });
      return "queued";
    }
  }

  /** Deliver a task's queued messages in order; stops at the first one T3 does not take. */
  async flushMessages(taskId: Id): Promise<void> {
    const row = this.store.task(taskId);
    if (!row?.threadId) return;
    if (this.#outbox(taskId).length && !(await this.stationing.ensureAttached(row))) return;
    for (const message of this.#outbox(taskId)) {
      try {
        await this.services.t3.sendMessage(row.threadId, message.text, { idempotencyKey: message.key, attachments: message.attachments });
      } catch (error) {
        if (!isDefiniteT3Error(error)) return;
        this.ctx.log.warn("tasks: T3 refused a queued message, dropping it", { taskId, error: errorText(error) });
        this.update(taskId, { error: `T3 refused a message: ${errorText(error)}` });
      }
      this.store.kvSet(`task-outbox:${taskId}`, this.#outbox(taskId).filter((m) => m.key !== message.key));
    }
    if (!this.#outbox(taskId).length) this.store.kvDelete(`task-outbox:${taskId}`);
  }

  outboxTaskIds(): Id[] {
    return this.store.kvList<OutboxMessage[]>("task-outbox:").filter((e) => e.value?.length).map((e) => e.key.slice("task-outbox:".length));
  }

  newKey(prefix: string): string {
    return `${prefix}-${uuid()}`;
  }

  #outbox(taskId: Id): OutboxMessage[] {
    return this.store.kvGet<OutboxMessage[]>(`task-outbox:${taskId}`, []);
  }

  #queue(taskId: Id, message: OutboxMessage): void {
    const queue = this.#outbox(taskId);
    if (!queue.some((m) => m.key === message.key)) this.store.kvSet(`task-outbox:${taskId}`, [...queue, message]);
  }

  #tableOf(row: TaskRow): Id | null {
    if (isFinal(row.state)) return null;
    try {
      return this.services.runner.tables().tables.find((t) => t.lease?.holder.taskId === row.id)?.id ?? null;
    } catch {
      return null;
    }
  }
}
