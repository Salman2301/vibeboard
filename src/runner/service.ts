// RunnerService: capture requests become queued runs (one per app); a scheduler hands
// free tables to the queue by priority (task > manual > auto, FIFO within), leases are
// persisted and released by scope, and each started run is executed by execute.ts.
import { existsSync, readFileSync, realpathSync } from "node:fs";
import { writeFile } from "node:fs/promises";
import { isAbsolute, join, relative, resolve, sep } from "node:path";
import { HttpError, type CaptureRequest, type Ctx, type DiscoveredFlow, type RunnerService } from "../core/context.ts";
import { newId, now, parseJson } from "../core/util.ts";
import type { AppConfig, VibeBoardConfig } from "../shared/config.ts";
import {
  ACTIVE_RUN_STATUSES,
  type Author,
  type DevServer,
  type Flow,
  type Id,
  type Lease,
  type LeaseHolder,
  type Page,
  type Platform,
  type Project,
  type Run,
  type RunStatus,
  type ScreenDetail,
  type TableQueueEntry,
  type TablesView,
  type Task,
} from "../shared/types.ts";
import { flowForScreen, screenOwners } from "../board/owners.ts";
import { DevServerManager } from "./devservers.ts";
import { appForPath, discoverAll, parseFlowFile } from "./discovery.ts";
import { accountsFile, blockedFlows, listAccounts, rolesUsedBy, SIGN_IN_STEP, signInBlock, type SignInBlock } from "./accounts.ts";
import { executeRun, markNeedsSignIn, settleHealth, type ActiveRun, type ExecDeps, type StopReason } from "./execute.ts";
import { flowFileAt } from "./flowstore.ts";
import { Emulators } from "./android.ts";
import { Simctl } from "./ios.ts";
import { openTarget, screenTaskIds, setOpenTarget, setStopAt, stopAtOf, type OpenScreenInput } from "./open.ts";
import { mergeDevices, runDevices, setRunDevices } from "./devices.ts";
import { deviceIdsOf } from "../shared/devices.ts";
import { ensurePageWorktree, fetchPage, pageCheckoutPath, pageTip, pageWorktreesDir, runFlowsFrom, setRunFlowsFrom, vibeboardCheckout } from "./pagecheckout.ts";
import { bindProbe, PortAllocator, type PortProbe } from "./ports.ts";
import { realProcesses, stopGroup, type ProcessAdapter } from "./procs.ts";
import { coalescible, mergeFlowIds, outranks, priorityFor, sortQueue, supersededByConfirm, uncoveredFlows } from "./queue.ts";
import { tailFile } from "./runlog.ts";
import { deleteLease, EMPTY_PROGRESS, insertLease, insertRun, leaseOfTable, leases as allLeases, loadRun, queryRuns, saveRun, updateLease, type TableRow } from "./store.ts";
import { TableManager } from "./tables.ts";
import { WorktreeSetup } from "./worktree.ts";
import { WarmCheckouts } from "./warm.ts";
import { Prewarmer, type WarmSessionResult } from "./prewarm.ts";
import { StationService } from "./station-service.ts";
import { Stations } from "./stations.ts";
import { warmLabel, type WarmScreenPick, type WarmStatus } from "../shared/station.ts";
import { openAs, setWarmScreens, soleRole, warmAccounts } from "./warmscreens.ts";

export interface RunnerOptions {
  procs?: ProcessAdapter;
  probe?: PortProbe;
  fetch?: typeof fetch;
  /** Tables view changed (MCP resource updates). */
  onTablesChanged?: () => void;
}

interface Watcher {
  onProgress?: (run: Run) => void;
  done: (run: Run) => void;
}

const EMIT_INTERVAL_MS = 500;
const HEARTBEAT_MS = 30_000;
const SWEEP_MS = 60_000;
const DEFAULT_IDLE_MIN = 10;
const DEFAULT_WEB_SLOTS = 2;
const TAIL_CACHE = 200;

const isActive = (status: RunStatus): boolean => ACTIVE_RUN_STATUSES.includes(status);

/** A flow id as a capture names it: forward slashes, no leading "./". */
const flowIdArg = (raw: string): string => raw.replace(/\\/g, "/").replace(/^\.\//, "");

function realOrSelf(path: string): string {
  try {
    return realpathSync(path);
  } catch {
    return resolve(path);
  }
}

export class RunnerServiceImpl implements RunnerService {
  readonly procs: ProcessAdapter;
  readonly tablesMgr: TableManager;
  readonly devServersMgr: DevServerManager;
  readonly worktree: WorktreeSetup;
  readonly warm: WarmCheckouts;
  readonly prewarmer: Prewarmer;
  /** Threads work in warm checkouts (stations.ts): the mechanics, and the service the rest of the daemon uses. */
  readonly stationFolders: Stations;
  readonly stations: StationService;
  private readonly stationTimers = new Map<Id, NodeJS.Timeout>();
  private readonly ctx: Ctx;
  private readonly opts: RunnerOptions;
  private readonly active = new Map<Id, ActiveRun>();
  private readonly watchers = new Map<Id, Set<Watcher>>();
  private readonly emits = new Map<Id, { last: number; timer: NodeJS.Timeout | null }>();
  private readonly tails = new Map<Id, string[]>();
  private readonly running = new Set<Promise<void>>();
  /** One checkout or move of a page worktree at a time (two captures must not add it twice). */
  private readonly pageJobs = new Map<string, Promise<string>>();
  private timers: NodeJS.Timeout[] = [];
  private tablesTimer: NodeJS.Timeout | null = null;
  private tablesLast = 0;
  private stopping = false;
  private unsubscribe: (() => void) | null = null;

  constructor(ctx: Ctx, opts: RunnerOptions = {}) {
    this.ctx = ctx;
    this.opts = opts;
    this.procs = opts.procs ?? realProcesses;
    const onChange = () => this.tablesChanged();
    this.tablesMgr = new TableManager({ db: ctx.db, home: ctx.home, procs: this.procs, simctl: new Simctl(this.procs), emulators: new Emulators(this.procs, { logDir: join(ctx.home, "logs") }), log: ctx.log, onChange });
    this.devServersMgr = new DevServerManager({ db: ctx.db, home: ctx.home, procs: this.procs, ports: new PortAllocator(ctx.db, opts.probe ?? bindProbe), log: ctx.log, fetch: opts.fetch, onChange });
    this.worktree = new WorktreeSetup(ctx.db, this.procs);
    this.warm = new WarmCheckouts(ctx.home, this.procs);
    this.prewarmer = new Prewarmer({
      ctx,
      warm: this.warm,
      worktree: this.worktree,
      devServers: this.devServersMgr,
      tables: this.tablesMgr,
      sessions: { startWarmSessions: (input) => this.startWarmSessions(input), endStaleWarm: (input) => this.endStaleWarm(input), warmRun: (id) => this.warmRun(id) },
      onChange: () => this.tablesChanged(),
    });
    // A slot synced again first ends the warm-up sessions held on its code.
    this.warm.beforeSync = (path) => this.endWarmOn(path, "its warm checkout is synced for a capture");
    this.stationFolders = new Stations({
      db: ctx.db,
      procs: this.procs,
      warm: this.warm,
      log: ctx.log,
      beforeSwitch: (path) => this.endWarmOn(path, "its station switches to another thread"),
      onChange: (projectId) => this.stationsChanged(projectId),
      onFreed: (projectId) => this.stations.freed(projectId),
    });
    this.stations = new StationService({
      ctx,
      procs: this.procs,
      stations: this.stationFolders,
      warm: this.warm,
      prewarmer: this.prewarmer,
      worktree: this.worktree,
      devServers: this.devServersMgr,
      devicesAt: (projectId, path) => this.devicesAt(projectId, path),
      onChange: (projectId) => this.stationsChanged(projectId),
    });
    // A capture or a warm-up let go of a slot: a thread waiting for a station may take it.
    this.warm.onRelease = (path) => {
      const projectId = /[\\/]projects[\\/]([^\\/]+)[\\/]warm[\\/]/.exec(path)?.[1];
      if (projectId) this.stations.freed(projectId);
    };
  }

  /** Tell the clients a project's stations changed (they refetch), at most twice a second per project. */
  private stationsChanged(projectId: Id): void {
    if (this.stopping || this.stationTimers.has(projectId)) return;
    const timer = setTimeout(() => {
      this.stationTimers.delete(projectId);
      this.ctx.bus.emit({ type: "stations.changed", projectId });
    }, EMIT_INTERVAL_MS);
    timer.unref();
    this.stationTimers.set(projectId, timer);
  }

  /** The devices in use on a checkout right now: a capture's table, a warm-up's held screen. */
  private devicesAt(projectId: Id, path: string): { table: string; platform: Platform; text: string; capturing: boolean }[] {
    const out: { table: string; platform: Platform; text: string; capturing: boolean }[] = [];
    for (const state of this.active.values()) {
      const run = state.run;
      if (run.projectId !== projectId || (state.checkoutAt ?? run.checkout) !== path) continue;
      if (run.trigger === "warm" || run.trigger === "open") {
        const target = openTarget(this.ctx.db, run.id);
        const screen = target?.title ?? target?.screenId ?? "a screen";
        out.push({ table: state.table.name, platform: run.platform, text: run.interactive ? `at ${screen}` : `opening ${screen}`, capturing: false });
      } else {
        const { flowIndex, flowCount, step } = run.progress;
        const text = run.status === "running" && flowCount > 0 ? `capturing ${Math.min(flowIndex + 1, flowCount)} of ${flowCount}` : (step ?? "getting ready");
        out.push({ table: state.table.name, platform: run.platform, text, capturing: true });
      }
    }
    return out;
  }

  // ---------------------------------------------------------------- lifecycle

  /** Timers, live settings, and the first scheduling pass. */
  async start(): Promise<void> {
    this.timers.push(setInterval(() => this.heartbeat(), HEARTBEAT_MS));
    this.timers.push(setInterval(() => void this.sweep(), SWEEP_MS));
    for (const t of this.timers) t.unref();
    this.unsubscribe = this.ctx.bus.subscribe((event) => {
      if (event.type === "settings.changed" && this.tablesMgr.rows().some((r) => r.platform === "web")) this.syncWebSlots();
    });
    void this.tablesMgr.refreshDevices().then((changed) => changed && this.tablesChanged());
    this.settleSignInFailures();
    this.stations.start();
    this.schedule();
  }

  /** At start: every project's flows say whether they wait for a sign-in (and old "sign in" failures go). */
  private settleSignInFailures(): void {
    for (const project of this.ctx.services.projects.list()) {
      try {
        this.signInWaits(project.id);
      } catch (err) {
        this.ctx.log.warn("runner: could not check which flows wait for a sign-in", { project: project.slug, error: (err as Error).message });
      }
    }
  }

  /**
   * Which flows of the project's main checkout sign in as which role, with each flow's lane brought up
   * to date: "needs sign-in" when a role it uses has nothing saved, cleared once they all are. Flows that
   * earlier vibeboard versions marked as failing "sign in" get their health computed again without it.
   * Returns role id -> the flows that sign in as it (for the Sign-in accounts dialog).
   */
  signInWaits(projectId: Id): Map<string, string[]> {
    const { board, projects } = this.ctx.services;
    const project = projects.get(projectId);
    const config = this.config(project);
    const accounts = listAccounts(config, accountsFile(this.ctx.home, project.id));
    const byRole = new Map<string, string[]>(accounts.map((a) => [a.id, []]));
    if (!accounts.length) return byRole;
    const deps = { ctx: this.ctx, runDir: (r: Pick<Run, "id" | "projectId">) => this.runDir(r) };
    for (const flow of board.flows(project.id)) {
      const app = config.apps[flow.app];
      if (!app || flow.removedAt) continue;
      let text: string;
      try {
        text = readFileSync(flowFileAt(project.root, app, flow.id), "utf8");
      } catch {
        continue; // Proposed lanes live in their task's worktree.
      }
      for (const role of rolesUsedBy(text, accounts)) byRole.get(role.id)?.push(flow.id);
      const block = signInBlock(text, accounts);
      const legacy = flow.health.failure?.step === SIGN_IN_STEP;
      const waiting = flow.health.needsSignIn;
      if (block && (!waiting || waiting.roles.join() !== block.roles.join() || legacy)) markNeedsSignIn(deps, project.id, flow.id, block);
      else if (!block && legacy) settleHealth(deps, project.id, flow.id);
      else if (!block && waiting) board.updateFlow(project.id, flow.id, { health: { ...flow.health, needsSignIn: null } });
    }
    return byRole;
  }

  async stop(): Promise<void> {
    this.stopping = true;
    for (const t of this.timers) clearInterval(t);
    this.timers = [];
    this.unsubscribe?.();
    this.stations.stop();
    for (const timer of this.stationTimers.values()) clearTimeout(timer);
    this.stationTimers.clear();
    this.prewarmer.stop();
    for (const state of this.active.values()) this.stopRun(state, state.run.trigger === "warm" ? { status: "cancelled", message: "Warm-up ended: the vibeboard daemon stopped." } : { status: "failed", message: "The vibeboard daemon stopped during the run." });
    await Promise.race([Promise.allSettled([...this.running]), new Promise((r) => setTimeout(r, 15_000).unref())]);
    await this.devServersMgr.stopAll();
    if (this.tablesTimer) clearTimeout(this.tablesTimer);
    this.tablesTimer = null;
    for (const e of this.emits.values()) if (e.timer) clearTimeout(e.timer);
    this.emits.clear();
  }

  /**
   * Crash recovery, before any route is live: runs the previous daemon left mid-way are failed and
   * their processes killed, run-scoped leases cleared, dead dev servers forgotten.
   */
  recover(): void {
    this.devServersMgr.recover();
    const interrupted = queryRuns(this.ctx.db, { statuses: ["leasing", "preparing", "running"], limit: 10_000 });
    for (const { run } of interrupted) {
      for (const pid of this.savedGroups(run)) if (this.procs.alive(pid)) this.procs.killGroup(pid, "SIGKILL");
      const warm = run.trigger === "warm";
      run.status = warm ? "cancelled" : "failed";
      run.error = warm ? "Warm-up ended: the vibeboard daemon restarted." : "The vibeboard daemon restarted during the run.";
      run.finishedAt = now();
      saveRun(this.ctx.db, run);
    }
    const activeIds = new Set(queryRuns(this.ctx.db, { statuses: ACTIVE_RUN_STATUSES, limit: 10_000 }).map((r) => r.run.id));
    for (const lease of allLeases(this.ctx.db)) {
      if (lease.scope === "run" && !(lease.holder.runId && activeIds.has(lease.holder.runId))) deleteLease(this.ctx.db, lease.id);
    }
    if (interrupted.length) this.ctx.log.info(`runner: ${interrupted.length} interrupted run(s) marked failed`);
  }

  private savedGroups(run: Run): number[] {
    try {
      return parseJson<number[]>(readFileSync(join(this.runDir(run), "pids.json"), "utf8"), []);
    } catch {
      return [];
    }
  }

  private heartbeat(): void {
    const at = now();
    for (const state of this.active.values()) updateLease(this.ctx.db, state.lease.id, { heartbeatAt: at });
  }

  /** Idle turn leases, idle dev servers, the warm cap, memory and device states. */
  private async sweep(): Promise<void> {
    if (this.stopping) return;
    const settings = this.settings();
    const idleMs = (settings?.tables.idleMin ?? DEFAULT_IDLE_MIN) * 60_000;
    const busy = this.busyTables();
    let freed = 0;
    for (const lease of allLeases(this.ctx.db)) {
      if (busy.has(lease.tableId) || lease.scope === "manual") continue;
      const idle = Date.now() - Date.parse(lease.heartbeatAt) > idleMs;
      if (lease.scope === "run" || idle) {
        deleteLease(this.ctx.db, lease.id);
        this.ctx.log.info(`table lease of ${lease.holder.label} released (${lease.scope === "run" ? "run ended" : "idle"})`);
        freed++;
      }
    }
    try {
      if (settings?.devServers.maxWarm) this.devServersMgr.maxWarm = settings.devServers.maxWarm;
      await this.devServersMgr.sweep(settings?.devServers.idleMin ?? DEFAULT_IDLE_MIN);
      await this.devServersMgr.enforceWarmCap();
      await this.devServersMgr.refreshMemory();
      if (await this.tablesMgr.refreshDevices()) freed++;
    } catch (err) {
      this.ctx.log.warn("runner sweep failed", err);
    }
    this.tablesChanged();
    if (freed) this.schedule();
  }

  private settings() {
    try {
      return this.ctx.services.settings.get();
    } catch {
      return null;
    }
  }

  private syncWebSlots(): void {
    const count = this.settings()?.tables.maxPerPlatform.web ?? DEFAULT_WEB_SLOTS;
    const leased = new Set(allLeases(this.ctx.db).map((l) => l.tableId));
    this.tablesMgr.ensureWebSlots(Math.max(1, count), leased);
  }

  // ---------------------------------------------------------------- paths

  runDir(run: Pick<Run, "id" | "projectId">): string {
    return join(this.ctx.home, "projects", run.projectId, "runs", run.id);
  }

  logPath(runId: Id): string {
    const found = loadRun(this.ctx.db, runId);
    if (!found) throw new HttpError(404, "Run not found.", "not_found");
    return join(this.runDir(found.run), "run.log");
  }

  // ---------------------------------------------------------------- flows

  async discoverFlows(projectId: Id): Promise<DiscoveredFlow[]> {
    const project = this.ctx.services.projects.get(projectId);
    const config = this.config(project);
    const flows: DiscoveredFlow[] = (await discoverAll(project.root, config)).map(({ errors: _errors, ...flow }) => flow);
    const seen = new Set(flows.map((f) => f.path));
    // Lanes proposed by a task live only in its worktree until applied: keep reading them from there.
    for (const flow of this.boardFlows(project.id)) {
      if (!flow.proposedBy || seen.has(flow.id)) continue;
      const worktree = this.taskWorktree(flow.proposedBy);
      if (!worktree) continue;
      const parsed = this.parseIn(worktree, config, flow.id);
      if (parsed) {
        const { errors: _errors, subflows: _subflows, ...found } = parsed;
        flows.push(found);
        seen.add(parsed.path);
      }
    }
    return flows;
  }

  async refreshFlows(projectId: Id): Promise<Flow[]> {
    const flows = await this.discoverFlows(projectId);
    return this.ctx.services.board.syncFlows(projectId, flows);
  }

  /** Parse one flow file of a checkout; null when it is not a flow of any app or unreadable. */
  parseIn(checkout: string, config: VibeBoardConfig, repoRelPath: string): (DiscoveredFlow & { errors: string[]; subflows: string[] }) | null {
    const appId = appForPath(config, repoRelPath);
    const file = join(checkout, repoRelPath);
    if (!appId || !existsSync(file)) return null;
    try {
      return parseFlowFile({ root: checkout, appId, app: config.apps[appId], config, repoRelPath, text: readFileSync(file, "utf8") });
    } catch {
      return null;
    }
  }

  private taskWorktree(taskId: Id): string | null {
    try {
      const task = this.ctx.services.tasks.get(taskId);
      return task.worktreePath && existsSync(task.worktreePath) ? task.worktreePath : null;
    } catch {
      return null;
    }
  }

  private boardFlows(projectId: Id): Flow[] {
    try {
      return this.ctx.services.board.flows(projectId);
    } catch {
      return [];
    }
  }

  config(project: Project): VibeBoardConfig {
    try {
      return this.ctx.services.projects.config(project.id);
    } catch (err) {
      if (err instanceof HttpError) throw err;
      throw new HttpError(409, `vibeboard.config.json of ${project.name} is invalid: ${(err as Error).message}`, "bad_config");
    }
  }

  // ---------------------------------------------------------------- capture

  async capture(req: CaptureRequest): Promise<Run[]> {
    const project = this.ctx.services.projects.get(req.projectId);
    const config = this.config(project);
    if (req.app && !config.apps?.[req.app]) throw new HttpError(400, `No app "${req.app}" in vibeboard.config.json (apps: ${Object.keys(config.apps ?? {}).join(", ") || "none"}).`, "bad_request");
    // A page capture runs from the page's worktree (the base page is the main checkout: no page).
    const page = req.pageId ? this.capturedPage(project, req.pageId) : null;
    if (page && req.taskId) throw new HttpError(400, "A task captures from its own worktree, not from a page's.", "bad_request");
    const checkout = page ? await this.preparePage(project, page, { fetch: false, busy: "keep" }) : await this.resolveCheckout(project, req.checkout);
    const flowsFrom = page ? (req.flowsFrom ?? "base") : "checkout";
    const flowsRoot = flowsFrom === "base" ? project.root : checkout;
    const runAll = !req.flowIds?.length && !req.screenIds?.length;
    if (req.taskId && checkout !== project.root) {
      // New flow files a task captures become its proposed lanes: all of them, or the ones it names.
      if (runAll) await this.proposeNewFlows(project, config, checkout, req.taskId);
      else if (req.flowIds?.length) await this.proposeNewFlows(project, config, checkout, req.taskId, req.flowIds.map(flowIdArg));
    }
    let flows = this.boardFlows(project.id).filter((f) => !f.removedAt);
    if (!flows.length) flows = await this.refreshFlows(project.id).catch(() => []);
    const byApp = this.selectFlows(project, config, flowsRoot, flows, req);
    const devicesOf = req.devices?.some((d) => d.trim()) ? this.selectDevices(config, byApp, req.devices) : null;
    this.holdBackSignIns(project, config, flowsRoot, flows, byApp);
    const priority = priorityFor(req.trigger, req.taskId, req.priority);
    const created: Run[] = [];
    for (const [appKey, wanted] of byApp) {
      const app = config.apps[appKey];
      await this.ensureTablesFor(app, project.id);
      // One recapture per landed commit: Apply's confirm run and the git watcher's commit run both ask for it. Decided
      // after the last await, so from here to insertRun nothing interleaves: a request arriving a moment later sees
      // this run in the queue (it came 0.3 s apart and both ran when the check sat before the await).
      const flowIds = req.trigger === "commit" ? uncoveredFlows(wanted, this.pendingRuns(project.id, appKey), { projectId: project.id, app: appKey, checkout }) : wanted;
      if (flowIds.length === 0) continue;
      if (req.trigger === "confirm") this.supersedeCommitRuns(project.id, appKey, checkout, flowIds);
      let mergedFlowIds = flowIds;
      let queuedAt = now();
      let devices = devicesOf?.get(appKey) ?? null;
      for (const old of this.coalesce(project.id, appKey, checkout, priority)) {
        mergedFlowIds = mergeFlowIds(old.flowIds, mergedFlowIds);
        queuedAt = old.queuedAt < queuedAt ? old.queuedAt : queuedAt;
        devices = mergeDevices(runDevices(this.ctx.db, old.id), devices);
      }
      const run = this.newRun({ project, appKey, app, checkout, flowIds: mergedFlowIds, priority, req, queuedAt, pageId: page?.id ?? null });
      insertRun(this.ctx.db, run, req.t3RunId ?? null);
      if (page) setRunFlowsFrom(this.ctx.db, run.id, flowsFrom);
      if (devices) setRunDevices(this.ctx.db, run.id, devices);
      if (req.stopAtScreens?.length) setStopAt(this.ctx.db, run.id, req.stopAtScreens);
      created.push(run);
      this.emitRun(run);
    }
    this.tablesChanged();
    this.schedule();
    return created.map((r) => this.run(r.id));
  }

  /**
   * Flows that sign in as a role with nothing saved are not run: their lanes say they need a sign-in.
   * An app left with only such flows gets no run; a request left with nothing is refused (409
   * needs_sign_in), so nobody (an agent at the end of its turn least of all) takes it for a failure to fix.
   */
  private holdBackSignIns(project: Project, config: VibeBoardConfig, checkout: string, flows: Flow[], byApp: Map<string, string[]>): void {
    let accounts: ReturnType<typeof listAccounts>;
    try {
      accounts = listAccounts(config, accountsFile(this.ctx.home, project.id));
    } catch {
      return; // A broken accounts file is reported by the run itself.
    }
    const held = new Map<string, SignInBlock>();
    for (const [appKey, flowIds] of byApp) {
      const app = config.apps[appKey];
      const blocked = blockedFlows(flowIds.map((flowId) => ({ flowId, file: flowFileAt(checkout, app, flowId) })), accounts);
      for (const [flowId, block] of blocked) {
        held.set(flowId, block);
        markNeedsSignIn({ ctx: this.ctx, runDir: (r) => this.runDir(r) }, project.id, flowId, block);
      }
      if (blocked.size === flowIds.length) byApp.delete(appKey);
    }
    if (byApp.size || !held.size) return;
    const names = [...held.keys()].map((id) => flows.find((f) => f.id === id)?.name ?? id);
    const roles = [...new Set([...held.values()].flatMap((b) => b.roles))];
    const titles = roles.map((id) => accounts.find((a) => a.id === id)?.title ?? id);
    throw new HttpError(
      409,
      `Not run: ${names.join(", ")} sign${names.length === 1 ? "s" : ""} in as ${titles.join(", ")} (${roles.join(", ")}), and no email and password are saved for ${roles.length === 1 ? "that role" : "those roles"}. ` +
        "The project owner adds them on the board (Capture → Sign-in accounts); the flow runs once they are saved. This is not a flow or app failure: do not change the flow, guess credentials or sign up an account (only signup-* and onboarding-* flows may, with VB_SIGNUP_EMAIL, when the project allows fresh test accounts).",
      "needs_sign_in",
    );
  }

  /**
   * Flow files that exist only in a task's worktree become its proposed lanes (add_flow for the whole checkout, or
   * for the flows a capture names: `only`). Proposed, a flow made for a screen records its tries of it (ingest), so
   * the task's own proposals are read again too: a flow it rewrote since (another last screenshot) is made for
   * another screen now, and its tries of that one must count.
   */
  private async proposeNewFlows(project: Project, config: VibeBoardConfig, checkout: string, taskId: Id, only?: readonly string[]): Promise<void> {
    const known = new Set(this.boardFlows(project.id).filter((f) => !f.removedAt && f.proposedBy !== taskId).map((f) => f.id));
    const fresh = (await discoverAll(checkout, config)).filter((f) => !f.errors.length && !known.has(f.path) && (!only || only.includes(f.path))).map(({ errors: _errors, ...flow }) => flow);
    if (!fresh.length) return;
    // This checkout's reading of a flow wins over the one discovery made from the task's worktree (the same file,
    // normally), in place so the lanes keep their order.
    const byPath = new Map(fresh.map((f) => [f.path, f]));
    const flows = (await this.discoverFlows(project.id)).map((f) => byPath.get(f.path) ?? f);
    for (const flow of fresh) if (!flows.includes(flow)) flows.push(flow);
    await this.ctx.services.board.syncFlows(project.id, flows, { taskId, flowIds: fresh.map((f) => f.path) });
  }

  /** The checkout must be the project's main checkout or one of its worktrees. */
  private async resolveCheckout(project: Project, checkout: string | undefined): Promise<string> {
    if (!checkout || realOrSelf(checkout) === realOrSelf(project.root)) return project.root;
    if (!existsSync(checkout)) throw new HttpError(400, `Checkout ${checkout} does not exist.`, "bad_request");
    const located = await this.ctx.services.git.locate(checkout).catch(() => null);
    if (!located || realOrSelf(located.mainRoot) !== realOrSelf(project.root)) throw new HttpError(400, `${checkout} is not a checkout of ${project.name}.`, "bad_request");
    return realOrSelf(located.checkout) === realOrSelf(project.root) ? project.root : located.checkout;
  }

  /** app -> flow ids, read from `checkout` (where the flow files are). Quarantined flows run only when named explicitly. */
  private selectFlows(project: Project, config: VibeBoardConfig, checkout: string, flows: Flow[], req: CaptureRequest): Map<string, string[]> {
    const out = new Map<string, string[]>();
    const add = (app: string, id: string) => {
      const list = out.get(app) ?? [];
      if (!list.includes(id)) list.push(id);
      out.set(app, list);
    };
    const inApp = (app: string) => !req.app || req.app === app;
    if (req.flowIds?.length) {
      for (const raw of req.flowIds) {
        const id = flowIdArg(raw);
        const known = flows.find((f) => f.id === id || f.path === id);
        if (known && config.apps[known.app]) {
          if (inApp(known.app)) add(known.app, known.id);
          continue;
        }
        const parsed = this.parseIn(checkout, config, id);
        if (!parsed) throw new HttpError(400, `Unknown flow "${raw}": not a flow file of any app in this checkout.`, "unknown_flow");
        if (inApp(parsed.app)) add(parsed.app, parsed.path);
      }
    }
    if (req.screenIds?.length) {
      const owners = screenOwners(this.ctx.db, project.id);
      for (const screenId of req.screenIds) {
        const takers = flows.filter((f) => f.screenIds.includes(screenId) && config.apps[f.app] && inApp(f.app));
        if (!takers.length) throw new HttpError(400, `No flow takes screen "${screenId}".`, "unknown_screen");
        const runnable = takers.filter((f) => !f.quarantined);
        if (!runnable.length) throw new HttpError(409, `Every flow that takes "${screenId}" is quarantined (${takers.map((f) => f.id).join(", ")}): name the flow to run it anyway.`, "quarantined");
        const flow = flowForScreen(runnable, screenId, owners.get(screenId)) as Flow;
        add(flow.app, flow.id);
      }
    }
    if (!req.flowIds?.length && !req.screenIds?.length) {
      for (const flow of flows) {
        if (!config.apps[flow.app] || !inApp(flow.app) || flow.quarantined) continue;
        // A proposed lane exists only in its task's worktree.
        if (flow.proposedBy && !existsSync(join(checkout, flow.id))) continue;
        add(flow.app, flow.id);
      }
      if (!out.size) {
        const dirs = Object.entries(config.apps ?? {})
          .filter(([key]) => inApp(key))
          .map(([key, app]) => `${key}: ${app.flowsDir}`)
          .join(", ");
        throw new HttpError(409, `No flows to run in ${project.name}${dirs ? ` (${dirs})` : ""}. Add Maestro flows or Playwright specs there, then refresh flows.`, "no_flows");
      }
    }
    if (!out.size) throw new HttpError(400, "Nothing to run for that request.", "bad_request");
    return out;
  }

  /**
   * The devices each app captures when a request names some: the app's ones among them (null: all of the
   * app's). Apps with none of them are left out; a device no app has is refused (400 unknown_device).
   */
  private selectDevices(config: VibeBoardConfig, byApp: Map<string, string[]>, asked: string[]): Map<string, string[] | null> {
    const wanted = [...new Set(asked.map((d) => d.trim()).filter(Boolean))];
    const out = new Map<string, string[] | null>();
    const known = new Set<string>();
    const listed: string[] = [];
    for (const appKey of [...byApp.keys()]) {
      const ids = deviceIdsOf(config.apps[appKey]);
      for (const id of ids) known.add(id);
      if (ids.length) listed.push(`${appKey}: ${ids.join(", ")}`);
      const chosen = ids.filter((id) => wanted.includes(id));
      if (!chosen.length) byApp.delete(appKey);
      else out.set(appKey, chosen.length === ids.length ? null : chosen);
    }
    const unknown = wanted.filter((d) => !known.has(d));
    if (unknown.length) throw new HttpError(400, `No device ${unknown.map((d) => `"${d}"`).join(", ")} to capture on (${listed.join("; ") || "only Playwright apps have devices"}).`, "unknown_device");
    return out;
  }

  private pendingRuns(projectId: Id, app: string) {
    return queryRuns(this.ctx.db, { projectId, app, statuses: ACTIVE_RUN_STATUSES, limit: 100 }).map((r) => r.run);
  }

  /** A confirm recapture takes over the flows of queued commit recaptures of the same commit and checkout. */
  private supersedeCommitRuns(projectId: Id, app: string, checkout: string, flowIds: string[]): void {
    const queued = this.pendingRuns(projectId, app).filter((r) => r.status === "queued");
    const { cancel, trim } = supersededByConfirm(queued, { projectId, app, checkout, flowIds });
    for (const old of cancel) {
      old.status = "cancelled";
      old.error = "Covered by the recapture after applying a try.";
      old.finishedAt = now();
      saveRun(this.ctx.db, old);
      this.emitRun(old);
    }
    for (const old of queued) {
      const rest = trim.get(old.id);
      if (!rest) continue;
      old.flowIds = rest;
      saveRun(this.ctx.db, old);
      this.emitRun(old);
    }
  }

  /** Queued automatic runs replaced by a newer one for the same project, app and checkout. */
  private coalesce(projectId: Id, app: string, checkout: string, priority: Run["priority"]): Run[] {
    const queued = queryRuns(this.ctx.db, { projectId, app, statuses: ["queued"], limit: 100 }).map((r) => r.run);
    const replaced = coalescible(queued, { projectId, app, checkout, priority });
    for (const old of replaced) {
      old.status = "cancelled";
      old.error = "Replaced by a newer automatic run.";
      old.finishedAt = now();
      saveRun(this.ctx.db, old);
      this.emitRun(old);
    }
    return replaced;
  }

  private newRun(input: { project: Project; appKey: string; app: AppConfig; checkout: string; flowIds: string[]; priority: Run["priority"]; req: CaptureRequest; queuedAt: string; pageId: Id | null }): Run {
    const { req } = input;
    return {
      id: newId("run"),
      projectId: input.project.id,
      app: input.appKey,
      platform: input.app.platform,
      priority: input.priority,
      flowIds: input.flowIds,
      tableId: null,
      checkout: input.checkout,
      git: null,
      treeAfter: null,
      tainted: false,
      trigger: req.trigger,
      taskId: req.taskId ?? null,
      pageId: input.pageId,
      interactive: false,
      threadId: req.threadId ?? null,
      requestedBy: req.requestedBy,
      status: "queued",
      progress: { ...EMPTY_PROGRESS, flowCount: input.flowIds.length },
      attempt: 1,
      retryReasons: [],
      error: null,
      failure: null,
      logTail: [],
      shotIds: [],
      newVersions: 0,
      queuedAt: input.queuedAt,
      startedAt: null,
      finishedAt: null,
    };
  }

  /** A first capture needs somewhere to run: web slots, or the app's configured simulators or emulators. */
  private async ensureTablesFor(app: AppConfig, projectId: Id): Promise<void> {
    const usable = this.tablesMgr.rows().filter((r) => r.platform === app.platform && r.health !== "missing" && (!r.project_id || r.project_id === projectId));
    if (usable.length) return;
    if (app.platform === "web") return this.syncWebSlots();
    const spec = app.tables;
    await this.tablesMgr.create({ platform: app.platform, count: spec?.count ?? 1, deviceType: spec?.deviceType, runtime: spec?.runtime, namePrefix: spec?.namePrefix, projectId: null });
    this.ctx.log.info(`runner: created ${spec?.count ?? 1} ${app.platform === "android" ? "Android" : "iOS"} table(s) for the first capture of project ${projectId}`);
  }

  // ---------------------------------------------------------------- scheduling

  private busyTables(): Map<Id, ActiveRun> {
    const out = new Map<Id, ActiveRun>();
    for (const state of this.active.values()) out.set(state.table.id, state);
    return out;
  }

  /** Hand free tables to queued runs, highest priority first; earlier runs get first pick. */
  private schedule(): void {
    if (this.stopping) return;
    const queued = sortQueue(queryRuns(this.ctx.db, { statuses: ["queued"], limit: 1000 }).map((r) => ({ ...r.run, t3RunId: r.t3RunId })));
    if (!queued.length) return;
    const rows = this.tablesMgr.rows();
    const leaseByTable = new Map(allLeases(this.ctx.db).map((l) => [l.tableId, l]));
    const busy = this.busyTables();
    const taken = new Set<Id>();
    const claimed = new Set<Id>();
    for (const q of queued) {
      if (this.active.has(q.id)) continue;
      const pick = this.pickTable(q, rows, leaseByTable, busy, taken);
      if (!pick) {
        // No table free now: a warm-up's session on one it could use ends at once and the run takes the table.
        if (!this.ownLease(q, rows, leaseByTable)) this.yieldWarm(q, claimed);
        continue;
      }
      taken.add(pick.row.id);
      const { t3RunId, ...run } = q;
      this.startRun(run, pick.row, pick.lease, t3RunId);
    }
  }

  /** The lease a task or thread keeps on a table of the run's platform between captures. */
  private ownLease(run: Run, rows: TableRow[], leaseByTable: Map<Id, Lease>): Lease | null {
    return (
      [...leaseByTable.values()].find((l) => {
        const row = rows.find((r) => r.id === l.tableId);
        if (!row || row.platform !== run.platform) return false;
        return (!!run.taskId && l.holder.taskId === run.taskId) || (!!run.threadId && l.holder.threadId === run.threadId);
      }) ?? null
    );
  }

  /** A table the run may use: its platform, there, and not pinned to another project. */
  private usableBy(row: TableRow, run: Pick<Run, "platform" | "projectId">): boolean {
    return row.platform === run.platform && row.health !== "missing" && (!row.project_id || row.project_id === run.projectId);
  }

  /**
   * End a warm-up's session for a queued run that finds no free table (no stop grace: nobody is using it). Each queued
   * run claims one session per pass; one already ending counts, so a pass never ends two for the same run.
   */
  private yieldWarm(run: Run, claimed: Set<Id>): void {
    const sessions = [...this.active.values()].filter((s) => s.run.trigger === "warm" && !claimed.has(s.run.id) && this.usableBy(s.table, run));
    const state = sessions.find((s) => s.stopReason) ?? sessions[0];
    if (!state) return;
    claimed.add(state.run.id);
    if (state.stopReason) return;
    this.endWarm(state, `${run.trigger === "open" ? "a screen to open" : "a capture"} needs ${state.table.name}`);
  }

  private endWarm(state: ActiveRun, why: string): void {
    state.releaseLease = true;
    this.stopRun(state, { status: "cancelled", message: `Warm-up ended: ${why}.` });
    this.update(state, { now: true });
  }

  /** End the warm-up sessions held on a checkout (its slot is about to be synced again); resolves once they ended. */
  private async endWarmOn(path: string, why: string): Promise<void> {
    const target = realOrSelf(path);
    await this.endWarmSessions([...this.active.values()].filter((s) => s.run.trigger === "warm" && realOrSelf(s.run.checkout) === target), why);
  }

  /** End these warm-up sessions; resolves once they ended (their tables are free again), at most 15 s. */
  private async endWarmSessions(ending: ActiveRun[], why: string): Promise<void> {
    for (const state of ending) if (!state.stopReason) this.endWarm(state, why);
    const until = Date.now() + 15_000;
    while (ending.some((s) => this.active.has(s.run.id)) && Date.now() < until) await new Promise((r) => setTimeout(r, 50));
  }

  /**
   * Before a warm-up opens its picks: end the sessions it held earlier on the same checkout for the same apps at
   * picks no longer among them (the owner changed the warm screens), and every session of those apps on `others`
   * (an earlier base warm-up on another slot), so their tables go to the new picks.
   */
  async endStaleWarm(input: { projectId: Id; checkout: string; apps: { appKey: string; keep: { screenId: string; role: string | null }[] }[]; others?: string[] }): Promise<void> {
    const at = realOrSelf(input.checkout);
    const others = new Set((input.others ?? []).map(realOrSelf));
    const keep = new Map(input.apps.map((a) => [a.appKey, new Set(a.keep.map((p) => `${p.screenId}\0${p.role ?? ""}`))]));
    const stale = [...this.active.values()].filter((s) => {
      const kept = keep.get(s.run.app);
      if (s.run.trigger !== "warm" || s.stopReason || s.run.projectId !== input.projectId || !kept) return false;
      const on = realOrSelf(s.run.checkout);
      if (others.has(on)) return true;
      if (on !== at) return false;
      const target = openTarget(this.ctx.db, s.run.id);
      return !kept.has(`${target?.screenId ?? ""}\0${target?.warmRole ?? ""}`);
    });
    if (stale.length) await this.endWarmSessions(stale, "a new warm-up replaced it");
  }

  private pickTable(run: Run, rows: TableRow[], leaseByTable: Map<Id, Lease>, busy: Map<Id, ActiveRun>, taken: Set<Id>): { row: TableRow; lease: Lease | null } | null {
    const ownLease = this.ownLease(run, rows, leaseByTable);
    if (ownLease) {
      // A task keeps its table between captures: wait for it rather than taking a second one.
      if (busy.has(ownLease.tableId) || taken.has(ownLease.tableId)) return null;
      return { row: rows.find((r) => r.id === ownLease.tableId) as TableRow, lease: ownLease };
    }
    const free = rows.filter((r) => this.usableBy(r, run) && !leaseByTable.has(r.id) && !busy.has(r.id) && !taken.has(r.id));
    if (!free.length) return null;
    const score = (r: TableRow) =>
      (r.project_id === run.projectId ? 4 : 0) + (parseJson<Record<string, unknown>>(r.installed, {})[run.projectId] ? 2 : 0) + (r.health === "ok" ? 1 : 0);
    free.sort((a, b) => score(b) - score(a) || a.name.localeCompare(b.name, undefined, { numeric: true }));
    return { row: free[0], lease: null };
  }

  private startRun(run: Run, row: TableRow, existing: Lease | null, t3RunId: string | null): void {
    const label = this.label(run);
    let lease: Lease | null;
    try {
      if (existing) {
        updateLease(this.ctx.db, existing.id, {
          holder: { ...existing.holder, runId: run.id, t3RunId: t3RunId ?? existing.holder.t3RunId, label },
          checkout: run.checkout,
          heartbeatAt: now(),
        });
        lease = leaseOfTable(this.ctx.db, row.id);
      } else {
        const holder: LeaseHolder = { kind: run.taskId ? "task" : "run", projectId: run.projectId, runId: run.id, taskId: run.taskId, threadId: run.threadId, t3RunId, label };
        lease = insertLease(this.ctx.db, { tableId: row.id, holder, checkout: run.checkout, scope: t3RunId && (run.taskId || run.threadId) ? "turn" : "run" });
      }
    } catch (err) {
      this.ctx.log.warn(`runner: could not lease ${row.name}`, err);
      return;
    }
    if (!lease) return;
    run.status = "leasing";
    run.tableId = row.id;
    run.startedAt = now();
    const state: ActiveRun = { run, t3RunId, table: row, lease, abort: new AbortController(), stopReason: null, groups: new Set(), log: null, releaseLease: false, open: null };
    this.active.set(run.id, state);
    saveRun(this.ctx.db, run);
    this.emitRun(run);
    this.tablesChanged();
    const job = this.execute(state);
    this.running.add(job);
    void job.finally(() => this.running.delete(job));
  }

  private execDeps(): ExecDeps {
    return {
      ctx: this.ctx,
      procs: this.procs,
      tables: this.tablesMgr,
      devServers: this.devServersMgr,
      worktree: this.worktree,
      warm: this.warm,
      runDir: (run) => this.runDir(run),
      update: (state, opts) => this.update(state, opts),
      shouldYield: (state) => this.shouldYield(state),
      trackGroup: (state, pid) => this.trackGroup(state, pid),
    };
  }

  private async execute(state: ActiveRun): Promise<void> {
    let skipped: string[] = [];
    try {
      skipped = (await executeRun(this.execDeps(), state)).skipped;
    } catch (err) {
      state.run.status = state.stopReason?.status ?? "failed";
      state.run.error = state.run.error ?? (err as Error).message;
      state.run.finishedAt = state.run.finishedAt ?? now();
      this.ctx.log.error(`run ${state.run.id} crashed`, err);
    }
    await this.finishRun(state, skipped);
  }

  private async finishRun(state: ActiveRun, skipped: string[]): Promise<void> {
    const { run } = state;
    for (const pid of state.groups) await stopGroup(this.procs, pid, 2000);
    // A freed table must not keep an orphaned XCUITest runner the next run would fight.
    if (state.releaseLease && state.stopReason) await this.tablesMgr.killLeftovers(state.table).catch(() => 0);
    const lease = leaseOfTable(this.ctx.db, state.table.id);
    if (lease && lease.id === state.lease.id) {
      if (lease.scope === "run" || state.releaseLease) deleteLease(this.ctx.db, lease.id);
      else updateLease(this.ctx.db, lease.id, { heartbeatAt: now() });
    }
    if (state.log) this.rememberTail(run.id, [...state.log.tail]);
    this.active.delete(run.id);
    run.finishedAt = run.finishedAt ?? now();
    saveRun(this.ctx.db, run);
    this.flushEmit(run.id);
    this.emitRun(this.run(run.id));
    if (skipped.length && !this.stopping) this.requeue(run, skipped);
    this.tablesChanged();
    this.schedule();
  }

  /** Flows an automatic run skipped to yield its table go back in the queue. */
  private requeue(run: Run, flowIds: string[]): void {
    const found = loadRun(this.ctx.db, run.id);
    const next: Run = {
      ...run,
      id: newId("run"),
      flowIds,
      tableId: null,
      git: null,
      treeAfter: null,
      tainted: false,
      status: "queued",
      progress: { ...EMPTY_PROGRESS, flowCount: flowIds.length },
      attempt: 1,
      retryReasons: [],
      error: null,
      failure: null,
      logTail: [],
      shotIds: [],
      newVersions: 0,
      startedAt: null,
      finishedAt: null,
    };
    insertRun(this.ctx.db, next, found?.t3RunId ?? null);
    if (run.pageId) setRunFlowsFrom(this.ctx.db, next.id, runFlowsFrom(this.ctx.db, run));
    setRunDevices(this.ctx.db, next.id, runDevices(this.ctx.db, run.id));
    const stopAt = stopAtOf(this.ctx.db, run.id);
    if (stopAt.length) setStopAt(this.ctx.db, next.id, stopAt);
    this.emitRun(next);
  }

  /** Automatic runs give the table up between flows when a higher-priority run waits for this platform. */
  private shouldYield(state: ActiveRun): boolean {
    if (state.run.priority !== "auto") return false;
    const queued = queryRuns(this.ctx.db, { statuses: ["queued"], limit: 200 }).map((r) => r.run);
    const waiting = queued.filter((q) => q.platform === state.run.platform && outranks(q.priority, state.run.priority));
    if (!waiting.length) return false;
    const leased = new Set(allLeases(this.ctx.db).map((l) => l.tableId));
    // A warm-up's table is as good as free: the waiting run ends its session and takes it.
    const warm = new Set([...this.active.values()].filter((s) => s.run.trigger === "warm").map((s) => s.table.id));
    const freeTable = this.tablesMgr.rows().some((r) => r.platform === state.run.platform && r.health !== "missing" && (!leased.has(r.id) || warm.has(r.id)));
    return !freeTable;
  }

  private trackGroup(state: ActiveRun, pid: number): void {
    state.groups.add(pid);
    this.tablesMgr.trackGroup(state.table.id, pid);
    void writeFile(join(this.runDir(state.run), "pids.json"), JSON.stringify([...state.groups])).catch(() => {});
  }

  private stopRun(state: ActiveRun, reason: StopReason): void {
    if (!state.stopReason) state.stopReason = reason;
    state.abort.abort();
  }

  private label(run: Run): string {
    let name = run.projectId;
    try {
      name = this.ctx.services.projects.get(run.projectId).name;
    } catch {}
    // A warm-up's table reads "warm · Login" (held, not busy).
    if (run.trigger === "warm") {
      const target = openTarget(this.ctx.db, run.id);
      return `warm · ${target ? warmLabel({ title: target.title ?? target.screenId, roleTitle: target.warmRoleTitle }) : run.app}`;
    }
    const flows = run.flowIds.length === 1 ? (run.flowIds[0].split("/").pop() ?? run.flowIds[0]) : `${run.flowIds.length} flows`;
    return `${name} · ${run.app} · ${flows}${run.trigger === "open" ? " (open)" : run.taskId ? " (task)" : run.pageId ? " (page)" : ""}`;
  }

  // ---------------------------------------------------------------- events

  private update(state: ActiveRun, opts: { now?: boolean } = {}): void {
    const id = state.run.id;
    let e = this.emits.get(id);
    if (!e) {
      e = { last: 0, timer: null };
      this.emits.set(id, e);
    }
    const wait = EMIT_INTERVAL_MS - (Date.now() - e.last);
    if (opts.now || wait <= 0) {
      this.flushEmit(id);
      return;
    }
    if (!e.timer) e.timer = setTimeout(() => this.flushEmit(id), wait);
  }

  private flushEmit(id: Id): void {
    const e = this.emits.get(id);
    if (e?.timer) clearTimeout(e.timer);
    this.emits.delete(id);
    const state = this.active.get(id);
    if (!state) return;
    this.emits.set(id, { last: Date.now(), timer: null });
    saveRun(this.ctx.db, state.run);
    this.emitRun(this.withTail(state.run, state.log?.tail ?? []));
  }

  private emitRun(run: Run): void {
    if (!isActive(run.status)) this.emits.delete(run.id);
    this.ctx.bus.emit({ type: "run.updated", projectId: run.projectId, run });
    const watchers = this.watchers.get(run.id);
    if (!watchers) return;
    for (const w of [...watchers]) {
      try {
        w.onProgress?.(run);
      } catch {}
      if (!isActive(run.status)) w.done(run);
    }
  }

  private tablesChanged(): void {
    if (this.stopping) return;
    const wait = EMIT_INTERVAL_MS - (Date.now() - this.tablesLast);
    if (this.tablesTimer) return;
    this.tablesTimer = setTimeout(
      () => {
        this.tablesTimer = null;
        this.tablesLast = Date.now();
        this.ctx.bus.emit({ type: "tables.updated", view: this.tables() });
        this.opts.onTablesChanged?.();
      },
      Math.max(0, wait),
    );
    this.tablesTimer.unref();
  }

  private withTail(run: Run, tail: string[]): Run {
    return { ...run, progress: { ...run.progress }, retryReasons: [...run.retryReasons], shotIds: [...run.shotIds], logTail: [...tail] };
  }

  private rememberTail(id: Id, tail: string[]): void {
    this.tails.set(id, tail);
    if (this.tails.size > TAIL_CACHE) this.tails.delete(this.tails.keys().next().value as Id);
  }

  /** The run with its log tail read from disk when it is no longer in memory. */
  async runWithTail(runId: Id): Promise<Run> {
    const run = this.run(runId);
    if (run.logTail.length || isActive(run.status)) return run;
    const tail = await tailFile(join(this.runDir(run), "run.log"));
    this.rememberTail(run.id, tail);
    return { ...run, logTail: tail };
  }

  // ---------------------------------------------------------------- queries and control

  run(runId: Id): Run {
    const state = this.active.get(runId);
    if (state) return this.withTail(state.run, state.log?.tail ?? []);
    const found = loadRun(this.ctx.db, runId);
    if (!found) throw new HttpError(404, "Run not found.", "not_found");
    return this.withWarm({ ...found.run, logTail: this.tails.get(runId) ?? [] });
  }

  /** A recorded warm-up's screen and role, from its open target (kept in kv): the runs list names it after its table is let go. */
  private withWarm(run: Run): Run {
    if (run.trigger !== "warm" || run.warm) return run;
    const target = openTarget(this.ctx.db, run.id);
    return target ? { ...run, warm: { screenTitle: target.title ?? target.screenId, roleTitle: target.warmRoleTitle ?? null } } : run;
  }

  runs(projectId: Id | null, filter: { active?: boolean; taskId?: Id; flowId?: string; limit?: number } = {}): Run[] {
    const limit = Math.min(Math.max(filter.limit ?? 50, 1), 500);
    const rows = queryRuns(this.ctx.db, { projectId, statuses: filter.active ? ACTIVE_RUN_STATUSES : undefined, taskId: filter.taskId, flowId: filter.flowId, limit });
    return rows.map(({ run }) => {
      const state = this.active.get(run.id);
      return state ? this.withTail(state.run, state.log?.tail ?? []) : this.withWarm({ ...run, logTail: this.tails.get(run.id) ?? [] });
    });
  }

  wait(runId: Id, onProgress?: (run: Run) => void, signal?: AbortSignal): Promise<Run> {
    const current = this.run(runId);
    if (!isActive(current.status)) return Promise.resolve(current);
    return new Promise((resolvePromise) => {
      const set = this.watchers.get(runId) ?? new Set<Watcher>();
      this.watchers.set(runId, set);
      const cleanup = () => {
        set.delete(watcher);
        if (!set.size) this.watchers.delete(runId);
        signal?.removeEventListener("abort", onAbort);
      };
      const watcher: Watcher = {
        onProgress,
        done: (run) => {
          cleanup();
          resolvePromise(run);
        },
      };
      const onAbort = () => {
        cleanup();
        resolvePromise(this.run(runId));
      };
      set.add(watcher);
      if (signal?.aborted) onAbort();
      else signal?.addEventListener("abort", onAbort, { once: true });
    });
  }

  cancel(runId: Id): Run {
    const state = this.active.get(runId);
    if (state) {
      this.stopRun(state, { status: "cancelled", message: "Cancelled." });
      this.update(state, { now: true });
      return this.run(runId);
    }
    const found = loadRun(this.ctx.db, runId);
    if (!found) throw new HttpError(404, "Run not found.", "not_found");
    const run = found.run;
    if (!isActive(run.status)) return run;
    run.status = "cancelled";
    run.error = "Cancelled before it started.";
    run.finishedAt = now();
    saveRun(this.ctx.db, run);
    this.emitRun(run);
    this.tablesChanged();
    return run;
  }

  async explore(projectId: Id, requestedBy: Author): Promise<Run[]> {
    await this.refreshFlows(projectId);
    return this.capture({ projectId, trigger: "explore", priority: "manual", requestedBy });
  }

  async pageCheckout(projectId: Id, pageId: Id, opts: { fetch?: boolean } = {}): Promise<string> {
    const project = this.ctx.services.projects.get(projectId);
    const page = this.capturedPage(project, pageId);
    if (!page) return project.root;
    return this.preparePage(project, page, { fetch: opts.fetch === true, busy: "refuse" });
  }

  // ---------------------------------------------------------------- open a screen to test it

  /**
   * An open session (§9): a manual run that replays one flow (the screen's home flow, or `flowId`) up to
   * the screen on the checkout the card shows, then holds the table, dev servers and app for the owner
   * (Run.interactive) until done(), the browser closing, or idle. Missing sign-ins answer 409 needs_sign_in.
   */
  async openScreen(projectId: Id, screenId: string, input: OpenScreenInput, requestedBy: Author): Promise<Run> {
    const project = this.ctx.services.projects.get(projectId);
    const config = this.config(project);
    const screen = await this.ctx.services.board.screen(project.id, screenId);
    let flows = this.boardFlows(project.id).filter((f) => !f.removedAt);
    if (!flows.length) flows = await this.refreshFlows(project.id).catch(() => []);
    const flow = this.openFlow(flows, screen, input.flowId);
    const app = config.apps[flow.app];
    if (!app) throw new HttpError(409, `App "${flow.app}" is no longer in vibeboard.config.json.`, "bad_config");
    if (app.runner === "custom") throw new HttpError(409, `${app.title} runs a custom command: vibeboard can only open screens of Playwright and Maestro apps.`, "unsupported");
    let where = await this.openCheckout(project, input);
    // A flow a task proposes lives only in that task's worktree: opened from the main board, it runs there.
    if (where.checkout === project.root && !where.pageId && flow.proposedBy && !existsSync(flowFileAt(project.root, app, flow.id))) {
      const task = this.liveTask(flow.proposedBy);
      if (!task?.worktreePath) throw new HttpError(409, `${flow.name} is proposed by a task whose worktree is gone: apply or discard it first.`, "unknown_flow");
      where = { checkout: task.worktreePath, pageId: null, flowsFrom: "checkout" };
    }
    // A screen only tasks have shot so far (the flow on main does not reach it yet) runs in the newest task's worktree.
    if (where.checkout === project.root && !where.pageId) {
      const worktree = this.candidateWorktree(project.id, screen);
      if (worktree) where = { checkout: worktree, pageId: null, flowsFrom: "checkout" };
    }
    // A change's own flows run where they exist; a branch without them (an environment) uses the base's.
    const flowsFrom = where.flowsFrom === "checkout" && where.pageId && !existsSync(flowFileAt(where.checkout, app, flow.id)) ? "base" : where.flowsFrom;
    const flowsRoot = flowsFrom === "base" ? project.root : where.checkout;
    const shot = this.shotNameIn(flowsRoot, config, flow, screen.id);
    const device = input.device?.trim() || undefined;
    if (device && !deviceIdsOf(app).includes(device)) {
      throw new HttpError(400, `${app.title} has no device "${device}"${deviceIdsOf(app).length ? ` (devices: ${deviceIdsOf(app).join(", ")})` : ""}.`, "unknown_device");
    }
    this.holdBackSignIns(project, config, flowsRoot, flows, new Map([[flow.app, [flow.id]]]));
    const as = this.openRole(project, config, flow, screen, input.role);
    // The same screen asked again while its open is still queued or opening: that run, not a second one in the queue.
    const others = queryRuns(this.ctx.db, { statuses: ACTIVE_RUN_STATUSES, limit: 1000 })
      .map(({ run }) => run)
      .filter((r) => r.trigger === "open" && sameAuthor(r.requestedBy, requestedBy));
    const same = others.find((r) => r.projectId === project.id && r.checkout === where.checkout && openTarget(this.ctx.db, r.id)?.screenId === screen.id && (openTarget(this.ctx.db, r.id)?.device ?? undefined) === device);
    if (same) return this.run(same.id);
    // One open session per person: opening another screen ends the one left open (its browser is what this needs).
    for (const r of others) this.endOpen(r.id, `${requestedBy.name || "You"} opened ${screen.id} instead.`);
    await this.ensureTablesFor(app, project.id);
    const req: CaptureRequest = { projectId: project.id, trigger: "open", priority: "manual", requestedBy };
    const run = this.newRun({ project, appKey: flow.app, app, checkout: where.checkout, flowIds: [flow.id], priority: "manual", req, queuedAt: now(), pageId: where.pageId });
    insertRun(this.ctx.db, run, null);
    if (where.pageId) setRunFlowsFrom(this.ctx.db, run.id, flowsFrom);
    setOpenTarget(this.ctx.db, run.id, { screenId: screen.id, shot, ...(device ? { device } : {}), ...(as ?? {}) });
    this.ctx.log.info(`runner: opening ${screen.id}${device ? ` on ${device}` : ""}${as ? ` as ${as.role}` : ""} of ${project.slug} (${flow.id} on ${where.checkout})`);
    this.emitRun(run);
    this.tablesChanged();
    this.schedule();
    return this.run(run.id);
  }

  /** Ends an open run another open replaces: a held session closes, one still queued or opening is cancelled. */
  private endOpen(runId: Id, why: string): void {
    const state = this.active.get(runId);
    if (!state) {
      const run = this.run(runId);
      if (isActive(run.status)) this.cancel(runId);
      return;
    }
    if (state.open?.ready) state.open.end("done");
    else this.stopRun(state, { status: "cancelled", message: why });
    this.update(state, { now: true });
  }

  /**
   * Done testing: a held session ends (its table is released, its dev servers go back to the warm
   * rules); one that has not reached its screen yet is cancelled.
   */
  done(runId: Id): Run {
    const run = this.run(runId);
    if (run.trigger !== "open") throw new HttpError(400, "Only an open session ends with Done testing: cancel other runs.", "not_open");
    const state = this.active.get(runId);
    if (!state) return isActive(run.status) ? this.cancel(runId) : run;
    if (state.open?.ready) state.open.end("done");
    else this.stopRun(state, { status: "cancelled", message: "Done testing before the screen was reached." });
    this.update(state, { now: true });
    return this.run(runId);
  }

  /**
   * The role an open session signs in as when it is not the flow's own (null: the flow as written): the one asked
   * for, else the screen's primary role. Another role is run with its sign-in under the flow's own env names, so
   * only a flow of exactly one role can be opened as another; asking that of any other flow is refused (400).
   * A primary role with nothing saved falls back to the flow's own; one asked for answers 409 needs_sign_in.
   */
  private openRole(project: Project, config: VibeBoardConfig, flow: Flow, screen: ScreenDetail, asked: string | undefined): { role: string; base: string } | null {
    const base = flow.roles?.length === 1 ? flow.roles[0] : null;
    const wanted = asked?.trim() || null;
    const role = wanted ?? (base ? ((screen.variants?.base === base ? screen.variants.primary : null) ?? screen.primaryRole) : null);
    if (!role || role === base) return null;
    if (!base) {
      const signsIn = flow.roles?.length ? `as ${flow.roles.length} roles (${flow.roles.join(", ")})` : "as no role";
      throw new HttpError(400, `${flow.name} signs in ${signsIn}: it has no role variants, so it cannot be opened as ${role}. Open it as the flow signs in.`, "no_role_variants");
    }
    let accounts: ReturnType<typeof listAccounts> = [];
    try {
      accounts = listAccounts(config, accountsFile(this.ctx.home, project.id));
    } catch {}
    const account = accounts.find((a) => a.id === role);
    if (!account) {
      if (!wanted) return null;
      throw new HttpError(400, `No sign-in role "${role}"${accounts.length ? ` (roles: ${accounts.map((a) => a.id).join(", ")})` : ""}.`, "unknown_role");
    }
    if (!account.ready) {
      if (!wanted) return null;
      throw new HttpError(409, `No email and password are saved for ${account.title} (${role}): the project owner adds them on the board (Capture → Sign-in accounts).`, "needs_sign_in");
    }
    return { role, base };
  }

  /**
   * The flow to replay: the one asked for, else the screen's home flow (its lane), else any that takes it. The home
   * flow counts even when its list on main lacks the screen: a task's change to the flow took it.
   */
  private openFlow(flows: Flow[], screen: { id: string; flowId: string; title: string }, flowId: string | undefined): Flow {
    const reaches = (f: Flow) => f.screenIds.includes(screen.id) || f.id === screen.flowId;
    if (flowId) {
      const flow = flows.find((f) => f.id === flowId);
      if (!flow) throw new HttpError(400, `Unknown flow "${flowId}".`, "unknown_flow");
      if (!reaches(flow)) throw new HttpError(400, `${flow.name} does not reach ${screen.title}.`, "unknown_screen");
      return flow;
    }
    const takers = flows.filter(reaches);
    const flow = takers.find((f) => f.id === screen.flowId && !f.quarantined) ?? takers.find((f) => !f.quarantined) ?? takers[0];
    if (!flow) throw new HttpError(409, `No flow reaches ${screen.title}: there is nothing to replay.`, "no_flows");
    return flow;
  }

  /**
   * The checkout an open session runs on, as the card shows it: the base page is the main checkout; an
   * environment page its worktree (base flows); a work page "after" the newest live task worktree, else
   * the PR's page worktree; "before" the checkout of the page it compares with.
   */
  private async openCheckout(project: Project, input: OpenScreenInput): Promise<{ checkout: string; pageId: Id | null; flowsFrom: "checkout" | "base" }> {
    const main = { checkout: project.root, pageId: null, flowsFrom: "checkout" as const };
    if (!input.page) return main;
    const pages = this.ctx.services.pages;
    if (!pages) throw new HttpError(503, "Pages are not available in this daemon.", "pages_unavailable");
    const page = pages.get(project.id, input.page);
    const environment = async (p: Page) => (p.base ? main : { checkout: await this.preparePage(project, p, { fetch: false, busy: "keep" }), pageId: p.id, flowsFrom: "base" as const });
    if (page.kind === "explore") return environment(page);
    if (input.side === "before") return environment(page.basePageId ? pages.get(project.id, page.basePageId) : pages.basePage(project.id));
    for (const taskId of [...page.taskIds].reverse()) {
      const task = this.liveTask(taskId);
      if (task?.worktreePath) return { checkout: task.worktreePath, pageId: null, flowsFrom: "checkout" };
    }
    if (page.pr || page.branch) return { checkout: await this.preparePage(project, page, { fetch: false, busy: "keep" }), pageId: page.id, flowsFrom: "checkout" };
    throw new HttpError(409, `${page.title} has no change to open yet: no task worktree and no pull request.`, "nothing_to_open");
  }

  /**
   * The worktree of the newest live task that shot a screen the main board has no version of (on any device),
   * else null: the screen exists on main, or no task that took it is still open.
   */
  private candidateWorktree(projectId: Id, screen: ScreenDetail): string | null {
    const devices = Object.values(screen.devices);
    if (screen.current || screen.versions.length || devices.some((d) => d.current || d.versions.length)) return null;
    for (const taskId of screenTaskIds(this.ctx.db, projectId, [screen.id, ...screen.aliases])) {
      const task = this.liveTask(taskId);
      if (task?.worktreePath) return task.worktreePath;
    }
    return null;
  }

  /** A task that is not applied or discarded, with its worktree on disk. */
  private liveTask(taskId: Id): Task | null {
    try {
      const task = this.ctx.services.tasks.get(taskId);
      if (task.state === "applied" || task.state === "discarded") return null;
      return task.worktreePath && existsSync(task.worktreePath) ? task : null;
    } catch {
      return null;
    }
  }

  /** The screenshot name the flow takes for the screen (before screens.map), read from its file in `root`. */
  private shotNameIn(root: string, config: VibeBoardConfig, flow: Flow, screenId: string): string {
    const app = config.apps[flow.app];
    const file = flowFileAt(root, app, flow.id);
    if (!existsSync(file)) throw new HttpError(409, `${flow.name} (${flow.id}) does not exist in ${root}.`, "unknown_flow");
    let parsed: ReturnType<typeof parseFlowFile>;
    try {
      parsed = parseFlowFile({ root, appId: flow.app, app, config, repoRelPath: flow.id, text: readFileSync(file, "utf8") });
    } catch (err) {
      throw new HttpError(409, `${flow.id} could not be read: ${(err as Error).message}`, "bad_flow");
    }
    const taken = parsed.screens.find((s) => s.screenId === screenId);
    if (taken) return taken.name;
    // A screenshot named at run time (`snap("x")` with a prefix, a name built in a helper) is not in the file: the
    // screens its runs took say it takes this one, and its name is the screen id (or the name screens.map maps to it).
    if (flow.screenIds.includes(screenId)) {
      const mapped = Object.entries(config.screens?.map ?? {}).find(([, id]) => id === screenId)?.[0];
      return mapped ?? screenId;
    }
    throw new HttpError(409, `${flow.name} in ${root} does not take the screen ${screenId} (any more).`, "unknown_screen");
  }

  // ---------------------------------------------------------------- page worktrees

  /** The page a capture or checkout is for; null for the base page, whose captures are the main checkout's. */
  private capturedPage(project: Project, pageId: Id): Page | null {
    const pages = this.ctx.services.pages;
    if (!pages) throw new HttpError(503, "Pages are not available in this daemon.", "pages_unavailable");
    const page = pages.get(project.id, pageId);
    return page.base ? null : page;
  }

  /**
   * The page's worktree on its tip (fetched first with `fetch`), recorded on the page. A worktree a run
   * uses is never moved under it: `busy` "refuse" answers 409 page_busy, "keep" leaves it where it is
   * (the capture queues behind that run, on the same code).
   */
  private preparePage(project: Project, page: Page, opts: { fetch: boolean; busy: "refuse" | "keep" }): Promise<string> {
    // The owner's own worktree is captured as it is: never fetched, moved, reset or recorded again.
    if (page.kind === "explore" && page.worktree) return this.worktreePageCheckout(project, page);
    const path = pageCheckoutPath(this.ctx.home, project.id, page.id);
    const previous = this.pageJobs.get(path) ?? Promise.resolve(path);
    const job = previous.catch(() => path).then(() => this.movePage(project, page, path, opts));
    this.pageJobs.set(path, job);
    void job
      .finally(() => {
        if (this.pageJobs.get(path) === job) this.pageJobs.delete(path);
      })
      .catch(() => undefined);
    return job;
  }

  private async movePage(project: Project, page: Page, path: string, opts: { fetch: boolean; busy: "refuse" | "keep" }): Promise<string> {
    const git = this.ctx.services.git;
    if (opts.fetch) await fetchPage(git, project.root, page);
    let tip = await pageTip(git, project.root, page);
    // A PR's head goes to vibeboard's own ref, so it is fetched on first use without asking.
    if (tip && !tip.sha && !opts.fetch && tip.ref.startsWith("refs/vibeboard/")) {
      await fetchPage(git, project.root, page);
      tip = await pageTip(git, project.root, page);
    }
    if (!tip) throw new HttpError(409, `${page.title} has no branch to capture: set its branch first.`, "no_branch");
    if (!tip.sha) throw new HttpError(409, `There is no branch "${page.branch}" in ${project.name} or on origin (${tip.ref}): fetch it first.`, "unknown_branch");
    if (existsSync(join(path, ".git")) && this.busyCheckout(project.id, path)) {
      if (opts.busy === "refuse") throw new HttpError(409, `A capture is using the worktree of ${page.title}: update it once that run ends.`, "page_busy");
      return realOrSelf(path);
    }
    try {
      const pagesDir = pageWorktreesDir(this.ctx.home, project.id);
      const { changed } = await ensurePageWorktree({ git, root: project.root, pagesDir, path, sha: tip.sha, stopDevServers: (checkout) => this.stopDevServers(checkout) });
      if (changed) this.ctx.log.info(`runner: worktree of page ${page.slug} on ${tip.ref} (${tip.sha.slice(0, 10)})`, { project: project.slug });
    } catch (err) {
      throw new HttpError(500, `Could not check out ${tip.ref} for ${page.title}: ${(err as Error).message}`, "page_checkout_failed");
    }
    const checkout = realOrSelf(path);
    if (page.checkout !== checkout) {
      try {
        this.ctx.services.pages?.update(project.id, page.id, { checkout });
      } catch (err) {
        this.ctx.log.warn("runner: could not record the worktree of a page", { page: page.id, error: (err as Error).message });
      }
    }
    return checkout;
  }

  /**
   * A worktree page's checkout, untouched: the owner's worktree must still exist and be a worktree of the project (not
   * the main checkout, not one of vibeboard's own: a page worktree, a warm checkout…); 409 worktree_gone otherwise.
   */
  private async worktreePageCheckout(project: Project, page: Page): Promise<string> {
    const path = page.checkout;
    const gone = (why: string) => new HttpError(409, `The worktree of ${page.title}${path ? ` (${path})` : ""} ${why}: open the board of a worktree that exists.`, "worktree_gone");
    if (!path || !existsSync(path)) throw gone("is gone");
    const located = await this.ctx.services.git.locate(path).catch(() => null);
    const checkout = realOrSelf(path);
    if (!located || realOrSelf(located.mainRoot) !== realOrSelf(project.root) || realOrSelf(located.checkout) !== checkout) throw gone(`is no longer a worktree of ${project.name}`);
    if (checkout === realOrSelf(project.root) || vibeboardCheckout(this.ctx.home, project.id, checkout)) throw gone("is not the owner's own worktree");
    return checkout;
  }

  /** A run on this checkout is queued or under way (the Git panel's discard waits for it, like a page update). */
  busyCheckout(projectId: Id, path: string): boolean {
    const target = realOrSelf(path);
    // A warm-up's session records nothing: it never makes the owner wait.
    return queryRuns(this.ctx.db, { projectId, statuses: ACTIVE_RUN_STATUSES, limit: 1000 }).some(({ run }) => run.trigger !== "warm" && realOrSelf(run.checkout) === target);
  }

  // ---------------------------------------------------------------- tables

  tables(): TablesView {
    const leaseByTable = new Map(allLeases(this.ctx.db).map((l) => [l.tableId, l]));
    const warmOn = new Map([...this.active.values()].filter((s) => s.run.trigger === "warm").map((s) => [s.table.id, s.run]));
    const tables = this.tablesMgr.rows().map((row) => {
      const table = this.tablesMgr.toTable(row, leaseByTable.get(row.id) ?? null);
      const warm = warmOn.get(row.id);
      const target = warm ? openTarget(this.ctx.db, warm.id) : null;
      return warm ? { ...table, warm: { runId: warm.id, screenId: target?.screenId ?? "", screenTitle: target?.title ?? target?.screenId ?? "", role: target?.warmRole ?? null, roleTitle: target?.warmRoleTitle ?? null } } : table;
    });
    const queue: TableQueueEntry[] = sortQueue(queryRuns(this.ctx.db, { statuses: ["queued"], limit: 200 }).map((r) => r.run)).map((run) => ({ runId: run.id, projectId: run.projectId, platform: run.platform, priority: run.priority, label: this.label(run), queuedAt: run.queuedAt }));
    return { tables, queue, devServers: this.devServers() };
  }

  async createTables(input: { platform: Platform; count: number; deviceType?: string | null; projectId?: Id | null }): Promise<TablesView> {
    const projectId = input.projectId ? this.ctx.services.projects.get(input.projectId).id : null;
    await this.tablesMgr.create({ ...input, projectId });
    this.schedule();
    return this.tables();
  }

  updateTable(id: Id, patch: { projectId?: Id | null; name?: string }): TablesView {
    const projectId = patch.projectId ? this.ctx.services.projects.get(patch.projectId).id : patch.projectId;
    this.tablesMgr.update(id, { ...patch, projectId });
    this.schedule();
    return this.tables();
  }

  async removeTable(id: Id): Promise<TablesView> {
    const leased = !!leaseOfTable(this.ctx.db, id) || this.busyTables().has(id);
    await this.tablesMgr.remove(id, leased);
    return this.tables();
  }

  /** Owner's Free: stop the run on it (process group and drivers), release the lease, start the next run. */
  freeTable(tableId: Id, reason: string): void {
    const row = this.tablesMgr.get(tableId);
    const state = this.busyTables().get(tableId);
    if (state) {
      state.releaseLease = true;
      this.stopRun(state, { status: "cancelled", message: `The table was freed (${reason}).` });
      this.update(state, { now: true });
      return;
    }
    const lease = leaseOfTable(this.ctx.db, tableId);
    if (lease) {
      deleteLease(this.ctx.db, lease.id);
      this.ctx.log.info(`table ${row.name} freed: ${reason}`);
    }
    void this.tablesMgr
      .killLeftovers(row)
      .catch(() => 0)
      .finally(() => {
        this.tablesChanged();
        this.schedule();
      });
  }

  releaseFor(holder: { taskId?: Id; threadId?: string }, reason: string): void {
    this.releaseWhere((l) => (!!holder.taskId && l.holder.taskId === holder.taskId) || (!!holder.threadId && l.holder.threadId === holder.threadId), reason);
  }

  threadTurnEnded(threadId: string): void {
    this.releaseWhere((l) => l.scope === "turn" && l.holder.threadId === threadId, "the T3 turn ended");
  }

  /** Idle leases go now; a lease under a running capture goes when that run ends (never under a live driver). */
  private releaseWhere(match: (lease: Lease) => boolean, reason: string): void {
    const busy = this.busyTables();
    let changed = false;
    for (const lease of allLeases(this.ctx.db)) {
      if (!match(lease)) continue;
      const state = busy.get(lease.tableId);
      if (state) state.releaseLease = true;
      else deleteLease(this.ctx.db, lease.id);
      this.ctx.log.info(`table lease of ${lease.holder.label} released: ${reason}`);
      changed = true;
    }
    if (!changed) return;
    this.tablesChanged();
    this.schedule();
  }

  tableThumbnail(tableId: Id): Promise<Buffer | null> {
    return this.tablesMgr.thumbnail(tableId);
  }

  // ---------------------------------------------------------------- dev servers

  devServers(projectId?: Id): DevServer[] {
    return this.devServersMgr.list(projectId);
  }

  async stopDevServers(checkout: string): Promise<void> {
    if (!checkout) throw new HttpError(400, "checkout is required.", "bad_request");
    await this.devServersMgr.stopCheckout(checkout);
    this.tablesChanged();
  }

  // ---------------------------------------------------------------- worktree setup

  async worktreeSetup(projectId: Id, checkout: string, log: (line: string) => void): Promise<{ copied: string[]; installed: boolean; skipped: boolean }> {
    const project = this.ctx.services.projects.get(projectId);
    const config = this.config(project);
    const resolved = await this.resolveCheckout(project, checkout);
    return this.worktree.ensure({ mainRoot: project.root, checkout: resolved, config, log });
  }

  // ---------------------------------------------------------------- prewarm

  prewarm(input: { projectId: Id; sha?: string; app?: string }): Promise<void> {
    return this.prewarmer.prewarm(input);
  }

  warmStatus(projectId: Id): WarmStatus {
    return this.prewarmer.status(projectId);
  }

  /** PUT /warm/screens: an app's warm screens (empty: back to the default); the clients refresh on the tables event. */
  setWarmScreens(projectId: Id, input: { app?: unknown; screens?: unknown }): WarmStatus {
    const project = this.ctx.services.projects.get(projectId);
    const config = this.config(project);
    setWarmScreens({ db: this.ctx.db, projectId: project.id, config, flows: this.boardFlows(project.id), accounts: warmAccounts(this.ctx.home, config, project.id), app: input.app, screens: input.screens });
    this.tablesChanged();
    return this.warmStatus(project.id);
  }

  /** A warm-up's run, live or recorded; null when it is gone. */
  private warmRun(runId: Id): Run | null {
    try {
      return this.run(runId);
    } catch {
      return null;
    }
  }

  /**
   * Open a device at each warm screen of an app on `checkout` (a warm slot, or the main checkout) and hold it there:
   * a run with trigger "warm" per pick, started at once on a table free now (table 1 → pick 1), never queued. A pick
   * with a role signs in as it: as the flow is written when the flow signs in as exactly that role, else that role's
   * sign-in under the flow's own (a variant, as Open does). A pick missing a saved sign-in (a variant needs both its
   * role's and the flow's own), that cannot be opened as its role, or with no free table left, is skipped with the
   * reason (before taking a table). A session already held at the same screen as the same role on the same checkout
   * is kept. `wanted`: how many warm screens of this platform the warm-up asks for across its apps (the "no free
   * table" reason counts them; default: these screens).
   */
  async startWarmSessions(input: { projectId: Id; appKey: string; checkout: string; screens: WarmScreenPick[]; wanted?: number }): Promise<WarmSessionResult[]> {
    const project = this.ctx.services.projects.get(input.projectId);
    const config = this.config(project);
    const app = config.apps?.[input.appKey];
    if (!app) throw new Error(`App "${input.appKey}" is no longer in vibeboard.config.json`);
    await this.ensureTablesFor(app, project.id);
    const accounts = warmAccounts(this.ctx.home, config, project.id);
    const flows = this.boardFlows(project.id);
    const leaseByTable = new Map(allLeases(this.ctx.db).map((l) => [l.tableId, l]));
    const busy = this.busyTables();
    const usable = this.tablesMgr.rows().filter((r) => this.usableBy(r, { platform: app.platform, projectId: project.id }));
    const free = usable.filter((r) => !leaseByTable.has(r.id) && !busy.has(r.id)).sort((a, b) => a.name.localeCompare(b.name, undefined, { numeric: true }));
    const at = realOrSelf(input.checkout);
    const out: WarmSessionResult[] = [];
    for (const screen of input.screens) {
      const role = screen.role ?? null;
      const label = warmLabel(screen);
      const result = (r: Partial<WarmSessionResult>): WarmSessionResult => ({ screenId: screen.screenId, screenTitle: screen.title, role, roleTitle: screen.roleTitle ?? null, runId: null, tableId: null, tableName: null, reason: null, ...r });
      const held = [...this.active.values()].find((s) => {
        if (s.run.trigger !== "warm" || s.stopReason || s.run.projectId !== project.id || s.run.app !== input.appKey || realOrSelf(s.run.checkout) !== at) return false;
        const target = openTarget(this.ctx.db, s.run.id);
        return target?.screenId === screen.screenId && (target.warmRole ?? null) === role;
      });
      if (held) {
        out.push(result({ runId: held.run.id, tableId: held.table.id, tableName: held.table.name }));
        continue;
      }
      const flow = flows.find((f) => f.id === screen.flowId && !f.removedAt);
      if (!flow) {
        out.push(result({ reason: `${screen.flowName} is no longer on the board` }));
        continue;
      }
      const use = openAs(flow, role);
      if (!use) {
        out.push(result({ reason: `${flow.name} signs in ${flow.roles?.length ? `as ${flow.roles.join(" and ")}` : "signed out"}: ${screen.title} cannot be opened as ${screen.roleTitle ?? role}` }));
        continue;
      }
      // A variant: the role's sign-in under the flow's own names. The run still checks the flow's own role (as Open
      // does), so both need a sign-in saved: checked here, before a table is taken.
      const over = use === "variant" ? { role: role as string, base: soleRole(flow) as string } : null;
      // A flow file the checkout does not have (not committed to the branch it is synced to) is read from the
      // board's roles, so the missing sign-in is still the reason given first.
      const file = flowFileAt(input.checkout, app, flow.id);
      const block = existsSync(file) ? blockedFlows([{ flowId: flow.id, file }], accounts).get(flow.id) : null;
      const missing = existsSync(file) ? [...(block?.roles ?? [])] : (flow.roles ?? []).filter((r) => !accounts.find((a) => a.id === r)?.ready);
      if (over && !missing.includes(over.role) && !accounts.find((a) => a.id === over.role)?.ready) missing.push(over.role);
      if (missing.length) {
        const titles = missing.map((r) => accounts.find((a) => a.id === r)?.title ?? r);
        out.push(result({ reason: `${screen.title} needs a sign-in for ${titles.join(", ")}` }));
        continue;
      }
      // A warm checkout holds the committed code only: an uncommitted flow (on the board from the owner's tree) is not there.
      if (!existsSync(file) && realOrSelf(input.checkout) !== realOrSelf(project.root)) {
        out.push(result({ reason: `${flow.name} (${flow.id}) is not in the warm checkout: commit it to ${project.baseBranch} to warm at ${screen.title}` }));
        continue;
      }
      let shot: string;
      try {
        shot = this.shotNameIn(input.checkout, config, flow, screen.screenId);
      } catch (err) {
        out.push(result({ reason: (err as Error).message }));
        continue;
      }
      const row = free.shift();
      if (!row) {
        const n = Math.max(input.wanted ?? 0, input.screens.length);
        out.push(result({ reason: `no free ${app.platform} table left: ${usable.length} ${usable.length === 1 ? "table" : "tables"}, ${n} warm ${n === 1 ? "screen" : "screens"}`, noTable: true }));
        continue;
      }
      const req: CaptureRequest = { projectId: project.id, trigger: "warm", priority: "auto", requestedBy: { kind: "system", name: "vibeboard" } };
      const run: Run = { ...this.newRun({ project, appKey: input.appKey, app, checkout: input.checkout, flowIds: [flow.id], priority: "auto", req, queuedAt: now(), pageId: null }), warm: { screenTitle: screen.title, roleTitle: role ? (screen.roleTitle ?? role) : null } };
      insertRun(this.ctx.db, run, null);
      setOpenTarget(this.ctx.db, run.id, { screenId: screen.screenId, shot, title: screen.title, ...(over ?? {}), ...(role ? { warmRole: role, warmRoleTitle: screen.roleTitle ?? role } : {}) });
      this.ctx.log.info(`runner: warming ${label} of ${project.slug} on ${row.name} (${flow.id}${over ? ` as ${over.role} over ${over.base}` : ""} on ${input.checkout})`);
      this.startRun(run, row, null, null);
      out.push(result({ runId: run.id, tableId: row.id, tableName: row.name }));
    }
    this.tablesChanged();
    return out;
  }

  /** Repo-relative posix path of `path` (absolute, or relative to the checkout) when it lies inside the checkout. */
  repoRelative(checkout: string, path: string): string | null {
    const target = resolve(checkout, path);
    const exists = existsSync(target);
    const rel = relative(exists ? realOrSelf(checkout) : resolve(checkout), exists ? realOrSelf(target) : target);
    if (!rel || rel.startsWith("..") || isAbsolute(rel)) return null;
    return rel.split(sep).join("/");
  }
}

/** The same person asked for both runs (the owner, or one guest by name). */
function sameAuthor(a: Author | null | undefined, b: Author | null | undefined): boolean {
  return !!a && !!b && a.kind === b.kind && (a.kind === "owner" || a.name === b.name);
}
