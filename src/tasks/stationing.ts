// Which thread gets a station, and when (the mechanics are src/runner/stations.ts). A thread that vibeboard
// launches in a worktree moves into one of the project's stations instead: a warm checkout that already has the
// dependencies and the dev servers. The rules:
//
//   launch    a free station, else a new one (up to the project's limit), else the station of the thread that has
//             waited for its owner longest (it is parked: its work is kept), else the thread waits in line
//   turn end  the thread keeps its station while it waits for review; only its dev servers may idle out
//   message   a parked thread comes back to its station before a message reaches it (the thread there now is
//             parked when it is idle; otherwise the message waits)
//   end       applied or discarded: the station is free. Failed: parked, so a heal can bring it back
//
// A parked thread's agent no longer has the folder. If it starts a turn anyway (the owner wrote to it in T3), the
// turn is stopped at once, the thread is brought back, and it is told to go on.
import { HttpError } from "../core/context.ts";
import { now } from "../core/util.ts";
import type { StationRecord, StationsApi, TaskDesk } from "../shared/stations.ts";
import { stationName } from "../shared/stations.ts";
import type { Id, TaskState, ThreadInfo } from "../shared/types.ts";
import type { TaskCore } from "./core.ts";
import type { TaskRow } from "./store.ts";

/** States in which a thread only waits for its owner: its station may go to another thread. */
export const PARKABLE_STATES: readonly TaskState[] = ["review", "no-changes", "answered", "pr-open", "push-failed"];
/** The longest a launch waits for an install before the thread starts anyway. */
const DEPS_WAIT_MS = 15 * 60_000;

const waitKey = (taskId: Id): string => `station-wait:${taskId}`;
const errorText = (error: unknown): string => (error instanceof Error ? error.message : String(error));
const isOver = (state: TaskState): boolean => state === "applied" || state === "discarded" || state === "failed";

/** Why a thread waits for a station: to start, or to come back to the one it was parked from. */
interface Wait {
  for: "launch" | "resume";
  since: string;
}

export type Seat = { path: string; branch: string } | "wait" | null;

export class Stationing {
  readonly #core: TaskCore;
  /** Set by the service: launch a thread that waited for a station. */
  deliver: (taskId: Id) => Promise<void> = async () => {};
  readonly #guarding = new Set<Id>();
  #draining = false;
  #again = false;

  constructor(core: TaskCore) {
    this.#core = core;
  }

  /** The stations, when the runner has them and they are on for the project. */
  api(projectId: Id): StationsApi | null {
    try {
      const api = this.#core.services.runner.stations;
      return api && api.max(projectId) > 0 ? api : null;
    } catch {
      return null;
    }
  }

  /** The stations whatever the project's setting: a thread already in one stays served after they are turned off. */
  #any(): StationsApi | null {
    try {
      return this.#core.services.runner.stations ?? null;
    } catch {
      return null;
    }
  }

  record(taskId: Id): StationRecord | null {
    return this.#any()?.record(taskId) ?? null;
  }

  parked(taskId: Id): boolean {
    return this.record(taskId)?.state === "parked";
  }

  /** The thread's desk for its station line: where it works, is parked from, or that it waits for one. */
  desk(row: TaskRow): TaskDesk | null {
    const rec = this.record(row.id);
    const wait = this.#core.store.kvGet<Wait | null>(waitKey(row.id), null);
    if (rec) return { n: rec.slot + 1, state: wait ? "waiting" : rec.state, step: rec.state === "attached" ? (this.#any()?.step(row.id) ?? null) : null };
    return wait ? { n: 0, state: "waiting", step: null } : null;
  }

  // ---------------------------------------------------------------- launch

  /**
   * A station for a thread about to launch, with its dependencies installed. null: stations are off (the thread
   * gets its own worktree). "wait": none is free, and the launch is tried again when one is.
   */
  async claim(row: TaskRow, app?: string): Promise<Seat> {
    const core = this.#core;
    const api = this.api(row.projectId);
    if (!api || !row.forkSha || !row.branch) return null;
    const res = await api.claim({ projectId: row.projectId, taskId: row.id, sha: row.forkSha, branch: row.branch, parkable: this.#parkable(row.projectId, row.id), label: `#${row.number}` });
    if (!res.ok) {
      if (!core.store.kvGet<Wait | null>(waitKey(row.id), null)) {
        core.store.kvSet(waitKey(row.id), { for: "launch", since: now() } satisfies Wait);
        core.noteOnComments(row, `Waiting for a station — thread #${row.number} starts when one is free.`);
      }
      core.emit(row.id);
      return "wait";
    }
    core.store.kvDelete(waitKey(row.id));
    if (res.parked) this.#noteParked(res.parked, `its station went to thread #${row.number}`);
    core.emit(row.id);
    // The install (and the copied env files) first: an agent that starts without node_modules runs its own install.
    await this.#ready(api, row, app);
    return { path: res.record.path, branch: row.branch };
  }

  /** Dependencies before the thread starts; the dev servers and the stack go on in the background. */
  async #ready(api: StationsApi, row: TaskRow, app?: string): Promise<void> {
    const core = this.#core;
    let timer: NodeJS.Timeout | null = null;
    await new Promise<void>((resolve) => {
      timer = setTimeout(resolve, DEPS_WAIT_MS);
      void api
        .prepare(row.id, { app, onDeps: resolve })
        .then((error) => {
          if (error) core.ctx.log.warn("tasks: the station did not get ready", { taskId: row.id, error });
        })
        .catch((error) => core.ctx.log.warn("tasks: the station did not get ready", { taskId: row.id, error: errorText(error) }))
        .finally(() => {
          resolve();
          core.stationsChanged(row.id);
        });
    });
    if (timer) clearTimeout(timer);
  }

  /** Get the thread's station ready again (a new message is on its way to it). Never awaited by callers. */
  prepare(row: TaskRow): void {
    const api = this.#any();
    if (!api || api.record(row.id)?.state !== "attached") return;
    void api
      .prepare(row.id)
      .catch(() => null)
      .finally(() => this.#core.stationsChanged(row.id));
  }

  /** The thread's turn is over: its station stays, its dev servers may idle out. */
  rest(taskId: Id): void {
    this.#any()?.rest(taskId);
  }

  /** Threads of the project that may give up their station, the one that waited longest first. */
  #parkable(projectId: Id, except: Id): Id[] {
    const core = this.#core;
    const api = this.#any();
    if (!api || core.services.settings.get().stations?.autoPark === false) return [];
    return api
      .records(projectId)
      .filter((r) => r.state === "attached" && r.taskId !== except)
      .map((r) => core.store.task(r.taskId))
      .filter((row): row is TaskRow => !!row && this.#mayPark(row))
      .sort((a, b) => a.updatedAt.localeCompare(b.updatedAt))
      .map((row) => row.id);
  }

  #mayPark(row: TaskRow): boolean {
    if (!PARKABLE_STATES.includes(row.state) || this.#core.held(row.id)) return false;
    const thread = this.#core.thread(row.threadId);
    return !thread?.activeRunId && thread?.state !== "working" && thread?.state !== "needs";
  }

  // ---------------------------------------------------------------- park and resume

  /** The owner parks a thread: its station is free for another one, its work is kept. */
  async park(taskId: Id): Promise<void> {
    const core = this.#core;
    const row = core.row(taskId);
    const api = this.#any();
    const rec = api?.record(taskId);
    if (!api || !rec) throw new HttpError(409, `Thread #${row.number} is not in a station.`, "no_station");
    if (rec.state === "parked") return;
    const thread = core.thread(row.threadId);
    if (thread?.activeRunId || thread?.state === "working" || ["sending", "preparing", "working", "capturing", "applying"].includes(row.state)) {
      throw new HttpError(409, `Thread #${row.number} is ${row.state === "capturing" ? "being captured" : "working"}: stop it first, or wait for its turn to end.`, "thread_busy");
    }
    try {
      await api.park(taskId);
    } catch (error) {
      throw new HttpError(409, `${stationName(rec.slot + 1)} is busy: ${errorText(error)}.`, "station_busy");
    }
    core.emit(taskId);
  }

  /**
   * The thread's code in its station, before a message reaches it or the owner asks. True when it is there (or the
   * thread has no station at all). False: its station is taken by a thread at work, and it comes back when that
   * one's turn ends (drain).
   */
  async ensureAttached(row: TaskRow): Promise<boolean> {
    const core = this.#core;
    const api = this.#any();
    const rec = api?.record(row.id);
    if (!api || !rec || rec.state === "attached") return true;
    const res = await api.resume({ taskId: row.id, parkable: this.#parkable(row.projectId, row.id) });
    if (!res.ok) {
      if (!core.store.kvGet<Wait | null>(waitKey(row.id), null)) core.store.kvSet(waitKey(row.id), { for: "resume", since: now() } satisfies Wait);
      core.emit(row.id);
      return false;
    }
    core.store.kvDelete(waitKey(row.id));
    if (res.parked) this.#noteParked(res.parked, `its station went back to thread #${row.number}`);
    if (res.note) core.update(row.id, { error: `Back in ${stationName(rec.slot + 1)}: ${res.note}.` });
    else core.emit(row.id);
    return true;
  }

  #noteParked(taskId: Id, why: string): void {
    const core = this.#core;
    core.ctx.log.info("tasks: thread parked", { taskId, why });
    core.emit(taskId);
  }

  // ---------------------------------------------------------------- end

  /** The thread ended (applied, discarded, or failed before it had a T3 thread): its station is free. `saved`: its working tree is kept already. */
  async release(row: TaskRow, opts: { saved?: boolean } = {}): Promise<void> {
    const core = this.#core;
    core.store.kvDelete(waitKey(row.id));
    const api = this.#any();
    if (!api?.record(row.id)) return;
    await api.release(row.id, opts).catch((error) => core.ctx.log.warn("tasks: could not clear the thread's station", { taskId: row.id, error: errorText(error) }));
  }

  /** The thread failed. With a T3 thread it is parked, so a heal can bring it back; without one its station is free. */
  async failed(row: TaskRow): Promise<void> {
    const core = this.#core;
    const api = this.#any();
    const rec = api?.record(row.id);
    if (!api || !rec) return void core.store.kvDelete(waitKey(row.id));
    if (!row.threadId) return this.release(row);
    if (rec.state === "attached") await api.park(row.id).catch((error) => core.ctx.log.warn("tasks: could not park the failed thread", { taskId: row.id, error: errorText(error) }));
  }

  /** Daemon start: stations of threads that ended while it was down are freed; waiting threads are tried again. */
  async reconcile(): Promise<void> {
    const core = this.#core;
    const api = this.#any();
    if (!api) return;
    for (const rec of api.records()) {
      const row = core.store.task(rec.taskId);
      if (!row || row.state === "applied" || row.state === "discarded") await api.release(rec.taskId).catch(() => false);
      else if (row.state === "failed") await this.failed(row);
    }
    await this.drain();
  }

  // ---------------------------------------------------------------- a station came free

  /**
   * A station may be free for a waiting thread now (one was released or parked, a capture let go of a folder, or a
   * thread's turn ended, so it may be parked). The ones that want back to their station go first, then the ones that
   * wait to start, each oldest first.
   */
  async drain(): Promise<void> {
    if (this.#draining) {
      this.#again = true;
      return;
    }
    this.#draining = true;
    try {
      do {
        this.#again = false;
        const core = this.#core;
        const waits = core.store
          .kvList<Wait>("station-wait:")
          .map((e) => ({ taskId: e.key.slice("station-wait:".length), wait: e.value }))
          .filter((w) => w.wait)
          .sort((a, b) => (a.wait.for === b.wait.for ? a.wait.since.localeCompare(b.wait.since) : a.wait.for === "resume" ? -1 : 1));
        for (const { taskId, wait } of waits) {
          const row = core.store.task(taskId);
          if (!row || isOver(row.state)) {
            core.store.kvDelete(waitKey(taskId));
            continue;
          }
          try {
            if (wait.for === "launch") await this.deliver(taskId);
            else if (await this.ensureAttached(row)) await core.flushMessages(taskId);
          } catch (error) {
            core.ctx.log.warn("tasks: a waiting thread could not take the station", { taskId, error: errorText(error) });
          }
        }
      } while (this.#again);
    } finally {
      this.#draining = false;
    }
  }

  // ---------------------------------------------------------------- the guard

  /**
   * A parked thread's turn started (the owner wrote to it in T3, not on the board): its agent is in a folder that is
   * not its own any more. Stop the turn, bring the thread back, and tell it to go on.
   */
  guard(row: TaskRow, thread: ThreadInfo): void {
    if (thread.state !== "working" || !row.threadId || this.#guarding.has(row.id) || !this.parked(row.id)) return;
    this.#guarding.add(row.id);
    const core = this.#core;
    const threadId = row.threadId;
    void (async () => {
      core.ctx.log.warn("tasks: a parked thread started a turn; stopping it and bringing the thread back", { taskId: row.id });
      await core.services.t3.interrupt(threadId, { holdQueue: true }).catch(() => undefined);
      await core.services.t3.waitIdle(threadId, 60_000).catch(() => undefined);
      const fresh = core.store.task(row.id);
      if (!fresh || fresh.state === "applied" || fresh.state === "discarded") return;
      const text = "vibeboard: this thread was parked, so its folder held another thread's code when your turn started, and the turn was stopped. Your branch and your uncommitted files are back now. Check `git status`, then go on with the last request.";
      // sendToThread brings the thread back first; while its station is taken by a thread at work, the message waits.
      const sent = await core.sendToThread(fresh, text, { key: core.newKey("unparked") });
      if (sent === "queued" && this.parked(fresh.id)) {
        core.notify(fresh, "needs-you", `Thread #${fresh.number} waits for its station`, "It was parked, and the thread in its station is working. It goes on when that turn ends.");
      }
    })()
      .catch((error) => core.ctx.log.warn("tasks: could not bring a parked thread back", { taskId: row.id, error: errorText(error) }))
      .finally(() => this.#guarding.delete(row.id));
  }
}
