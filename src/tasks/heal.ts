// Self-heal: when a task fails, vibeboard sends the `heal` prompt to its thread with the error, the end
// of the last run log and the agent's last message, so the agent fixes it and carries on. A task
// whose launch T3 refused is relaunched instead. Automatic heals wait a short back-off, stop after
// settings.t3.maxHealAttempts, and never answer what an agent cannot fix (a missing sign-in, a Stop,
// a fork that git could not record). Heal on the task does the same by hand, past the limit.
import { HttpError } from "../core/context.ts";
import { now } from "../core/util.ts";
import type { Author, Id, Task, TaskHeal } from "../shared/types.ts";
import type { TaskCore } from "./core.ts";
import { CONVERSING_STATES, errorText, isFinal } from "./core.ts";
import type { Launcher } from "./launch.ts";
import type { TaskRow } from "./store.ts";

/** Back-off before automatic heal n (1-based): long enough for a provider hiccup to pass. */
const DELAYS_MS = [20_000, 90_000, 300_000];
const LOG_TAIL_LINES = 40;

interface HealState {
  attempts: number;
  auto: boolean;
  nextAt: string | null;
  lastAt: string | null;
  reason: string | null;
}

const key = (taskId: Id): string => `heal:${taskId}`;

/** Failures an agent cannot fix by changing its worktree. */
function unhealable(row: TaskRow): string | null {
  const error = row.error ?? "";
  if (/^Cancelled/i.test(error)) return "it was cancelled";
  if (/needs?[ _-]sign[ -]?in|Not captured: .*sign/i.test(error)) return "it waits for a sign-in";
  if (!row.threadId && !row.forkSha) return "git could not record its starting point";
  return null;
}

export class Healer {
  readonly #core: TaskCore;
  readonly #launcher: Launcher;
  readonly #timers = new Map<Id, ReturnType<typeof setTimeout>>();

  constructor(core: TaskCore, launcher: Launcher) {
    this.#core = core;
    this.#launcher = launcher;
    core.onFailed = (row) => this.onFailed(row);
    core.healInfo = (row) => this.info(row);
  }

  #max(): number {
    return this.#core.services.settings.get().t3.maxHealAttempts;
  }

  #state(taskId: Id): HealState | null {
    return this.#core.store.kvGet<HealState | null>(key(taskId), null);
  }

  #save(taskId: Id, patch: Partial<HealState>): HealState {
    const next = { attempts: 0, auto: true, nextAt: null, lastAt: null, reason: null, ...this.#state(taskId), ...patch };
    this.#core.store.kvSet(key(taskId), next);
    return next;
  }

  info(row: TaskRow): TaskHeal | null {
    const state = this.#state(row.id);
    const settings = this.#core.services.settings.get().t3;
    if (!state && !isFailing(row)) return null;
    return {
      attempts: state?.attempts ?? 0,
      max: settings.maxHealAttempts,
      auto: settings.autoHeal && (state?.auto ?? true) && !unhealable(row),
      nextAt: state?.nextAt ?? null,
      lastAt: state?.lastAt ?? null,
      reason: state?.reason ?? null,
    };
  }

  // ------------------------------------------------------------ automatic

  /** A task turned failed (or its thread errored after a try): schedule a heal when allowed. */
  onFailed(row: TaskRow): void {
    const core = this.#core;
    const settings = core.services.settings.get().t3;
    const state = this.#state(row.id);
    const why = unhealable(row);
    if (!settings.autoHeal || state?.auto === false || why || this.#timers.has(row.id) || core.held(row.id)) return;
    const attempts = state?.attempts ?? 0;
    if (attempts >= settings.maxHealAttempts) {
      if (settings.maxHealAttempts > 0) core.notify(row, "task-failed", `Task #${row.number} could not heal itself`, `Tried ${attempts} time${attempts === 1 ? "" : "s"}. ${row.error ?? ""}`.trim());
      return;
    }
    const delay = DELAYS_MS[Math.min(attempts, DELAYS_MS.length - 1)];
    this.#save(row.id, { nextAt: new Date(Date.now() + delay).toISOString() });
    core.emit(row.id);
    this.#arm(row.id, delay);
    core.ctx.log.info("tasks: self-heal scheduled", { taskId: row.id, attempt: attempts + 1, inMs: delay });
  }

  #arm(taskId: Id, delay: number): void {
    clearTimeout(this.#timers.get(taskId));
    const timer = setTimeout(() => {
      this.#timers.delete(taskId);
      void this.#fire(taskId);
    }, Math.max(0, delay));
    timer.unref?.();
    this.#timers.set(taskId, timer);
  }

  async #fire(taskId: Id): Promise<void> {
    const core = this.#core;
    const row = core.store.task(taskId);
    this.#save(taskId, { nextAt: null });
    if (!row || !isFailing(row) || unhealable(row) || core.held(taskId) || !core.services.settings.get().t3.autoHeal || this.#state(taskId)?.auto === false) {
      if (row) core.emit(row.id);
      return;
    }
    try {
      await this.#heal(row, { request: null, auto: true });
    } catch (error) {
      core.ctx.log.warn("tasks: self-heal failed", { taskId, error: errorText(error) });
      core.update(taskId, { error: `${row.error ?? "The task failed."} Self-heal could not start: ${errorText(error)}` });
    }
  }

  /** Re-arm heals scheduled before a restart. */
  rearm(): void {
    for (const { key: k, value } of this.#core.store.kvList<HealState>("heal:")) {
      if (!value?.nextAt) continue;
      this.#arm(k.slice("heal:".length), new Date(value.nextAt).getTime() - Date.now());
    }
  }

  stop(): void {
    for (const timer of this.#timers.values()) clearTimeout(timer);
    this.#timers.clear();
  }

  /** The owner stopped the task: no more automatic heals for it. */
  disableAuto(taskId: Id): void {
    clearTimeout(this.#timers.get(taskId));
    this.#timers.delete(taskId);
    if (this.#state(taskId) || this.#core.store.task(taskId)) this.#save(taskId, { auto: false, nextAt: null });
  }

  /** Applied or discarded: nothing to heal any more. */
  forget(taskId: Id): void {
    clearTimeout(this.#timers.get(taskId));
    this.#timers.delete(taskId);
  }

  // ------------------------------------------------------------ by hand

  async heal(taskId: Id, input: { request?: string | null }, by: Author): Promise<Task> {
    const core = this.#core;
    const row = core.row(taskId);
    if (!isFailing(row)) throw new HttpError(409, `Task #${row.number} is ${row.state}: there is no failure to heal.`, "not_failed");
    if (core.held(row.id)) throw new HttpError(409, `Task #${row.number} is stashed: unstash it on its page first.`, "task_held");
    const why = unhealable(row);
    if (why && !/cancelled/.test(why)) throw new HttpError(409, `Task #${row.number} cannot heal itself: ${why}.`, "unhealable");
    this.forget(taskId);
    // Healing by hand turns automatic healing back on.
    this.#save(taskId, { auto: true, nextAt: null });
    core.ctx.log.info("tasks: heal requested", { taskId, by: by.name });
    await this.#heal(row, { request: input.request?.trim() || null, auto: false });
    return core.task(taskId);
  }

  async #heal(row: TaskRow, opts: { request: string | null; auto: boolean }): Promise<void> {
    const core = this.#core;
    const project = core.project(row);
    const state = this.#state(row.id);
    const attempt = (state?.attempts ?? 0) + 1;
    const max = this.#max();
    const thread = core.thread(row.threadId);
    const reason = row.error ?? thread?.lastError ?? "The T3 run failed.";
    this.#save(row.id, { attempts: attempt, lastAt: now(), reason, nextAt: null });

    if (!row.threadId) {
      // T3 refused the launch: a fresh launch key; an explicit model that T3 refused falls back to T3's default.
      if (row.model && /model|provider|instance|unavailable|not (found|enabled)/i.test(reason)) {
        core.update(row.id, { model: null });
      }
      core.notify(row, "needs-you", `Task #${row.number} is relaunching`, `Self-heal ${attempt}${opts.auto ? ` of ${max}` : ""}: ${reason}`);
      await this.#launcher.relaunch(row.id);
      return;
    }

    const lastRun = core.services.runner.runs(row.projectId, { taskId: row.id, limit: 10 }).find((r) => r.status === "failed" || r.error);
    const message = thread?.latestMessage?.role === "assistant" ? thread.latestMessage.text.trim().slice(-1500) : null;
    const text = core.prompts.render(
      "heal",
      core.vars.healVars(project, { id: row.id, number: row.number, branch: row.branch, targetBranch: row.targetBranch, title: row.title }, {
        reason,
        lastError: thread?.lastError && thread.lastError !== reason ? thread.lastError : null,
        failure: lastRun ? { flow: lastRun.failure?.flowId ?? null, step: lastRun.failure?.step ?? null, message: lastRun.error } : null,
        logTail: lastRun ? lastRun.logTail.slice(-LOG_TAIL_LINES).join("\n") : "",
        lastMessage: message,
        attempt,
        maxAttempts: opts.auto ? max : 0,
        request: opts.request,
      }),
      project.id,
    );
    await core.sendToThread(row, text, { key: `heal-${row.id}-${attempt}` });
    // A fresh capture-failed budget: the heal may change what the capture needs.
    core.store.kvDelete(`capture-failed:${row.id}`);
    core.update(row.id, { state: "working", error: null });
    core.noteOnComments(row, `Task #${row.number} hit an error and is healing itself (attempt ${attempt}${opts.auto ? ` of ${max}` : ""}): ${reason}`);
    core.ctx.log.info("tasks: self-heal sent", { taskId: row.id, attempt, auto: opts.auto });
  }
}

/** Failed, or still talking to the agent but stopped on an error (thread error after a try, capture that kept failing). */
export function isFailing(row: TaskRow): boolean {
  if (row.state === "failed") return true;
  return !!row.error && !!row.threadId && CONVERSING_STATES.includes(row.state) && row.state !== "working" && row.state !== "capturing" && row.state !== "preparing" && !isFinal(row.state);
}
