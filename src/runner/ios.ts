// iOS simulators through `xcrun simctl`: device state (cached), creation, boot, the
// pinned status bar, dev build install, thumbnails, and driver processes on a udid.
import { readFile, rm } from "node:fs/promises";
import type { DeviceState } from "../shared/types.ts";
import { listProcesses, type ExecResult, type ProcessAdapter, type ProcessInfo } from "./procs.ts";

export interface SimDevice {
  udid: string;
  name: string;
  state: DeviceState;
  runtime: string;
  available: boolean;
}

export interface SimRuntime {
  identifier: string;
  name: string;
  version: string;
  platform: string;
  available: boolean;
  deviceTypes: { identifier: string; name: string; productFamily: string | null }[];
}

const DEVICES_TTL_MS = 5000;
const BOOT_TIMEOUT_MS = 10 * 60_000;

function mapState(state: string): DeviceState {
  const s = state.toLowerCase();
  if (s === "booted") return "booted";
  if (s === "booting") return "booting";
  if (s === "shutdown" || s === "shutting down") return "shutdown";
  return "unknown";
}

export function compareVersions(a: string, b: string): number {
  const pa = a.split(/[.-]/).map((n) => Number(n) || 0);
  const pb = b.split(/[.-]/).map((n) => Number(n) || 0);
  for (let i = 0; i < Math.max(pa.length, pb.length); i++) {
    const d = (pa[i] ?? 0) - (pb[i] ?? 0);
    if (d) return d;
  }
  return 0;
}

export class Simctl {
  private readonly procs: ProcessAdapter;
  private cache: { at: number; devices: Map<string, SimDevice> } | null = null;
  private loading: Promise<Map<string, SimDevice>> | null = null;

  constructor(procs: ProcessAdapter) {
    this.procs = procs;
  }

  private simctl(args: string[], opts: { timeoutMs?: number; signal?: AbortSignal } = {}): Promise<ExecResult> {
    return this.procs.exec("xcrun", ["simctl", ...args], { timeoutMs: opts.timeoutMs ?? 60_000, signal: opts.signal });
  }

  /** Last known device states without waiting (null before the first load). */
  peek(): Map<string, SimDevice> | null {
    return this.cache?.devices ?? null;
  }

  /** Force the next devices() call to reload; peek() keeps the last known states meanwhile. */
  invalidate(): void {
    if (this.cache) this.cache.at = 0;
  }

  async devices(maxAgeMs = DEVICES_TTL_MS): Promise<Map<string, SimDevice>> {
    if (this.cache && Date.now() - this.cache.at < maxAgeMs) return this.cache.devices;
    if (this.loading) return this.loading;
    this.loading = (async () => {
      const res = await this.simctl(["list", "devices", "-j"], { timeoutMs: 30_000 });
      const devices = new Map<string, SimDevice>();
      if (res.code === 0) {
        const parsed = JSON.parse(res.stdout) as { devices?: Record<string, { udid: string; name: string; state: string; isAvailable?: boolean }[]> };
        for (const [runtime, list] of Object.entries(parsed.devices ?? {})) {
          for (const d of list) devices.set(d.udid, { udid: d.udid, name: d.name, state: mapState(d.state), runtime, available: d.isAvailable !== false });
        }
        this.cache = { at: Date.now(), devices };
      } else if (this.cache) {
        return this.cache.devices;
      }
      return devices;
    })().finally(() => {
      this.loading = null;
    });
    return this.loading;
  }

  async runtimes(): Promise<SimRuntime[]> {
    const res = await this.simctl(["list", "runtimes", "-j"], { timeoutMs: 30_000 });
    if (res.code !== 0) throw new Error(`xcrun simctl list runtimes failed: ${res.stderr.trim() || res.error}`);
    const parsed = JSON.parse(res.stdout) as {
      runtimes?: { identifier: string; name: string; version: string; platform?: string; isAvailable?: boolean; supportedDeviceTypes?: { identifier: string; name: string; productFamily?: string }[] }[];
    };
    return (parsed.runtimes ?? []).map((r) => ({
      identifier: r.identifier,
      name: r.name,
      version: r.version,
      platform: r.platform ?? (r.identifier.includes("iOS") ? "iOS" : ""),
      available: r.isAvailable !== false,
      deviceTypes: (r.supportedDeviceTypes ?? []).map((t) => ({ identifier: t.identifier, name: t.name, productFamily: t.productFamily ?? null })),
    }));
  }

  /** The newest available iOS runtime, and a plain iPhone device type it supports. */
  async newestIosRuntime(): Promise<{ runtime: string; defaultDeviceType: string | null }> {
    const ios = (await this.runtimes()).filter((r) => r.available && r.platform === "iOS");
    ios.sort((a, b) => compareVersions(b.version, a.version));
    const newest = ios[0];
    if (!newest) throw new Error("no iOS simulator runtime is installed (Xcode → Settings → Components)");
    const phones = newest.deviceTypes.filter((t) => t.productFamily === "iPhone" || t.name.startsWith("iPhone"));
    const plain = phones.filter((t) => /^iPhone \d+$/.test(t.name));
    const pick = plain[plain.length - 1] ?? phones[phones.length - 1] ?? null;
    return { runtime: newest.identifier, defaultDeviceType: pick?.identifier ?? null };
  }

  async create(name: string, deviceType: string, runtime: string): Promise<string> {
    const res = await this.simctl(["create", name, deviceType, runtime]);
    const udid = res.stdout.trim();
    if (res.code !== 0 || !/^[0-9A-F-]{36}$/i.test(udid)) throw new Error(`xcrun simctl create ${name} failed: ${res.stderr.trim() || res.error || "no udid"}`);
    this.invalidate();
    return udid;
  }

  async boot(udid: string, signal?: AbortSignal): Promise<void> {
    const state = (await this.devices(0)).get(udid)?.state;
    if (state !== "booted") {
      const res = await this.simctl(["boot", udid], { signal });
      if (res.code !== 0 && !/current state: Booted/i.test(res.stderr)) throw new Error(`xcrun simctl boot failed: ${res.stderr.trim() || res.error}`);
    }
    const status = await this.simctl(["bootstatus", udid, "-b"], { timeoutMs: BOOT_TIMEOUT_MS, signal });
    if (status.code !== 0) throw new Error(`simulator did not finish booting: ${status.stderr.trim() || (status.timedOut ? "timed out" : status.error)}`);
    this.setState(udid, "booted");
  }

  async shutdown(udid: string): Promise<void> {
    await this.simctl(["shutdown", udid]);
    this.setState(udid, "shutdown");
  }

  private setState(udid: string, state: DeviceState): void {
    const device = this.cache?.devices.get(udid);
    if (device) device.state = state;
    this.invalidate();
  }

  async reboot(udid: string, signal?: AbortSignal): Promise<void> {
    await this.shutdown(udid);
    await this.boot(udid, signal);
  }

  /** The 9:41 / full battery status bar, so status bars never make a new version. */
  async pinStatusBar(udid: string): Promise<void> {
    await this.simctl([
      "status_bar",
      udid,
      "override",
      "--time",
      "9:41",
      "--batteryState",
      "charged",
      "--batteryLevel",
      "100",
      "--wifiBars",
      "3",
      "--cellularBars",
      "4",
      "--dataNetwork",
      "wifi",
    ]);
  }

  /** Path of an installed app's bundle (`kind` app) or data container; null when not installed. */
  async appContainer(udid: string, appId: string, kind: "app" | "data" = "app"): Promise<string | null> {
    const res = await this.simctl(["get_app_container", udid, appId, kind]);
    return res.code === 0 && res.stdout.trim() ? res.stdout.trim() : null;
  }

  async install(udid: string, appPath: string, signal?: AbortSignal): Promise<void> {
    const res = await this.simctl(["install", udid, appPath], { timeoutMs: 5 * 60_000, signal });
    if (res.code !== 0) throw new Error(`xcrun simctl install failed: ${res.stderr.trim() || res.error}`);
  }

  async screenshot(udid: string, file: string): Promise<Buffer | null> {
    const res = await this.simctl(["io", udid, "screenshot", "--type=png", file], { timeoutMs: 15_000 });
    if (res.code !== 0) return null;
    try {
      return await readFile(file);
    } catch {
      return null;
    } finally {
      await rm(file, { force: true });
    }
  }

  async delete(udid: string): Promise<void> {
    await this.simctl(["shutdown", udid]);
    await this.simctl(["delete", udid]);
    this.invalidate();
  }
}

const DRIVER_RE = /xcodebuild|maestro|agent-device|XCTRunner|WebDriverAgent/i;
const ORPHAN_DRIVER_RE = /xcodebuild.*test-without-building/;

export interface DriverScan {
  /** Driver processes in a process group vibeboard started (current or earlier runs on this table). */
  ours: ProcessInfo[];
  /** Leftover xcodebuild drivers adopted by launchd (their Maestro died). */
  orphans: ProcessInfo[];
  /** Somebody else is driving this device (another Maestro, agent-device…). */
  foreign: ProcessInfo[];
}

export function classifyDrivers(all: readonly ProcessInfo[], udid: string, ourGroups: ReadonlySet<number>, selfPid = process.pid): DriverScan {
  const scan: DriverScan = { ours: [], orphans: [], foreign: [] };
  for (const p of all) {
    if (p.pid === selfPid || !p.command.includes(udid) || !DRIVER_RE.test(p.command)) continue;
    if (ourGroups.has(p.pgid)) scan.ours.push(p);
    else if (p.ppid === 1 && ORPHAN_DRIVER_RE.test(p.command)) scan.orphans.push(p);
    else scan.foreign.push(p);
  }
  return scan;
}

export async function scanDrivers(procs: ProcessAdapter, udid: string, ourGroups: ReadonlySet<number>): Promise<DriverScan> {
  return classifyDrivers(await listProcesses(procs), udid, ourGroups);
}

/** Kill our own leftovers and orphaned drivers on a udid; returns how many were signalled. */
export async function killLeftoverDrivers(procs: ProcessAdapter, udid: string, ourGroups: ReadonlySet<number>): Promise<number> {
  const scan = await scanDrivers(procs, udid, ourGroups);
  const victims = [...scan.ours, ...scan.orphans];
  for (const p of victims) procs.kill(p.pid, "SIGTERM");
  if (victims.length) {
    await new Promise((r) => setTimeout(r, 1500));
    for (const p of victims) if (procs.alive(p.pid)) procs.kill(p.pid, "SIGKILL");
  }
  return victims.length;
}
