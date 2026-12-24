// Watch each project's main checkout: file edits (fs.watch, debounced) and HEAD / branch
// moves (polled cheaply, since .git layouts vary: worktrees, packed refs, reftable).
// A change recomputes the git state and tells the board; a new commit that changes an
// app's inputs queues that app's flows (setting), and committed shots lose "uncommitted".
// A commit inside a submodule under the inputs writes only below .git (ignored): the HEADs
// of those submodules are polled too, every 10 s, and a move is a change like any other.
import { existsSync, mkdirSync, watch } from "node:fs";
import type { FSWatcher } from "node:fs";
import { join } from "node:path";
import type { GitState, Id, Project } from "../shared/types.ts";
import type { Ctx } from "../core/context.ts";
import { CONFIG_FILE } from "../shared/config.ts";
import type { BoardServiceImpl, StateCache } from "./board.ts";
import type { GitServiceImpl } from "./git.ts";
import { flowStoreDir, STORE_APPS_FILE } from "../runner/flowstore.ts";
import { pathMatcher } from "./globs.ts";
import type { ProjectsServiceImpl } from "./projects.ts";

const DEBOUNCE_MS = 1500;
const HEAD_POLL_MS = 2000;
/** Submodules under the apps' inputs: their HEADs, less often. */
const SUBMODULE_POLL_MS = 10_000;
/** Without a file watcher the state is recomputed on this interval instead. */
const FALLBACK_POLL_MS = 10_000;
const IGNORED_SEGMENTS = new Set([
  ".git",
  "node_modules",
  ".expo",
  ".next",
  ".turbo",
  ".cache",
  ".vite",
  ".svelte-kit",
  ".pnpm-store",
  "DerivedData",
  "dist",
  "build",
  "out",
  "coverage",
  "target",
  ".venv",
  "venv",
  "__pycache__",
  "playwright-report",
  "test-results",
  "tmp",
]);
const SYSTEM = { kind: "system" as const, name: "vibeboard" };

export interface WatcherDeps {
  ctx: Ctx;
  projects: ProjectsServiceImpl;
  git: GitServiceImpl;
  board: BoardServiceImpl;
  states: StateCache;
  onState(project: Project, state: GitState): void;
}

/** Exported for tests. */
export class ProjectWatcher {
  private deps: WatcherDeps;
  private projectId: Id;
  private root: string;
  private fsWatcher: FSWatcher | null = null;
  /** The project flow store (~/.vibeboard/projects/<id>/flows): its apps.json and the flows kept there. */
  private storeWatcher: FSWatcher | null = null;
  private timers: { recompute?: NodeJS.Timeout; flows?: NodeJS.Timeout; config?: NodeJS.Timeout; poll?: NodeJS.Timeout; subPoll?: NodeJS.Timeout; fallback?: NodeJS.Timeout } = {};
  private last: GitState | null = null;
  private lastHead: { head: string | null; branch: string | null } | null = null;
  /** HEAD of each submodule under the inputs, as last polled. */
  private subHeads = new Map<string, string | null>();
  private running = false;
  private again = false;
  private stopped = false;

  constructor(deps: WatcherDeps, project: Project) {
    this.deps = deps;
    this.projectId = project.id;
    this.root = project.root;
  }

  start(): void {
    try {
      this.fsWatcher = watch(this.root, { recursive: true, persistent: false }, (_event, filename) => this.onFile(filename ? String(filename) : null));
      this.fsWatcher.on("error", (err) => this.fallBack(err));
      this.deps.states.setWatched(this.projectId, true);
    } catch (err) {
      this.fallBack(err);
    }
    this.watchStore();
    this.timers.poll = setInterval(() => void this.pollHead(), HEAD_POLL_MS);
    this.timers.poll.unref();
    this.timers.subPoll = setInterval(() => void this.pollSubmodules(), SUBMODULE_POLL_MS);
    this.timers.subPoll.unref();
    this.schedule(0);
  }

  stop(): void {
    this.stopped = true;
    this.fsWatcher?.close();
    this.fsWatcher = null;
    this.storeWatcher?.close();
    this.storeWatcher = null;
    for (const t of Object.values(this.timers)) if (t) clearTimeout(t);
    this.deps.states.forget(this.projectId);
  }

  private fallBack(err: unknown): void {
    this.deps.ctx.log.warn(`file watching unavailable for ${this.root}; polling instead`, { error: (err as Error)?.message });
    this.fsWatcher?.close();
    this.fsWatcher = null;
    this.deps.states.setWatched(this.projectId, false);
    if (!this.timers.fallback) {
      this.timers.fallback = setInterval(() => this.schedule(0), FALLBACK_POLL_MS);
      this.timers.fallback.unref();
    }
  }

  private onFile(filename: string | null): void {
    if (this.stopped) return;
    const path = filename?.split("\\").join("/") ?? null;
    if (path && path.split("/").some((seg) => IGNORED_SEGMENTS.has(seg))) return;
    if (path === CONFIG_FILE) {
      clearTimeout(this.timers.config);
      this.timers.config = setTimeout(() => this.deps.projects.reloadConfig(this.projectId), 300);
    }
    if (path && this.isFlowFile(path)) {
      clearTimeout(this.timers.flows);
      this.timers.flows = setTimeout(() => this.refreshFlows(), DEBOUNCE_MS);
    }
    this.deps.states.invalidate(this.projectId);
    this.schedule(DEBOUNCE_MS);
  }

  private watchStore(): void {
    const dir = flowStoreDir(this.deps.ctx.home, this.projectId);
    try {
      mkdirSync(dir, { recursive: true });
      this.storeWatcher = watch(dir, { recursive: true, persistent: false }, (_event, filename) => this.onStoreFile(filename ? String(filename) : null));
      this.storeWatcher.on("error", (err) => {
        this.deps.ctx.log.warn(`cannot watch the flow store ${dir}`, { error: err.message });
        this.storeWatcher?.close();
        this.storeWatcher = null;
      });
    } catch (err) {
      this.deps.ctx.log.warn(`cannot watch the flow store ${dir}`, { error: (err as Error).message });
    }
  }

  private onStoreFile(filename: string | null): void {
    if (this.stopped) return;
    if (filename === STORE_APPS_FILE) {
      clearTimeout(this.timers.config);
      this.timers.config = setTimeout(() => this.deps.projects.reloadConfig(this.projectId), 300);
    }
    clearTimeout(this.timers.flows);
    this.timers.flows = setTimeout(() => this.refreshFlows(), DEBOUNCE_MS);
  }

  private isFlowFile(path: string): boolean {
    const config = this.deps.projects.lastGoodConfig(this.projectId);
    return Object.values(config?.apps ?? {}).some((app) => {
      const dir = app.flowsDir.replace(/^\.\//, "").replace(/\/+$/, "");
      return path === dir || path.startsWith(`${dir}/`);
    });
  }

  private refreshFlows(): void {
    const runner = this.deps.ctx.services.runner;
    if (!runner || this.stopped) return;
    runner.refreshFlows(this.projectId).catch((err: Error) => this.deps.ctx.log.warn("flow refresh failed", { project: this.projectId, error: err.message }));
  }

  private async pollHead(): Promise<void> {
    if (this.stopped || this.running) return;
    const now = await this.deps.git.headAndBranch(this.root).catch(() => null);
    if (!now) return;
    const moved = this.lastHead && (this.lastHead.head !== now.head || this.lastHead.branch !== now.branch);
    this.lastHead = now;
    if (moved) {
      this.deps.states.invalidate(this.projectId);
      this.schedule(200);
    }
  }

  /** The HEADs of the checked-out submodules under the apps' inputs (as of the newest state); a move recomputes. */
  private async pollSubmodules(): Promise<void> {
    if (this.stopped || this.running) return;
    const { heads, moved } = await pollSubmoduleHeads(this.deps.git, this.root, this.subHeads);
    this.subHeads = heads;
    if (moved && !this.stopped) {
      this.deps.states.invalidate(this.projectId);
      this.schedule(200);
    }
  }

  private schedule(delay: number): void {
    if (this.stopped) return;
    clearTimeout(this.timers.recompute);
    this.timers.recompute = setTimeout(() => void this.recompute(), delay);
  }

  /** One recompute at a time; changes during one schedule another. */
  private async recompute(): Promise<void> {
    if (this.running) {
      this.again = true;
      return;
    }
    this.running = true;
    try {
      const project = this.deps.projects.get(this.projectId);
      if (project.archivedAt) return;
      const prev = this.last;
      const state = await this.deps.states.refresh(this.projectId);
      if (this.stopped) return;
      this.last = state;
      this.lastHead = { head: state.head, branch: state.branch };
      if (!prev || changed(prev, state)) this.deps.onState(project, state);
      if (prev) await this.react(project, prev, state);
    } catch (err) {
      this.deps.ctx.log.warn(`git watcher for ${this.root} failed`, { error: (err as Error).message });
    } finally {
      this.running = false;
      if (this.again) {
        this.again = false;
        this.schedule(DEBOUNCE_MS);
      }
    }
  }

  private async react(project: Project, prev: GitState, state: GitState): Promise<void> {
    if (state.quality === "unknown" || prev.quality === "unknown") return;
    if (prev.head !== state.head || prev.branch !== state.branch) {
      const isNewCommit = Boolean(prev.head && state.head && prev.branch === state.branch && (await this.deps.git.isAncestor(this.root, prev.head, state.head)));
      if (isNewCommit) await this.onCommit(project, prev, state);
      else this.deps.ctx.bus.emit({ type: "board.changed", projectId: project.id, reason: "branch" });
      return;
    }
    const apps = Object.keys(state.inputs).filter((app) => prev.inputs[app] !== state.inputs[app]);
    const watchFlows = prev.tree !== state.tree ? await this.watchHits(project, prev.tree, state.tree) : [];
    if (apps.length === 0 && watchFlows.length === 0) return;
    this.deps.ctx.bus.emit({ type: "board.changed", projectId: project.id, reason: "stale" });
    if (this.settings().autoCaptureUncommitted) await this.capture(project, apps, watchFlows, "uncommitted");
  }

  private async onCommit(project: Project, prev: GitState, state: GitState): Promise<void> {
    // A commit (a branch merged in) can bring a new vibeboard.config.json and moved flows with it: read them now,
    // not when the file watcher's debounce gets to them, or the recapture asks for flows that are gone.
    this.deps.projects.reloadConfig(project.id);
    const config = this.deps.projects.lastGoodConfig(project.id);
    const head = state.head as string;
    const affectedApps: string[] = [];
    let committed = 0;
    for (const [appId, app] of Object.entries(config?.apps ?? {})) {
      try {
        const [before, after] = await Promise.all([
          this.deps.git.inputsKeyAt(this.root, prev.head as string, app, this.root),
          this.deps.git.inputsKeyAt(this.root, head, app, this.root),
        ]);
        committed += this.deps.board.markCommitted(project.id, state.branch, appId, after, head);
        if (before !== after) affectedApps.push(appId);
      } catch (err) {
        this.deps.ctx.log.warn(`inputs of ${appId} at ${head.slice(0, 8)} unknown`, { error: (err as Error).message });
      }
    }
    const watchFlows = await this.watchHits(project, prev.head as string, head);
    this.deps.ctx.bus.emit({ type: "board.changed", projectId: project.id, reason: committed > 0 ? "committed" : "commit" });
    if (this.settings().autoRecaptureOnCommit) await this.capture(project, affectedApps, watchFlows, "commit");
  }

  /** Flows (of any app) whose own watch globs cover a file changed between two trees or commits. */
  private async watchHits(project: Project, a: string, b: string): Promise<{ app: string; id: string }[]> {
    const flows = this.deps.board.flows(project.id).filter((f) => f.watch.length > 0 && !f.quarantined);
    if (flows.length === 0 || !a || !b) return [];
    const files = await this.deps.git.changedBetween(this.root, a, b).catch(() => [] as string[]);
    // A submodule's gitlink is matched as a folder: `libs/ui` is a hit for `libs/ui/**`.
    const matches = pathMatcher(this.deps.git.knownSubmodules(this.root));
    return flows.filter((f) => files.some((file) => matches(file, f.watch))).map((f) => ({ app: f.app, id: f.id }));
  }

  private async capture(project: Project, apps: string[], watchFlows: { app: string; id: string }[], trigger: "commit" | "uncommitted"): Promise<void> {
    const runner = this.deps.ctx.services.runner;
    if (!runner) return;
    // The flows of this tree: the board's list may not have caught up with the change that queues the capture.
    const current = await runner.refreshFlows(project.id).catch(() => this.deps.board.flows(project.id));
    const flows = current.filter((f) => !f.quarantined && !f.proposedBy);
    const byApp = new Map<string, Set<string>>();
    for (const app of apps) byApp.set(app, new Set(flows.filter((f) => f.app === app).map((f) => f.id)));
    for (const f of watchFlows) byApp.set(f.app, (byApp.get(f.app) ?? new Set()).add(f.id));
    for (const [app, ids] of byApp) {
      if (ids.size === 0) continue;
      try {
        await runner.capture({ projectId: project.id, app, flowIds: [...ids], trigger, priority: "auto", requestedBy: SYSTEM });
      } catch (err) {
        // Only flows waiting for a sign-in: their lanes say so already.
        if ((err as { code?: string }).code === "needs_sign_in") continue;
        this.deps.ctx.log.warn(`could not queue a ${trigger} recapture of ${app}`, { project: project.slug, error: (err as Error).message });
      }
    }
  }

  private settings(): { autoRecaptureOnCommit: boolean; autoCaptureUncommitted: boolean } {
    try {
      const git = this.deps.ctx.services.settings?.get().git;
      return { autoRecaptureOnCommit: git?.autoRecaptureOnCommit ?? true, autoCaptureUncommitted: git?.autoCaptureUncommitted ?? false };
    } catch {
      return { autoRecaptureOnCommit: true, autoCaptureUncommitted: false };
    }
  }
}

/**
 * The HEADs of the checked-out submodules of `root` under the apps' inputs (as of its newest state), and whether one
 * moved since `previous` (one not polled before never counts as moved).
 */
export async function pollSubmoduleHeads(git: Pick<GitServiceImpl, "inputSubmodules" | "headAndBranch">, root: string, previous: ReadonlyMap<string, string | null>): Promise<{ heads: Map<string, string | null>; moved: boolean }> {
  const heads = new Map<string, string | null>();
  let moved = false;
  for (const path of git.inputSubmodules(root)) {
    const dir = join(root, path);
    // An uninitialized one is a plain folder: git there would answer for the superproject.
    if (!existsSync(join(dir, ".git"))) continue;
    const head = (await git.headAndBranch(dir).catch(() => null))?.head ?? null;
    if (previous.has(path) && previous.get(path) !== head) moved = true;
    heads.set(path, head);
  }
  return { heads, moved };
}

function changed(a: GitState, b: GitState): boolean {
  return a.head !== b.head || a.branch !== b.branch || a.tree !== b.tree || a.dirty !== b.dirty || a.quality !== b.quality || JSON.stringify(a.inputs) !== JSON.stringify(b.inputs);
}

export class ProjectWatchers {
  private deps: WatcherDeps;
  private watchers = new Map<Id, ProjectWatcher>();

  constructor(deps: WatcherDeps) {
    this.deps = deps;
  }

  start(project: Project): void {
    if (this.watchers.has(project.id) || project.archivedAt) return;
    const w = new ProjectWatcher(this.deps, project);
    this.watchers.set(project.id, w);
    w.start();
  }

  stop(projectId: Id): void {
    this.watchers.get(projectId)?.stop();
    this.watchers.delete(projectId);
  }

  stopAll(): void {
    for (const id of [...this.watchers.keys()]) this.stop(id);
  }
}
