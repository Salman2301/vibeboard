// Android tables: the AVDs vibeboard creates and boots on console ports of their own, the dev build installed with adb,
// the dev servers forwarded to the emulator's localhost, and the SDK helpers that pick images, profiles and ports.
import assert from "node:assert/strict";
import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { basename, dirname, join } from "node:path";
import { test } from "node:test";
import { checkAndroid } from "../../../src/cli/commands/doctor.ts";
import {
  Emulators,
  freePort,
  headless,
  hostAbi,
  listSystemImages,
  locateSdk,
  parseAdbDevices,
  parseAvdList,
  pickDeviceProfile,
  pickSystemImage,
  portOf,
  sdkRoots,
  type AndroidSdk,
} from "../../../src/runner/android.ts";
import { deviceErrorIn } from "../../../src/runner/flowrun.ts";
import { Simctl } from "../../../src/runner/ios.ts";
import type { ExecOptions, ExecResult, ProcessAdapter } from "../../../src/runner/procs.ts";
import { forwardedPorts, TableManager, type PrepareInput } from "../../../src/runner/tables.ts";
import type { AppConfig } from "../../../src/shared/config.ts";
import { createTestCtx } from "../../helpers/ctx.ts";

const ABI = hostAbi();
const IMAGE = `system-images;android-35;google_apis;${ABI}`;

/** An SDK folder with the tools and one system image in it (the fake processes answer for the tools). */
function sdkDir(images: string[] = [`android-35/google_apis/${ABI}`]): { root: string; sdk: AndroidSdk; done: () => void } {
  const root = mkdtempSync(join(tmpdir(), "vibeboard-sdk-"));
  const touch = (rel: string) => {
    mkdirSync(dirname(join(root, rel)), { recursive: true });
    writeFileSync(join(root, rel), "");
  };
  touch("platform-tools/adb");
  touch("emulator/emulator");
  touch("cmdline-tools/latest/bin/avdmanager");
  for (const image of images) touch(`system-images/${image}/system.img`);
  return { root, sdk: locateSdk({ ANDROID_HOME: root }, "linux", "/home/nobody"), done: () => rmSync(root, { recursive: true, force: true }) };
}

interface World {
  avds: Set<string>;
  /** serial → the AVD it runs. */
  running: Map<string, string>;
  installed: Map<string, Set<string>>;
  calls: string[];
  spawned: string[][];
}

const ok = (stdout = ""): ExecResult => ({ code: 0, signal: null, stdout, stderr: "", timedOut: false, error: null });
const fail = (stderr = ""): ExecResult => ({ code: 1, signal: null, stdout: "", stderr, timedOut: false, error: null });

/** adb, emulator and avdmanager over an in-memory set of AVDs and running emulators. */
function fakeAndroid(world: World): ProcessAdapter {
  const adb = (serial: string | null, args: string[]): ExecResult => {
    const avd = serial ? world.running.get(serial) : undefined;
    if (args[0] === "devices") return ok(`List of devices attached\n${[...world.running.keys()].map((s) => `${s}\tdevice`).join("\n")}\n`);
    if (serial && !avd) return fail(`adb: device '${serial}' not found`);
    if (args.join(" ") === "emu avd name") return ok(`${avd}\r\nOK\r\n`);
    if (args.join(" ") === "emu kill") {
      world.running.delete(serial as string);
      return ok("OK: killing emulator, bye bye\n");
    }
    if (args.join(" ") === "shell getprop sys.boot_completed") return ok("1\n");
    if (args[0] === "shell" && args[1] === "pm" && args[2] === "path") return world.installed.get(serial as string)?.has(args[3]) ? ok(`package:/data/app/~~x/${args[3]}/base.apk\n`) : fail();
    if (args[0] === "install") {
      const apk = args.at(-1) as string;
      const set = world.installed.get(serial as string) ?? new Set();
      set.add(basename(apk, ".apk"));
      world.installed.set(serial as string, set);
      return ok("Performing Streamed Install\nSuccess\n");
    }
    return ok();
  };
  return {
    async exec(file: string, args: string[], _opts?: ExecOptions) {
      const tool = basename(file);
      world.calls.push([tool, ...args].join(" "));
      if (tool === "emulator" && args[0] === "-list-avds") return ok(`INFO    | Storing crashdata in: /tmp/x\n${[...world.avds].join("\n")}\n`);
      if (tool === "adb") return args[0] === "-s" ? adb(args[1], args.slice(2)) : adb(null, args);
      if (tool === "avdmanager") {
        if (args.join(" ") === "list device -c") return ok("automotive_1024p_landscape\npixel_7\npixel_9\npixel_9_pro\npixel_9_pro_fold\n");
        if (args[0] === "create") {
          world.avds.add(args[args.indexOf("-n") + 1]);
          return ok();
        }
        if (args[0] === "delete") {
          world.avds.delete(args[args.indexOf("-n") + 1]);
          return ok();
        }
      }
      return fail(`${tool}: not faked`);
    },
    spawn(file, args) {
      world.spawned.push([basename(file), ...args]);
      world.running.set(`emulator-${args[args.indexOf("-port") + 1]}`, args[args.indexOf("-avd") + 1]);
      return { pid: 4242, done: new Promise(() => {}) };
    },
    alive: () => false,
    killGroup() {},
    kill() {},
  };
}

function harness(world: Partial<World> = {}) {
  const ctx = createTestCtx();
  const dir = sdkDir();
  const w: World = { avds: new Set(), running: new Map(), installed: new Map(), calls: [], spawned: [], ...world };
  const procs = fakeAndroid(w);
  const emulators = new Emulators(procs, { logDir: join(ctx.home, "logs"), sdk: () => dir.sdk });
  const tables = new TableManager({ db: ctx.db, home: ctx.home, procs, simctl: new Simctl(procs), emulators, log: ctx.log, onChange: () => {} });
  return {
    ctx,
    world: w,
    tables,
    done: () => {
      ctx.cleanup();
      dir.done();
    },
  };
}

const APP: AppConfig = { title: "Mobile", platform: "android", runner: "maestro", flowsDir: ".maestro", inputs: [], appId: "com.example.app", build: { app: { path: "com.example.app.apk" } } };

function prepareInput(h: ReturnType<typeof harness>, rowId: string, checkout: string, app: AppConfig = APP): PrepareInput {
  return {
    row: h.tables.get(rowId),
    projectId: "prj_1",
    checkout,
    mainRoot: checkout,
    app,
    vars: { bundler: { port: 8082, url: "http://localhost:8082" }, services: { api: { port: 3001, url: "http://localhost:3001" } } },
    env: {},
    pointedAt: "http://localhost:8082",
    log: () => {},
    step: () => {},
    signal: new AbortController().signal,
    onSpawn: () => {},
  };
}

test("android tables are AVDs vibeboard creates from the newest native image and a Pixel profile, each on a console port of its own", async () => {
  const h = harness();
  try {
    const rows = await h.tables.create({ platform: "android", count: 2 });
    assert.deepEqual(
      rows.map((r) => [r.name, r.device_name, r.udid, r.runtime]),
      [
        ["vibeboard-android-1", "vibeboard-android-1", "emulator-5554", IMAGE],
        ["vibeboard-android-2", "vibeboard-android-2", "emulator-5556", IMAGE],
      ],
    );
    assert.ok(h.world.calls.includes(`avdmanager create avd -n vibeboard-android-1 -k ${IMAGE} -d pixel_9`), h.world.calls.join("\n"));
    assert.deepEqual([...h.world.avds], ["vibeboard-android-1", "vibeboard-android-2"]);
  } finally {
    h.done();
  }
});

test("preparing an android table boots its AVD on its port, pins the status bar, forwards the dev servers and installs the dev build once", async () => {
  const h = harness();
  const checkout = mkdtempSync(join(tmpdir(), "vibeboard-checkout-"));
  try {
    writeFileSync(join(checkout, "com.example.app.apk"), "apk");
    const [row] = await h.tables.create({ platform: "android", count: 1, deviceType: "pixel_7" });
    await h.tables.prepare(prepareInput(h, row.id, checkout));
    assert.deepEqual(h.world.spawned, [["emulator", "-avd", "vibeboard-android-1", "-port", "5554", "-no-boot-anim", "-no-audio", ...(headless() ? ["-no-window"] : [])]]);
    assert.ok(h.world.calls.some((c) => c.startsWith("adb -s emulator-5554 shell settings put global sysui_demo_allowed 1") && c.includes("hhmm 0941")), "demo mode pins the clock");
    assert.ok(h.world.calls.includes("adb -s emulator-5554 reverse tcp:3001 tcp:3001"));
    assert.ok(h.world.calls.includes("adb -s emulator-5554 reverse tcp:8082 tcp:8082"));
    assert.ok(h.world.calls.some((c) => c.startsWith("adb -s emulator-5554 install -r -t -d ") && c.endsWith("com.example.app.apk")));
    const table = h.tables.toTable(h.tables.get(row.id), null);
    assert.equal(table.pointedAt, "http://localhost:8082");
    assert.ok(table.installed.prj_1, "the install is recorded for the project");

    h.world.calls.length = 0;
    await h.tables.prepare(prepareInput(h, row.id, checkout));
    assert.equal(h.world.spawned.length, 1, "a running emulator is not booted again");
    assert.ok(!h.world.calls.some((c) => c.includes(" install ")), "an installed build is not installed again");
  } finally {
    h.done();
    rmSync(checkout, { recursive: true, force: true });
  }
});

test("an android table whose port another emulator took boots on a free port, and the table follows it", async () => {
  const h = harness();
  const checkout = mkdtempSync(join(tmpdir(), "vibeboard-checkout-"));
  try {
    writeFileSync(join(checkout, "com.example.app.apk"), "apk");
    const [row] = await h.tables.create({ platform: "android", count: 1 });
    h.world.avds.add("Pixel_8_API_35");
    h.world.running.set("emulator-5554", "Pixel_8_API_35");
    const input = prepareInput(h, row.id, checkout);
    await h.tables.prepare(input);
    assert.equal(input.row.udid, "emulator-5556", "the run's row has the new serial");
    assert.equal(h.tables.get(row.id).udid, "emulator-5556");
    assert.deepEqual(h.world.spawned[0].slice(0, 5), ["emulator", "-avd", "vibeboard-android-1", "-port", "5556"]);
    assert.equal(h.world.running.get("emulator-5554"), "Pixel_8_API_35", "the other emulator is left alone");
  } finally {
    h.done();
    rmSync(checkout, { recursive: true, force: true });
  }
});

test("an android table without the dev build and with nothing to install says how to get it there", async () => {
  const h = harness();
  try {
    const [row] = await h.tables.create({ platform: "android", count: 1 });
    await assert.rejects(h.tables.prepare(prepareInput(h, row.id, tmpdir(), { ...APP, build: undefined })), /the dev build \(com\.example\.app\) is not installed on vibeboard-android-1: build the app's \.apk/);
  } finally {
    h.done();
  }
});

test("a deleted AVD marks its table missing; removing a table deletes its AVD", async () => {
  const h = harness();
  try {
    const [a, b] = await h.tables.create({ platform: "android", count: 2 });
    h.world.avds.delete(a.device_name);
    await h.tables.refreshDevices(0);
    const missing = h.tables.toTable(h.tables.get(a.id), null);
    assert.equal(missing.health, "missing");
    assert.equal(missing.device.state, "missing");
    assert.match(missing.healthReason ?? "", /emulator/);
    assert.equal(h.tables.toTable(h.tables.get(b.id), null).device.state, "shutdown");

    await h.tables.remove(b.id, false);
    assert.ok(h.world.calls.includes(`avdmanager delete avd -n ${b.device_name}`));
    assert.equal(h.world.avds.has(b.device_name), false);
    assert.deepEqual(h.tables.rows().map((r) => r.id), [a.id]);
  } finally {
    h.done();
  }
});

test("an AVD started by hand on another port moves its table's serial there", async () => {
  const h = harness();
  try {
    const [row] = await h.tables.create({ platform: "android", count: 1 });
    h.world.running.set("emulator-5580", row.device_name);
    assert.equal(await h.tables.refreshDevices(0), true);
    assert.equal(h.tables.get(row.id).udid, "emulator-5580");
    assert.equal(h.tables.toTable(h.tables.get(row.id), null).device.state, "booted");
  } finally {
    h.done();
  }
});

test("android tables need the SDK: without one, creating them says what to install", async () => {
  const ctx = createTestCtx();
  try {
    const world: World = { avds: new Set(), running: new Map(), installed: new Map(), calls: [], spawned: [] };
    const procs = fakeAndroid(world);
    const emulators = new Emulators(procs, { logDir: ctx.home, sdk: () => ({ root: null, adb: "adb", emulator: "emulator", avdmanager: null }) });
    const tables = new TableManager({ db: ctx.db, home: ctx.home, procs, simctl: new Simctl(procs), emulators, log: ctx.log, onChange: () => {} });
    await assert.rejects(tables.create({ platform: "android", count: 1 }), /Android SDK.*ANDROID_HOME/);
    assert.equal(tables.rows().length, 0);
  } finally {
    ctx.cleanup();
  }
});

test("the newest system image this machine runs natively is picked, a plain Google APIs image first", () => {
  const img = (api: number, tag: string, abi: string) => ({ package: `system-images;android-${api};${tag};${abi}`, api, tag, abi });
  const images = [img(36, "google_apis", "x86_64"), img(35, "google_apis_playstore", "arm64-v8a"), img(35, "google_apis", "arm64-v8a"), img(34, "default", "arm64-v8a")];
  assert.equal(pickSystemImage(images, "arm64")?.package, "system-images;android-35;google_apis;arm64-v8a");
  assert.equal(pickSystemImage(images, "x64")?.package, "system-images;android-36;google_apis;x86_64");
  assert.equal(pickSystemImage([], "arm64"), null);
});

test("the SDK is found through ANDROID_HOME, with its tools and system images", () => {
  const dir = sdkDir([`android-35/google_apis/${ABI}`, "android-34/default/x86"]);
  try {
    assert.equal(dir.sdk.root, dir.root);
    assert.equal(dir.sdk.adb, join(dir.root, "platform-tools", "adb"));
    assert.equal(dir.sdk.avdmanager, join(dir.root, "cmdline-tools", "latest", "bin", "avdmanager"));
    assert.deepEqual(listSystemImages(dir.root).map((i) => i.package).sort(), ["system-images;android-34;default;x86", IMAGE].sort());
    assert.deepEqual(locateSdk({}, "linux", join(dir.root, "nowhere")), { root: null, adb: "adb", emulator: "emulator", avdmanager: null });
    assert.deepEqual(sdkRoots({}, "darwin", "/Users/me"), [join("/Users/me", "Library", "Android", "sdk")]);
  } finally {
    dir.done();
  }
});

test("adb and emulator output is read without the launcher's noise", () => {
  assert.deepEqual(parseAdbDevices("List of devices attached\nemulator-5554\tdevice\nemulator-5556\toffline\nR58M\tunauthorized\n\n"), [
    { serial: "emulator-5554", state: "device" },
    { serial: "emulator-5556", state: "offline" },
    { serial: "R58M", state: "unauthorized" },
  ]);
  assert.deepEqual(parseAvdList("INFO    | Storing crashdata in: /tmp/x\nPixel_9_API_35\nvibeboard-android-1\n"), ["Pixel_9_API_35", "vibeboard-android-1"]);
  assert.equal(pickDeviceProfile("tv_1080p\npixel_7\npixel_9_pro\npixel_9\npixel_10\n"), "pixel_10");
  assert.equal(pickDeviceProfile("Nexus 5\npixel_xl\n"), "pixel_xl");
  assert.equal(portOf("emulator-5556"), 5556);
  assert.equal(portOf("R58M"), null);
  assert.equal(freePort([5554, 5556]), 5558);
  assert.equal(freePort([5555]), 5556, "an emulator also uses the port after its console");
});

test("the ports an emulator gets forwarded are the bundler's and every dev server's", () => {
  assert.deepEqual(forwardedPorts({ bundler: { port: 8082 }, services: { api: { port: 3001 }, web: { port: 5173 } } }), [3001, 5173, 8082]);
  assert.deepEqual(forwardedPorts({ checkout: "/x" }), []);
});

test("an emulator has no window on Linux without a display, unless VIBEBOARD_EMULATOR_HEADLESS says otherwise", () => {
  assert.equal(headless({}, "linux"), true);
  assert.equal(headless({ DISPLAY: ":0" }, "linux"), false);
  assert.equal(headless({}, "darwin"), false);
  assert.equal(headless({ VIBEBOARD_EMULATOR_HEADLESS: "1" }, "darwin"), true);
  assert.equal(headless({ VIBEBOARD_EMULATOR_HEADLESS: "0" }, "linux"), false);
});

test("adb and Maestro's Android driver failures count as device errors; a flow's own failure does not", () => {
  assert.ok(deviceErrorIn("error: device 'emulator-5554' not found"));
  assert.ok(deviceErrorIn("adb: device offline"));
  assert.ok(deviceErrorIn("io.grpc.StatusRuntimeException: UNAVAILABLE: io exception"));
  assert.ok(deviceErrorIn("Device emulator-5554 was requested, but it is not connected."));
  assert.equal(deviceErrorIn("Element not found: Text matching regex: device not found"), null);
});

test("doctor checks the Android SDK, and fails only when a project captures on Android", () => {
  const dir = sdkDir();
  try {
    assert.equal(checkAndroid({ android: true }, dir.sdk).state, "ok");
    const none = { root: null, adb: "adb", emulator: "emulator", avdmanager: null };
    assert.equal(checkAndroid({ android: true }, none).state, "fail");
    assert.equal(checkAndroid({ android: false }, none).state, "skip");
    const bare = sdkDir([]);
    try {
      const check = checkAndroid({ android: true }, bare.sdk);
      assert.equal(check.state, "fail");
      assert.match(check.fix ?? "", /sdkmanager "system-images;android-35;google_apis;/);
    } finally {
      bare.done();
    }
  } finally {
    dir.done();
  }
});
