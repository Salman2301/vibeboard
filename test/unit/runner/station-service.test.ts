// The stations as the daemon serves them (src/runner/station-service.ts): getting a thread's station ready where it
// stands (install, dev servers kept in use while the thread works, the local stack), the keep-warm rules for the
// stack, and the view with each station's chain. Real git and install records; dev servers, Docker and the local
// environment are fakes.
import assert from "node:assert/strict";
import { execFileSync } from "node:child_process";
import { mkdirSync } from "node:fs";
import { join } from "node:path";
import { test } from "node:test";
import type { Services } from "../../../src/core/context.ts";
import { defaultSettings } from "../../../src/platform/settings.ts";
import { Prewarmer } from "../../../src/runner/prewarm.ts";
import { realProcesses, type ProcessAdapter } from "../../../src/runner/procs.ts";
import { StationService } from "../../../src/runner/station-service.ts";
import { stationMax, Stations } from "../../../src/runner/stations.ts";
import { WarmCheckouts } from "../../../src/runner/warm.ts";
import { WorktreeSetup } from "../../../src/runner/worktree.ts";
import type { VibeBoardConfig } from "../../../src/shared/config.ts";
import { createTempRepo, createTestCtx } from "../../helpers/ctx.ts";
import { isolateGit } from "../../helpers/git.ts";
import { onAbort } from "../../helpers/abort.ts";

isolateGit();

const CONFIG = {
  version: 1,
  worktree: { install: "true" },
  services: { web: { start: "serve", port: { fixed: 5173 }, ready: { http: "/" } } },
  apps: { web: { title: "Web", platform: "web", runner: "playwright", flowsDir: "e2e" } },
} as unknown as VibeBoardConfig;

interface StackState {
  useForCaptures: boolean;
  dockerRunning: boolean;
  /** Compose services and their state. */
  services: { service: string; state: string }[];
  last: { action: string; ok: boolean } | null;
  adopted: string | null;
  /** Docker runs but `docker compose ps` timed out. */
  unknown?: string | null;
}

function harness(opts: { hang?: boolean; settings?: Partial<ReturnType<typeof defaultSettings>["stations"]>; config?: VibeBoardConfig } = {}) {
  const repo = createTempRepo({ "README.md": "# demo\n", "package.json": "{}\n" });
  const sha = repo.git("rev-parse", "HEAD");
  const calls = { ensure: [] as string[], released: 0, started: [] as string[], shell: [] as string[], changed: 0 };
  const servers: { checkout: string; name: string; port: number; url: string; state: "up" }[] = [];
  const devServers = {
    ensure: async (input: { checkout: string; name: string; signal?: AbortSignal }) => {
      calls.ensure.push(`${input.name}@${input.checkout}`);
      if (opts.hang) await new Promise<void>((_, reject) => onAbort(input.signal, () => reject(new Error("aborted"))));
      servers.push({ checkout: input.checkout, name: input.name, port: 5173, url: "http://127.0.0.1:5173", state: "up" });
      return { id: "dev_1", name: input.name, port: 5173, url: "http://127.0.0.1:5173", pid: 1, release: () => void calls.released++ };
    },
    stopCheckout: async () => undefined,
    list: () => servers,
  };
  const stack: StackState = { useForCaptures: true, dockerRunning: true, services: [{ service: "postgres", state: "exited" }], last: null, adopted: null };
  const localEnv = {
    status: async () => ({
      useForCaptures: stack.useForCaptures,
      plan: { compose: ["compose.yaml"], up: "docker compose up -d" },
      docker: { installed: true, running: stack.dockerRunning, problem: stack.dockerRunning ? null : "Docker is not running.", hints: [{ title: "Start Docker Desktop", command: "open -a Docker" }] },
      services: stack.unknown ? [] : stack.services,
      servicesUnknown: stack.unknown ?? null,
      running: null,
      last: stack.last,
      adopted: stack.adopted,
    }),
    stack: async () => ({ services: stack.unknown ? [] : stack.services.map((s) => ({ ...s, ports: [{ host: 5432, container: 5432 }] })), line: "demo · pg :5432 · 1/1" }),
    start: async (_id: string, action: string) => {
      calls.started.push(action);
      stack.services = stack.services.map((s) => ({ ...s, state: "running" }));
      stack.last = { action, ok: true };
    },
    idle: async () => undefined,
    summary: () => ({}),
    captureEnv: () => ({}),
  };
  const settings = { ...defaultSettings(), stations: { ...defaultSettings().stations, ...opts.settings } };
  const ctx = createTestCtx({
    projects: { get: () => ({ id: "prj_1", slug: "demo", name: "Demo", root: repo.root, baseBranch: "main" }), config: () => opts.config ?? CONFIG, list: () => [] } as unknown as Services["projects"],
    settings: { get: () => settings } as unknown as Services["settings"],
    localEnv: localEnv as unknown as Services["localEnv"],
  });
  // `open -g -a Docker` starts Docker: here it only flips the fake daemon on.
  const procs: ProcessAdapter = {
    ...realProcesses,
    async exec(file, args, o = {}) {
      const line = [file, ...args].join(" ");
      if (/open -g -a Docker/.test(line)) {
        calls.shell.push("open -g -a Docker");
        stack.dockerRunning = true;
        return { code: 0, signal: null, stdout: "", stderr: "", timedOut: false, error: null };
      }
      return realProcesses.exec(file, args, o);
    },
  };
  const warm = new WarmCheckouts(ctx.home, realProcesses);
  const worktree = new WorktreeSetup(ctx.db, realProcesses);
  const prewarmer = new Prewarmer({ ctx, warm, worktree, devServers: devServers as never, tables: { rows: () => [{ platform: "web" }] } as never, onChange: () => undefined });
  const folders: Stations = new Stations({ db: ctx.db, procs: realProcesses, warm, log: ctx.log, onFreed: (p) => service.freed(p) });
  const service: StationService = new StationService({ ctx, procs, stations: folders, warm, prewarmer, worktree, devServers: devServers as never, devicesAt: () => [], onChange: () => void calls.changed++, dockerPollMs: 5 });
  const claim = (taskId: string, branch: string) => service.claim({ projectId: "prj_1", taskId, sha, branch });
  return { repo, sha, calls, stack, ctx, warm, service, folders, claim, cleanup: () => (service.stop(), ctx.cleanup(), repo.cleanup()) };
}

test("how many stations: the project's own number, else the setting; off with the setting or without vibeboard checkouts", () => {
  const settings = { stations: { enabled: true, max: 4 } };
  assert.equal(stationMax({}, settings), 4);
  assert.equal(stationMax({ worktree: { stations: 2 } }, settings), 2);
  assert.equal(stationMax({ worktree: { stations: 9 } }, settings), 6, "never more than six");
  assert.equal(stationMax({ worktree: { stations: false } }, settings), 0);
  assert.equal(stationMax({ worktree: { warm: false } }, settings), 0);
  assert.equal(stationMax({}, { stations: { enabled: false, max: 4 } }), 0);
  assert.equal(stationMax(null, settings), 0, "no readable config");
  assert.equal(stationMax({}, null), 4, "no settings: the default");
});

test("prepare: the install runs in the station, its dev server stays in use until the thread rests, the stack is started", async () => {
  const h = harness();
  try {
    const res = await h.claim("t1", "vibeboard/a-1");
    assert.ok(res.ok);
    const path = res.record.path;
    let deps = 0;
    assert.equal(await h.service.prepare("t1", { app: "web", onDeps: () => void deps++ }), null);
    assert.ok(deps >= 1, "the thread was told its dependencies are in");
    assert.deepEqual(h.calls.ensure, [`web@${path}`], "started on the station's own folder: no other checkout");
    assert.equal(h.calls.released, 0, "kept in use while the thread works: the idle sweep leaves it alone");
    assert.deepEqual(h.calls.started, ["up"], "the stack was down and captures use it");
    assert.equal(h.service.step("t1"), null);
    // The turn ends: the dev server may idle out. A second rest changes nothing.
    h.service.rest("t1");
    h.service.rest("t1");
    assert.equal(h.calls.released, 1);
    // Prepared again for the next message: in use again, and the stack is up so nothing is started twice.
    await h.service.prepare("t1");
    assert.deepEqual(h.calls.started, ["up"]);
    // The thread leaves: its hold on the dev server goes with it.
    await h.service.release("t1", { saved: true });
    assert.equal(h.calls.released, 2);
  } finally {
    h.cleanup();
  }
});

test("a thread parked while its station is made ready: the work stops, nothing stays in use", async () => {
  const h = harness({ hang: true });
  try {
    const res = await h.claim("t1", "vibeboard/a-1");
    assert.ok(res.ok);
    let deps = 0;
    const preparing = h.service.prepare("t1", { onDeps: () => void deps++ });
    const end = Date.now() + 10_000;
    while (!h.calls.ensure.length && Date.now() < end) await new Promise((r) => setTimeout(r, 10));
    assert.equal(h.service.step("t1"), "Starting web");
    assert.ok(deps >= 1, "the install was over before the dev server started");
    await h.service.park("t1");
    assert.equal(await preparing, null, "stopped, not failed");
    assert.equal(h.calls.released, 0);
    assert.equal(h.service.record("t1")?.state, "parked");
  } finally {
    h.cleanup();
  }
});

test("a Docker that runs but does not answer leaves the stack unknown: no Start, no up that would hang", async () => {
  const h = harness();
  try {
    h.stack.unknown = "Docker is not answering (docker compose ps timed out)";
    const line = await h.service.stack("prj_1");
    assert.deepEqual(line, { state: "unknown", text: "Docker is not answering (docker compose ps timed out)", services: [], action: null });
    await h.service.ensureStack("prj_1");
    assert.deepEqual(h.calls.started, [], "no docker compose up against a hung engine");
  } finally {
    h.cleanup();
  }
});

test("the stack is kept warm only where it is wanted: not when captures do not use it, not against the owner's stop, not when the setting is off", async () => {
  const h = harness();
  try {
    h.stack.useForCaptures = false;
    await h.service.ensureStack("prj_1");
    assert.deepEqual(h.calls.started, [], "captures do not use the local stack");
    h.stack.useForCaptures = true;
    h.stack.last = { action: "down", ok: true };
    await h.service.ensureStack("prj_1");
    assert.deepEqual(h.calls.started, [], "the owner stopped it: it stays stopped");
    assert.equal((await h.service.stack("prj_1")).state, "down");
    assert.equal((await h.service.stack("prj_1")).action, "start");
    // The owner presses Start: that is the owner asking.
    await h.service.startStack("prj_1");
    assert.deepEqual(h.calls.started, ["up"]);
    assert.equal((await h.service.stack("prj_1")).state, "up");
    // Up already: nothing to start.
    await h.service.ensureStack("prj_1");
    assert.deepEqual(h.calls.started, ["up"]);
  } finally {
    h.cleanup();
  }
  const off = harness({ settings: { keepStackWarm: false } });
  try {
    await off.service.ensureStack("prj_1");
    assert.deepEqual(off.calls.started, []);
  } finally {
    off.cleanup();
  }
});

test("Docker itself is started when it is down, in the background, then the stack", async () => {
  const h = harness();
  try {
    h.stack.dockerRunning = false;
    const down = await h.service.stack("prj_1");
    assert.equal(down.state, "no-docker");
    assert.equal(down.action, "start-docker");
    assert.equal(down.text, "Docker is not running.");
    await h.service.ensureStack("prj_1");
    assert.deepEqual(h.calls.shell, ["open -g -a Docker"], "-g: the owner's window keeps the focus");
    assert.deepEqual(h.calls.started, ["up"]);
    assert.equal((await h.service.stack("prj_1")).state, "up");
  } finally {
    h.cleanup();
  }
});

test("the view: every station with its chain, the thread in it, and the stack", async () => {
  const h = harness();
  try {
    const empty = await h.service.view("prj_1");
    assert.equal(empty.enabled, true);
    assert.equal(empty.max, 4);
    assert.deepEqual(empty.stations.map((s) => s.phase), ["empty", "empty", "empty", "empty"]);
    assert.equal(empty.stations[0].line, "Made when a thread needs it");
    const res = await h.claim("t1", "vibeboard/a-1");
    assert.ok(res.ok);
    const path = res.record.path;
    let view = await h.service.view("prj_1");
    const one = view.stations[0];
    assert.equal(one.n, 1);
    assert.equal(one.path, path);
    assert.deepEqual(one.code, { branch: "vibeboard/a-1", ref: null, sha: h.sha });
    assert.equal(one.thread?.taskId, "t1");
    assert.deepEqual(one.deps, { state: "down", text: "Not installed yet" });
    assert.deepEqual(one.servers, []);
    assert.equal(view.stack.state, "down");
    // Made ready: installed, its dev server up, the stack up.
    mkdirSync(join(path, "node_modules"));
    await h.service.prepare("t1", { app: "web" });
    view = await h.service.view("prj_1");
    assert.deepEqual(view.stations[0].deps, { state: "ok", text: "Installed" });
    assert.deepEqual(view.stations[0].servers, [{ name: "web", port: 5173, url: "http://127.0.0.1:5173", state: "up" }]);
    assert.deepEqual(view.stack, { state: "up", text: "demo · pg :5432 · 1/1", services: [{ name: "postgres", state: "running", port: 5432 }], action: null });
    // A dependency added in the station: the install is out of date until the next capture runs it.
    execFileSync("sh", ["-c", `echo '{"dependencies":{"left-pad":"1.0.0"}}' > package.json`], { cwd: path });
    assert.equal((await h.service.view("prj_1")).stations[0].deps.state, "warn");
    // Parked: the station is free at the thread's commit, and remembers the thread.
    await h.service.park("t1");
    const parked = (await h.service.view("prj_1")).stations[0];
    assert.equal(parked.phase, "free");
    assert.equal(parked.thread, null);
    assert.deepEqual(parked.parked.map((t) => t.taskId), ["t1"]);
    assert.equal(parked.code.branch, null);
    assert.ok(h.calls.changed > 0, "the clients were told");
  } finally {
    h.cleanup();
  }
});

test("stations off for the project: nothing to claim, an empty view", async () => {
  const h = harness({ config: { ...CONFIG, worktree: { install: "true", stations: false } } as unknown as VibeBoardConfig });
  try {
    assert.equal(h.service.max("prj_1"), 0);
    assert.deepEqual(await h.claim("t1", "vibeboard/a-1"), { ok: false, holders: [] });
    const view = await h.service.view("prj_1");
    assert.equal(view.enabled, false);
    assert.deepEqual(view.stations, []);
  } finally {
    h.cleanup();
  }
});

test("stations and captures share the folders: as many slots as stations, the owner's own number first", async () => {
  const { slotCount } = await import("../../../src/runner/stations.ts");
  const settings = { stations: { enabled: true, max: 4 } };
  assert.equal(slotCount({ worktree: {} }, settings, 2), 4, "two web tables, four stations: a capture may use any free one");
  assert.equal(slotCount({ worktree: { warm: 1 } }, settings, 2), 1, "the owner said one checkout: one, for threads too");
  assert.equal(stationMax({ worktree: { warm: 1 } }, settings), 1);
  assert.equal(slotCount({ worktree: { warm: 1, stations: 3 } }, settings, 2), 3);
  assert.equal(slotCount({ worktree: { warm: false } }, settings, 2), 0);
  assert.equal(slotCount({ worktree: {} }, { stations: { enabled: false, max: 4 } }, 2), 2, "stations off: the warm slots as before");
  assert.equal(slotCount({ worktree: {} }, null, 2), 2);
});
