// Warm-up (decisions 5 and 38 of docs/plans/core-flow-redesign.md): a warm slot (a vibeboard-owned worktree, made
// when missing) is synced to the latest commit of the base branch (the Prepare button, onboarding, POST
// /warm/prepare) or to a thread's fork (warm on send); its install runs only when the fingerprint changed, the app's
// dev servers start on it, and the local stack starts when captures use it and it is down. Then a device is opened
// at each of the app's warm screens and held there (a run with trigger "warm", see open.ts): headless on web, the
// simulator left booted with the app at the screen. A warm-up never delays a real run: it holds a slot only while it
// prepares it (a capture asks it to let go), starts sessions only on tables free now, and any run that needs one of
// those tables ends the session at once. Without warm checkouts the devices warm on the main checkout as it is
// (Prepare and onboarding only: warm on send has no fork to warm there).
import { readFileSync } from "node:fs";
import { join } from "node:path";
import { parseConfigText } from "../board/config-file.ts";
import type { Ctx } from "../core/context.ts";
import { CONFIG_FILE, type AppConfig, type VibeBoardConfig } from "../shared/config.ts";
import type { WarmBase, WarmDevice, WarmScreenPick, WarmScreens, WarmStatus } from "../shared/station.ts";
import type { Flow, Id, Platform, Project, Run } from "../shared/types.ts";
import { ACTIVE_RUN_STATUSES } from "../shared/types.ts";
import { resolveBase } from "./base.ts";
import type { DevServerManager, DevServerUse } from "./devservers.ts";
import { startServersAt } from "./execute.ts";
import type { TableManager } from "./tables.ts";
import { slotCount } from "./stations.ts";
import type { WarmCheckouts } from "./warm.ts";
import { boardScreens, warmAccounts, warmScreensOf } from "./warmscreens.ts";
import type { WorktreeSetup } from "./worktree.ts";

/** One device a warm-up asked for: the run holding it, or why there is none. */
export interface WarmSessionResult {
  screenId: string;
  screenTitle: string;
  role: string | null;
  roleTitle: string | null;
  runId: Id | null;
  tableId: Id | null;
  tableName: string | null;
  reason: string | null;
  /** Skipped only because every table of its platform was taken. */
  noTable?: boolean;
}

/** The runner's side of a warm-up: start sessions on free tables, end the ones at picks no longer chosen, and read their runs. */
export interface WarmSessionHost {
  startWarmSessions(input: { projectId: Id; appKey: string; checkout: string; screens: WarmScreenPick[]; wanted?: number }): Promise<WarmSessionResult[]>;
  endStaleWarm?(input: { projectId: Id; checkout: string; apps: { appKey: string; keep: { screenId: string; role: string | null }[] }[]; others?: string[] }): Promise<void>;
  warmRun(runId: Id): Run | null;
}

export interface PrewarmDeps {
  ctx: Ctx;
  warm: WarmCheckouts;
  worktree: WorktreeSetup;
  devServers: DevServerManager;
  tables: TableManager;
  /** Opens devices at the warm screens; without it a warm-up prepares the slot only. */
  sessions?: WarmSessionHost;
  /** A slot's state moved: tell the clients (the tables event, which also refreshes every thread's station). */
  onChange(): void;
}

interface DeviceEntry {
  app: string;
  platform: Platform;
  screenId: string;
  screenTitle: string;
  role: string | null;
  roleTitle: string | null;
  runId: Id | null;
  tableId: Id | null;
  tableName: string | null;
  reason: string | null;
  noTable?: boolean;
}

const aborted = (signal: AbortSignal): boolean => signal.aborted;
const errorText = (err: unknown): string => ((err as Error)?.message ?? String(err)).split("\n")[0].slice(0, 300);

export class Prewarmer {
  readonly #deps: PrewarmDeps;
  /** What a prewarm is doing on a slot (by path), while it holds it. */
  readonly #steps = new Map<string, string>();
  readonly #running = new Map<string, Promise<void>>();
  readonly #aborts = new Set<AbortController>();
  /** Stations being made ready in place (prepareHeld), by path: the job to wait for and how to stop it. */
  readonly #held = new Map<string, Promise<void>>();
  readonly #heldAborts = new Map<string, AbortController>();
  /** Per project: the base the last warm-up resolved, why the last one failed, and the devices warm-ups opened. */
  readonly #bases = new Map<Id, WarmBase>();
  readonly #errors = new Map<Id, string>();
  readonly #devices = new Map<Id, DeviceEntry[]>();

  constructor(deps: PrewarmDeps) {
    this.#deps = deps;
  }

  /**
   * Warm a slot at `sha` (a thread's fork: warm on send) or, without one, at the latest commit of the base branch,
   * then devices at the warm screens of `app` (default: the first web app) or, without a sha, of every app. One at a
   * time per target; never throws.
   */
  prewarm(input: { projectId: Id; sha?: string; app?: string }): Promise<void> {
    const key = `${input.projectId}\0${input.sha ?? ""}\0${input.app ?? ""}`;
    const running = this.#running.get(key);
    if (running) return running;
    const job = this.#run(input)
      .catch((err) => this.#deps.ctx.log.warn("prewarm failed", { error: errorText(err) }))
      .finally(() => this.#running.delete(key));
    this.#running.set(key, job);
    return job;
  }

  stop(): void {
    for (const abort of this.#aborts) abort.abort();
  }

  /** What a prewarm is doing on the checkout at `path` right now. */
  step(path: string): string | null {
    return this.#steps.get(path) ?? null;
  }

  /**
   * Get a station a thread works in ready, where it stands (its code is the thread's: never synced): install when the
   * fingerprint changed, start `app`'s dev servers and, when captures use it and it is down, the local stack. The dev
   * servers come back still in use (`uses`), so they are not stopped as idle while the thread works. Never throws:
   * `error` says what went wrong. One at a time per station; a second call waits for the first and runs again.
   */
  prepareHeld(input: { projectId: Id; path: string; app?: string; stack?: boolean; /** The install is done (or failed): called once. */ onDeps?: () => void }): Promise<{ uses: DevServerUse[]; error: string | null }> {
    const previous = this.#held.get(input.path) ?? Promise.resolve();
    const job = previous.then(() => this.#prepareHeld(input));
    const settled = job.then(() => undefined, () => undefined);
    this.#held.set(input.path, settled);
    void settled.then(() => {
      if (this.#held.get(input.path) === settled) this.#held.delete(input.path);
    });
    return job;
  }

  /** Stop getting the station at `path` ready (its thread left). */
  stopHeld(path: string): void {
    this.#heldAborts.get(path)?.abort();
  }

  async #prepareHeld(input: { projectId: Id; path: string; app?: string; stack?: boolean; onDeps?: () => void }): Promise<{ uses: DevServerUse[]; error: string | null }> {
    const { ctx, worktree, devServers } = this.#deps;
    const path = input.path;
    const uses: DevServerUse[] = [];
    const abort = new AbortController();
    this.#aborts.add(abort);
    this.#heldAborts.set(path, abort);
    const step = (label: string) => {
      this.#steps.set(path, label);
      this.#deps.onChange();
    };
    try {
      const project = ctx.services.projects.get(input.projectId);
      const config = this.#config(project.id);
      if (!config) return { uses, error: "vibeboard.config.json could not be read" };
      const log = (line: string) => ctx.log.debug(`station ${project.slug}: ${line}`);
      const appKey = input.app && config.apps?.[input.app] ? input.app : this.#firstWarmWebApp(project.id, config);
      const app = appKey ? config.apps[appKey] : null;
      const stack = input.stack === false ? Promise.resolve() : this.#stack(project.id, abort.signal, step);
      step("Checking dependencies");
      await worktree.ensure({
        mainRoot: project.root,
        checkout: path,
        config: checkoutConfig(path, config),
        signal: abort.signal,
        log: (line) => {
          log(line);
          if (/running `/.test(line)) step("Installing dependencies");
        },
        beforeInstall: () => devServers.stopCheckout(path),
      });
      input.onDeps?.();
      if (aborted(abort.signal)) throw new Error("The thread left the station.");
      if (app && appKey && app.runner !== "custom") {
        step("Starting the dev server");
        await startServersAt(
          { ctx, devServers },
          { project, config, appKey, app: app as AppConfig, at: path, runDir: path, uses, step: (label) => step(label), say: log, signal: abort.signal, checkAbort: () => { if (aborted(abort.signal)) throw new Error("The thread left the station."); } },
        );
      }
      await stack;
      return { uses, error: null };
    } catch (err) {
      for (const use of uses.splice(0)) use.release();
      if (!aborted(abort.signal)) ctx.log.warn("station: did not get ready", { path, error: errorText(err) });
      return { uses, error: aborted(abort.signal) ? null : errorText(err) };
    } finally {
      input.onDeps?.();
      this.#steps.delete(path);
      this.#aborts.delete(abort);
      if (this.#heldAborts.get(path) === abort) this.#heldAborts.delete(path);
      this.#deps.onChange();
    }
  }

  /** Each slot's commit, install fingerprint, dev servers and readiness; the base, the warm screens and the devices. */
  status(projectId: Id): WarmStatus {
    const { ctx, warm, worktree, devServers } = this.#deps;
    const project = ctx.services.projects.get(projectId);
    const config = this.#config(projectId);
    const install = config?.worktree?.install ?? null;
    const hasServices = Object.keys(config?.services ?? {}).length > 0;
    const count = this.#slotCount(config);
    const servers = devServers.list(project.id);
    const slots = count > 0
      ? warm.slots(project.id, count).map((slot) => {
          const installKey = worktree.installedKey(slot.path);
          const own = servers.filter((d) => d.checkout === slot.path).map((d) => ({ name: d.name, port: d.port, state: (d.state === "up" ? "up" : d.state === "starting" ? "starting" : "down") as "up" | "starting" | "down" }));
          const ready = !slot.busy && slot.sha !== null && (!install || installKey !== null) && own.every((d) => d.state === "up") && (own.length > 0 || !hasServices);
          return { slot: slot.slot, path: slot.path, sha: slot.sha, ref: slot.ref, installKey, devServers: own, busy: slot.busy, ready, step: this.#steps.get(slot.path) ?? null, ...(slot.held ? { held: true } : {}) };
        })
      : [];
    return {
      slots,
      base: this.#bases.get(project.id) ?? null,
      note: config && count === 0 ? noSlotsNote(config) : null,
      error: this.#errors.get(project.id) ?? null,
      screens: config ? this.#screens(project.id, config) : [],
      devices: (this.#devices.get(project.id) ?? []).map((e) => this.#device(e)),
    };
  }

  async #run(input: { projectId: Id; sha?: string; app?: string }): Promise<void> {
    const { ctx } = this.#deps;
    const project = ctx.services.projects.get(input.projectId);
    const config = this.#config(project.id);
    if (!config) return;
    // Warm on send prepares the capture at the end of the turn: with captures off there is nothing to warm for.
    if (input.sha && this.#capturesOff()) return;
    if (!input.sha) this.#errors.delete(project.id);
    if (this.#slotCount(config) > 0) {
      await this.#warmSlot(project, config, input);
      return;
    }
    // No warm checkouts: the devices warm on the main checkout as it is (never synced: it is the owner's). Not for warm
    // on send: the main checkout is not the thread's fork, and the turn-end capture would end the session anyway.
    if (input.sha) return;
    await this.#warmDevices(project, config, project.root, input);
  }

  /** Take a slot, sync it, install, start the dev servers and the stack; once it is ready, open the devices on it. */
  async #warmSlot(project: Project, config: VibeBoardConfig, input: { projectId: Id; sha?: string; app?: string }): Promise<void> {
    const { ctx, warm, worktree, devServers } = this.#deps;
    const slots = this.#slotCount(config);
    // The dev servers of the app the warm-up is for: the commented app, else the first web app with a warm screen.
    const appKey = input.app && config.apps?.[input.app] ? input.app : this.#firstWarmWebApp(project.id, config);
    const app = appKey ? config.apps[appKey] : null;
    const abort = new AbortController();
    this.#aborts.add(abort);
    const log = (line: string) => ctx.log.debug(`prewarm ${project.slug}: ${line}`);
    let path: string | null = null;
    const uses: DevServerUse[] = [];
    const step = (label: string) => {
      if (path) this.#steps.set(path, label);
      this.#deps.onChange();
    };
    const branch = project.baseBranch;
    const lease = await warm
      .acquire({
        projectId: project.id,
        mainRoot: project.root,
        source: project.root,
        sha: input.sha,
        // No sha: the latest commit of the base branch, fetched into vibeboard's own ref (never the owner's branches).
        resolveSha: input.sha
          ? undefined
          : async () => {
              step(`Fetching ${branch}`);
              const base = await resolveBase({ procs: warm.procs, root: project.root, projectId: project.id, branch, signal: abort.signal });
              if (aborted(abort.signal)) throw new Error("A capture needs the slot.");
              this.#bases.set(project.id, base);
              if (base.note) log(base.note);
              step(`Syncing to ${branch} @${base.sha.slice(0, 7)}`);
              return base.sha;
            },
        ref: input.sha ? "thread fork" : branch,
        preferRef: input.sha ? undefined : branch,
        onSlot: (at) => {
          path = at;
          step(input.sha ? "Syncing the code" : `Fetching ${branch}`);
        },
        slots,
        log,
        signal: abort.signal,
        yieldSlot: () => abort.abort(),
      })
      .catch((err) => {
        // Asked to let go (a capture needs the slot): a stop, not a failure to report.
        if (aborted(abort.signal)) log("stopped: a capture needs the slot");
        else {
          ctx.log.warn(`prewarm: could not sync a warm checkout for ${project.slug}`, { error: errorText(err) });
          if (!input.sha) this.#errors.set(project.id, errorText(err));
        }
        return null;
      });
    if (!lease) {
      if (path) this.#steps.delete(path);
      this.#aborts.delete(abort);
      this.#deps.onChange();
      return;
    }
    path = lease.path;
    try {
      const stack = this.#stack(project.id, abort.signal, step);
      step("Checking dependencies");
      await worktree.ensure({
        mainRoot: project.root,
        checkout: lease.path,
        config,
        signal: abort.signal,
        log: (line) => {
          log(line);
          if (/running `/.test(line)) step("Installing dependencies");
        },
        beforeInstall: () => devServers.stopCheckout(lease.path),
      });
      if (aborted(abort.signal)) return;
      if (app && appKey) {
        step("Starting the dev server");
        await startServersAt(
          { ctx, devServers },
          { project, config, appKey, app: app as AppConfig, at: lease.path, runDir: lease.path, uses, step: (label) => step(label), say: log, signal: abort.signal, checkAbort: () => { if (aborted(abort.signal)) throw new Error("A capture needs the slot."); } },
        );
      }
      await stack;
      if (aborted(abort.signal)) return;
      // Opened while the slot is still held, so no capture syncs it under the sessions as they start.
      step("Opening the warm screens");
      // A warm-up at the base replaces the base warm-up held on another slot (an older commit of the branch).
      const others = input.sha ? [] : warm.slots(project.id, slots).filter((s) => s.path !== lease.path && s.ref === branch).map((s) => s.path);
      await this.#warmDevices(project, config, lease.path, input, others);
    } catch (err) {
      if (aborted(abort.signal)) log("stopped: a capture needs the slot");
      else {
        ctx.log.warn(`prewarm: ${project.slug} did not get ready`, { error: errorText(err) });
        if (!input.sha) this.#errors.set(project.id, errorText(err));
      }
    } finally {
      for (const use of uses) use.release();
      this.#steps.delete(lease.path);
      this.#aborts.delete(abort);
      lease.release();
      this.#deps.onChange();
    }
  }

  /**
   * Open a device at each warm screen of the apps a warm-up is for: warm on send, the commented app (else the first web
   * app); otherwise every app. Apps that cannot (custom runner, Android, no screen yet) get a skipped entry with the reason.
   */
  async #warmDevices(project: Project, config: VibeBoardConfig, checkout: string, input: { sha?: string; app?: string }, others: string[] = []): Promise<void> {
    const host = this.#deps.sessions;
    if (!host) return;
    const apps = input.sha ? [input.app && config.apps?.[input.app] ? input.app : firstWebApp(config)].filter((k): k is string => !!k) : Object.keys(config.apps ?? {});
    const flows = this.#flows(project.id);
    const screens = boardScreens(this.#deps.ctx.db, project.id);
    const accounts = warmAccounts(this.#deps.ctx.home, config, project.id);
    const byApp = new Map<string, DeviceEntry[]>(apps.map((k) => [k, []]));
    const plans: { appKey: string; app: AppConfig; chosen: WarmScreenPick[] }[] = [];
    for (const appKey of apps) {
      const app = config.apps[appKey];
      const skip = (reason: string) => byApp.get(appKey)!.push({ app: appKey, platform: app.platform, screenId: "", screenTitle: "", role: null, roleTitle: null, runId: null, tableId: null, tableName: null, reason });
      const why = cannotWarm(app);
      if (why) {
        skip(why);
        continue;
      }
      const ws = warmScreensOf({ db: this.#deps.ctx.db, projectId: project.id, appKey, app, flows, screens, accounts });
      if (!ws.chosen.length) skip(ws.note ?? "No flow reaches a screen yet");
      else plans.push({ appKey, app, chosen: ws.chosen });
    }
    // Sessions this checkout holds at picks no longer chosen (the owner changed the warm screens), and those of an
    // earlier base warm-up on another slot, give their tables up.
    await host.endStaleWarm?.({ projectId: project.id, checkout, apps: plans.map((p) => ({ appKey: p.appKey, keep: p.chosen })), others });
    // Tables go one per app first: round n opens each app's n-th pick, so a second app is not left without a device
    // when the first one's picks could fill every table of the platform.
    const wanted = new Map<Platform, number>();
    for (const p of plans) wanted.set(p.app.platform, (wanted.get(p.app.platform) ?? 0) + p.chosen.length);
    const failed = new Set<string>();
    const rounds = Math.max(0, ...plans.map((p) => p.chosen.length));
    for (let n = 0; n < rounds; n++) {
      for (const { appKey, app, chosen } of plans) {
        const screen = chosen[n];
        if (!screen || failed.has(appKey)) continue;
        try {
          const results = await host.startWarmSessions({ projectId: project.id, appKey, checkout, screens: [screen], wanted: wanted.get(app.platform) });
          for (const r of results) byApp.get(appKey)!.push({ app: appKey, platform: app.platform, ...r });
        } catch (err) {
          // Tried and failed (no tables could be made, say): named after its screen, so it counts as a failure, not
          // "cannot warm"; the app's other picks would fail the same way.
          failed.add(appKey);
          byApp.get(appKey)!.push({ app: appKey, platform: app.platform, screenId: screen.screenId, screenTitle: screen.title, role: screen.role, roleTitle: screen.roleTitle, runId: null, tableId: null, tableName: null, reason: errorText(err) });
        }
      }
    }
    const fresh = [...byApp.values()].flat();
    // The apps warmed now replace their earlier entries, except sessions of those still holding a table.
    const warmed = new Set(apps);
    const ids = new Set(fresh.map((e) => e.runId).filter(Boolean));
    const kept = (this.#devices.get(project.id) ?? []).filter((e) => !warmed.has(e.app) || (e.runId && !ids.has(e.runId) && this.#device(e).state !== "ended" && this.#device(e).state !== "failed"));
    this.#devices.set(project.id, [...kept, ...fresh]);
    this.#deps.onChange();
  }

  #device(e: DeviceEntry): WarmDevice {
    const base = { app: e.app, platform: e.platform, tableId: e.tableId, tableName: e.tableName, screenId: e.screenId, screenTitle: e.screenTitle, role: e.role, roleTitle: e.roleTitle, runId: e.runId };
    if (!e.runId) return { ...base, state: "skipped", step: null, reason: e.reason, ...(e.noTable ? { noTable: true } : {}) };
    const run = this.#deps.sessions?.warmRun(e.runId) ?? null;
    if (!run) return { ...base, state: "ended", step: null, reason: null };
    if (ACTIVE_RUN_STATUSES.includes(run.status)) return run.interactive ? { ...base, state: "ready", step: null, reason: null } : { ...base, state: "starting", step: run.progress.step, reason: null };
    return { ...base, state: run.status === "failed" ? "failed" : "ended", step: null, reason: run.error };
  }

  /** The first web app (not a custom runner) with a warm screen, else the first web app. */
  #firstWarmWebApp(projectId: Id, config: VibeBoardConfig): string | undefined {
    const warmable = this.#screens(projectId, config).filter((ws) => ws.platform === "web" && ws.chosen.length > 0).map((ws) => ws.app);
    return warmable.find((k) => config.apps[k].runner !== "custom") ?? firstWebApp(config);
  }

  #screens(projectId: Id, config: VibeBoardConfig): WarmScreens[] {
    const flows = this.#flows(projectId);
    const screens = boardScreens(this.#deps.ctx.db, projectId);
    const accounts = warmAccounts(this.#deps.ctx.home, config, projectId);
    return Object.entries(config.apps ?? {}).map(([appKey, app]) => {
      const ws = warmScreensOf({ db: this.#deps.ctx.db, projectId, appKey, app, flows, screens, accounts });
      const why = cannotWarm(app);
      // An app that cannot hold a device has no warm screen (so it never blocks the onboarding row).
      return why ? { ...ws, chosen: [], note: why } : ws;
    });
  }

  /** Start the local stack when captures use it and its containers are down. Never throws. */
  async #stack(projectId: Id, signal: AbortSignal, step: (label: string) => void): Promise<void> {
    const api = this.#deps.ctx.services.localEnv;
    if (!api?.start) return;
    try {
      const status = await api.status(projectId);
      if (!status.useForCaptures || status.plan.compose.length === 0 || status.running || status.services.some((s) => s.state === "running") || !status.plan.up) return;
      if (aborted(signal)) return;
      step("Starting the local stack");
      await api.start(projectId, "up");
      await api.idle?.(projectId);
    } catch (err) {
      this.#deps.ctx.log.warn("prewarm: could not start the local stack", { error: (err as Error).message });
    }
  }

  /** Warm slots exist for projects whose runs install (execute.ts); 0 without an install or with worktree.warm false. */
  #slotCount(config: VibeBoardConfig | null): number {
    if (!config?.worktree?.install) return 0;
    let settings: ReturnType<Ctx["services"]["settings"]["get"]> | null = null;
    try {
      settings = this.#deps.ctx.services.settings.get();
    } catch {
      // No settings service (tests, startup): the warm slots as before stations.
    }
    return slotCount(config, settings, this.#deps.tables.rows().filter((r) => r.platform === "web").length);
  }

  #flows(projectId: Id): Flow[] {
    try {
      return this.#deps.ctx.services.board.flows(projectId);
    } catch {
      return [];
    }
  }

  #capturesOff(): boolean {
    try {
      return this.#deps.ctx.services.settings.get().t3.captureOnTurnEnd === false;
    } catch {
      return false;
    }
  }

  #config(projectId: Id): VibeBoardConfig | null {
    try {
      return this.#deps.ctx.services.projects.config(projectId);
    } catch {
      return null;
    }
  }
}

/**
 * The config to prepare a station's checkout with: the checkout's own vibeboard.config.json when it reads, so a
 * thread that fixed `worktree.install` gets its fix before the try is applied; else the project's config.
 */
export function checkoutConfig(checkout: string, fallback: VibeBoardConfig): VibeBoardConfig {
  try {
    const read = parseConfigText(readFileSync(join(checkout, CONFIG_FILE), "utf8"));
    return read.config ?? fallback;
  } catch {
    return fallback;
  }
}

function firstWebApp(config: VibeBoardConfig): string | undefined {
  return Object.keys(config.apps ?? {}).find((k) => config.apps[k].platform === "web" && config.apps[k].runner !== "custom");
}

/** Why an app warms no device, or null when it can. */
function cannotWarm(app: AppConfig): string | null {
  if (app.runner === "custom") return `${app.title} runs a custom command: no device to warm`;
  if (app.platform === "android") return "Android devices are not supported yet";
  return null;
}

function noSlotsNote(config: VibeBoardConfig): string {
  const why = config.worktree?.warm === false ? "warm checkouts are off (worktree.warm is false)" : "no warm checkouts (worktree.install is not set)";
  return `${why[0].toUpperCase()}${why.slice(1)}: devices warm on the main checkout as it is.`;
}
