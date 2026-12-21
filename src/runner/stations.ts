// Stations: a thread works in a warm checkout (<home>/projects/<id>/warm/<n>, warm.ts) instead of in a fresh
// worktree. The folder keeps node_modules, the build caches and its dev servers from one thread to the next, the
// agent has the installed dependencies, and a capture runs where the code already is (no sync). This file is the
// mechanics, with no opinion on which thread deserves a station (that is src/tasks/stationing.ts):
//
//   claim    a thread moves in: a free station is switched to a new branch at the thread's fork
//   park     a thread that is not running moves out: its branch stays, its uncommitted work is kept as a commit
//            at refs/vibeboard/tasks/<task>/parked, and the folder is free for another thread
//   resume   a parked thread comes back to the same folder (T3 runs the thread there): its branch, then its
//            uncommitted work as it was (unstaged)
//   release  a thread ended: the folder is detached and cleaned, and stays warm
//
// Nothing of anybody's is ever dropped: what a station holds that no record explains (an agent that wrote into a
// folder it no longer had) is committed to refs/vibeboard/stations/<project>/<slot>/stray-<time> before the folder
// is switched. While a thread is in a station the slot is held (WarmCheckouts.hold), so no capture syncs over it.
import { existsSync } from "node:fs";
import { mkdir, rm } from "node:fs/promises";
import { dirname, join } from "node:path";
import type { DatabaseSync } from "node:sqlite";
import type { Logger } from "../core/context.ts";
import { readHead } from "../core/git-head.ts";
import { now, parseJson, toJson } from "../core/util.ts";
import type { ClaimResult, ResumeResult, StationRecord } from "../shared/stations.ts";
import type { Id } from "../shared/types.ts";
import type { ProcessAdapter } from "./procs.ts";
import { pristine, snapshotWorkingTree, warmSlots, type WarmCheckouts } from "./warm.ts";

export const STATION_REF_PREFIX = "refs/vibeboard/stations";
/** Where a parked thread's uncommitted work is kept (with the thread's other refs, so it is swept with them). */
export const parkedRef = (taskId: Id): string => `refs/vibeboard/tasks/${taskId}/parked`;

const KV_PREFIX = "station:";
const STRAYS_KEPT = 5;
const IDLE_WAIT_MS = 60_000;

export const MAX_STATIONS = 6;

type SlotConfig = { worktree?: { warm?: number | false; stations?: number | false } };
type SlotSettings = { stations?: { enabled: boolean; max: number } };

/**
 * How many stations a project may have: vibeboard.config.json `worktree.stations`, else its `worktree.warm` when
 * that is a number (the owner already said how many checkouts vibeboard may keep), else the machine's setting. 0
 * turns them off (the setting, `worktree.stations: false`, or `worktree.warm: false`: no vibeboard checkouts at all).
 */
export function stationMax(config: SlotConfig | null, settings: SlotSettings | null): number {
  if (!config || settings?.stations?.enabled === false) return 0;
  const own = config.worktree?.stations;
  const warm = config.worktree?.warm;
  if (own === false || warm === false) return 0;
  const n = typeof own === "number" ? own : typeof warm === "number" ? warm : (settings?.stations?.max ?? 4);
  return Math.min(MAX_STATIONS, Math.max(1, Math.floor(n)));
}

/**
 * How many warm checkouts a capture of another checkout (a page worktree, a thread's own worktree) may sync into:
 * the warm slots as before stations, and at least as many as there are stations, so two threads in the first two
 * folders do not leave such a capture without one. Stations and these captures share the same folders.
 */
export function slotCount(config: SlotConfig, settings: SlotSettings | null, webTables: number): number {
  const warm = warmSlots(config, webTables);
  // No stations in the settings at all (a daemon part that runs without them): the warm slots alone.
  if (warm === 0 || !settings?.stations) return warm;
  return Math.max(warm, stationMax(config, settings));
}

export type { ClaimResult, ResumeResult, StationRecord } from "../shared/stations.ts";

export interface StationsDeps {
  db: DatabaseSync;
  procs: ProcessAdapter;
  warm: WarmCheckouts;
  log: Logger;
  /** The code in a station is about to change: whatever holds a device on it (a warm-up's session) lets go first. */
  beforeSwitch?: (path: string) => Promise<void>;
  /** A station's state changed (for the views). */
  onChange?: (projectId: Id) => void;
  /** A station came free: a waiting thread can take it. */
  onFreed?: (projectId: Id) => void;
}

/** A station cannot be switched right now (a capture is running on it). */
export class StationBusyError extends Error {}

export class Stations {
  readonly #deps: StationsDeps;
  readonly #chains = new Map<Id, Promise<unknown>>();
  /** What is being done to a station right now, by path. */
  readonly #steps = new Map<string, string>();

  constructor(deps: StationsDeps) {
    this.#deps = deps;
    // The threads in a station when the daemon stopped are still there.
    for (const rec of this.all()) if (rec.state === "attached") deps.warm.hold(rec.path);
  }

  // ---------------------------------------------------------------- records

  record(taskId: Id): StationRecord | null {
    const row = this.#deps.db.prepare("SELECT value FROM kv WHERE key = ?").get(`${KV_PREFIX}${taskId}`) as { value: string } | undefined;
    return parseJson<StationRecord | null>(row?.value, null);
  }

  all(projectId?: Id): StationRecord[] {
    const rows = this.#deps.db.prepare("SELECT value FROM kv WHERE key LIKE ?").all(`${KV_PREFIX}%`) as { value: string }[];
    return rows
      .map((r) => parseJson<StationRecord | null>(r.value, null))
      .filter((r): r is StationRecord => !!r && typeof r.taskId === "string" && typeof r.path === "string" && (!projectId || r.projectId === projectId));
  }

  /** The thread in the station at `path`, if any. */
  holderAt(path: string): StationRecord | null {
    return this.all().find((r) => r.state === "attached" && r.path === path) ?? null;
  }

  /** What is being done to the station at `path` right now. */
  step(path: string): string | null {
    return this.#steps.get(path) ?? null;
  }

  #save(rec: StationRecord): void {
    this.#deps.db
      .prepare("INSERT INTO kv (key, value, updated_at) VALUES (?, ?, ?) ON CONFLICT(key) DO UPDATE SET value = excluded.value, updated_at = excluded.updated_at")
      .run(`${KV_PREFIX}${rec.taskId}`, toJson(rec), now());
  }

  #forget(taskId: Id): void {
    this.#deps.db.prepare("DELETE FROM kv WHERE key = ?").run(`${KV_PREFIX}${taskId}`);
  }

  // ---------------------------------------------------------------- claim

  /**
   * Move a thread into a station, on `branch` at `sha`. The station, in this order: a free one already at that
   * commit, a free one (the one with the fewest parked threads), one not made yet (below `max`), then the station
   * of the first of `parkable` that can be parked. `{ ok: false }` when there is none: the caller waits for onFreed.
   */
  claim(input: { projectId: Id; root: string; taskId: Id; sha: string; branch: string; max: number; parkable?: Id[]; label?: string }): Promise<ClaimResult> {
    return this.#serial(input.projectId, async () => {
      const mine = this.record(input.taskId);
      if (mine?.state === "attached") return { ok: true, record: mine, fresh: false, parked: null };
      if (mine) throw new Error(`thread ${input.taskId} is parked from station ${mine.slot + 1}: resume it`);
      const pick = await this.#pick(input);
      if (!pick) return { ok: false, holders: this.all(input.projectId).filter((r) => r.state === "attached").map((r) => r.taskId) };
      const path = this.#deps.warm.slotPath(input.projectId, pick.slot);
      const done = this.#begin(input.projectId, path, `Switching to ${input.label ?? input.branch}`);
      this.#deps.warm.hold(path);
      try {
        if (!(await this.#deps.warm.idle(path, IDLE_WAIT_MS))) throw new StationBusyError(`station ${pick.slot + 1} is still in use by a capture`);
        const fresh = await this.#enter({ ...input, slot: pick.slot, path });
        const record: StationRecord = { taskId: input.taskId, projectId: input.projectId, slot: pick.slot, path, branch: input.branch, state: "attached", since: now(), parked: null };
        this.#save(record);
        this.#deps.warm.note(path, input.sha, null);
        this.#deps.log.info(`station ${pick.slot + 1}: ${input.label ?? input.taskId} moved in on ${input.branch}${fresh ? " (new folder)" : ""}`);
        return { ok: true, record, fresh, parked: pick.parked };
      } catch (err) {
        this.#deps.warm.unhold(path);
        throw err;
      } finally {
        done();
      }
    });
  }

  async #pick(input: { projectId: Id; sha: string; max: number; parkable?: Id[] }): Promise<{ slot: number; parked: Id | null } | null> {
    const { warm } = this.#deps;
    const records = this.all(input.projectId);
    const taken = new Set(records.filter((r) => r.state === "attached").map((r) => r.slot));
    const parkedOn = (slot: number): number => records.filter((r) => r.state === "parked" && r.slot === slot).length;
    const max = Math.max(1, input.max);
    const slots = warm.slots(input.projectId, max);
    const made = (path: string): boolean => existsSync(join(path, ".git"));
    // A prewarm lets go when asked; a run does not.
    const usable = (path: string): boolean => !warm.busy(path) || warm.prewarming(path);
    const free = slots.filter((s) => !taken.has(s.slot) && made(s.path) && usable(s.path));
    const there = free.find((s) => s.sha === input.sha);
    if (there) return { slot: there.slot, parked: null };
    const quietest = [...free].sort((a, b) => parkedOn(a.slot) - parkedOn(b.slot) || a.slot - b.slot)[0];
    if (quietest) return { slot: quietest.slot, parked: null };
    const unmade = slots.find((s) => !taken.has(s.slot) && !made(s.path) && !warm.busy(s.path));
    if (unmade) return { slot: unmade.slot, parked: null };
    for (const taskId of input.parkable ?? []) {
      const rec = records.find((r) => r.taskId === taskId && r.state === "attached" && r.slot < max);
      if (!rec || (warm.busy(rec.path) && !warm.prewarming(rec.path))) continue;
      try {
        await this.#park(rec);
        return { slot: rec.slot, parked: rec.taskId };
      } catch (err) {
        this.#deps.log.warn(`station ${rec.slot + 1}: could not park ${taskId}`, { error: (err as Error).message });
      }
    }
    return null;
  }

  /** The folder on `branch` at `sha`: made when missing; else what it holds is saved (stray work) and it is switched. */
  async #enter(input: { projectId: Id; root: string; slot: number; path: string; sha: string; branch: string }): Promise<boolean> {
    const { path, sha, branch } = input;
    const head = await this.#usable(path);
    if (!head) {
      await rm(path, { recursive: true, force: true });
      await mkdir(dirname(path), { recursive: true });
      await this.#git(input.root, ["worktree", "prune"]);
      await this.#git(input.root, ["worktree", "add", "--quiet", "--force", "-B", branch, path, sha]);
      return true;
    }
    const clean = await pristine(this.#deps.procs, path);
    if (head !== sha || !clean) await this.#deps.beforeSwitch?.(path);
    if (!clean) await this.#rescue(input.projectId, input.slot, path);
    await this.#git(path, ["checkout", "--quiet", "--force", "-B", branch, sha]);
    await this.#git(path, ["clean", "-fdq"]);
    return false;
  }

  // ---------------------------------------------------------------- park, resume, release

  /** Move a thread that is not running out of its station, keeping its work. Throws StationBusyError while a capture runs there. */
  async park(taskId: Id): Promise<StationRecord> {
    const rec = this.record(taskId);
    if (!rec) throw new Error(`thread ${taskId} is not in a station`);
    return this.#serial(rec.projectId, async () => {
      const current = this.record(taskId);
      if (!current) throw new Error(`thread ${taskId} is not in a station`);
      if (current.state === "parked") return current;
      return this.#park(current);
    });
  }

  async #park(rec: StationRecord): Promise<StationRecord> {
    const { warm, procs } = this.#deps;
    const path = rec.path;
    if (warm.busy(path) && !warm.prewarming(path)) throw new StationBusyError(`station ${rec.slot + 1} is capturing`);
    const done = this.#begin(rec.projectId, path, "Parking");
    try {
      if (!(await warm.idle(path, IDLE_WAIT_MS))) throw new StationBusyError(`station ${rec.slot + 1} is still in use by a capture`);
      let next: StationRecord = { ...rec, state: "parked", since: now(), parked: null };
      if (existsSync(join(path, ".git"))) {
        const head = (await this.#git(path, ["rev-parse", "HEAD"])).trim();
        const branch = await this.#branch(path);
        const clean = await pristine(procs, path);
        // The whole working tree as a commit on HEAD: tracked edits and untracked files alike.
        const sha = clean ? head : await snapshotWorkingTree(procs, path, "vibeboard: a parked thread's uncommitted work");
        await this.#git(path, ["update-ref", parkedRef(rec.taskId), sha]);
        if (!clean) await this.#deps.beforeSwitch?.(path);
        await this.#git(path, ["checkout", "--quiet", "--detach", "--force", head]);
        await this.#git(path, ["clean", "-fdq"]);
        next = { ...next, branch: branch ?? null, parked: { sha, head, at: now() } };
        warm.note(path, head, null);
      }
      this.#save(next);
      warm.unhold(path);
      this.#deps.log.info(`station ${rec.slot + 1}: ${rec.taskId} parked${next.parked && next.parked.sha !== next.parked.head ? " with uncommitted work" : ""}`);
      this.#deps.onFreed?.(rec.projectId);
      return next;
    } finally {
      done();
    }
  }

  /**
   * Bring a parked thread back to its station: its branch, then its uncommitted work as it was (unstaged). The
   * thread in that station now is parked first when it is one of `parkable`; otherwise `{ ok: false }`.
   */
  async resume(input: { taskId: Id; root: string; parkable?: Id[] }): Promise<ResumeResult> {
    const rec = this.record(input.taskId);
    if (!rec) throw new Error(`thread ${input.taskId} has no station`);
    return this.#serial(rec.projectId, async () => {
      const mine = this.record(input.taskId);
      if (!mine) throw new Error(`thread ${input.taskId} has no station`);
      if (mine.state === "attached") return { ok: true, record: mine, parked: null, note: null };
      const { warm } = this.#deps;
      const path = mine.path;
      let parked: Id | null = null;
      const holder = this.all(mine.projectId).find((r) => r.state === "attached" && r.slot === mine.slot && r.taskId !== mine.taskId);
      if (holder) {
        if (!(input.parkable ?? []).includes(holder.taskId)) return { ok: false, holder: holder.taskId };
        try {
          await this.#park(holder);
          parked = holder.taskId;
        } catch (err) {
          if (err instanceof StationBusyError) return { ok: false, holder: holder.taskId };
          throw err;
        }
      }
      if (warm.busy(path) && !warm.prewarming(path)) return { ok: false, holder: null };
      const done = this.#begin(mine.projectId, path, "Bringing the thread back");
      warm.hold(path);
      try {
        if (!(await warm.idle(path, IDLE_WAIT_MS))) throw new StationBusyError(`station ${mine.slot + 1} is still in use by a capture`);
        const note = await this.#reenter(input.root, mine);
        const record: StationRecord = { ...mine, state: "attached", since: now() };
        this.#save(record);
        this.#deps.log.info(`station ${mine.slot + 1}: ${mine.taskId} is back${note ? ` (${note})` : ""}`);
        return { ok: true, record, parked, note };
      } catch (err) {
        warm.unhold(path);
        if (err instanceof StationBusyError) return { ok: false, holder: null };
        throw err;
      } finally {
        done();
      }
    });
  }

  async #reenter(root: string, rec: StationRecord): Promise<string | null> {
    const { procs, warm } = this.#deps;
    const path = rec.path;
    const head = rec.parked?.head ?? null;
    const branch = rec.branch && (await this.#resolve(root, `refs/heads/${rec.branch}`)) ? rec.branch : null;
    const target = branch ?? head;
    if (!target) throw new Error(`nothing to bring back for ${rec.taskId}: its branch is gone and it was parked without a commit`);
    if (!(await this.#usable(path))) {
      await rm(path, { recursive: true, force: true });
      await mkdir(dirname(path), { recursive: true });
      await this.#git(root, ["worktree", "prune"]);
      await this.#git(root, ["worktree", "add", "--quiet", "--force", ...(branch ? [] : ["--detach"]), path, target]);
    } else {
      await this.#deps.beforeSwitch?.(path);
      if (!(await pristine(procs, path))) await this.#rescue(rec.projectId, rec.slot, path);
      await this.#git(path, ["checkout", "--quiet", "--force", ...(branch ? [] : ["--detach"]), target]);
      await this.#git(path, ["clean", "-fdq"]);
    }
    const tip = (await this.#git(path, ["rev-parse", "HEAD"])).trim();
    warm.note(path, tip, null);
    if (!rec.parked || rec.parked.sha === rec.parked.head) return null;
    // The branch moved while the thread was parked: its uncommitted work no longer fits, and stays in its ref.
    if (tip !== rec.parked.head) return `the branch moved while it was parked: its uncommitted work is kept at ${parkedRef(rec.taskId)}`;
    // The working tree becomes the parked tree; the index goes back to HEAD, so the work is uncommitted again.
    await this.#git(path, ["read-tree", "--reset", "-u", rec.parked.sha]);
    await this.#git(path, ["reset", "--quiet"]);
    return null;
  }

  /**
   * A thread ended: its station is free again (detached, cleaned; ignored files and dev servers stay). `saved`: the
   * caller kept the working tree already (a try, the final snapshot); otherwise what is uncommitted is kept as stray.
   * False when the thread had no station.
   */
  release(taskId: Id, opts: { saved?: boolean } = {}): Promise<boolean> {
    const rec = this.record(taskId);
    if (!rec) return Promise.resolve(false);
    return this.#serial(rec.projectId, async () => {
      const current = this.record(taskId);
      if (!current) return false;
      if (current.state === "attached") {
        const { warm, procs } = this.#deps;
        const path = current.path;
        const done = this.#begin(current.projectId, path, "Clearing");
        try {
          await warm.idle(path, 15_000);
          if (existsSync(join(path, ".git"))) {
            const head = (await this.#git(path, ["rev-parse", "HEAD"])).trim();
            if (!(await pristine(procs, path))) {
              await this.#deps.beforeSwitch?.(path);
              if (!opts.saved) await this.#rescue(current.projectId, current.slot, path);
            }
            // Detached, so the thread's branch can be deleted (or kept) like any other.
            await this.#git(path, ["checkout", "--quiet", "--detach", "--force", head]);
            await this.#git(path, ["clean", "-fdq"]);
            warm.note(path, head, null);
          }
        } catch (err) {
          this.#deps.log.warn(`station ${current.slot + 1}: could not clear the folder after ${taskId}`, { error: (err as Error).message });
        } finally {
          warm.unhold(path);
          done();
        }
      }
      this.#forget(taskId);
      this.#deps.log.info(`station ${current.slot + 1}: ${taskId} left`);
      this.#deps.onFreed?.(current.projectId);
      return true;
    });
  }

  // ---------------------------------------------------------------- git

  /** Keep what the folder holds that nobody claimed, as a commit under the station's stray refs (the newest few). */
  async #rescue(projectId: Id, slot: number, path: string): Promise<void> {
    const prefix = `${STATION_REF_PREFIX}/${projectId}/${slot}/`;
    try {
      const sha = await snapshotWorkingTree(this.#deps.procs, path, "vibeboard: work found in a station that no thread held");
      const ref = `${prefix}stray-${Date.now()}`;
      await this.#git(path, ["update-ref", ref, sha]);
      this.#deps.log.warn(`station ${slot + 1}: uncommitted work nobody held was kept at ${ref}`);
      const refs = (await this.#git(path, ["for-each-ref", "--format=%(refname)", "--sort=-refname", prefix])).split("\n").filter(Boolean);
      for (const old of refs.slice(STRAYS_KEPT)) await this.#git(path, ["update-ref", "-d", old]).catch(() => undefined);
    } catch (err) {
      // Not kept, and so not dropped either: the switch is refused.
      throw new Error(`station ${slot + 1} holds uncommitted work that could not be saved (${(err as Error).message}): nothing was changed`);
    }
  }

  /**
   * The folder's HEAD when it is a working checkout; null when it is not made yet, or is left broken (its worktree
   * entry was pruned, the folder half deleted): it is made again from scratch then.
   */
  async #usable(path: string): Promise<string | null> {
    if (!existsSync(join(path, ".git"))) return null;
    const head = await this.#resolve(path, "HEAD");
    if (!head) this.#deps.log.warn(`station: ${path} is not a working checkout any more: it is made again`);
    return head;
  }

  async #branch(path: string): Promise<string | null> {
    const res = await this.#deps.procs.exec("git", ["symbolic-ref", "--short", "-q", "HEAD"], { cwd: path, timeoutMs: 30_000 });
    return res.code === 0 ? res.stdout.trim() || null : null;
  }

  async #resolve(cwd: string, ref: string): Promise<string | null> {
    const res = await this.#deps.procs.exec("git", ["rev-parse", "--verify", "-q", `${ref}^{commit}`], { cwd, timeoutMs: 30_000 });
    return res.code === 0 ? res.stdout.trim() || null : null;
  }

  /** What a station's folder has checked out: its branch (null when detached) and commit; null when it is not made. */
  async head(path: string): Promise<{ branch: string | null; sha: string } | null> {
    if (!existsSync(join(path, ".git"))) return null;
    const read = readHead(path);
    if (read) return read.sha ? { branch: read.branch, sha: read.sha } : null;
    const [sha, branch] = await Promise.all([this.#resolve(path, "HEAD"), this.#branch(path)]);
    return sha ? { branch, sha } : null;
  }

  async #git(cwd: string, args: string[]): Promise<string> {
    const res = await this.#deps.procs.exec("git", args, { cwd, timeoutMs: 5 * 60_000 });
    if (res.code !== 0) throw new Error(`station: git ${args[0]} failed: ${(res.stderr || res.error || "").trim().split("\n").slice(-2).join(" ")}`);
    return res.stdout;
  }

  // ---------------------------------------------------------------- plumbing

  #begin(projectId: Id, path: string, label: string): () => void {
    this.#steps.set(path, label);
    this.#deps.onChange?.(projectId);
    return () => {
      this.#steps.delete(path);
      this.#deps.onChange?.(projectId);
    };
  }

  /** One switch at a time per project: two threads never pick the same station. */
  #serial<T>(projectId: Id, fn: () => Promise<T>): Promise<T> {
    const previous = this.#chains.get(projectId) ?? Promise.resolve();
    const next = previous.then(fn, fn);
    const settled = next.catch(() => undefined);
    this.#chains.set(projectId, settled);
    void settled.then(() => {
      if (this.#chains.get(projectId) === settled) this.#chains.delete(projectId);
    });
    return next;
  }
}
