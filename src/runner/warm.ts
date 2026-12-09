// Warm checkouts: vibeboard-owned worktrees, a few per project (<home>/projects/<id>/warm/<n>), that runs of
// task and page worktrees capture in. Before each run the source checkout's working tree (commits,
// staged, unstaged and untracked files; not ignored ones) is synced in as a detached snapshot commit,
// and what is not in that tree is cleaned. A warm-up syncs a slot to a given commit instead (the base
// branch's latest, or a thread's fork), and the devices it holds on a slot let go before it is synced again. Ignored files stay: node_modules, .next and other build
// caches, copied env files. So the install runs only when the lockfile changes, and the slot's dev
// servers (keyed by its path) stay warm across tasks. The agent's own worktree is never installed into.
// A slot a thread works in (a station, stations.ts) is held: acquire() never picks it, so nothing is synced over
// the thread's code.
import { existsSync } from "node:fs";
import { copyFile, mkdir, rm, stat, utimes } from "node:fs/promises";
import { join } from "node:path";
import { realOrNearest } from "./pagecheckout.ts";
import type { ProcessAdapter } from "./procs.ts";

export const WARM_REF_PREFIX = "refs/vibeboard/warm";

export interface WarmLease {
  /** The warm checkout the run uses instead of its source checkout. */
  path: string;
  /** The snapshot commit of the source tree checked out there. */
  sha: string;
  release(): void;
}

/** How many warm slots a project has: worktree.warm, else one per web table (so two threads do not wait on warm/0); 0 turns them off. */
export function warmSlots(config: { worktree?: { warm?: number | false } }, webTables: number): number {
  const set = config.worktree?.warm;
  return set === false ? 0 : (set ?? Math.max(1, webTables));
}

export class WarmCheckouts {
  readonly #busy = new Set<string>();
  /** Prewarms holding a slot: called to ask one to let go, when a capture needs the slot. */
  readonly #yielders = new Map<string, () => void>();
  /** The commit each slot was last synced to, what it was ("main", "thread fork"; none for a run's snapshot), and when a prewarm last did it. */
  readonly #shas = new Map<string, string>();
  readonly #refs = new Map<string, string>();
  readonly #warmAt = new Map<string, number>();
  /** Slots a thread works in (stations): never synced, never handed to a run of another checkout. */
  readonly #held = new Set<string>();
  readonly home: string;
  readonly procs: ProcessAdapter;
  /** Before a slot is synced again: whatever holds a device on its code (a warm-up's session) lets go first. */
  beforeSync: ((path: string) => Promise<void>) | null = null;
  /** A run or a prewarm let go of a slot (a thread waiting for a station can take it now). */
  onRelease: ((path: string) => void) | null = null;

  constructor(home: string, procs: ProcessAdapter) {
    // The real path: a run names its checkout as git does (symlinks resolved), and a held slot must match it.
    this.home = realOrNearest(home);
    this.procs = procs;
  }

  /** Where slot `n` of a project lives. */
  slotPath(projectId: string, n: number): string {
    return join(this.home, "projects", projectId, "warm", String(n));
  }

  /**
   * A free slot of the project, synced to `source` (or to `sha`: a prewarm). When every slot is busy it waits up
   * to `waitMs` (another run is using the warm install), then returns null (the run uses its source checkout);
   * a run first asks the prewarms holding a slot to let go. A prewarm (`yieldSlot`) never waits for one.
   * `prefer`: the slot last synced to this commit wins when it is free; `preferRef`: then the one last synced to
   * this ref ("main": a warm-up refreshes its own slot). `resolveSha` (a warm-up of the base branch) is asked for
   * the commit once the slot is taken (`onSlot`), so its steps show on the slot. Throws when the sync fails.
   */
  async acquire(input: {
    projectId: string;
    mainRoot: string;
    source: string;
    sha?: string;
    resolveSha?: () => Promise<string>;
    /** What the sync is, for the status: "main", "thread fork". */
    ref?: string;
    prefer?: string;
    preferRef?: string;
    onSlot?: (path: string) => void;
    yieldSlot?: () => void;
    slots: number;
    log: (line: string) => void;
    signal?: AbortSignal;
    waitMs?: number;
  }): Promise<WarmLease | null> {
    const until = Date.now() + (input.waitMs ?? 0);
    const prewarm = !!input.yieldSlot;
    const choose = () => this.#free(input.projectId, input.slots, input.prefer ?? input.sha, prewarm, input.preferRef);
    let n = choose();
    // Threads work in every slot (stations): waiting would be for a thread to end. The run uses its own checkout.
    if (n < 0 && Array.from({ length: Math.max(1, input.slots) }, (_, i) => this.slotPath(input.projectId, i)).every((p) => this.#held.has(p))) return null;
    if (n < 0 && !prewarm) this.#yieldPrewarms(input.projectId, input.slots);
    if (n < 0 && input.waitMs) input.log("waiting for a warm checkout (another run is using it)");
    while (n < 0 && Date.now() < until && !input.signal?.aborted) {
      await new Promise((r) => setTimeout(r, 250));
      n = choose();
    }
    if (n < 0) return null;
    const path = this.slotPath(input.projectId, n);
    this.#busy.add(path);
    if (input.yieldSlot) this.#yielders.set(path, input.yieldSlot);
    const release = () => {
      const was = this.#busy.delete(path);
      this.#yielders.delete(path);
      if (was) this.onRelease?.(path);
    };
    try {
      input.onSlot?.(path);
      const sha = input.sha ?? (input.resolveSha ? await input.resolveSha() : await this.#snapshot(input.source, input.signal));
      // Already at that commit with nothing changed in it: the code on disk stays, and so do the devices held on it.
      const unchanged = this.#shas.get(path) === sha && (await this.#pristine(path, input.signal));
      if (unchanged) input.log(`warm checkout ${n}: already at ${sha.slice(0, 8)}`);
      else {
        await this.beforeSync?.(path);
        await this.#checkout(input.mainRoot, path, sha, input.signal);
        await this.#git(input.mainRoot, ["update-ref", `${WARM_REF_PREFIX}/${input.projectId}/${n}`, sha], input.signal);
        input.log(`warm checkout ${n}: synced ${sha.slice(0, 8)} from ${input.ref ?? (input.sha ? "the fork" : input.source)}`);
      }
      this.#shas.set(path, sha);
      // A given commit the slot already has keeps the slot's ref: a fork at main's tip is still main.
      if (!(unchanged && input.sha && this.#refs.has(path))) {
        if (input.ref) this.#refs.set(path, input.ref);
        else this.#refs.delete(path);
      }
      if (prewarm) this.#warmAt.set(path, Date.now());
      return { path, sha, release };
    } catch (err) {
      this.#shas.delete(path);
      this.#refs.delete(path);
      release();
      throw err;
    }
  }

  /** Each slot of the project: where it is, whether a run or prewarm holds it, and the commit (and ref) it was last synced to (this daemon's run). */
  slots(projectId: string, count: number): { slot: number; path: string; busy: boolean; held: boolean; sha: string | null; ref: string | null }[] {
    return Array.from({ length: Math.max(1, count) }, (_, slot) => {
      const path = this.slotPath(projectId, slot);
      return { slot, path, busy: this.#busy.has(path), held: this.#held.has(path), sha: this.#shas.get(path) ?? null, ref: this.#refs.get(path) ?? null };
    });
  }

  // ---------------------------------------------------------------- stations (a thread works in the slot)

  /** A thread moves into the slot: from now on acquire() leaves it alone. */
  hold(path: string): void {
    this.#held.add(path);
  }

  /** The thread left (ended or parked): the slot is a warm checkout like any other again. */
  unhold(path: string): void {
    if (this.#held.delete(path)) this.onRelease?.(path);
  }

  held(path: string): boolean {
    return this.#held.has(path);
  }

  /** A run or a prewarm is using the slot right now. */
  busy(path: string): boolean {
    return this.#busy.has(path);
  }

  /**
   * A run works in the slot as it is (a station's own capture: no sync). The slot is busy until the returned
   * function is called, so the station is not switched under the run.
   */
  use(path: string): () => void {
    this.#busy.add(path);
    let released = false;
    return () => {
      if (released) return;
      released = true;
      this.#busy.delete(path);
      this.onRelease?.(path);
    };
  }

  /**
   * Wait until nothing uses the slot: a prewarm is asked to let go, a run is waited for. False when it is still
   * in use after `waitMs`.
   */
  async idle(path: string, waitMs: number, signal?: AbortSignal): Promise<boolean> {
    const until = Date.now() + waitMs;
    this.#yielders.get(path)?.();
    while (this.#busy.has(path)) {
      if (Date.now() >= until || signal?.aborted) return false;
      await new Promise((r) => setTimeout(r, 50));
      this.#yielders.get(path)?.();
    }
    return true;
  }

  /** What the slot holds now, set by whoever checked it out by hand (a station switching threads). */
  note(path: string, sha: string | null, ref: string | null): void {
    if (sha) this.#shas.set(path, sha);
    else this.#shas.delete(path);
    if (ref) this.#refs.set(path, ref);
    else this.#refs.delete(path);
  }

  /** A prewarm holds this slot (as opposed to a run). */
  prewarming(path: string): boolean {
    return this.#yielders.has(path);
  }

  #yieldPrewarms(projectId: string, slots: number): void {
    for (let i = 0; i < Math.max(1, slots); i++) this.#yielders.get(this.slotPath(projectId, i))?.();
  }

  #free(projectId: string, slots: number, prefer?: string, byAge = false, preferRef?: string): number {
    const free = Array.from({ length: Math.max(1, slots) }, (_, i) => i).filter((i) => !this.#busy.has(this.slotPath(projectId, i)) && !this.#held.has(this.slotPath(projectId, i)));
    if (!free.length) return -1;
    if (prefer) {
      const hit = free.find((i) => this.#shas.get(this.slotPath(projectId, i)) === prefer);
      if (hit !== undefined) return hit;
    }
    if (preferRef) {
      const hit = free.find((i) => this.#refs.get(this.slotPath(projectId, i)) === preferRef);
      if (hit !== undefined) return hit;
    }
    // A prewarm takes the slot warmed longest ago, so two threads do not warm the same one.
    if (byAge) return free.sort((a, b) => (this.#warmAt.get(this.slotPath(projectId, a)) ?? 0) - (this.#warmAt.get(this.slotPath(projectId, b)) ?? 0) || a - b)[0];
    return free[0];
  }

  /** A commit of the source's working tree (snapshotWorkingTree). */
  #snapshot(source: string, signal?: AbortSignal): Promise<string> {
    return snapshotWorkingTree(this.procs, source, "vibeboard warm sync", signal).catch((err: Error) => {
      throw new Error(`warm checkout: ${err.message}`);
    });
  }

  /** The slot is there and has nothing changed or untracked (ignored files do not count). */
  #pristine(path: string, signal?: AbortSignal): Promise<boolean> {
    return pristine(this.procs, path, signal);
  }

  /** Add the slot (detached) when missing or broken; else move it to `sha` and drop what is not in it (ignored files stay). */
  async #checkout(mainRoot: string, path: string, sha: string, signal?: AbortSignal): Promise<void> {
    if (!existsSync(join(path, ".git"))) {
      await rm(path, { recursive: true, force: true });
      await mkdir(join(path, ".."), { recursive: true });
      await this.#git(mainRoot, ["worktree", "prune"], signal);
      await this.#git(mainRoot, ["worktree", "add", "--quiet", "--detach", "--force", path, sha], signal);
      return;
    }
    await this.#git(path, ["checkout", "--quiet", "--detach", "--force", sha], signal);
    await this.#git(path, ["clean", "-fdq"], signal);
  }

  async #git(cwd: string, args: string[], signal?: AbortSignal, env?: Record<string, string>): Promise<string> {
    const res = await this.procs.exec("git", args, { cwd, signal, timeoutMs: 5 * 60_000, env: env ? { ...process.env, ...env } : undefined });
    if (res.code !== 0) throw new Error(`warm checkout: git ${args[0]} failed: ${(res.stderr || res.error || "").trim().split("\n").slice(-2).join(" ")}`);
    return res.stdout;
  }
}

const SNAPSHOT_AUTHOR = { GIT_AUTHOR_NAME: "vibeboard", GIT_AUTHOR_EMAIL: "vibeboard@localhost", GIT_COMMITTER_NAME: "vibeboard", GIT_COMMITTER_EMAIL: "vibeboard@localhost" };

async function gitOut(procs: ProcessAdapter, cwd: string, args: string[], signal?: AbortSignal, env?: Record<string, string>): Promise<string> {
  const res = await procs.exec("git", args, { cwd, signal, timeoutMs: 5 * 60_000, env: env ? { ...process.env, ...env } : undefined });
  if (res.code !== 0) throw new Error(`git ${args[0]} failed: ${(res.stderr || res.error || "").trim().split("\n").slice(-2).join(" ")}`);
  return res.stdout;
}

/**
 * A commit of a checkout's working tree (commits, staged, unstaged and untracked files; not ignored ones) on its
 * HEAD: the real index is copied (stat cache), then `add -A` goes into the copy. The checkout's index, working tree
 * and branches are not touched. Nothing points at the commit: the caller keeps it with a ref.
 */
export async function snapshotWorkingTree(procs: ProcessAdapter, source: string, message: string, signal?: AbortSignal): Promise<string> {
  const indexPath = (await gitOut(procs, source, ["rev-parse", "--path-format=absolute", "--git-path", "index"], signal)).trim();
  const tmpIndex = `${indexPath}.vibeboard-warm-${process.pid}-${Date.now()}`;
  try {
    if (existsSync(indexPath)) {
      const real = await stat(indexPath);
      await copyFile(indexPath, tmpIndex);
      // Keep the real index's mtime: git trusts an entry's stat data only when the entry is older than the index
      // file, so a fresh mtime would hide a same-size edit made in the second the real index was written (and a
      // parked thread's snapshot would miss it).
      await utimes(tmpIndex, real.atime, real.mtime);
    }
    const env = { GIT_INDEX_FILE: tmpIndex };
    if (!existsSync(indexPath)) await gitOut(procs, source, ["read-tree", "HEAD"], signal, env);
    await gitOut(procs, source, ["add", "-A"], signal, env);
    const tree = (await gitOut(procs, source, ["write-tree"], signal, env)).trim();
    const head = (await gitOut(procs, source, ["rev-parse", "HEAD"], signal)).trim();
    return (await gitOut(procs, source, ["commit-tree", tree, "-p", head, "-m", message], signal, SNAPSHOT_AUTHOR)).trim();
  } finally {
    await rm(tmpIndex, { force: true });
  }
}

/** The checkout is there and has nothing changed or untracked (ignored files do not count). */
export async function pristine(procs: ProcessAdapter, path: string, signal?: AbortSignal): Promise<boolean> {
  if (!existsSync(join(path, ".git"))) return false;
  const res = await procs.exec("git", ["status", "--porcelain", "--untracked-files=normal"], { cwd: path, signal, timeoutMs: 60_000 });
  return res.code === 0 && res.stdout.trim() === "";
}
