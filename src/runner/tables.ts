// Tables are machine-wide device slots: iOS tables are simulators vibeboard creates
// (vibeboard-ios-<n>), web tables are virtual browser slots. This file owns the
// device_tables rows and the device side of a run: boot, the pinned status bar, the dev
// build and its native fingerprint, device setup steps, thumbnails and driver processes.
import { existsSync } from "node:fs";
import { cp, mkdir, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import { basename, join, resolve } from "node:path";
import type { DatabaseSync } from "node:sqlite";
import { HttpError, type Logger } from "../core/context.ts";
import { fillTemplate, newId, now, parseJson, sha256 } from "../core/util.ts";
import type { AppConfig } from "../shared/config.ts";
import type { DeviceState, Id, Lease, Platform, Table } from "../shared/types.ts";
import { classifyDrivers, killLeftoverDrivers, Simctl, type SimDevice } from "./ios.ts";
import { maestroArgs, maestroBin, maestroEnv } from "./maestro.ts";
import { listProcesses, sh, tailLines, type ProcessAdapter, type ProcessInfo } from "./procs.ts";
import { deleteTable, insertTable, tableRow, tableRows, updateTable, type Installed, type TableRow } from "./store.ts";

export interface TableDeps {
  db: DatabaseSync;
  home: string;
  procs: ProcessAdapter;
  simctl: Simctl;
  log: Logger;
  /** Table rows or device states changed. */
  onChange: () => void;
}

export interface PrepareInput {
  row: TableRow;
  projectId: Id;
  checkout: string;
  mainRoot: string;
  app: AppConfig;
  /** Template variables (services, bundler, checkout…); udid and deviceName are added. */
  vars: Record<string, unknown>;
  /** Env passed to device setup flows (same as the run's flows). */
  env: Record<string, string>;
  /** Where the device is pointed for this run (Metro or the web server URL). */
  pointedAt: string | null;
  log: (line: string) => void;
  step: (label: string) => void;
  signal: AbortSignal;
  onSpawn: (pid: number) => void;
}

const THUMB_TTL_MS = 3000;
const FINGERPRINT_TIMEOUT_MS = 5 * 60_000;
const SETUP_TIMEOUT_MS = 10 * 60_000;
const FOREIGN_WAIT_MS = 30_000;

export const NATIVE_CHANGE = "native change: dev build required";

export class TableManager {
  readonly simctl: Simctl;
  private readonly deps: TableDeps;
  private readonly thumbs = new Map<Id, { at: number; png: Buffer | null }>();
  private readonly thumbJobs = new Map<Id, Promise<Buffer | null>>();
  /** Process groups vibeboard started on each table (this and earlier runs), to tell our drivers from foreign ones. */
  private readonly groups = new Map<Id, Set<number>>();
  private deviceSignature = "";

  constructor(deps: TableDeps) {
    this.deps = deps;
    this.simctl = deps.simctl;
  }

  private get db(): DatabaseSync {
    return this.deps.db;
  }

  rows(): TableRow[] {
    return tableRows(this.db);
  }

  get(id: Id): TableRow {
    const row = tableRow(this.db, id);
    if (!row) throw new HttpError(404, "Table not found.", "not_found");
    return row;
  }

  toTable(row: TableRow, lease: Lease | null): Table {
    const devices = row.platform === "ios" ? this.simctl.peek() : null;
    const device = row.udid && devices ? devices.get(row.udid) : undefined;
    let state: DeviceState = "unknown";
    if (row.platform === "web") state = "booted";
    else if (devices) state = device ? device.state : "missing";
    return {
      id: row.id,
      platform: row.platform,
      name: row.name,
      device: { name: row.device_name, udid: row.udid, runtime: row.runtime, state },
      projectId: row.project_id,
      health: state === "missing" ? "missing" : row.health,
      healthReason: state === "missing" ? "The simulator no longer exists." : row.health_reason,
      installed: parseJson<Installed>(row.installed, {}),
      lease,
      pointedAt: row.pointed_at,
      thumbnailAt: this.thumbs.get(row.id)?.png ? new Date(this.thumbs.get(row.id)!.at).toISOString() : null,
    };
  }

  /** Reload simulator states; marks missing simulators. Returns true when anything visible changed. */
  async refreshDevices(maxAgeMs?: number): Promise<boolean> {
    const ios = this.rows().filter((r) => r.platform === "ios");
    if (!ios.length) return false;
    const devices = await this.simctl.devices(maxAgeMs);
    if (!devices.size) return false;
    let changed = false;
    for (const row of ios) {
      const present = !!row.udid && devices.has(row.udid);
      if (!present && row.health !== "missing") {
        updateTable(this.db, row.id, { health: "missing", health_reason: "The simulator no longer exists." });
        changed = true;
      } else if (present && row.health === "missing") {
        updateTable(this.db, row.id, { health: "ok", health_reason: null });
        changed = true;
      }
    }
    const signature = ios.map((r) => `${r.id}:${(r.udid && devices.get(r.udid)?.state) ?? "missing"}`).join(",");
    if (signature !== this.deviceSignature) {
      this.deviceSignature = signature;
      changed = true;
    }
    return changed;
  }

  /** Create `count` tables. iOS: `xcrun simctl create vibeboard-ios-<n> <deviceType> <runtime>`. */
  async create(input: { platform: Platform; count: number; deviceType?: string | null; runtime?: string | null; projectId?: Id | null; namePrefix?: string | null }): Promise<TableRow[]> {
    const count = Math.floor(input.count);
    if (!(count >= 1 && count <= 8)) throw new HttpError(400, "count must be between 1 and 8.", "bad_request");
    if (input.platform === "android") throw new HttpError(400, "Android tables are not supported yet: vibeboard drives iOS simulators and browsers.", "unsupported");
    if (input.platform === "web") return this.createWebSlots(count, input.projectId ?? null);
    if (process.platform !== "darwin") throw new HttpError(400, "iOS tables need macOS with Xcode.", "unsupported");
    const newest = await this.simctl.newestIosRuntime().catch((err: Error) => {
      throw new HttpError(409, err.message, "no_runtime");
    });
    const runtime = input.runtime || newest.runtime;
    const deviceType = input.deviceType || newest.defaultDeviceType;
    if (!deviceType) throw new HttpError(400, "No iPhone device type found for the newest runtime: pass deviceType.", "bad_request");
    const prefix = input.namePrefix || "vibeboard-ios-";
    const created: TableRow[] = [];
    for (let i = 0; i < count; i++) {
      const name = this.nextName("ios", prefix);
      let udid: string;
      try {
        udid = await this.simctl.create(name, deviceType, runtime);
      } catch (err) {
        if (created.length) this.deps.onChange();
        throw new HttpError(409, (err as Error).message, "simctl_failed");
      }
      const id = insertTable(this.db, { platform: "ios", name, deviceName: name, udid, runtime, projectId: input.projectId ?? null });
      created.push(this.get(id));
      this.deps.log.info(`table ${name} created (${udid}, ${runtime})`);
    }
    this.deps.onChange();
    return created;
  }

  private createWebSlots(count: number, projectId: Id | null): TableRow[] {
    const created: TableRow[] = [];
    for (let i = 0; i < count; i++) {
      const name = this.nextName("web", "vibeboard-web-");
      const id = insertTable(this.db, { platform: "web", name, deviceName: "Browser", udid: null, runtime: null, projectId });
      created.push(this.get(id));
    }
    this.deps.onChange();
    return created;
  }

  /** Web slots are cheap: keep exactly `count` of them (extra ones are removed only when not leased). */
  ensureWebSlots(count: number, leasedTableIds: ReadonlySet<Id>): void {
    const web = this.rows().filter((r) => r.platform === "web");
    if (web.length < count) {
      this.createWebSlots(count - web.length, null);
      return;
    }
    const extra = web.sort((a, b) => numberOf(b.name) - numberOf(a.name)).slice(0, web.length - count);
    let removed = 0;
    for (const row of extra) {
      if (leasedTableIds.has(row.id)) continue;
      deleteTable(this.db, row.id);
      removed++;
    }
    if (removed) this.deps.onChange();
  }

  private nextName(platform: Platform, prefix: string): string {
    const used = new Set(this.rows().map((r) => r.name));
    for (let n = 1; ; n++) {
      const name = `${prefix}${n}`;
      if (!used.has(name)) return name;
      if (n > 999) return `${prefix}${newId("").slice(1)}-${platform}`;
    }
  }

  update(id: Id, patch: { projectId?: Id | null; name?: string }): TableRow {
    this.get(id);
    const change: Parameters<typeof updateTable>[2] = {};
    if (patch.projectId !== undefined) change.project_id = patch.projectId;
    if (patch.name !== undefined) {
      const name = patch.name.trim();
      if (!name || name.length > 80) throw new HttpError(400, "A table name needs 1 to 80 characters.", "bad_request");
      change.name = name;
    }
    updateTable(this.db, id, change);
    this.deps.onChange();
    return this.get(id);
  }

  /** Remove a free table; an iOS table's simulator (created by vibeboard) is deleted with it. */
  async remove(id: Id, leased: boolean): Promise<void> {
    const row = this.get(id);
    if (leased) throw new HttpError(409, `${row.name} is in use: free it first.`, "busy");
    if (row.platform === "ios" && row.udid) {
      await killLeftoverDrivers(this.deps.procs, row.udid, this.groupsOf(id));
      await this.simctl.delete(row.udid);
    }
    deleteTable(this.db, id);
    this.groups.delete(id);
    this.thumbs.delete(id);
    this.deps.onChange();
  }

  trackGroup(tableId: Id, pid: number): void {
    let set = this.groups.get(tableId);
    if (!set) {
      set = new Set();
      this.groups.set(tableId, set);
    }
    set.add(pid);
  }

  groupsOf(tableId: Id): Set<number> {
    const set = this.groups.get(tableId) ?? new Set<number>();
    for (const pid of set) if (!this.deps.procs.alive(pid)) set.delete(pid);
    return set;
  }

  /** Kill our own leftover drivers and orphaned xcodebuild runners on the table's simulator. */
  async killLeftovers(row: TableRow): Promise<number> {
    if (row.platform !== "ios" || !row.udid) return 0;
    return killLeftoverDrivers(this.deps.procs, row.udid, this.groupsOf(row.id));
  }

  /** Driver processes on the table's simulator that vibeboard did not start (another Maestro, agent-device…). */
  async foreignDrivers(row: TableRow): Promise<ProcessInfo[]> {
    if (row.platform !== "ios" || !row.udid) return [];
    return classifyDrivers(await listProcesses(this.deps.procs), row.udid, this.groupsOf(row.id)).foreign;
  }

  /** After a device error: kill leftovers, reboot only this simulator, pin the status bar again. */
  async recover(row: TableRow, signal: AbortSignal, log: (line: string) => void): Promise<void> {
    if (row.platform !== "ios" || !row.udid) return;
    const killed = await this.killLeftovers(row);
    if (killed) log(`killed ${killed} leftover driver process(es) on ${row.name}`);
    log(`rebooting ${row.name}`);
    await this.simctl.reboot(row.udid, signal);
    await this.simctl.pinStatusBar(row.udid);
  }

  setHealth(id: Id, health: TableRow["health"], reason: string | null): void {
    const row = tableRow(this.db, id);
    if (!row || (row.health === health && row.health_reason === reason)) return;
    updateTable(this.db, id, { health, health_reason: reason });
    this.deps.onChange();
  }

  /** Get the device ready for a run: booted, status bar pinned, the right dev build, setup steps done. */
  async prepare(input: PrepareInput): Promise<void> {
    const { row } = input;
    if (row.platform === "web") {
      this.point(row, input.pointedAt);
      return;
    }
    if (row.platform !== "ios" || !row.udid) throw new Error(`${row.name} is not a usable simulator table`);
    const udid = row.udid;
    const device = (await this.simctl.devices(0)).get(udid);
    if (!device) {
      this.setHealth(row.id, "missing", "The simulator no longer exists.");
      throw new Error(`the simulator of ${row.name} (${udid}) no longer exists: remove the table and create a new one`);
    }
    await this.waitForForeignDrivers(row, input);
    const killed = await this.killLeftovers(row);
    if (killed) input.log(`killed ${killed} leftover driver process(es) on ${row.name}`);
    if (device.state !== "booted") {
      input.step(`Booting ${row.name}`);
      input.log(`booting ${row.name}`);
    }
    await this.simctl.boot(udid, input.signal);
    await this.simctl.pinStatusBar(udid);
    const vars = { ...input.vars, udid, deviceName: row.device_name };
    if (input.app.appId) await this.ensureDevBuild(row, device, input, vars);
    await this.runDeviceSetup(row, input, vars);
    this.point(row, input.pointedAt);
    if (row.health !== "ok") this.setHealth(row.id, "ok", null);
  }

  private point(row: TableRow, url: string | null): void {
    if (row.pointed_at === url) return;
    updateTable(this.db, row.id, { pointed_at: url });
    this.deps.onChange();
  }

  /** A foreign driver on our simulator would kill our XCUITest runner (and we would kill its): wait briefly, then refuse. */
  private async waitForForeignDrivers(row: TableRow, input: PrepareInput): Promise<void> {
    const deadline = Date.now() + FOREIGN_WAIT_MS;
    let announced = false;
    while (true) {
      const foreign = await this.foreignDrivers(row);
      if (!foreign.length) return;
      const what = describeDrivers(foreign);
      if (Date.now() > deadline || input.signal.aborted) {
        this.setHealth(row.id, "unhealthy", `Another process drives this simulator (${what}).`);
        throw new Error(`another process is driving ${row.name} (${what}): stop it, or free the table`);
      }
      if (!announced) {
        input.log(`${row.name} is driven by another process (${what}); waiting up to ${FOREIGN_WAIT_MS / 1000} s`);
        announced = true;
      }
      await new Promise((r) => setTimeout(r, 2000));
    }
  }

  private async ensureDevBuild(row: TableRow, device: SimDevice, input: PrepareInput, vars: Record<string, unknown>): Promise<void> {
    const { app, projectId } = input;
    const appId = app.appId as string;
    const fingerprint = app.build?.fingerprint ? await this.fingerprint(app.build.fingerprint, input, vars) : null;
    const installed = parseJson<Installed>(tableRow(this.db, row.id)?.installed, {});
    const record = installed[projectId];
    const container = await this.simctl.appContainer(device.udid, appId, "app");
    const stale = !!fingerprint && record?.fingerprint !== fingerprint;
    if (container && !stale) {
      if (!record) this.recordInstall(row.id, projectId, fingerprint);
      return;
    }
    input.step(`Installing the dev build on ${row.name}`);
    this.setHealth(row.id, "setup", "Installing the dev build.");
    const source = await this.buildSource(input, fingerprint);
    if (!source) {
      const reason = container ? NATIVE_CHANGE : `the dev build (${appId}) is not installed on ${row.name}`;
      this.setHealth(row.id, "ok", null);
      throw new Error(`${reason}: build the app (or set build.app.path / build.app.fromSimulator in vibeboard.config.json) and run again`);
    }
    input.log(`installing ${basename(source)} on ${row.name}${stale && container ? " (native fingerprint changed)" : ""}`);
    await this.simctl.install(device.udid, source, input.signal);
    this.recordInstall(row.id, projectId, fingerprint);
  }

  private recordInstall(tableId: Id, projectId: Id, fingerprint: string | null): void {
    const installed = parseJson<Installed>(tableRow(this.db, tableId)?.installed, {});
    installed[projectId] = { fingerprint, at: now() };
    updateTable(this.db, tableId, { installed });
    this.deps.onChange();
  }

  private async fingerprint(command: string, input: PrepareInput, vars: Record<string, unknown>): Promise<string> {
    input.step("Computing the native fingerprint");
    const res = await sh(this.deps.procs, fillTemplate(command, vars), { cwd: input.checkout, timeoutMs: FINGERPRINT_TIMEOUT_MS, signal: input.signal, onSpawn: input.onSpawn, maxBuffer: 1024 * 1024 });
    if (res.code !== 0) throw new Error(`build.fingerprint \`${command}\` failed (${res.timedOut ? "timed out" : `exit ${res.code ?? res.signal}`}): ${tailLines(res.stderr, 3).join(" ")}`);
    const out = res.stdout.trim();
    if (!out) throw new Error(`build.fingerprint \`${command}\` printed nothing`);
    return out.length <= 64 && !/\s/.test(out) ? out : sha256(out).slice(0, 24);
  }

  /** The .app to install: build.app.path, or a stable copy of the app from build.app.fromSimulator. */
  private async buildSource(input: PrepareInput, fingerprint: string | null): Promise<string | null> {
    const spec = input.app.build?.app;
    if (spec?.path) {
      for (const base of [input.checkout, input.mainRoot]) {
        const path = resolve(base, spec.path);
        if (existsSync(path)) return path;
      }
      throw new Error(`build.app.path ${spec.path} does not exist in the checkout or the main checkout`);
    }
    if (!spec?.fromSimulator) return null;
    const appId = input.app.appId as string;
    const cacheDir = join(this.deps.home, "builds", safeName(fingerprint ?? `${input.projectId}-latest`));
    if (fingerprint) {
      const cached = join(cacheDir, `${safeName(appId)}.app`);
      if (existsSync(cached)) return cached;
    }
    const devices = await this.simctl.devices(0);
    const sources = [...devices.values()].filter((d) => d.udid === spec.fromSimulator || d.name === spec.fromSimulator);
    sources.sort((a, b) => Number(b.state === "booted") - Number(a.state === "booted"));
    for (const source of sources) {
      const container = await this.simctl.appContainer(source.udid, appId, "app");
      if (!container) continue;
      // A stable copy: the source's container path moves whenever a flow clears app state.
      const dest = join(cacheDir, `${safeName(appId)}.app`);
      await rm(dest, { recursive: true, force: true });
      await mkdir(cacheDir, { recursive: true });
      await cp(container, dest, { recursive: true, verbatimSymlinks: true });
      input.log(`copied the dev build from simulator ${source.name}`);
      return dest;
    }
    throw new Error(`build.app.fromSimulator: no simulator named ${spec.fromSimulator} has ${appId} installed`);
  }

  /** deviceSetup steps run once per table and project; a skipIf probe that matches marks a step done. */
  private async runDeviceSetup(row: TableRow, input: PrepareInput, vars: Record<string, unknown>): Promise<void> {
    const steps = input.app.deviceSetup ?? [];
    if (!steps.length) return;
    const done = parseJson<Record<string, string>>(tableRow(this.db, row.id)?.setup_done, {});
    const mark = (key: string) => {
      done[key] = now();
      updateTable(this.db, row.id, { setupDone: done });
    };
    for (const step of steps) {
      const key = `${input.projectId}:${step.id}`;
      if (done[key]) continue;
      if (step.skipIf) {
        const probe = await sh(this.deps.procs, fillTemplate(step.skipIf.run, vars), { cwd: input.checkout, timeoutMs: 60_000, signal: input.signal });
        if (probe.code === 0 && probe.stdout.trim() === step.skipIf.stdout.trim()) {
          mark(key);
          continue;
        }
      }
      input.step(`Device setup: ${step.id}`);
      input.log(`device setup ${step.id} on ${row.name}`);
      if (step.run) {
        const res = await sh(this.deps.procs, fillTemplate(step.run, vars), { cwd: input.checkout, timeoutMs: SETUP_TIMEOUT_MS, signal: input.signal, onSpawn: input.onSpawn, onLine: input.log });
        if (res.code !== 0) throw new Error(`device setup ${step.id} failed (${res.timedOut ? "timed out" : `exit ${res.code ?? res.signal}`})`);
      }
      if (step.flow) {
        const file = resolve(input.checkout, input.app.flowsDir, step.flow);
        if (!existsSync(file)) throw new Error(`device setup ${step.id}: flow ${step.flow} not found under ${input.app.flowsDir}`);
        const outDir = join(tmpdir(), `vibeboard-setup-${row.id}-${Date.now()}`);
        await mkdir(outDir, { recursive: true });
        const res = await this.deps.procs.exec(maestroBin(input.app), maestroArgs({ udid: row.udid as string, outDir, flowFile: file, env: input.env }), {
          cwd: input.checkout,
          env: maestroEnv(input.app),
          signal: input.signal,
          timeoutMs: SETUP_TIMEOUT_MS,
          onSpawn: input.onSpawn,
          maxBuffer: 256 * 1024,
          onLine: input.log,
        });
        await rm(outDir, { recursive: true, force: true });
        if (res.code !== 0) throw new Error(`device setup ${step.id}: flow ${step.flow} failed (${res.timedOut ? "timed out" : `exit ${res.code ?? res.signal}`})`);
      }
      mark(key);
    }
  }

  /** PNG of the table's screen, cached a few seconds; null when there is nothing to show. */
  async thumbnail(id: Id): Promise<Buffer | null> {
    const row = this.get(id);
    if (row.platform !== "ios" || !row.udid) return null;
    const hit = this.thumbs.get(id);
    if (hit && Date.now() - hit.at < THUMB_TTL_MS) return hit.png;
    const running = this.thumbJobs.get(id);
    if (running) return running;
    const udid = row.udid;
    const job = (async () => {
      const state = (await this.simctl.devices()).get(udid)?.state;
      const png = state === "booted" ? await this.simctl.screenshot(udid, join(tmpdir(), `vibeboard-thumb-${id}-${process.pid}.png`)) : null;
      this.thumbs.set(id, { at: Date.now(), png });
      return png;
    })().finally(() => this.thumbJobs.delete(id));
    this.thumbJobs.set(id, job);
    return job;
  }
}

function numberOf(name: string): number {
  return Number(/(\d+)$/.exec(name)?.[1] ?? 0);
}

function safeName(text: string): string {
  return text.replace(/[^a-zA-Z0-9._-]+/g, "_").slice(0, 80);
}

/** "maestro, xcodebuild": what kind of process, never pids or paths (this reaches the UI). */
export function describeDrivers(procs: readonly ProcessInfo[]): string {
  const kinds = new Set<string>();
  for (const p of procs) {
    const c = p.command;
    if (/maestro/i.test(c)) kinds.add("maestro");
    else if (/agent-device/i.test(c)) kinds.add("agent-device");
    else if (/xcodebuild/i.test(c)) kinds.add("xcodebuild");
    else kinds.add(basename(c.split(/\s+/)[0] ?? "driver"));
  }
  return [...kinds].join(", ");
}
