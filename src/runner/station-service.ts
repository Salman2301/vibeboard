// ctx.services.runner.stations: the stations as the rest of the daemon uses them. The git mechanics are in
// stations.ts; this file adds what makes a station ready (dependencies, dev servers, the Docker stack), keeps a
// working thread's dev servers from being stopped as idle, and puts the whole chain together for the UI:
// code, dependencies, dev servers, stack and devices, one line each.
//
// The local stack is kept warm: when a thread moves into a station, and every minute while a thread works, the
// project's stack is started when it is down (Docker itself too, when it can be started without sudo). Only for a
// project whose captures use the local stack, and never against the owner: a stack the owner stopped stays stopped.
import { existsSync } from "node:fs";
import { join } from "node:path";
import type { Ctx } from "../core/context.ts";
import type { VibeBoardConfig } from "../shared/config.ts";
import type { LocalEnvStatus } from "../shared/localenv.ts";
import type { ClaimResult, ResumeResult, StationLink, StationPhase, StationRecord, StationsApi, StationStack, StationsView, StationThread, StationView } from "../shared/stations.ts";
import type { Id, Platform, Task } from "../shared/types.ts";
import type { DevServerManager, DevServerUse } from "./devservers.ts";
import type { Prewarmer } from "./prewarm.ts";
import type { ProcessAdapter } from "./procs.ts";
import { sh } from "./procs.ts";
import { stationMax, type Stations } from "./stations.ts";
import type { WarmCheckouts } from "./warm.ts";
import { depsDirOf, installKey, type WorktreeSetup } from "./worktree.ts";

/** Task states in which the thread's turn is under way (its station must stay ready). */
const LIVE_STATES: readonly Task["state"][] = ["sending", "preparing", "working", "needs-you", "capturing"];
const KEEPER_MS = 60_000;
const DOCKER_WAIT_MS = 120_000;
/** Commands that start Docker without asking for a password (from DockerStatus.hints). */
const SAFE_DOCKER_START = [/^open -a ("[\w .]+"|[\w.]+)$/, /^colima start$/, /^podman machine start$/, /^systemctl --user start docker-desktop$/];

export interface StationServiceDeps {
  ctx: Ctx;
  procs: ProcessAdapter;
  stations: Stations;
  warm: WarmCheckouts;
  prewarmer: Prewarmer;
  worktree: WorktreeSetup;
  devServers: DevServerManager;
  /** The devices in use on a checkout right now: a capture's table, a warm-up's held screen. */
  devicesAt(projectId: Id, path: string): { table: string; platform: Platform; text: string; capturing: boolean }[];
  /** The views changed. */
  onChange(projectId: Id): void;
  /** How often Docker is asked whether it is up, after it was started (tests shorten it). */
  dockerPollMs?: number;
}

export class StationService implements StationsApi {
  readonly #deps: StationServiceDeps;
  /** Dev servers kept in use for a station's working thread, by path. */
  readonly #uses = new Map<string, DevServerUse[]>();
  readonly #freed = new Set<(projectId: Id) => void>();
  /** What the keeper is doing for a project's stack right now. */
  readonly #stackSteps = new Map<Id, string>();
  readonly #stackJobs = new Map<Id, Promise<void>>();
  #timer: NodeJS.Timeout | null = null;

  constructor(deps: StationServiceDeps) {
    this.#deps = deps;
  }

  // ---------------------------------------------------------------- lifecycle

  start(): void {
    this.#timer = setInterval(() => void this.#keepWarm(), KEEPER_MS);
    this.#timer.unref();
    const first = setTimeout(() => void this.#keepWarm(), 5_000);
    first.unref();
  }

  stop(): void {
    if (this.#timer) clearInterval(this.#timer);
    this.#timer = null;
    for (const uses of this.#uses.values()) for (const use of uses) use.release();
    this.#uses.clear();
  }

  /** A station came free: tell whoever waits for one. */
  freed(projectId: Id): void {
    for (const listener of [...this.#freed]) {
      try {
        listener(projectId);
      } catch (err) {
        this.#deps.ctx.log.warn("stations: a listener failed", { error: (err as Error).message });
      }
    }
    this.#deps.onChange(projectId);
  }

  onFreed(listener: (projectId: Id) => void): () => void {
    this.#freed.add(listener);
    return () => this.#freed.delete(listener);
  }

  // ---------------------------------------------------------------- the api

  max(projectId: Id): number {
    return stationMax(this.#config(projectId), this.#settings());
  }

  record(taskId: Id): StationRecord | null {
    return this.#deps.stations.record(taskId);
  }

  records(projectId?: Id): StationRecord[] {
    return this.#deps.stations.all(projectId);
  }

  async claim(input: { projectId: Id; taskId: Id; sha: string; branch: string; parkable?: Id[]; label?: string }): Promise<ClaimResult> {
    const project = this.#deps.ctx.services.projects.get(input.projectId);
    const max = this.max(project.id);
    if (max < 1) return { ok: false, holders: [] };
    const res = await this.#deps.stations.claim({ ...input, root: project.root, max });
    if (res.ok && res.parked) this.#left(res.record.path);
    this.#deps.onChange(project.id);
    return res;
  }

  async park(taskId: Id): Promise<StationRecord> {
    const rec = await this.#deps.stations.park(taskId);
    this.#left(rec.path);
    return rec;
  }

  async resume(input: { taskId: Id; parkable?: Id[] }): Promise<ResumeResult> {
    const rec = this.#deps.stations.record(input.taskId);
    if (!rec) throw new Error(`thread ${input.taskId} has no station`);
    const project = this.#deps.ctx.services.projects.get(rec.projectId);
    const res = await this.#deps.stations.resume({ ...input, root: project.root });
    if (res.ok && res.parked) this.#left(rec.path);
    this.#deps.onChange(project.id);
    return res;
  }

  async release(taskId: Id, opts: { saved?: boolean } = {}): Promise<boolean> {
    const rec = this.#deps.stations.record(taskId);
    if (rec?.state === "attached") this.#left(rec.path);
    return this.#deps.stations.release(taskId, opts);
  }

  /** The thread at `path` left: stop getting the station ready for it, and let its dev servers idle out. */
  #left(path: string): void {
    this.#deps.prewarmer.stopHeld(path);
    for (const use of this.#uses.get(path) ?? []) use.release();
    this.#uses.delete(path);
  }

  async prepare(taskId: Id, opts: { app?: string; onDeps?: () => void } = {}): Promise<string | null> {
    const rec = this.#deps.stations.record(taskId);
    if (!rec || rec.state !== "attached") {
      opts.onDeps?.();
      return null;
    }
    const [res] = await Promise.all([this.#deps.prewarmer.prepareHeld({ projectId: rec.projectId, path: rec.path, app: opts.app, stack: false, onDeps: opts.onDeps }), this.ensureStack(rec.projectId)]);
    // The thread may have left while this ran: its dev servers are not kept for whoever came next.
    const still = this.#deps.stations.record(taskId);
    const old = this.#uses.get(rec.path) ?? [];
    if (still?.state === "attached" && still.path === rec.path) this.#uses.set(rec.path, res.uses);
    else for (const use of res.uses) use.release();
    for (const use of old) use.release();
    this.#deps.onChange(rec.projectId);
    return res.error;
  }

  rest(taskId: Id): void {
    const rec = this.#deps.stations.record(taskId);
    if (!rec) return;
    for (const use of this.#uses.get(rec.path) ?? []) use.release();
    this.#uses.delete(rec.path);
  }

  step(taskId: Id): string | null {
    const rec = this.#deps.stations.record(taskId);
    if (!rec || rec.state !== "attached") return null;
    return this.#stepAt(rec.projectId, rec.path);
  }

  #stepAt(projectId: Id, path: string): string | null {
    return this.#deps.stations.step(path) ?? this.#deps.prewarmer.step(path) ?? this.#stackSteps.get(projectId) ?? null;
  }

  // ---------------------------------------------------------------- the local stack, kept warm

  /**
   * Start the project's local stack when captures use it and it is down, and Docker first when it is not running
   * (only with a command that needs no password). Leaves a stack the owner stopped alone, unless `byOwner` (the
   * owner pressed Start). Never throws; one at a time per project.
   */
  ensureStack(projectId: Id, byOwner = false): Promise<void> {
    const running = this.#stackJobs.get(projectId);
    if (running) return running;
    const job = this.#ensureStack(projectId, byOwner)
      .catch((err) => this.#deps.ctx.log.warn("stations: could not start the local stack", { projectId, error: (err as Error).message }))
      .finally(() => {
        this.#stackJobs.delete(projectId);
        if (this.#stackSteps.delete(projectId)) this.#deps.onChange(projectId);
      });
    this.#stackJobs.set(projectId, job);
    return job;
  }

  async #ensureStack(projectId: Id, byOwner: boolean): Promise<void> {
    const api = this.#deps.ctx.services.localEnv;
    if (!api?.start) return;
    if (!byOwner && this.#settings()?.stations?.keepStackWarm === false) return;
    let status = await api.status(projectId, byOwner ? { fresh: true } : undefined);
    if (!wantsStack(status) || status.adopted || status.running) return;
    // Stopped by the owner (the last thing done to it was a successful stop): theirs to start again.
    if (!byOwner && status.last?.action === "down" && status.last.ok) return;
    const step = (label: string) => {
      this.#stackSteps.set(projectId, label);
      this.#deps.onChange(projectId);
    };
    if (!status.docker.running) {
      const command = status.docker.installed ? status.docker.hints.map((h) => h.command).find((c): c is string => !!c && SAFE_DOCKER_START.some((re) => re.test(c))) : undefined;
      if (!command) return;
      step("Starting Docker");
      // -g: in the background, so the owner's window keeps the focus.
      const res = await sh(this.#deps.procs, command.replace(/^open -a /, "open -g -a "), { cwd: this.#deps.ctx.home, timeoutMs: 60_000 });
      if (res.code !== 0) return;
      const until = Date.now() + DOCKER_WAIT_MS;
      while (Date.now() < until) {
        await new Promise((r) => setTimeout(r, this.#deps.dockerPollMs ?? 3000));
        status = await api.status(projectId, { fresh: true });
        if (status.docker.running) break;
      }
      if (!status.docker.running) return;
    }
    // Docker runs but does not answer: `up` would hang on it as `ps` did. Leave it; the line says why.
    if (status.servicesUnknown) return;
    const total = status.services.length;
    const up = status.services.filter((s) => s.state === "running").length;
    if (total > 0 && up === total) return;
    step("Starting the local stack");
    await api.start(projectId, "up");
    await api.idle?.(projectId);
  }

  /** Every minute: the stack of each project with a thread at work is started again when it went down. */
  async #keepWarm(): Promise<void> {
    const projects = new Set<Id>();
    for (const rec of this.#deps.stations.all()) {
      if (rec.state !== "attached") continue;
      const task = this.#task(rec.taskId);
      if (task && LIVE_STATES.includes(task.state)) projects.add(rec.projectId);
    }
    for (const projectId of projects) await this.ensureStack(projectId);
  }

  async stack(projectId: Id): Promise<StationStack> {
    const off = (text: string): StationStack => ({ state: "off", text, services: [], action: null });
    const api = this.#deps.ctx.services.localEnv;
    if (!api) return off("No local stack");
    let status: LocalEnvStatus;
    try {
      status = await api.status(projectId, { recent: true });
    } catch {
      return off("No local stack");
    }
    if (!status.plan.compose.length && !status.plan.up) return off("No local stack");
    if (!status.useForCaptures) return off("Local stack not used for captures");
    const starting = this.#stackSteps.get(projectId);
    if (!status.docker.running) {
      if (starting) return { state: "starting", text: starting, services: [], action: null };
      return { state: "no-docker", text: status.docker.problem ?? "Docker is not running", services: [], action: "start-docker" };
    }
    const stack = await api.stack(projectId).catch(() => null);
    const unknown = stack?.dockerUnresponsive ?? (stack?.services.length ? null : (status.servicesUnknown ?? null));
    if (unknown && !starting) return { state: "unknown", text: unknown, services: [], action: null };
    const services = stack?.services.length
      ? stack.services.map((s) => ({ name: s.service, state: s.state, port: s.ports[0]?.host ?? null }))
      : status.services.map((s) => ({ name: s.service, state: s.state, port: null as number | null }));
    const up = services.filter((s) => s.state === "running").length;
    if (starting || status.running?.action === "up") return { state: "starting", text: starting ?? "Starting the local stack", services, action: null };
    if (!services.length || up === 0) return { state: "down", text: "The local stack is down", services, action: status.adopted ? null : "start" };
    if (up < services.length) return { state: "partial", text: `${up} of ${services.length} services up`, services, action: status.adopted ? null : "start" };
    return { state: "up", text: stack?.line || `${up} ${up === 1 ? "service" : "services"} up`, services, action: null };
  }

  /** The owner's Start on the stack line: Docker when it is not running, then the stack. */
  startStack(projectId: Id): Promise<void> {
    return this.ensureStack(projectId, true);
  }

  // ---------------------------------------------------------------- the view

  async view(projectId: Id): Promise<StationsView> {
    const { ctx, stations, warm } = this.#deps;
    const project = ctx.services.projects.get(projectId);
    const config = this.#config(projectId);
    const max = stationMax(config, this.#settings());
    const records = stations.all(projectId);
    // Every station the project may have, and any beyond that a thread is still in (the limit was lowered since).
    const count = Math.max(max, ...records.map((r) => r.slot + 1), 0);
    const slots = count > 0 ? warm.slots(projectId, count) : [];
    const [list, stack] = await Promise.all([Promise.all(slots.map((slot) => this.#station(projectId, config, slot, records))), this.stack(projectId)]);
    const waiting = this.#tasks(projectId)
      .filter((t) => t.station?.desk?.state === "waiting")
      .sort((a, b) => a.createdAt.localeCompare(b.createdAt))
      .map((t) => threadOf(t, t.createdAt));
    return { projectId, slug: project.slug, name: project.name, enabled: max > 0, max, stations: list, waiting, stack };
  }

  async #station(projectId: Id, config: VibeBoardConfig | null, slot: { slot: number; path: string; busy: boolean; sha: string | null; ref: string | null }, records: StationRecord[]): Promise<StationView> {
    const { stations, devServers } = this.#deps;
    const path = slot.path;
    const head = await stations.head(path).catch(() => null);
    const holder = records.find((r) => r.state === "attached" && r.slot === slot.slot) ?? null;
    const task = holder ? this.#task(holder.taskId) : null;
    const thread = holder ? (task ? threadOf(task, holder.since) : unknownThread(holder)) : null;
    const parked = records
      .filter((r) => r.state === "parked" && r.slot === slot.slot)
      .map((r) => {
        const t = this.#task(r.taskId);
        return t ? threadOf(t, r.since) : unknownThread(r);
      });
    const step = this.#stepAt(projectId, path);
    const devices = this.#deps.devicesAt(projectId, path);
    const servers = devServers
      .list(projectId)
      .filter((d) => d.checkout === path)
      .map((d) => ({ name: d.name, port: d.port, url: d.url, state: (d.state === "up" ? "up" : d.state === "starting" ? "starting" : "down") as "up" | "starting" | "down" }));
    const capturing = devices.some((d) => d.capturing);
    let phase: StationPhase;
    if (!head) phase = "empty";
    else if (step) phase = "preparing";
    else if (capturing || task?.state === "capturing") phase = "capturing";
    else if (task && LIVE_STATES.includes(task.state)) phase = "working";
    else phase = holder ? "held" : "free";
    const what = head ? (head.branch ?? slot.ref ?? head.sha.slice(0, 7)) : null;
    let line: string;
    if (!head) line = "Made when a thread needs it";
    else if (step) line = thread ? `#${thread.number} · ${lower(step)}` : step;
    else if (thread) line = `#${thread.number} · ${thread.line ?? thread.title}`;
    else line = capturing ? `${what} · capturing` : `${what} · free`;
    return {
      n: slot.slot + 1,
      path,
      phase,
      line,
      thread,
      parked,
      code: { branch: head?.branch ?? null, ref: head && !head.branch ? slot.ref : null, sha: head?.sha ?? null },
      deps: await this.#depsLink(config, path, !!head, step),
      servers,
      devices: devices.map(({ table, platform, text }) => ({ table, platform, text })),
      step,
    };
  }

  async #depsLink(config: VibeBoardConfig | null, path: string, made: boolean, step: string | null): Promise<StationLink> {
    const install = config?.worktree?.install;
    if (!made) return { state: "off", text: "Not made yet" };
    if (!install) return depsDirOf(path) ? { state: "ok", text: "Installed (by hand: no install command is set)" } : { state: "off", text: "No install command" };
    if (step && /install|dependenc/i.test(step)) return { state: "busy", text: step };
    const installed = this.#deps.worktree.installedKey(path);
    if (!installed || !depsDirOf(path)) return { state: "down", text: "Not installed yet" };
    const current = await installKey(path, install, config?.worktree?.node ?? null).catch(() => null);
    return current === installed ? { state: "ok", text: "Installed" } : { state: "warn", text: "Out of date: installs before the next capture" };
  }

  // ---------------------------------------------------------------- helpers

  #config(projectId: Id): VibeBoardConfig | null {
    try {
      return this.#deps.ctx.services.projects.config(projectId);
    } catch {
      return null;
    }
  }

  #settings() {
    try {
      return this.#deps.ctx.services.settings.get();
    } catch {
      return null;
    }
  }

  #task(taskId: Id): Task | null {
    try {
      return this.#deps.ctx.services.tasks.get(taskId);
    } catch {
      return null;
    }
  }

  #tasks(projectId: Id): Task[] {
    try {
      return this.#deps.ctx.services.tasks.list(projectId, { state: ["sending"] });
    } catch {
      return [];
    }
  }
}

/** The project has a stack to start, and its captures use it. */
function wantsStack(status: LocalEnvStatus): boolean {
  return status.useForCaptures && !!status.plan.up;
}

const lower = (text: string): string => (text ? text[0].toLowerCase() + text.slice(1) : text);

function threadOf(task: Task, since: string): StationThread {
  return { taskId: task.id, number: task.number, title: task.title, state: task.state, line: task.station?.text ?? null, since };
}

/** A record whose task cannot be read (the tasks module is not up, or the task is gone). */
function unknownThread(rec: StationRecord): StationThread {
  return { taskId: rec.taskId, number: 0, title: rec.branch ?? rec.taskId, state: "working", line: null, since: rec.since };
}
