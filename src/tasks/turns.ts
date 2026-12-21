// A task's thread over time: T3 thread states → task states, and the end of each agent turn,
// where vibeboard captures the worktree and records a try (Principle 3: vibeboard does the bookkeeping).
import { existsSync } from "node:fs";
import { flowForScreen, screenOwners } from "../board/owners.ts";
import { HttpError } from "../core/context.ts";
import { now } from "../core/util.ts";
import type { Flow, Id, Iteration, Run, Shot, TaskState, ThreadInfo, ThreadMessage } from "../shared/types.ts";
import type { TaskCore } from "./core.ts";
import { errorText, isFinal, realpathOr, SYSTEM, VIBEBOARD_DRIVEN_STATES } from "./core.ts";
import { git } from "./exec.ts";
import { recordBudgetUsed } from "./explore.ts";
import { appsForPath, looksLikeFlow, matchesAny } from "./globs.ts";
import { initTurnEnded } from "./init.ts";
import { firstLine, onDevice, tryRef, variantWhere } from "./naming.ts";
import { parseVariant } from "../shared/variants.ts";
import type { TaskRow } from "./store.ts";
import type { CaptureFailure } from "./vars.ts";

const MAX_CAPTURE_FAILED_POSTS = 2;
const LOG_TAIL_LINES = 40;

interface CaptureResult {
  runs: Run[];
  failure: CaptureFailure | null;
  /** Nothing ran because the flows sign in as roles with nothing saved: the owner's to fix, not the agent's. */
  needsSignIn?: string;
}

const needsSignIn = (error: unknown): string | null => (error instanceof HttpError && error.code === "needs_sign_in" ? error.message : null);

/** The last T3 run whose end was handled for a task, so a replayed run-ended event never captures twice. */
export const handledRunKey = (taskId: Id): string => `turn-handled:${taskId}`;

export const untrackedKey = (taskId: Id, n: number): string => `iteration-untracked:${taskId}:${n}`;

/** A problem's device: left out for the app's primary device (""), as before devices. */
const deviceField = (device: string | null | undefined): { device?: string } => (device ? { device } : {});

/** A stored variant key in words: " on mobile", " as member", " on tablet as member". */
const variantWords = (key: string): string => {
  const { device, role } = parseVariant(key);
  return variantWhere(device, role);
};

export class Turns {
  readonly #core: TaskCore;
  /** `${taskId}:${t3RunId}` already handled, so onRunEnded and the thread fallback never capture twice. */
  readonly #handled = new Set<string>();
  readonly #lastEmit = new Map<Id, number>();

  constructor(core: TaskCore) {
    this.#core = core;
  }

  // ------------------------------------------------------------ thread → task

  onThread(thread: ThreadInfo, previous: ThreadInfo | null): void {
    const core = this.#core;
    for (const row of core.store.tasksByThread(thread.threadId)) {
      if (isFinal(row.state) && !(row.state === "failed" && thread.state === "working")) continue;
      const patch: Parameters<TaskCore["update"]>[1] = {};
      if (row.mode === "worktree" && thread.worktreePath) {
        const path = realpathOr(thread.worktreePath);
        if (path !== row.worktreePath) patch.worktreePath = path;
      }
      if (row.mode === "worktree" && thread.branch && thread.branch !== row.branch) patch.branch = thread.branch;
      if (thread.model && JSON.stringify(thread.model) !== JSON.stringify(row.model)) patch.model = thread.model;
      const next = this.#stateFor(row, thread);
      if (next && next.state !== row.state) {
        patch.state = next.state;
        if (next.error !== undefined) patch.error = next.error;
        this.#announce(row, next.state, thread);
      }
      this.#emitMessage(row, thread, previous);
      // A parked thread has no folder of its own: a turn that starts anyway is stopped and the thread brought back.
      core.stationing.guard(row, thread);
      // A turn started from T3 itself: the thread's station gets its dev servers back.
      if (thread.state === "working" && previous && previous.state !== "working") core.stationing.prepare(row);
      if (Object.keys(patch).length) core.update(row.id, patch);
      else if (this.#worthEmitting(row.id, thread, previous)) core.emit(row.id);
      // Fallback when a run end was missed (daemon restart, dropped event): the thread is done but the task still works.
      if (["preparing", "working", "needs-you"].includes(row.state) && !thread.activeRunId && (thread.state === "done" || thread.state === "stopped")) {
        this.handleRunEnded(row.id, previous?.activeRunId ?? `idle-${thread.doneAt ?? "unknown"}`);
      }
    }
  }

  /** The thread's latest message changed (a streaming reply grows): the conversation view follows it live. */
  #emitMessage(row: TaskRow, thread: ThreadInfo, previous: ThreadInfo | null): void {
    const latest = thread.latestMessage;
    if (!latest || latest.updatedAt === previous?.latestMessage?.updatedAt) return;
    const role = latest.role === "user" || latest.role === "system" ? latest.role : "assistant";
    const message: ThreadMessage = { id: latest.id ?? `latest-${thread.threadId}-${role}`, role, text: latest.text, createdAt: latest.updatedAt, streaming: role === "assistant" && thread.state === "working" };
    this.#core.ctx.bus.emit({ type: "task.message", projectId: row.projectId, taskId: row.id, message });
  }

  #stateFor(row: TaskRow, thread: ThreadInfo): { state: TaskState; error?: string | null } | null {
    if (VIBEBOARD_DRIVEN_STATES.includes(row.state)) return null;
    const hasTry = this.#core.store.iterations(row.id).length > 0;
    switch (thread.state) {
      case "working":
        return { state: "working", error: null };
      case "needs":
        return { state: "needs-you" };
      case "error":
        if (hasTry) return { state: "review", error: thread.lastError ?? "The T3 run failed." };
        return { state: "failed", error: thread.lastError ?? "The T3 run failed." };
      case "idle":
        return row.state === "sending" || row.state === "waiting-t3" ? { state: "preparing" } : null;
      default:
        return null;
    }
  }

  #announce(row: TaskRow, state: TaskState, thread: ThreadInfo): void {
    const core = this.#core;
    if (state === "needs-you") {
      const what = thread.pendingRequest?.summary ?? (thread.hasProposedPlan ? "a plan to approve" : "an answer");
      core.notify(row, "needs-you", `Task #${row.number} needs you`, `${row.title}: ${what}`);
    } else if (state === "failed") {
      core.notify(row, "task-failed", `Task #${row.number} failed`, thread.lastError ?? row.title);
    }
  }

  /** Thread details show in the task drawer; stream-y message updates are throttled. */
  #worthEmitting(taskId: Id, thread: ThreadInfo, previous: ThreadInfo | null): boolean {
    if (!previous) return true;
    const keys: (keyof ThreadInfo)[] = ["state", "settled", "archived", "activeRunId", "modelLabel", "runtimeMode", "title", "pullRequestUrl", "interactionMode", "hasProposedPlan"];
    if (keys.some((k) => thread[k] !== previous[k]) || thread.pendingRequest?.id !== previous.pendingRequest?.id) return true;
    if (thread.latestMessage?.updatedAt === previous.latestMessage?.updatedAt) return false;
    const last = this.#lastEmit.get(taskId) ?? 0;
    if (Date.now() - last < 2000) return false;
    this.#lastEmit.set(taskId, Date.now());
    return true;
  }

  /** A T3 run of a task's thread ended: capture (once per run), then let the runner free turn leases. */
  onRunEnded(threadId: string, runId: string): void {
    const core = this.#core;
    const rows = core.store.tasksByThread(threadId).filter((t) => !isFinal(t.state));
    if (!rows.length) {
      core.services.runner.threadTurnEnded(threadId);
      return;
    }
    for (const row of rows) this.handleRunEnded(row.id, runId);
  }

  handleRunEnded(taskId: Id, runId: string): void {
    const key = `${taskId}:${runId}`;
    if (this.#handled.has(key)) return;
    this.#handled.add(key);
    const core = this.#core;
    const current = core.store.task(taskId);
    if (!current || isFinal(current.state)) return;
    // Kept across restarts: a run-ended event replayed after the daemon reconnects to T3 is not a new turn.
    if (core.store.kvGet<string | null>(handledRunKey(taskId), null) === runId) {
      core.ctx.log.info("tasks: run end already handled before a restart, nothing captured", { taskId, runId });
      return;
    }
    core.store.kvSet(handledRunKey(taskId), runId);
    void this.turnEnded(taskId)
      .catch((error) => core.ctx.log.error("tasks: turn-end capture failed", { taskId, error: errorText(error) }))
      .finally(() => {
        // The runner keeps the table for the thread until vibeboard's own turn-end capture is done.
        const row = core.store.task(taskId);
        if (row?.threadId) core.services.runner.threadTurnEnded(row.threadId);
      });
  }

  // ------------------------------------------------------------ turn end

  turnEnded(taskId: Id, opts: { resume?: boolean } = {}): Promise<void> {
    return this.#core.serial(taskId, async () => {
      try {
        await this.#turnEnded(taskId, opts.resume === true);
      } finally {
        // The thread keeps its station; its dev servers may idle out until the next message. It waits for its owner
        // now, so a thread that waits for a station may take this one.
        this.#core.stationing.rest(taskId);
        void this.#core.stationing.drain().catch((error) => this.#core.ctx.log.warn("tasks: stations: waiting threads failed", { error: errorText(error) }));
      }
      recordBudgetUsed(this.#core, taskId);
    });
  }

  /**
   * Daemon start: a turn-end capture the previous daemon left mid-way has nobody waiting on its runs, so the task
   * would say "Capturing" for ever. Cancel the runs it left and capture again.
   */
  resumeCaptures(): void {
    const core = this.#core;
    const { runner } = core.services;
    for (const row of core.store.tasks(null, { states: ["capturing"] })) {
      if (isFinal(row.state)) continue;
      const leftover = runner.runs(row.projectId, { taskId: row.id, active: true, limit: 50 }).filter((r) => r.trigger === "turn-end");
      for (const run of leftover) runner.cancel(run.id);
      core.ctx.log.info("tasks: capturing again after a daemon restart interrupted the turn-end capture", { taskId: row.id, cancelled: leftover.map((r) => r.id) });
      void this.turnEnded(row.id, { resume: true })
        .catch((error) => core.ctx.log.error("tasks: turn-end capture failed", { taskId: row.id, error: errorText(error) }))
        .finally(() => {
          if (row.threadId) runner.threadTurnEnded(row.threadId);
        });
    }
  }

  async #turnEnded(taskId: Id, resume = false): Promise<void> {
    const core = this.#core;
    const row = core.store.task(taskId);
    if (!row || isFinal(row.state)) return;
    if (VIBEBOARD_DRIVEN_STATES.includes(row.state) && !(resume && row.state === "capturing")) return;
    // Stashed from its work page: the worktree was reset on purpose, and the owner unstashes it.
    if (core.held(row.id)) {
      core.ctx.log.info("tasks: turn ended on a held task, nothing captured", { taskId: row.id });
      return;
    }
    // Parked: its station holds another thread's code. A turn that ran anyway (the owner wrote to it in T3) was
    // stopped by the guard, and there is nothing of this thread's in the folder to capture.
    if (core.stationing.parked(row.id)) {
      core.update(row.id, { state: core.store.iterations(row.id).length ? "review" : "no-changes" });
      return;
    }
    // Project setup is read-only: nothing to capture, whatever the settings say.
    if (row.kind === "init") return initTurnEnded(core, row);
    // A question is answered in the thread, a design thread draws on the canvas: nothing to capture, whatever the
    // settings say.
    if (row.kind === "question" || row.kind === "design") {
      core.update(row.id, { state: "answered", error: null });
      return;
    }
    const settings = core.services.settings.get();
    const last = core.store.iterations(row.id).at(-1) ?? null;
    const idle: TaskState = last ? "review" : "no-changes";
    if (!settings.t3.captureOnTurnEnd) {
      core.update(row.id, { state: idle });
      return;
    }
    const checkout = this.#checkoutOf(row);
    if (!checkout) {
      core.update(row.id, { state: idle, error: "The task's worktree is not known yet or is gone: nothing to capture." });
      return;
    }
    const state = await core.services.git.state(row.projectId, checkout);
    if (state.quality === "unknown") {
      core.update(row.id, { state: idle, error: `Could not read the git state of ${checkout}.` });
      return;
    }
    // The folder is on another thread's branch: its station went to that thread, and what is there is not this
    // task's work. (A branch the agent made itself is still this task's.)
    const owner = state.branch && state.branch !== row.branch ? core.store.tasks(row.projectId).find((t) => t.id !== row.id && t.branch === state.branch) : undefined;
    if (owner) {
      core.ctx.log.warn("tasks: turn-end capture refused, the checkout is on another task's branch", { taskId: row.id, checkout, branch: state.branch, taskBranch: row.branch, branchOf: owner.id });
      core.update(row.id, { state: idle, error: `Not captured: ${checkout} is on ${state.branch}, the branch of task #${owner.number}, not this task's.` });
      return;
    }
    const baseTree = last?.tree ?? (row.forkSha ? await this.#treeOf(checkout, row.forkSha) : null);
    // A rebase that keeps the same files still moves the try onto a new base: that is a new try (Apply re-plans
    // against it), not a refresh of the old one, whose parent is the old base.
    const lastParent = last && state.tree === baseTree && state.head ? await this.#parentOf(checkout, last.sha) : null;
    const rebased = !!lastParent && lastParent !== state.head;
    if (state.tree === baseTree && !rebased) {
      // Same code as the last try, but the agent may have captured it again (e.g. after an environment fix).
      if (last) await this.#refreshIteration(row, checkout, last);
      core.update(row.id, { state: idle, error: null });
      return;
    }
    core.update(row.id, { state: "capturing", error: null });
    const capture = await this.#captureTry(row, checkout, state.tree);
    if (capture.needsSignIn && !capture.runs.length) {
      const reason = `Not captured: ${capture.needsSignIn.replace(/^Not run: /, "")}`;
      core.update(row.id, { state: idle, error: reason });
      core.notify(row, "needs-you", `Task #${row.number} needs a sign-in`, capture.needsSignIn);
      return;
    }
    if (capture.failure && !this.#usableShots(capture.runs).length) {
      await this.#captureFailed(core.row(row.id), capture.failure, capture.runs);
      return;
    }
    await this.#createIteration(core.row(row.id), checkout, capture.runs, { source: "turn-end", label: null, summary: "" });
    if (capture.failure && this.#commentedFlowFailed(row, capture.runs)) await this.#captureFailed(core.row(row.id), capture.failure, capture.runs, { keepState: true });
  }

  /**
   * "Check other screens": capture the rest of the app (every flow of the changed apps) into the same try, with the
   * recapture a try's own tree gets (new shots replace its shots screen by screen; the screens it has keep theirs).
   */
  captureRest(taskId: Id, n: number): Promise<Iteration> {
    return this.#core.serial(taskId, async () => {
      const core = this.#core;
      const row = core.row(taskId);
      const it = core.store.iteration(row.id, n);
      if (!it) throw new HttpError(404, `Task #${row.number} has no try ${n}.`, "unknown_try");
      if (isFinal(row.state) || VIBEBOARD_DRIVEN_STATES.includes(row.state)) throw new HttpError(409, `Task #${row.number} is ${row.state}.`, "task_closed");
      const checkout = this.#checkoutOf(row);
      if (!checkout) throw new HttpError(409, "The task's worktree is not known yet.", "no_worktree");
      const state = await core.services.git.state(row.projectId, checkout);
      if (state.quality === "unknown") throw new HttpError(409, `Could not read the git state of ${checkout}.`, "git_unknown");
      if (state.tree !== it.tree) throw new HttpError(409, `The worktree moved on since try ${n}: check the other screens on the newest try.`, "try_stale");
      const flowIds = await this.#flowsToCapture(row, checkout, it.tree, false);
      if (!flowIds.length) throw new HttpError(409, "There are no other screens to capture.", "nothing_to_capture");
      const quiet = row.state === "review";
      if (quiet) core.update(row.id, { state: "capturing", error: null });
      try {
        const result = await this.#runCapture(row, checkout, flowIds);
        if (result.needsSignIn && !result.runs.length) throw new HttpError(409, `Not captured: ${result.needsSignIn.replace(/^Not run: /, "")}`, "needs_sign_in");
        if (result.failure && !this.#usableShots(result.runs).length) throw new HttpError(409, `Capture failed: ${result.failure.reason}`, "capture_failed");
        await this.#refreshIteration(core.row(row.id), checkout, core.store.iteration(row.id, n) as Iteration);
      } finally {
        if (quiet && core.store.task(row.id)?.state === "capturing") core.update(row.id, { state: "review" });
      }
      return core.store.iteration(row.id, n) as Iteration;
    });
  }

  /** Agent-labelled try from the latest untainted capture of the worktree's current tree. */
  submitIteration(input: { taskId: Id; label: string; summary: string }): Promise<Iteration> {
    return this.#core.serial(input.taskId, async () => {
      const core = this.#core;
      const row = core.row(input.taskId);
      if (isFinal(row.state) || row.state === "applying") throw new HttpError(409, `Task #${row.number} is ${row.state}.`, "task_closed");
      const checkout = this.#checkoutOf(row);
      if (!checkout) throw new HttpError(409, "The task's worktree is not known yet.", "no_worktree");
      const state = await core.services.git.state(row.projectId, checkout);
      if (state.quality === "unknown") throw new HttpError(409, `Could not read the git state of ${checkout}.`, "git_unknown");
      const label = input.label.trim();
      const summary = input.summary.trim();
      const found = core.store.iterations(row.id).find((it) => it.tree === state.tree);
      if (found) {
        await this.#refreshIteration(row, checkout, found);
        const existing = core.store.iteration(row.id, found.n) as Iteration;
        core.store.db.prepare("UPDATE iterations SET label = ?, summary = ?, source = 'agent' WHERE task_id = ? AND n = ?").run(label || existing.label, summary || existing.summary, row.id, existing.n);
        core.services.board.assignIteration(existing.shotIds, row.id, existing.n, label || existing.label);
        core.emit(row.id);
        return core.store.iteration(row.id, existing.n) as Iteration;
      }
      const runs = this.#latestRunsForTree(row, checkout, state.tree);
      if (!runs.length) throw new HttpError(409, "capture first: no finished, untainted capture of the worktree's current state (call capture, then wait_run).", "capture_first");
      return this.#createIteration(row, checkout, runs, { source: "agent", label: label || null, summary });
    });
  }

  /**
   * Newer captures of a try's own tree replace its shots screen by screen and device by device; screens and devices
   * they did not reach keep theirs.
   */
  async #refreshIteration(row: TaskRow, checkout: string, it: Iteration): Promise<void> {
    const core = this.#core;
    const runs = this.#latestRunsForTree(row, checkout, it.tree).filter((r) => !it.runIds.includes(r.id) && (r.finishedAt ?? "") > it.createdAt);
    const fresh = this.#triedShots(runs);
    if (!fresh.length) return;
    const covered = new Set(fresh.map(onDevice));
    const old = it.shotIds.map((id) => this.#shot(id)).filter((s): s is Shot => s !== null);
    const replaced = old.filter((s) => covered.has(onDevice(s)));
    const shots = [...old.filter((s) => !covered.has(onDevice(s))), ...fresh];
    const forkTree = row.forkSha ? await this.#treeOf(checkout, row.forkSha) : null;
    const updated: Iteration = {
      ...it,
      shotIds: shots.map((s) => s.id),
      runIds: [...it.runIds, ...runs.map((r) => r.id)],
      regressions: await this.#regressions(row, shots, runs, forkTree),
      missing: this.#missing(row, shots, runs),
    };
    core.store.updateIterationShots(updated);
    core.services.board.unassignIteration(replaced.map((s) => s.id));
    core.services.board.assignIteration(updated.shotIds, row.id, it.n, it.label);
    core.emit(row.id);
    core.notify(row, "iteration", `Try ${it.n} of #${row.number} recaptured`, it.label);
    core.ctx.log.info("tasks: try recaptured", { taskId: row.id, n: it.n, shots: shots.length, replaced: replaced.length });
  }

  /**
   * The newest finished capture of the tree per app, newest first. An older one of the same app is kept too when it
   * has devices the newer ones do not (a capture of mobile only keeps desktop's shots); #triedShots then takes each
   * screen and device from the newest run that has it.
   */
  #latestRunsForTree(row: TaskRow, checkout: string, tree: string): Run[] {
    const runs = this.#core.services.runner
      .runs(row.projectId, { taskId: row.id, limit: 50 })
      .filter((run) => !run.tainted && run.git?.tree === tree && ["passed", "failed"].includes(run.status) && run.shotIds.length > 0)
      .filter((run) => realpathOr(run.checkout) === realpathOr(checkout))
      .sort((a, b) => (b.finishedAt ?? "").localeCompare(a.finishedAt ?? ""));
    const devices = new Map<string, Set<string>>();
    const out: Run[] = [];
    for (const run of runs) {
      const own = new Set(run.shotIds.map((id) => this.#shot(id)?.device ?? ""));
      const seen = devices.get(run.app);
      if (seen && [...own].every((d) => seen.has(d))) continue;
      devices.set(run.app, new Set([...(seen ?? []), ...own]));
      out.push(run);
    }
    return out;
  }

  /** The runs' usable shots, each screen on each device once: from the first run that has it (runs come newest first). */
  #triedShots(runs: Run[]): Shot[] {
    const taken = new Set<string>();
    const out: Shot[] = [];
    for (const run of runs.filter((r) => !r.tainted)) {
      const own = run.shotIds.map((id) => this.#shot(id)).filter((s): s is Shot => s !== null && !taken.has(onDevice(s)));
      out.push(...own);
      for (const shot of own) taken.add(onDevice(shot));
    }
    return out;
  }

  // ------------------------------------------------------------ capture

  /**
   * The asked screens a turn-end capture stops after (t3.captureScope "screen", the default); null when it covers every
   * flow of a changed app ("app", or nothing was asked about: a free-form task has no screen to stop at).
   */
  #screenScope(row: TaskRow): Id[] | null {
    if (this.#core.services.settings.get().t3.captureScope === "app") return null;
    const asked = this.#askedScreens(row);
    return asked.length ? asked : null;
  }

  async #captureTry(row: TaskRow, checkout: string, tree: string): Promise<CaptureResult> {
    let stopAt = this.#screenScope(row);
    let flowIds = await this.#flowsToCapture(row, checkout, tree, stopAt !== null);
    // No flow reaches the asked screens: the changed apps' flows are the best there is.
    if (stopAt && !flowIds.length) {
      stopAt = null;
      flowIds = await this.#flowsToCapture(row, checkout, tree, false);
    }
    if (!flowIds.length) return { runs: [], failure: null };
    // A flow the task edited runs whole: the screens it added after the asked one ("continue the flow: tap X and
    // show what comes next") are the try, and a cut after the asked screen would leave them out.
    if (stopAt && (await this.#editedFlows(row, checkout, tree, flowIds)).length) stopAt = null;
    let result = await this.#runCapture(row, checkout, flowIds, stopAt);
    if (this.#tainted(result.runs)) {
      this.#core.ctx.log.info("tasks: worktree changed during the turn-end capture, capturing again", { taskId: row.id });
      result = await this.#runCapture(row, checkout, flowIds, stopAt);
      if (this.#tainted(result.runs)) {
        return { runs: [], failure: { reason: "The worktree kept changing while vibeboard captured it (twice). Stop editing files when your turn ends.", flow: null, step: null, flows: flowIds, logTail: "" } };
      }
    }
    return result;
  }

  async #runCapture(row: TaskRow, checkout: string, flowIds: string[], stopAt: Id[] | null = null): Promise<CaptureResult> {
    const { runner } = this.#core.services;
    const request = { projectId: row.projectId, checkout, trigger: "turn-end" as const, priority: "task" as const, taskId: row.id, threadId: row.threadId, requestedBy: SYSTEM, ...(stopAt?.length ? { stopAtScreens: stopAt } : {}) };
    let queued: Run[];
    try {
      queued = await runner.capture({ ...request, flowIds });
    } catch (error) {
      const signIn = needsSignIn(error);
      if (signIn) return { runs: [], failure: null, needsSignIn: signIn };
      // Proposed flow files the runner does not accept: capture the known flows only.
      const known = new Set(this.#flows(row.projectId).map((f) => f.id));
      const fallback = flowIds.filter((id) => known.has(id));
      if (fallback.length === flowIds.length || !fallback.length) return { runs: [], failure: { reason: errorText(error), flow: null, step: null, flows: flowIds, logTail: "" } };
      try {
        queued = await runner.capture({ ...request, flowIds: fallback });
      } catch (again) {
        const signIn = needsSignIn(again);
        if (signIn) return { runs: [], failure: null, needsSignIn: signIn };
        return { runs: [], failure: { reason: errorText(again), flow: null, step: null, flows: fallback, logTail: "" } };
      }
    }
    const runs = await Promise.all(queued.map((r) => runner.wait(r.id)));
    if (!row.setupAt && runs.some((r) => r.startedAt)) this.#core.store.updateTask(row.id, { setupAt: now() });
    const failed = runs.find((r) => r.status === "failed" || r.status === "cancelled");
    return { runs, failure: failed ? this.#failureOf(failed) : null };
  }

  #failureOf(run: Run): CaptureFailure {
    const flow = run.failure?.flowId ?? null;
    const reason = run.error ?? (run.failure ? `Flow ${run.failure.flowId} failed at "${run.failure.step}"` : run.status === "cancelled" ? "The capture was cancelled." : "The capture failed.");
    return { reason, flow, step: run.failure?.step ?? null, flows: run.flowIds, logTail: run.logTail.slice(-LOG_TAIL_LINES).join("\n") };
  }

  #tainted(runs: Run[]): boolean {
    const trees = new Set(runs.filter((r) => r.git).map((r) => r.git?.tree));
    return runs.some((r) => r.tainted) || trees.size > 1;
  }

  #usableShots(runs: Run[]): Id[] {
    return runs.filter((r) => !r.tainted).flatMap((r) => r.shotIds);
  }

  /**
   * The commented screens' flows, the task's own flows, and flows whose inputs changed since the fork. `scoped`
   * (captureScope "screen") leaves out the last: the other flows of a changed app are what "Check other screens" adds.
   */
  async #flowsToCapture(row: TaskRow, checkout: string, tree: string, scoped: boolean): Promise<string[]> {
    const core = this.#core;
    const flows = this.#flows(row.projectId);
    const config = core.vars.config(row.projectId);
    const ids = new Set<string>();
    const runnable = (list: Flow[]) => list.filter((f) => !f.quarantined);
    const owners = screenOwners(core.ctx.db, row.projectId);
    for (const screenId of this.#askedScreens(row)) {
      const takers = flows.filter((f) => f.screenIds.includes(screenId));
      const pick = flowForScreen(runnable(takers), screenId, owners.get(screenId)) ?? takers[0];
      if (pick) ids.add(pick.id);
    }
    if (row.flowId) ids.add(row.flowId);
    for (const id of core.contextTargets(row).flowIds) ids.add(id);
    for (const f of flows) if (f.proposedBy === row.id) ids.add(f.id);
    const changed = row.forkSha ? await core.services.git.changedBetween(checkout, row.forkSha, tree).catch(() => [] as string[]) : [];
    const changedApps = new Set(changed.flatMap((path) => appsForPath(config, path)));
    for (const f of runnable(flows)) {
      const widened = changedApps.has(f.app) || (f.watch.length > 0 && changed.some((p) => matchesAny(p, f.watch)));
      // Another thread's proposed flows live only in that thread's checkout until it is applied: not widened in.
      const others = f.proposedBy !== null && f.proposedBy !== undefined && f.proposedBy !== row.id;
      if (changed.includes(f.path) || (widened && !scoped && !others)) ids.add(f.id);
    }
    // New flow files in the worktree that the board does not know yet.
    for (const path of changed) {
      if (ids.has(path) || flows.some((f) => f.path === path)) continue;
      const isFlow = Object.values(config?.apps ?? {}).some((app) => looksLikeFlow(path, app));
      if (isFlow && existsSync(`${checkout}/${path}`)) ids.add(path);
    }
    // A flow added to the board after the task forked is not in its checkout: asking for it fails the whole run.
    const pathOf = new Map(flows.map((f) => [f.id, f.path]));
    const present = [...ids].filter((id) => existsSync(`${checkout}/${pathOf.get(id) ?? id}`));
    if (present.length < ids.size) {
      core.ctx.log.info("tasks: turn-end capture skips flows missing from the task's checkout", { taskId: row.id, missing: [...ids].filter((id) => !present.includes(id)) });
    }
    return present;
  }

  /** Of `flowIds`, the flows whose file the task changed (or added) since its fork. */
  async #editedFlows(row: TaskRow, checkout: string, tree: string, flowIds: string[]): Promise<string[]> {
    if (!row.forkSha) return [];
    const changed = new Set(await this.#core.services.git.changedBetween(checkout, row.forkSha, tree).catch(() => [] as string[]));
    const pathOf = new Map(this.#flows(row.projectId).map((f) => [f.id, f.path]));
    const edited = flowIds.filter((id) => changed.has(pathOf.get(id) ?? id));
    if (edited.length) this.#core.ctx.log.info("tasks: turn-end capture runs edited flows whole", { taskId: row.id, flows: edited });
    return edited;
  }

  /** Screens the task was asked about: its comments' screens, the regression's screen, or the screens a build builds. */
  #askedScreens(row: TaskRow): string[] {
    return [...new Set(this.#askedTargets(row).map((t) => t.screenId))];
  }

  /**
   * The same with the device each was asked about: a pin's or the regression shot's (stored, "" = the app's primary);
   * null for a screen attached as context or a build's frame (any device will do).
   */
  #askedTargets(row: TaskRow): { screenId: string; device: string | null }[] {
    const targets = new Map<string, { screenId: string; device: string | null }>();
    const add = (screenId: string, device: string | null) => {
      const key = `${screenId}\0${device ?? "*"}`;
      if (!targets.has(key)) targets.set(key, { screenId, device });
    };
    for (const comment of this.#core.comments(row)) if (comment.screenId) add(comment.screenId, comment.device ?? "");
    for (const screenId of this.#core.contextTargets(row).screenIds) add(screenId, null);
    if (row.kind === "regression") {
      const shotId = this.#core.store.kvGet<{ shotId: Id | null }>(`task-args:${row.id}`, { shotId: null }).shotId;
      const shot = this.#core.vars.shot(shotId);
      if (shot) add(shot.screenId, shot.device);
    }
    // A build's frames: their screen ids are the screens its flows shoot (as of the launch).
    if (row.kind === "build") {
      const design = this.#core.store.kvGet<{ design?: { screenIds?: string[] } }>(`task-args:${row.id}`, {}).design;
      for (const screenId of design?.screenIds ?? []) add(screenId, null);
    }
    return [...targets.values()];
  }

  #flows(projectId: Id): Flow[] {
    return this.#core.vars.flows(projectId);
  }

  #commentedFlowFailed(row: TaskRow, runs: Run[]): boolean {
    const asked = new Set(this.#askedScreens(row));
    const flows = this.#flows(row.projectId);
    return runs.some((r) => r.failure && (flows.find((f) => f.id === r.failure?.flowId)?.screenIds.some((s) => asked.has(s)) ?? false));
  }

  async #captureFailed(row: TaskRow, failure: CaptureFailure, runs: Run[], opts: { keepState?: boolean } = {}): Promise<void> {
    const core = this.#core;
    const hasTry = core.store.iterations(row.id).length > 0;
    const posted = core.store.kvGet<number>(`capture-failed:${row.id}`, 0);
    const reason = `Capture failed: ${failure.reason}`;
    if (posted >= MAX_CAPTURE_FAILED_POSTS || !row.threadId) {
      if (!opts.keepState) core.update(row.id, { state: hasTry ? "review" : "needs-you", error: reason });
      core.notify(row, "run-failed", `Task #${row.number}: capture failed`, failure.reason);
      return;
    }
    const project = core.project(row);
    const attempt = posted + 1;
    const commentId = core.store.commentIds(row.id)[0] ?? null;
    const text = core.prompts.render("capture-failed", core.vars.captureFailedVars(project, row, failure, attempt, MAX_CAPTURE_FAILED_POSTS, commentId), project.id);
    core.store.kvSet(`capture-failed:${row.id}`, attempt);
    try {
      await core.sendToThread(row, text, { key: `capture-failed-${row.id}-${runs.map((r) => r.id).join(",") || now()}` });
      core.update(row.id, { ...(opts.keepState ? {} : { state: "working" as const }), error: `${reason} (sent to the agent, ${attempt} of ${MAX_CAPTURE_FAILED_POSTS})` });
    } catch (error) {
      core.update(row.id, { state: hasTry ? "review" : "needs-you", error: `${reason}; T3 refused the report: ${errorText(error)}` });
    }
  }

  // ------------------------------------------------------------ tries

  async #createIteration(row: TaskRow, checkout: string, runs: Run[], opts: { source: Iteration["source"]; label: string | null; summary: string }): Promise<Iteration> {
    const core = this.#core;
    const { board, git: gitService } = core.services;
    const clean = runs.filter((r) => !r.tainted && r.git);
    const state = clean[0]?.git ?? (await gitService.state(row.projectId, checkout));
    const n = (core.store.iterations(row.id).at(-1)?.n ?? 0) + 1;
    const snap = await gitService.snapshot(checkout, tryRef(row.id, n), `vibeboard task #${row.number} try ${n}`, { tree: state.tree, parent: state.head });
    core.store.kvSet(untrackedKey(row.id, n), await this.#untrackedAdded(checkout, state.head, snap.tree));
    const shots = this.#triedShots(clean);
    const forkTree = row.forkSha ? await this.#treeOf(checkout, row.forkSha) : null;
    const thread = core.thread(row.threadId);
    const label = opts.label ?? this.#labelFrom(thread, n);
    const iteration: Iteration = {
      n,
      taskId: row.id,
      ref: tryRef(row.id, n),
      sha: snap.sha,
      tree: snap.tree,
      label,
      summary: opts.summary || (thread?.latestMessage?.role === "assistant" ? thread.latestMessage.text.replace(/^\s*(Ending|Starting):\s*/i, "").trim().slice(0, 2000) : ""),
      source: opts.source,
      shotIds: shots.map((s) => s.id),
      runIds: runs.map((r) => r.id),
      regressions: await this.#regressions(row, shots, runs, forkTree),
      missing: this.#missing(row, shots, runs),
      model: thread?.model ?? row.model,
      behindBy: await this.#behindBy(row, snap.sha),
      createdAt: now(),
      seenAt: null,
    };
    core.store.insertIteration(iteration);
    if (shots.length) board.assignIteration(iteration.shotIds, row.id, n, label);
    core.store.kvDelete(`capture-failed:${row.id}`);
    const task = core.update(row.id, { state: "review", error: null, ...(row.setupAt ? {} : { setupAt: now() }) });
    core.notify(row, "iteration", `Try ${n} of #${row.number} ready`, label);
    const mentions = [...new Set(shots.map((s) => `@${s.screenId}`))].join(" ");
    core.noteOnComments(row, `Try ${n} ready${mentions ? `: ${mentions}` : ""}${iteration.regressions.length ? ` (${iteration.regressions.length} possible regression${iteration.regressions.length === 1 ? "" : "s"})` : ""}.`);
    core.ctx.log.info("tasks: try recorded", { taskId: row.id, n, shots: shots.length, state: task.state });
    return iteration;
  }

  #labelFrom(thread: ThreadInfo | null, n: number): string {
    const message = thread?.latestMessage;
    if (!message || message.role === "user") return `Try ${n}`;
    const line = firstLine(message.text.replace(/^\s*(Ending|Starting):\s*/i, ""), 80);
    return line || `Try ${n}`;
  }

  #shot(id: Id): Shot | null {
    try {
      return this.#core.services.board.shot(id);
    } catch {
      return null;
    }
  }

  /** Screens whose flows failed, and screens nobody asked about whose pixels moved vs the fork's version. */
  async #regressions(row: TaskRow, shots: Shot[], runs: Run[], forkTree: string | null): Promise<Iteration["regressions"]> {
    const core = this.#core;
    const flows = this.#flows(row.projectId);
    const asked = new Set(this.#askedScreens(row));
    const proposed = new Set(flows.filter((f) => f.proposedBy === row.id).flatMap((f) => f.screenIds));
    const captured = new Set(shots.map(onDevice));
    // The devices the try has shots on, per app: a flow that failed on one of them lost its screens there.
    const devices = new Map<string, Set<string>>();
    for (const shot of shots) devices.set(shot.app, new Set([...(devices.get(shot.app) ?? []), shot.device]));
    const out: Iteration["regressions"] = [];
    for (const run of runs) {
      if (!run.failure) continue;
      const flow = flows.find((f) => f.id === run.failure?.flowId);
      const reason = `Flow ${flow?.name ?? run.failure.flowId} failed at "${run.failure.step}"`;
      const on = [...(devices.get(run.app) ?? [""])];
      for (const screenId of (flow?.screenIds ?? []).filter((s) => !asked.has(s))) {
        const lost = on.filter((device) => !captured.has(onDevice({ screenId, device })));
        // Lost everywhere: the screen as such, as before devices; else the devices it is missing on.
        if (lost.length === on.length) out.push({ screenId, reason });
        else for (const device of lost) out.push({ screenId, ...deviceField(device), reason });
      }
    }
    if (row.kind !== "comment" && row.kind !== "regression" && row.kind !== "ask" && row.kind !== "build") return out;
    const threshold = this.#minChangedPercent(row.projectId);
    for (const shot of shots) {
      if (asked.has(shot.screenId) || proposed.has(shot.screenId)) continue;
      const before = this.#forkVersion(row.projectId, shot.screenId, shot.device, forkTree);
      if (!before) continue;
      try {
        const diff = await core.services.board.compare(before.id, shot.id);
        if (diff.percent > threshold) out.push({ screenId: shot.screenId, ...deviceField(shot.device), reason: `Changed ${Math.round(diff.percent * 10) / 10}% vs v${before.version} and no comment asked for it` });
      } catch (error) {
        core.ctx.log.warn("tasks: could not compare a try shot", { shotId: shot.id, error: errorText(error) });
      }
    }
    return out;
  }

  /** Asked screens the try has no shot of: on the device a pin is on, or on any device for a screen attached as context. */
  #missing(row: TaskRow, shots: Shot[], runs: Run[]): Iteration["missing"] {
    const flows = this.#flows(row.projectId);
    const screens = new Set(shots.map((s) => s.screenId));
    const captured = new Set(shots.map(onDevice));
    return this.#askedTargets(row)
      .filter(({ screenId, device }) => (device === null ? !screens.has(screenId) : !captured.has(onDevice({ screenId, device }))))
      .map(({ screenId, device }) => {
        const where = { screenId, ...deviceField(device) };
        const takers = flows.filter((f) => f.screenIds.includes(screenId));
        const failed = runs.find((r) => r.failure && takers.some((f) => f.id === r.failure?.flowId));
        if (failed?.failure) return { ...where, reason: `Flow ${failed.failure.flowId} failed at "${failed.failure.step}"` };
        if (!takers.length) return { ...where, reason: "No flow reaches this screen" };
        const errored = runs.find((r) => r.error && takers.some((f) => r.flowIds.includes(f.id)));
        return { ...where, reason: errored?.error ?? (device && screens.has(screenId) ? `The flow took no screenshot of it${variantWords(device)}` : "The flow ran but took no screenshot of it") };
      });
  }

  /** The baseline version of a screen on a device at the fork (or its current version there). */
  #forkVersion(projectId: Id, screenId: string, device: string, forkTree: string | null): Shot | null {
    let shots: Shot[] = [];
    try {
      shots = this.#core.services.board.shots(projectId, { screenId, device }).filter((s) => s.kind === "baseline" && s.version != null && !s.tainted);
    } catch {
      return null;
    }
    return (forkTree ? shots.find((s) => s.git.tree === forkTree) : undefined) ?? shots.filter((s) => s.state === "current").at(-1) ?? shots.at(-1) ?? null;
  }

  #minChangedPercent(projectId: Id): number {
    const fromConfig = this.#core.vars.config(projectId)?.diff?.minChangedPercent;
    return fromConfig ?? this.#core.services.settings.get().diff.minChangedPercent;
  }

  /** Commits on the target branch the try does not have (counted from the try, so a thread that merged main is not behind). */
  async #behindBy(row: TaskRow, trySha?: string | null): Promise<number> {
    const from = trySha || row.forkSha;
    if (!from) return 0;
    const root = this.#core.project(row).root;
    const r = await git(root, ["rev-list", "--count", `${from}..refs/heads/${row.targetBranch}`]);
    return r.code === 0 ? Number(r.stdout.trim()) || 0 : 0;
  }

  /** Paths untracked in the worktree right after the capture that the try adds (flagged at Apply). */
  async #untrackedAdded(checkout: string, head: string | null, tree: string): Promise<string[]> {
    const others = await git(checkout, ["ls-files", "--others", "--exclude-standard", "-z"]);
    if (others.code !== 0) return [];
    const untracked = new Set(others.stdout.split("\0").filter(Boolean));
    if (!head) return [...untracked];
    const added = await git(checkout, ["diff-tree", "-r", "--no-renames", "--name-only", "-z", "--diff-filter=A", head, tree]);
    if (added.code !== 0) return [...untracked];
    return added.stdout.split("\0").filter((p) => p && untracked.has(p));
  }

  /** The first parent of `commit` (a try's snapshot: the worktree HEAD it was taken on); null for a root commit. */
  async #parentOf(cwd: string, commit: string): Promise<string | null> {
    const r = await git(cwd, ["rev-parse", "--verify", "--quiet", `${commit}^1`]);
    return r.code === 0 ? r.stdout.trim() : null;
  }

  async #treeOf(cwd: string, commit: string): Promise<string | null> {
    const r = await git(cwd, ["rev-parse", "--verify", "--quiet", `${commit}^{tree}`]);
    return r.code === 0 ? r.stdout.trim() : null;
  }

  #checkoutOf(row: TaskRow): string | null {
    // Never the folder T3 remembers for a parked thread: it holds another thread's code now.
    if (this.#core.stationing.parked(row.id)) return null;
    let path = this.#core.checkout(row);
    if (!path && row.threadId) {
      const fromThread = this.#core.thread(row.threadId)?.worktreePath;
      if (fromThread) {
        path = realpathOr(fromThread);
        this.#core.store.updateTask(row.id, { worktreePath: path });
      }
    }
    return path && existsSync(path) ? path : null;
  }
}
