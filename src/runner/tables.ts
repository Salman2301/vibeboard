// Tables are machine-wide device slots: iOS tables are simulators vibeboard creates
// (vibeboard-ios-<n>), Android tables are emulators (AVDs vibeboard creates, vibeboard-android-<n>),
// web tables are virtual browser slots. This file owns the device_tables rows and the device side
// of a run: boot, the pinned status bar, the dev build and its native fingerprint, device setup
// steps, thumbnails and driver processes.
import { existsSync } from "node:fs";
import { cp, mkdir, readdir, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import { basename, join, resolve } from "node:path";
import type { DatabaseSync } from "node:sqlite";
import { HttpError, type Logger } from "../core/context.ts";
import { newId, now, parseJson, sha256 } from "../core/util.ts";
import type { AppConfig } from "../shared/config.ts";
import type { DeviceState, Id, Lease, Platform, Table } from "../shared/types.ts";
import { Emulators, freePort, listSystemImages, pickSystemImage, portOf, serialOf, type AndroidDevice } from "./android.ts";
import { classifyDrivers, killLeftoverDrivers, Simctl } from "./ios.ts";
import { maestroArgs, maestroBin, maestroEnv } from "./maestro.ts";
import { listProcesses, sh, tailLines, type ProcessAdapter, type ProcessInfo } from "./procs.ts";
import { fillShellTemplate } from "./flowrun.ts";
import { deleteTable, insertTable, tableRow, tableRows, updateTable, type Installed, type TableRow } from "./store.ts";

export interface TableDeps {
  db: DatabaseSync;
  home: string;
  procs: ProcessAdapter;
  simctl: Simctl;
  emulators: Emulators;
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

/** A table backed by a device (a simulator or an emulator), not a browser slot. */
function isDevice(row: TableRow): row is TableRow & { udid: string } {
  return (row.platform === "ios" || row.platform === "android") && !!row.udid;
}

function missingReason(platform: Platform): string {
  return platform === "android" ? "The emulator (AVD) no longer exists." : "The simulator no longer exists.";
}

/** Host ports the device must reach as localhost: the bundler's and every dev server's. */
export function forwardedPorts(vars: Record<string, unknown>): number[] {
  const ports = new Set<number>();
  const bundler = vars.bundler as { port?: unknown } | undefined;
  if (typeof bundler?.port === "number") ports.add(bundler.port);
  for (const svc of Object.values((vars.services ?? {}) as Record<string, { port?: unknown }>)) if (typeof svc?.port === "number") ports.add(svc.port);
  return [...ports].sort((a, b) => a - b);
}

export class TableManager {
  readonly simctl: Simctl;
  readonly emulators: Emulators;
  private readonly deps: TableDeps;
  private readonly thumbs = new Map<Id, { at: number; png: Buffer | null }>();
  private readonly thumbJobs = new Map<Id, Promise<Buffer | null>>();
  /** Process groups vibeboard started on each table (this and earlier runs), to tell our drivers from foreign ones. */
  private readonly groups = new Map<Id, Set<number>>();
  /** Android: the host ports each emulator forwards (adb reverse), set again after a reboot. */
  private readonly reversed = new Map<Id, number[]>();
  private deviceSignature = "";

  constructor(deps: TableDeps) {
    this.deps = deps;
    this.simctl = deps.simctl;
    this.emulators = deps.emulators;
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

  /** The device's last known state, "missing" when it is gone, null before the first load. */
  private peekState(row: TableRow): DeviceState | null {
    if (row.platform === "ios") {
      const devices = this.simctl.peek();
      if (!devices) return null;
      return (row.udid && devices.get(row.udid)?.state) || "missing";
    }
    if (row.platform === "android") {
      const devices = this.emulators.peek();
      if (!devices) return null;
      return devices.get(row.device_name)?.state ?? "missing";
    }
    return "booted";
  }

  toTable(row: TableRow, lease: Lease | null): Table {
    const state: DeviceState = this.peekState(row) ?? "unknown";
    return {
      id: row.id,
      platform: row.platform,
      name: row.name,
      device: { name: row.device_name, udid: row.udid, runtime: row.runtime, state },
      projectId: row.project_id,
      health: state === "missing" ? "missing" : row.health,
      healthReason: state === "missing" ? missingReason(row.platform) : row.health_reason,
      installed: parseJson<Installed>(row.installed, {}),
      lease,
      pointedAt: row.pointed_at,
      thumbnailAt: this.thumbs.get(row.id)?.png ? new Date(this.thumbs.get(row.id)!.at).toISOString() : null,
    };
  }

  /** Reload simulator and emulator states; marks missing devices. Returns true when anything visible changed. */
  async refreshDevices(maxAgeMs?: number): Promise<boolean> {
    let changed = false;
    const parts: string[] = [];
    const mark = (row: TableRow, present: boolean) => {
      if (!present && row.health !== "missing") {
        updateTable(this.db, row.id, { health: "missing", health_reason: missingReason(row.platform) });
        changed = true;
      } else if (present && row.health === "missing") {
        updateTable(this.db, row.id, { health: "ok", health_reason: null });
        changed = true;
      }
    };
    const ios = this.rows().filter((r) => r.platform === "ios");
    if (ios.length) {
      const devices = await this.simctl.devices(maxAgeMs);
      if (devices.size) {
        for (const row of ios) mark(row, !!row.udid && devices.has(row.udid));
        parts.push(...ios.map((r) => `${r.id}:${(r.udid && devices.get(r.udid)?.state) ?? "missing"}`));
      }
    }
    const android = this.rows().filter((r) => r.platform === "android");
    if (android.length) {
      const devices = await this.emulators.devices(maxAgeMs);
      if (devices) {
        for (const row of android) {
          const device = devices.get(row.device_name);
          mark(row, !!device);
          // Started by hand (Android Studio) on another port: the table follows it there.
          if (device?.serial && device.serial !== row.udid && device.state === "booted") {
            updateTable(this.db, row.id, { udid: device.serial });
            changed = true;
          }
        }
        parts.push(...android.map((r) => `${r.id}:${devices.get(r.device_name)?.state ?? "missing"}`));
      }
    }
    const signature = parts.join(",");
    if (signature !== this.deviceSignature) {
      this.deviceSignature = signature;
      changed = true;
    }
    return changed;
  }

  /**
   * Create `count` tables. iOS: `xcrun simctl create vibeboard-ios-<n> <deviceType> <runtime>`. Android:
   * `avdmanager create avd -n vibeboard-android-<n> -k <system image> -d <device profile>`, each on its own console port.
   */
  async create(input: { platform: Platform; count: number; deviceType?: string | null; runtime?: string | null; projectId?: Id | null; namePrefix?: string | null }): Promise<TableRow[]> {
    const count = Math.floor(input.count);
    if (!(count >= 1 && count <= 8)) throw new HttpError(400, "count must be between 1 and 8.", "bad_request");
    if (input.platform === "android") return this.createAndroid({ ...input, count });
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

  private async createAndroid(input: { count: number; deviceType?: string | null; runtime?: string | null; projectId?: Id | null; namePrefix?: string | null }): Promise<TableRow[]> {
    const problem = this.emulators.problem();
    if (problem) throw new HttpError(409, `Android tables need the Android SDK: ${problem}.`, "unsupported");
    const prefix = input.namePrefix || "vibeboard-android-";
    if (!/^[A-Za-z0-9._-]+$/.test(prefix)) throw new HttpError(400, "An Android table name may only use letters, digits, '.', '_' and '-'.", "bad_request");
    let image = input.runtime || null;
    if (!image) {
      const pick = pickSystemImage(listSystemImages(this.emulators.sdk().root));
      if (!pick) throw new HttpError(409, `No Android system image is installed: sdkmanager "system-images;android-35;google_apis;${process.arch === "arm64" ? "arm64-v8a" : "x86_64"}"`, "no_runtime");
      image = pick.package;
    }
    const existing = await this.emulators.devices(0);
    const created: TableRow[] = [];
    for (let i = 0; i < input.count; i++) {
      let name = this.nextName("android", prefix);
      while (existing?.has(name)) name = `${name}-${newId("").slice(-4)}`;
      const port = freePort(this.takenPorts());
      if (!port) throw new HttpError(409, "Every emulator console port (5554-5682) is taken: remove an Android table first.", "busy");
      try {
        await this.emulators.create(name, input.deviceType || null, image);
      } catch (err) {
        if (created.length) this.deps.onChange();
        throw new HttpError(409, (err as Error).message, "avdmanager_failed");
      }
      const id = insertTable(this.db, { platform: "android", name, deviceName: name, udid: serialOf(port), runtime: image, projectId: input.projectId ?? null });
      created.push(this.get(id));
      this.deps.log.info(`table ${name} created (${serialOf(port)}, ${image})`);
    }
    this.deps.onChange();
    return created;
  }

  /** Console ports held by Android tables and by emulators running now (ours or not). */
  private takenPorts(except?: Id): number[] {
    const ports: number[] = [];
    for (const r of this.rows()) if (r.platform === "android" && r.id !== except) ports.push(portOf(r.udid) ?? 0);
    for (const serial of this.emulators.running().keys()) ports.push(portOf(serial) ?? 0);
    return ports.filter(Boolean);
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

  /** Remove a free table; its simulator or emulator (created by vibeboard) is deleted with it. */
  async remove(id: Id, leased: boolean): Promise<void> {
    const row = this.get(id);
    if (leased) throw new HttpError(409, `${row.name} is in use: free it first.`, "busy");
    if (isDevice(row)) await killLeftoverDrivers(this.deps.procs, row.udid, this.groupsOf(id));
    if (row.platform === "ios" && row.udid) await this.simctl.delete(row.udid);
    if (row.platform === "android") {
      try {
        await this.emulators.delete(row.device_name, row.udid);
      } catch (err) {
        throw new HttpError(409, (err as Error).message, "avdmanager_failed");
      }
    }
    deleteTable(this.db, id);
    this.groups.delete(id);
    this.thumbs.delete(id);
    this.reversed.delete(id);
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

  /** Kill our own leftover drivers and orphaned xcodebuild runners on the table's device. */
  async killLeftovers(row: TableRow): Promise<number> {
    if (!isDevice(row)) return 0;
    return killLeftoverDrivers(this.deps.procs, row.udid, this.groupsOf(row.id));
  }

  /** Driver processes on the table's device that vibeboard did not start (another Maestro, agent-device…). */
  async foreignDrivers(row: TableRow): Promise<ProcessInfo[]> {
    if (!isDevice(row)) return [];
    return classifyDrivers(await listProcesses(this.deps.procs), row.udid, this.groupsOf(row.id)).foreign;
  }

  /** After a device error: kill leftovers, reboot only this device, pin the status bar (and Android's port forwards) again. */
  async recover(row: TableRow, signal: AbortSignal, log: (line: string) => void): Promise<void> {
    if (!isDevice(row)) return;
    const killed = await this.killLeftovers(row);
    if (killed) log(`killed ${killed} leftover driver process(es) on ${row.name}`);
    log(`rebooting ${row.name}`);
    if (row.platform === "android") {
      await this.emulators.reboot(row.device_name, row.udid, signal);
      await this.emulators.pinStatusBar(row.udid);
      const ports = this.reversed.get(row.id);
      if (ports?.length) await this.emulators.reverse(row.udid, ports);
      return;
    }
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
    if (row.platform === "android") return this.prepareAndroid(input);
    if (row.platform !== "ios" || !row.udid) throw new Error(`${row.name} is not a usable simulator table`);
    const udid = row.udid;
    const device = (await this.simctl.devices(0)).get(udid);
    if (!device) {
      this.setHealth(row.id, "missing", missingReason(row.platform));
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
    if (input.app.appId) await this.ensureDevBuild(row, input, vars);
    await this.runDeviceSetup(row, input, vars);
    this.point(row, input.pointedAt);
    if (row.health !== "ok") this.setHealth(row.id, "ok", null);
  }

  /** Android: the AVD booted on the table's port, demo-mode status bar, the dev servers forwarded, the dev build, setup steps. */
  private async prepareAndroid(input: PrepareInput): Promise<void> {
    const { row } = input;
    const problem = this.emulators.problem();
    if (problem) throw new Error(`${row.name} cannot start: ${problem}`);
    const devices = await this.emulators.devices(0);
    if (!devices) throw new Error(`could not list the Android emulators (\`emulator -list-avds\` failed): check the Android SDK in ${this.emulators.sdk().root ?? "ANDROID_HOME"}`);
    const device = devices.get(row.device_name);
    if (!device) {
      this.setHealth(row.id, "missing", missingReason(row.platform));
      throw new Error(`the emulator of ${row.name} (AVD ${row.device_name}) no longer exists: remove the table and create a new one`);
    }
    const serial = this.androidSerial(row, device);
    await this.waitForForeignDrivers(row, input);
    const killed = await this.killLeftovers(row);
    if (killed) input.log(`killed ${killed} leftover driver process(es) on ${row.name}`);
    if (device.state !== "booted") {
      input.step(`Booting ${row.name}`);
      input.log(`booting ${row.name} (AVD ${row.device_name}) as ${serial}`);
    }
    await this.emulators.boot(row.device_name, serial, input.signal);
    await this.emulators.pinStatusBar(serial);
    // The app reaches Metro and the dev servers at localhost, as on a simulator.
    const ports = forwardedPorts(input.vars);
    if (ports.length) {
      await this.emulators.reverse(serial, ports);
      input.log(`forwarded port(s) ${ports.join(", ")} to ${row.name}`);
    }
    this.reversed.set(row.id, ports);
    const vars = { ...input.vars, udid: serial, deviceName: row.device_name };
    if (input.app.appId) await this.ensureDevBuild(row, input, vars);
    await this.runDeviceSetup(row, input, vars);
    this.point(row, input.pointedAt);
    if (row.health !== "ok") this.setHealth(row.id, "ok", null);
  }

  /**
   * The serial the table's AVD runs as: where it runs already, else the table's own port, else (another
   * emulator took that port) a free one. The row, which the run's runner reads, follows.
   */
  private androidSerial(row: TableRow, device: AndroidDevice): string {
    let serial = device.serial;
    if (!serial) {
      const owner = row.udid ? this.emulators.running().get(row.udid) : undefined;
      const own = portOf(row.udid);
      // An emulator on the port that does not answer yet (null) is most likely this AVD still booting.
      if (own && (owner === undefined || owner === null || owner === row.device_name)) serial = row.udid as string;
      else {
        const port = freePort(this.takenPorts(row.id));
        if (!port) throw new Error("every emulator console port (5554-5682) is taken: stop an emulator");
        serial = serialOf(port);
      }
    }
    if (serial !== row.udid) {
      updateTable(this.db, row.id, { udid: serial });
      row.udid = serial;
      this.deps.onChange();
    }
    return serial;
  }

  private point(row: TableRow, url: string | null): void {
    if (row.pointed_at === url) return;
    updateTable(this.db, row.id, { pointed_at: url });
    this.deps.onChange();
  }

  /** A foreign driver on our device would kill our Maestro driver (and we would kill its): wait briefly, then refuse. */
  private async waitForForeignDrivers(row: TableRow, input: PrepareInput): Promise<void> {
    const deadline = Date.now() + FOREIGN_WAIT_MS;
    let announced = false;
    while (true) {
      const foreign = await this.foreignDrivers(row);
      if (!foreign.length) return;
      const what = describeDrivers(foreign);
      if (Date.now() > deadline || input.signal.aborted) {
        this.setHealth(row.id, "unhealthy", `Another process drives this ${row.platform === "android" ? "emulator" : "simulator"} (${what}).`);
        throw new Error(`another process is driving ${row.name} (${what}): stop it, or free the table`);
      }
      if (!announced) {
        input.log(`${row.name} is driven by another process (${what}); waiting up to ${FOREIGN_WAIT_MS / 1000} s`);
        announced = true;
      }
      await new Promise((r) => setTimeout(r, 2000));
    }
  }

  private async ensureDevBuild(row: TableRow, input: PrepareInput, vars: Record<string, unknown>): Promise<void> {
    const { app, projectId } = input;
    const appId = app.appId as string;
    const udid = row.udid as string;
    const android = row.platform === "android";
    const fingerprint = app.build?.fingerprint ? await this.fingerprint(app.build.fingerprint, input, vars) : null;
    const installed = parseJson<Installed>(tableRow(this.db, row.id)?.installed, {});
    const record = installed[projectId];
    const present = android ? await this.emulators.isInstalled(udid, appId) : !!(await this.simctl.appContainer(udid, appId, "app"));
    const stale = !!fingerprint && record?.fingerprint !== fingerprint;
    if (present && !stale) {
      if (!record) this.recordInstall(row.id, projectId, fingerprint);
      return;
    }
    input.step(`Installing the dev build on ${row.name}`);
    this.setHealth(row.id, "setup", "Installing the dev build.");
    let source: string | null;
    try {
      source = await this.buildSource(input, fingerprint, row.platform);
    } catch (err) {
      this.setHealth(row.id, "ok", null);
      throw err;
    }
    if (!source) {
      const reason = present ? NATIVE_CHANGE : `the dev build (${appId}) is not installed on ${row.name}`;
      this.setHealth(row.id, "ok", null);
      const what = android ? "build the app's .apk (or set build.app.path to it, or build.app.fromSimulator to an emulator that has it" : "build the app (or set build.app.path / build.app.fromSimulator";
      throw new Error(`${reason}: ${what} in vibeboard.config.json) and run again`);
    }
    input.log(`installing ${basename(source)} on ${row.name}${stale && present ? " (native fingerprint changed)" : ""}`);
    if (android) await this.emulators.install(udid, source, input.signal);
    else await this.simctl.install(udid, source, input.signal);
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
    const res = await sh(this.deps.procs, fillShellTemplate(command, vars), { cwd: input.checkout, timeoutMs: FINGERPRINT_TIMEOUT_MS, signal: input.signal, onSpawn: input.onSpawn, maxBuffer: 1024 * 1024 });
    if (res.code !== 0) throw new Error(`build.fingerprint \`${command}\` failed (${res.timedOut ? "timed out" : `exit ${res.code ?? res.signal}`}): ${tailLines(res.stderr, 3).join(" ")}`);
    const out = res.stdout.trim();
    if (!out) throw new Error(`build.fingerprint \`${command}\` printed nothing`);
    return out.length <= 64 && !/\s/.test(out) ? out : sha256(out).slice(0, 24);
  }

  /**
   * What to install: build.app.path (iOS: a .app; Android: an .apk, or a folder of a base APK and its splits), or a
   * stable copy of the app from build.app.fromSimulator (a simulator, or a running emulator by AVD name or adb serial).
   */
  private async buildSource(input: PrepareInput, fingerprint: string | null, platform: Platform): Promise<string | null> {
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
    if (platform === "android") return this.apksFromEmulator(input, spec.fromSimulator, appId, cacheDir, fingerprint);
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

  /** The APKs of the app on a running emulator (AVD name or adb serial), copied into the build cache. */
  private async apksFromEmulator(input: PrepareInput, from: string, appId: string, cacheDir: string, fingerprint: string | null): Promise<string> {
    const dest = join(cacheDir, `${safeName(appId)}-apks`);
    if (fingerprint && existsSync(dest) && (await readdir(dest)).some((f) => f.endsWith(".apk"))) return dest;
    const devices = await this.emulators.devices(0);
    const avd = devices?.get(from);
    if (avd && !avd.serial) throw new Error(`build.app.fromSimulator: the emulator ${from} is not running; start it so vibeboard can copy ${appId} from it`);
    const serial = avd?.serial ?? from;
    await rm(dest, { recursive: true, force: true });
    if (!(await this.emulators.pullApp(serial, appId, dest, input.signal))) throw new Error(`build.app.fromSimulator: ${from} has no ${appId} installed (or is not a running device)`);
    input.log(`copied the dev build from ${from}`);
    return dest;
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
        const probe = await sh(this.deps.procs, fillShellTemplate(step.skipIf.run, vars), { cwd: input.checkout, timeoutMs: 60_000, signal: input.signal });
        if (probe.code === 0 && probe.stdout.trim() === step.skipIf.stdout.trim()) {
          mark(key);
          continue;
        }
      }
      input.step(`Device setup: ${step.id}`);
      input.log(`device setup ${step.id} on ${row.name}`);
      if (step.run) {
        const res = await sh(this.deps.procs, fillShellTemplate(step.run, vars), { cwd: input.checkout, timeoutMs: SETUP_TIMEOUT_MS, signal: input.signal, onSpawn: input.onSpawn, onLine: input.log });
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
    if (!isDevice(row)) return null;
    const hit = this.thumbs.get(id);
    if (hit && Date.now() - hit.at < THUMB_TTL_MS) return hit.png;
    const running = this.thumbJobs.get(id);
    if (running) return running;
    const udid = row.udid;
    const file = join(tmpdir(), `vibeboard-thumb-${id}-${process.pid}.png`);
    const job = (async () => {
      let png: Buffer | null = null;
      if (row.platform === "android") {
        const device = (await this.emulators.devices())?.get(row.device_name);
        if (device?.state === "booted" && device.serial) png = await this.emulators.screenshot(device.serial, file);
      } else if ((await this.simctl.devices()).get(udid)?.state === "booted") png = await this.simctl.screenshot(udid, file);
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
