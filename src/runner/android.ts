// Android emulators through the Android SDK: `emulator` boots the AVDs vibeboard creates with `avdmanager`
// (vibeboard-android-<n>), `adb` reads device state, installs the dev build, pins the status bar (demo mode),
// forwards the dev servers' ports and takes thumbnails. An Android table's udid is its adb serial,
// emulator-<console port>: vibeboard boots each AVD on a port of its own, so the serial stays the same.
import { existsSync, mkdirSync, readdirSync } from "node:fs";
import { readFile, rm } from "node:fs/promises";
import { homedir } from "node:os";
import { basename, join } from "node:path";
import type { DeviceState } from "../shared/types.ts";
import { workingJavaHome } from "./java.ts";
import type { ExecOptions, ExecResult, ProcessAdapter } from "./procs.ts";

export interface AndroidSdk {
  /** The SDK folder found, or null when the tools are only looked up on PATH. */
  root: string | null;
  adb: string;
  emulator: string;
  /** null when no cmdline-tools are installed (creating and deleting AVDs needs them). */
  avdmanager: string | null;
}

export interface AndroidDevice {
  /** The AVD name. */
  avd: string;
  /** The adb serial it runs as, null when it is not running. */
  serial: string | null;
  state: DeviceState;
}

export interface SystemImage {
  /** The sdkmanager package, e.g. system-images;android-35;google_apis;arm64-v8a. */
  package: string;
  api: number;
  tag: string;
  abi: string;
}

/** The console ports an emulator may take (even ports; adb watches 5555-5585 by default, emulators go up to 5682). */
export const FIRST_PORT = 5554;
export const LAST_PORT = 5682;

const DEVICES_TTL_MS = 5000;
const BOOT_TIMEOUT_MS = 10 * 60_000;
const SHUTDOWN_TIMEOUT_MS = 30_000;
const THUMB_PATH = "/data/local/tmp/vibeboard-thumb.png";

/** Where an Android SDK may be, in the order vibeboard trusts them. */
export function sdkRoots(env: NodeJS.ProcessEnv = process.env, platform: NodeJS.Platform = process.platform, home = homedir()): string[] {
  const out: string[] = [];
  if (env.ANDROID_HOME) out.push(env.ANDROID_HOME);
  if (env.ANDROID_SDK_ROOT) out.push(env.ANDROID_SDK_ROOT);
  if (platform === "darwin") out.push(join(home, "Library", "Android", "sdk"));
  else if (platform === "win32") out.push(join(env.LOCALAPPDATA ?? join(home, "AppData", "Local"), "Android", "Sdk"));
  else out.push(join(home, "Android", "Sdk"), join(home, "Android", "sdk"));
  return [...new Set(out)];
}

/** The SDK's adb, emulator and avdmanager: the first SDK folder that has adb, else the names on PATH. */
export function locateSdk(env: NodeJS.ProcessEnv = process.env, platform: NodeJS.Platform = process.platform, home = homedir()): AndroidSdk {
  const exe = platform === "win32" ? ".exe" : "";
  const bat = platform === "win32" ? ".bat" : "";
  for (const root of sdkRoots(env, platform, home)) {
    const adb = join(root, "platform-tools", `adb${exe}`);
    if (!existsSync(adb)) continue;
    const emulator = join(root, "emulator", `emulator${exe}`);
    return { root, adb, emulator: existsSync(emulator) ? emulator : `emulator${exe}`, avdmanager: findAvdmanager(root, bat) };
  }
  return { root: null, adb: `adb${exe}`, emulator: `emulator${exe}`, avdmanager: null };
}

function findAvdmanager(root: string, ext: string): string | null {
  const tools = join(root, "cmdline-tools");
  const versions = ["latest", ...safeList(tools).filter((v) => v !== "latest").sort(compareDesc)];
  for (const v of versions) {
    const path = join(tools, v, "bin", `avdmanager${ext}`);
    if (existsSync(path)) return path;
  }
  const legacy = join(root, "tools", "bin", `avdmanager${ext}`);
  return existsSync(legacy) ? legacy : null;
}

function safeList(dir: string): string[] {
  try {
    return readdirSync(dir);
  } catch {
    return [];
  }
}

function compareDesc(a: string, b: string): number {
  return b.localeCompare(a, undefined, { numeric: true });
}

/** Every system image installed in the SDK (system-images/<android-N>/<tag>/<abi>). */
export function listSystemImages(root: string | null): SystemImage[] {
  if (!root) return [];
  const base = join(root, "system-images");
  const out: SystemImage[] = [];
  for (const platformDir of safeList(base)) {
    const api = Number(/^android-(\d+)/.exec(platformDir)?.[1]);
    for (const tag of safeList(join(base, platformDir))) {
      for (const abi of safeList(join(base, platformDir, tag))) {
        if (!existsSync(join(base, platformDir, tag, abi, "system.img")) && !existsSync(join(base, platformDir, tag, abi, "source.properties"))) continue;
        out.push({ package: `system-images;${platformDir};${tag};${abi}`, api: Number.isFinite(api) ? api : 0, tag, abi });
      }
    }
  }
  return out;
}

const TAG_RANK = ["google_apis", "google_apis_playstore", "default", "aosp_atd", "google_atd"];

/** The ABI an emulator runs natively on this machine. */
export function hostAbi(arch: string = process.arch): string {
  return arch === "arm64" ? "arm64-v8a" : arch === "x64" ? "x86_64" : arch === "ia32" ? "x86" : arch;
}

/** The image a new AVD gets: one that runs natively here, the newest API, a plain Google APIs image first. */
export function pickSystemImage(images: readonly SystemImage[], arch: string = process.arch): SystemImage | null {
  const native = hostAbi(arch);
  const rank = (tag: string) => (TAG_RANK.includes(tag) ? TAG_RANK.indexOf(tag) : TAG_RANK.length);
  const sorted = [...images].sort((a, b) => Number(b.abi === native) - Number(a.abi === native) || b.api - a.api || rank(a.tag) - rank(b.tag) || a.package.localeCompare(b.package));
  return sorted[0] ?? null;
}

/** The newest plain Pixel profile in `avdmanager list device -c` output (pixel_9 over pixel_9_pro); null for none. */
export function pickDeviceProfile(listOutput: string): string | null {
  const ids = listOutput.split(/\r?\n/).map((l) => l.trim()).filter((l) => /^[\w.-]+$/.test(l));
  const plain = ids.map((id) => ({ id, n: Number(/^pixel_(\d+)$/.exec(id)?.[1]) })).filter((p) => Number.isFinite(p.n));
  plain.sort((a, b) => b.n - a.n);
  return plain[0]?.id ?? ids.filter((id) => /^pixel/.test(id)).at(-1) ?? null;
}

/** `adb devices` → serial and state ("device", "offline", "unauthorized"…). */
export function parseAdbDevices(stdout: string): { serial: string; state: string }[] {
  const out: { serial: string; state: string }[] = [];
  for (const line of stdout.split(/\r?\n/)) {
    const m = /^(\S+)\s+(device|offline|unauthorized|authorizing|connecting|bootloader|recovery|no permissions)\b/.exec(line.trim());
    if (m) out.push({ serial: m[1], state: m[2] });
  }
  return out;
}

/** AVD names in `emulator -list-avds` output, without the launcher's INFO / WARNING lines. */
export function parseAvdList(stdout: string): string[] {
  return stdout
    .split(/\r?\n/)
    .map((l) => l.trim())
    .filter((l) => /^[A-Za-z0-9._-]+$/.test(l));
}

export function serialOf(port: number): string {
  return `emulator-${port}`;
}

export function portOf(serial: string | null | undefined): number | null {
  const n = Number(/^emulator-(\d+)$/.exec(serial ?? "")?.[1]);
  return Number.isInteger(n) && n > 0 ? n : null;
}

/** The lowest console port not in `taken` (an emulator also uses the next port for adb). */
export function freePort(taken: Iterable<number>): number | null {
  const used = new Set(taken);
  for (let p = FIRST_PORT; p <= LAST_PORT; p += 2) if (!used.has(p) && !used.has(p + 1)) return p;
  return null;
}

/** Whether a booted emulator gets no window: Linux without a display, or VIBEBOARD_EMULATOR_HEADLESS=1. */
export function headless(env: NodeJS.ProcessEnv = process.env, platform: NodeJS.Platform = process.platform): boolean {
  if (env.VIBEBOARD_EMULATOR_HEADLESS === "1") return true;
  if (env.VIBEBOARD_EMULATOR_HEADLESS === "0") return false;
  return platform === "linux" && !env.DISPLAY && !env.WAYLAND_DISPLAY;
}

/** The shell lines that pin the status bar (demo mode: 9:41, full battery, full signal, no notifications) and turn animations off. */
export const SETTLE_SHELL = [
  "settings put global sysui_demo_allowed 1",
  "am broadcast -a com.android.systemui.demo -e command enter",
  "am broadcast -a com.android.systemui.demo -e command clock -e hhmm 0941",
  "am broadcast -a com.android.systemui.demo -e command battery -e level 100 -e plugged false",
  "am broadcast -a com.android.systemui.demo -e command network -e wifi show -e level 4",
  "am broadcast -a com.android.systemui.demo -e command network -e mobile show -e datatype none -e level 4",
  "am broadcast -a com.android.systemui.demo -e command notifications -e visible false",
  "settings put global window_animation_scale 0",
  "settings put global transition_animation_scale 0",
  "settings put global animator_duration_scale 0",
].join(" ; ");

function sleep(ms: number, signal?: AbortSignal): Promise<void> {
  return new Promise((resolve) => {
    if (signal?.aborted) return resolve();
    const timer = setTimeout(done, ms);
    function done() {
      clearTimeout(timer);
      signal?.removeEventListener("abort", done);
      resolve();
    }
    signal?.addEventListener("abort", done, { once: true });
  });
}

function why(res: ExecResult): string {
  return (res.stderr.trim() || res.stdout.trim() || res.error || (res.timedOut ? "timed out" : `exit ${res.code ?? res.signal}`)).split(/\r?\n/).slice(-3).join(" ");
}

interface Snapshot {
  at: number;
  devices: Map<string, AndroidDevice>;
  /** Every running emulator: serial → its AVD name (null when it did not say). */
  running: Map<string, string | null>;
}

export class Emulators {
  private readonly procs: ProcessAdapter;
  private readonly logDir: string;
  private readonly locate: () => AndroidSdk;
  private found: AndroidSdk | null = null;
  private cache: Snapshot | null = null;
  private loading: Promise<Snapshot | null> | null = null;

  constructor(procs: ProcessAdapter, opts: { logDir: string; sdk?: () => AndroidSdk }) {
    this.procs = procs;
    this.logDir = opts.logDir;
    this.locate = opts.sdk ?? (() => locateSdk());
  }

  sdk(): AndroidSdk {
    this.found ??= this.locate();
    return this.found;
  }

  private exec(file: string, args: string[], opts: ExecOptions = {}): Promise<ExecResult> {
    // avdmanager is a .bat on Windows: Node runs those only through cmd.
    if (/\.bat$/i.test(file)) return this.procs.exec("cmd.exe", ["/d", "/s", "/c", file, ...args], { timeoutMs: 60_000, ...opts });
    return this.procs.exec(file, args, { timeoutMs: 60_000, ...opts });
  }

  private adb(serial: string | null, args: string[], opts: ExecOptions = {}): Promise<ExecResult> {
    return this.exec(this.sdk().adb, serial ? ["-s", serial, ...args] : args, opts);
  }

  private async avdmanager(args: string[], opts: ExecOptions = {}): Promise<ExecResult> {
    const tool = this.sdk().avdmanager;
    if (!tool) throw new Error("avdmanager was not found: install the Android SDK command-line tools (Android Studio → SDK Manager → SDK Tools), then set ANDROID_HOME");
    const java = process.env.JAVA_HOME ? null : workingJavaHome();
    return this.exec(tool, args, { ...opts, env: { ...process.env, ...(java ? { JAVA_HOME: java } : {}) } });
  }

  /** Why Android tables cannot work on this machine, or null when the SDK has what they need. */
  problem(): string | null {
    const sdk = this.sdk();
    if (!sdk.root) return "the Android SDK was not found: install Android Studio (or the SDK command-line tools) and set ANDROID_HOME";
    if (!existsSync(sdk.emulator)) return `the Android emulator is not installed in ${sdk.root}: sdkmanager "emulator"`;
    return null;
  }

  /** Last known AVD states without waiting (null before the first load). */
  peek(): Map<string, AndroidDevice> | null {
    return this.cache?.devices ?? null;
  }

  /** Every running emulator's serial, and its AVD name when known, as last loaded. */
  running(): Map<string, string | null> {
    return this.cache?.running ?? new Map();
  }

  invalidate(): void {
    if (this.cache) this.cache.at = 0;
  }

  /** Every AVD with its state, keyed by AVD name; null when the SDK could not be asked (and nothing was loaded before). */
  async devices(maxAgeMs = DEVICES_TTL_MS): Promise<Map<string, AndroidDevice> | null> {
    return (await this.snapshot(maxAgeMs))?.devices ?? null;
  }

  private async snapshot(maxAgeMs: number): Promise<Snapshot | null> {
    if (this.cache && Date.now() - this.cache.at < maxAgeMs) return this.cache;
    if (this.loading) return this.loading;
    this.loading = (async () => {
      const list = await this.exec(this.sdk().emulator, ["-list-avds"], { timeoutMs: 30_000 });
      if (list.code !== 0) return this.cache;
      const attached = await this.adb(null, ["devices"], { timeoutMs: 30_000 });
      const running = new Map<string, string | null>();
      const states = new Map<string, string>();
      if (attached.code === 0) {
        for (const d of parseAdbDevices(attached.stdout)) {
          if (!d.serial.startsWith("emulator-")) continue;
          states.set(d.serial, d.state);
          running.set(d.serial, d.state === "device" ? await this.avdName(d.serial) : null);
        }
      }
      const devices = new Map<string, AndroidDevice>();
      for (const avd of parseAvdList(list.stdout)) devices.set(avd, { avd, serial: null, state: "shutdown" });
      for (const [serial, avd] of running) {
        const device = avd ? devices.get(avd) : undefined;
        if (!device) continue;
        device.serial = serial;
        device.state = states.get(serial) === "device" ? "booted" : "booting";
      }
      this.cache = { at: Date.now(), devices, running };
      return this.cache;
    })().finally(() => {
      this.loading = null;
    });
    return this.loading;
  }

  /** The AVD a running emulator was started from (`adb emu avd name`); null when it does not answer. */
  async avdName(serial: string): Promise<string | null> {
    const res = await this.adb(serial, ["emu", "avd", "name"], { timeoutMs: 10_000 });
    if (res.code !== 0) return null;
    const name = res.stdout.split(/\r?\n/).map((l) => l.trim()).find((l) => l && l !== "OK");
    return name ?? null;
  }

  /** Create an AVD from a system image; a device profile this SDK does not know falls back to its newest Pixel. */
  async create(name: string, deviceType: string | null, image: string): Promise<void> {
    const run = (profile: string | null) => this.avdmanager(["create", "avd", "-n", name, "-k", image, ...(profile ? ["-d", profile] : [])], { input: "no\n", timeoutMs: 120_000 });
    // Without a profile avdmanager makes a small generic screen: a phone-sized Pixel is what flows expect.
    const asked = deviceType ?? (await this.defaultProfile());
    let res = await run(asked);
    if (res.code !== 0 && asked && /no device found matching|unknown device|device .* not found/i.test(`${res.stdout}\n${res.stderr}`)) {
      const fallback = await this.defaultProfile();
      if (fallback && fallback !== asked) res = await run(fallback);
    }
    if (res.code !== 0) throw new Error(`avdmanager create avd ${name} failed: ${why(res)}`);
    this.invalidate();
  }

  /** The device profile a new AVD gets when none is asked for. */
  async defaultProfile(): Promise<string | null> {
    const res = await this.avdmanager(["list", "device", "-c"], { timeoutMs: 60_000 });
    return res.code === 0 ? pickDeviceProfile(res.stdout) : null;
  }

  /** Boot the AVD as `serial` (emulator-<port>) unless it runs already, and wait until Android finished booting. */
  async boot(avd: string, serial: string, signal?: AbortSignal): Promise<void> {
    const port = portOf(serial);
    if (!port) throw new Error(`${serial} is not an emulator serial`);
    const deadline = Date.now() + BOOT_TIMEOUT_MS;
    const snap = await this.snapshot(0);
    let exited: Promise<{ code: number | null; signal: string | null }> | null = null;
    let logFile: string | null = null;
    if (!snap?.running.has(serial)) {
      mkdirSync(this.logDir, { recursive: true });
      logFile = join(this.logDir, `emulator-${basename(avd)}.log`);
      const args = ["-avd", avd, "-port", String(port), "-no-boot-anim", "-no-audio", ...(headless() ? ["-no-window"] : [])];
      exited = this.procs.spawn(this.sdk().emulator, args, { logFile }).done;
    }
    const launcher: { exit: { code: number | null; signal: string | null } | null } = { exit: null };
    void exited?.then((r) => (launcher.exit = r));
    while (true) {
      if (signal?.aborted) throw new Error("stopped while the emulator was booting");
      if (launcher.exit) {
        const tail = logFile ? await readFile(logFile, "utf8").catch(() => "") : "";
        const last = tail.split(/\r?\n/).filter((l) => /error|fatal|panic|cannot|failed|already/i.test(l)).slice(-2).join(" ").trim();
        throw new Error(`the emulator ${avd} exited while booting${last ? `: ${last}` : ` (exit ${launcher.exit.code ?? launcher.exit.signal ?? "unknown"})`}`);
      }
      const prop = await this.adb(serial, ["shell", "getprop", "sys.boot_completed"], { timeoutMs: 15_000, signal });
      if (prop.code === 0 && prop.stdout.trim() === "1") break;
      if (Date.now() > deadline) throw new Error(`the emulator ${avd} did not finish booting in ${BOOT_TIMEOUT_MS / 60_000} min`);
      await sleep(2000, signal);
    }
    // The lock screen of a fresh boot would hide the app.
    await this.adb(serial, ["shell", "wm dismiss-keyguard ; input keyevent 82"], { timeoutMs: 15_000 });
    this.invalidate();
  }

  /** Stop a running emulator and wait until adb no longer lists it. */
  async shutdown(serial: string): Promise<void> {
    await this.adb(serial, ["emu", "kill"], { timeoutMs: 15_000 });
    const deadline = Date.now() + SHUTDOWN_TIMEOUT_MS;
    while (Date.now() < deadline) {
      const res = await this.adb(null, ["devices"], { timeoutMs: 10_000 });
      if (res.code !== 0 || !parseAdbDevices(res.stdout).some((d) => d.serial === serial)) break;
      await sleep(1000);
    }
    this.invalidate();
  }

  async reboot(avd: string, serial: string, signal?: AbortSignal): Promise<void> {
    await this.shutdown(serial);
    await this.boot(avd, serial, signal);
  }

  /** Demo mode's 9:41 / full battery status bar, and no animations, so neither makes a new version. */
  async pinStatusBar(serial: string): Promise<void> {
    await this.adb(serial, ["shell", SETTLE_SHELL], { timeoutMs: 30_000 });
  }

  /** Make the host's ports reachable as localhost on the device (the bundler and the dev servers). */
  async reverse(serial: string, ports: readonly number[]): Promise<void> {
    for (const port of ports) {
      const res = await this.adb(serial, ["reverse", `tcp:${port}`, `tcp:${port}`], { timeoutMs: 15_000 });
      if (res.code !== 0) throw new Error(`adb reverse tcp:${port} failed: ${why(res)}`);
    }
  }

  /** The device paths of an installed app's APKs (one, or a base and its splits); empty when not installed. */
  async apkPaths(serial: string, appId: string): Promise<string[]> {
    const res = await this.adb(serial, ["shell", "pm", "path", appId], { timeoutMs: 30_000 });
    if (res.code !== 0) return [];
    return res.stdout
      .split(/\r?\n/)
      .map((l) => /^package:(.+)$/.exec(l.trim())?.[1])
      .filter((p): p is string => !!p);
  }

  async isInstalled(serial: string, appId: string): Promise<boolean> {
    return (await this.apkPaths(serial, appId)).length > 0;
  }

  /** Install an .apk, or every .apk in a folder (a base and its splits); replaces the installed build, downgrades allowed. */
  async install(serial: string, path: string, signal?: AbortSignal): Promise<void> {
    let args: string[];
    if (/\.apk$/i.test(path)) args = ["install", "-r", "-t", "-d", path];
    else if (/\.aab$/i.test(path)) throw new Error(`${basename(path)} is an app bundle: emulators install .apk files (build an APK, e.g. ./gradlew assembleDebug)`);
    else {
      const apks = safeList(path).filter((f) => /\.apk$/i.test(f)).sort((a, b) => Number(b === "base.apk") - Number(a === "base.apk") || a.localeCompare(b));
      if (!apks.length) throw new Error(`no .apk in ${path}`);
      args = apks.length === 1 ? ["install", "-r", "-t", "-d", join(path, apks[0])] : ["install-multiple", "-r", "-t", "-d", ...apks.map((f) => join(path, f))];
    }
    const res = await this.adb(serial, args, { timeoutMs: 5 * 60_000, signal });
    if (res.code !== 0 || /Failure \[|^Error:/m.test(res.stdout)) throw new Error(`adb install failed: ${why(res)}`);
  }

  /** Copy an installed app's APKs from a device into `dir`; false when the app is not installed there. */
  async pullApp(serial: string, appId: string, dir: string, signal?: AbortSignal): Promise<boolean> {
    const paths = await this.apkPaths(serial, appId);
    if (!paths.length) return false;
    mkdirSync(dir, { recursive: true });
    for (const remote of paths) {
      const res = await this.adb(serial, ["pull", remote, join(dir, basename(remote))], { timeoutMs: 5 * 60_000, signal });
      if (res.code !== 0) throw new Error(`adb pull ${remote} failed: ${why(res)}`);
    }
    return true;
  }

  async screenshot(serial: string, file: string): Promise<Buffer | null> {
    const cap = await this.adb(serial, ["shell", "screencap", "-p", THUMB_PATH], { timeoutMs: 15_000 });
    if (cap.code !== 0) return null;
    const pull = await this.adb(serial, ["pull", THUMB_PATH, file], { timeoutMs: 15_000 });
    if (pull.code !== 0) return null;
    try {
      return await readFile(file);
    } catch {
      return null;
    } finally {
      await rm(file, { force: true });
    }
  }

  /** Stop the AVD when it runs and delete it. */
  async delete(avd: string, serial: string | null): Promise<void> {
    const running = [...(await this.snapshot(0))?.running ?? []].find(([s, name]) => name === avd || s === serial)?.[0];
    if (running) await this.shutdown(running);
    const res = await this.avdmanager(["delete", "avd", "-n", avd], { timeoutMs: 60_000 });
    if (res.code !== 0 && !/no such|not found|does not exist/i.test(`${res.stdout}\n${res.stderr}`)) throw new Error(`avdmanager delete avd ${avd} failed: ${why(res)}`);
    this.invalidate();
  }
}
