// Threads work in stations (src/tasks/stationing.ts over src/runner/stations.ts): the launch, the wait when none is
// free, parking the thread that waits for its owner, bringing a parked thread back before a message reaches it, the
// guard against a parked thread's turn, and what ends a thread's stay. Real git on a throwaway repo; T3 is stubbed.
import assert from "node:assert/strict";
import { execFileSync } from "node:child_process";
import { existsSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { test } from "node:test";
import { realProcesses } from "../../../src/runner/procs.ts";
import { Stations } from "../../../src/runner/stations.ts";
import { WarmCheckouts } from "../../../src/runner/warm.ts";
import type { StationsApi } from "../../../src/shared/stations.ts";
import type { Task, ThreadInfo } from "../../../src/shared/types.ts";
import { isolateGit } from "../../helpers/git.ts";
import { owner, taskHarness } from "../../helpers/task-harness.ts";

isolateGit();

const git = (cwd: string, ...args: string[]) => execFileSync("git", args, { cwd, encoding: "utf8", stdio: ["ignore", "pipe", "pipe"] }).trimEnd();

async function until(what: string, check: () => boolean, ms = 10_000): Promise<void> {
  const end = Date.now() + ms;
  while (!check()) {
    if (Date.now() > end) throw new Error(`timed out waiting for ${what}`);
    await new Promise((r) => setTimeout(r, 20));
  }
}

interface Launch {
  workspace: { type: string; worktreePath?: string; branch?: string };
  title: string;
  prompt: string;
}

/** The harness with real stations on its repo (a stand-in for the runner's StationService: no dev servers, no Docker). */
function world(opts: { max: number; autoPark?: boolean }) {
  const h = taskHarness({ connected: true });
  const warm = new WarmCheckouts(h.ctx.home, realProcesses);
  const listeners = new Set<() => void>();
  const stations = new Stations({ db: h.ctx.db, procs: realProcesses, warm, log: h.ctx.log, onFreed: () => listeners.forEach((l) => l()) });
  const prepared: string[] = [];
  const api: StationsApi = {
    max: () => opts.max,
    record: (id) => stations.record(id),
    records: (projectId) => stations.all(projectId),
    claim: (input) => stations.claim({ ...input, root: h.project.root, max: opts.max }),
    park: (id) => stations.park(id),
    resume: (input) => stations.resume({ ...input, root: h.project.root }),
    release: (id, o) => stations.release(id, o),
    prepare: async (id, o) => {
      prepared.push(id);
      o?.onDeps?.();
      return null;
    },
    rest: () => {},
    step: () => null,
    view: async () => {
      throw new Error("not used here");
    },
    onFreed: (listener) => {
      const fn = () => listener(h.project.id);
      listeners.add(fn);
      return () => listeners.delete(fn);
    },
  };
  (h.runner as { stations?: StationsApi }).stations = api;
  (h.settings as { stations?: unknown }).stations = { enabled: true, max: opts.max, autoPark: opts.autoPark ?? true, keepStackWarm: false };
  api.onFreed(() => void h.core.stationing.drain());
  // One T3 thread per launch, and the calls the stations make on T3.
  let n = 0;
  const sent: { threadId: string; text: string }[] = [];
  const interrupted: string[] = [];
  const t3 = h.t3 as unknown as Record<string, unknown>;
  t3.launchThread = async (input: Record<string, unknown>) => (h.launches.push(input), { threadId: `th_${++n}` });
  t3.sendMessage = async (threadId: string, text: string) => void sent.push({ threadId, text });
  t3.interrupt = async (threadId: string) => void interrupted.push(threadId);
  t3.waitIdle = async () => undefined;
  t3.archive = async () => undefined;
  const ask = (text: string): Promise<Task> => h.tasks.launch(h.project.id, "ask", { text }, owner);
  /** The thread's turn ends with changed code: a try, and the thread waits for its owner. */
  const endTurn = async (task: Task): Promise<void> => {
    h.core.store.updateTask(task.id, { state: "working" });
    await h.tasks.turnEnded(task.id);
  };
  const launches = (): Launch[] => h.launches as unknown as Launch[];
  const slot = (i: number): string => warm.slotPath(h.project.id, i);
  return { h, warm, stations, api, prepared, sent, interrupted, ask, endTurn, launches, slot };
}

test("a thread is launched in a station: an existing worktree on its branch, made ready first", async () => {
  const w = world({ max: 2 });
  try {
    const task = await w.ask("Make the title bigger");
    assert.equal(task.state, "preparing");
    const launch = w.launches()[0];
    assert.deepEqual(launch.workspace, { type: "existing_worktree", worktreePath: w.slot(0), branch: task.branch });
    assert.equal(task.worktreePath, w.slot(0));
    assert.equal(git(w.slot(0), "rev-parse", "--abbrev-ref", "HEAD"), task.branch);
    assert.equal(git(w.slot(0), "rev-parse", "HEAD"), w.h.head);
    assert.deepEqual(task.station?.desk, { n: 1, state: "attached", step: null });
    assert.deepEqual(w.prepared, [task.id], "its dependencies and dev servers were asked for before the launch");
    assert.match(launch.prompt, /Your worktree is station 1, a checkout vibeboard keeps warm: its dependencies are installed/);
    assert.doesNotMatch(launch.prompt, /syncs your worktree into its own warm checkout/, "the old advice is for threads in a worktree of their own");
    // A second thread gets the next station, not a worktree of its own.
    const second = await w.ask("Fix the footer");
    assert.equal(w.launches()[1].workspace.worktreePath, w.slot(1));
    assert.equal(second.station?.desk?.n, 2);
  } finally {
    w.h.cleanup();
  }
});

test("stations off: the thread gets a worktree of its own, as before", async () => {
  const w = world({ max: 0 });
  try {
    const task = await w.ask("Make the title bigger");
    assert.equal(w.launches()[0].workspace.type, "worktree");
    assert.match(w.launches()[0].prompt, /syncs your worktree into its own warm checkout/);
    assert.equal(task.station?.desk, undefined);
    assert.equal(w.stations.all().length, 0);
  } finally {
    w.h.cleanup();
  }
});

test("no station free: the thread waits, and takes the station when its thread's turn ends", async () => {
  const w = world({ max: 1 });
  try {
    const a = await w.ask("First");
    const b = await w.ask("Second");
    assert.equal(b.state, "sending");
    assert.equal(b.station?.text, "Waiting for a station");
    assert.equal(b.station?.phase, "queued");
    assert.equal(w.launches().length, 1);
    // The first thread's turn ends: it waits for its owner, so it is parked and the second one starts in its station.
    writeFileSync(join(w.slot(0), "first.ts"), "the first thread's uncommitted file\n");
    await w.endTurn(a);
    await until("the second launch", () => w.launches().length === 2);
    assert.equal(w.launches()[1].workspace.worktreePath, w.slot(0));
    await until("the second thread's state", () => w.h.tasks.get(b.id).state === "preparing");
    const parked = w.h.tasks.get(a.id);
    assert.equal(parked.state, "review");
    assert.equal(parked.worktreePath, null, "a parked thread has no folder of its own");
    assert.deepEqual(parked.station?.desk, { n: 1, state: "parked", step: null });
    assert.equal(git(w.slot(0), "rev-parse", "--abbrev-ref", "HEAD"), w.h.tasks.get(b.id).branch);
    assert.ok(!existsSync(join(w.slot(0), "first.ts")));
    assert.equal(w.h.tasks.byCheckout(w.slot(0))?.id, b.id, "the folder is the second thread's now");
  } finally {
    w.h.cleanup();
  }
});

test("a message to a parked thread brings it back first; while its station is at work, the message waits", async () => {
  const w = world({ max: 1 });
  try {
    const a = await w.ask("First");
    const b = await w.ask("Second");
    writeFileSync(join(w.slot(0), "first.ts"), "the first thread's uncommitted file\n");
    await w.endTurn(a);
    await until("the second launch", () => w.launches().length === 2);
    await until("the second thread's state", () => w.h.tasks.get(b.id).state === "preparing");
    // The second thread works in the station: the first one's message waits.
    await w.h.tasks.say(a.id, "Bolder", owner);
    assert.deepEqual(w.sent, []);
    assert.equal(w.h.tasks.get(a.id).station?.text, "Waiting for station 1");
    assert.equal(w.h.tasks.get(a.id).station?.desk?.state, "waiting");
    // Its turn ends: the first thread is back on its branch with its file, and the message goes out.
    await w.endTurn(w.h.tasks.get(b.id));
    await until("the queued message", () => w.sent.length === 1);
    assert.deepEqual(w.sent[0], { threadId: "th_1", text: "Bolder" });
    assert.equal(git(w.slot(0), "rev-parse", "--abbrev-ref", "HEAD"), a.branch);
    assert.ok(existsSync(join(w.slot(0), "first.ts")));
    assert.equal(w.h.tasks.get(a.id).worktreePath, w.slot(0));
    assert.equal(w.h.tasks.get(a.id).station?.desk?.state, "attached");
    assert.equal(w.h.tasks.get(b.id).station?.desk?.state, "parked");
  } finally {
    w.h.cleanup();
  }
});

test("a parked thread whose turn starts anyway is stopped, brought back and told to go on", async () => {
  const w = world({ max: 1 });
  try {
    const a = await w.ask("First");
    const b = await w.ask("Second");
    await w.endTurn(a);
    await until("the second launch", () => w.launches().length === 2);
    await until("the second thread's state", () => w.h.tasks.get(b.id).state === "preparing");
    await w.endTurn(w.h.tasks.get(b.id));
    assert.equal(w.h.tasks.get(a.id).station?.desk?.state, "parked");
    // The owner writes to the first thread in T3: its agent starts in a folder that holds the second thread's code.
    const working = { threadId: "th_1", state: "working", activeRunId: "run_9", worktreePath: w.slot(0), branch: a.branch } as unknown as ThreadInfo;
    w.h.tasks.onThread(working, { ...working, state: "done", activeRunId: null } as unknown as ThreadInfo);
    await until("the message that tells it to go on", () => w.sent.length === 1);
    assert.deepEqual(w.interrupted, ["th_1"]);
    assert.equal(w.sent[0].threadId, "th_1");
    assert.match(w.sent[0].text, /this thread was parked/);
    assert.equal(git(w.slot(0), "rev-parse", "--abbrev-ref", "HEAD"), a.branch);
    assert.equal(w.h.tasks.get(b.id).station?.desk?.state, "parked");
  } finally {
    w.h.cleanup();
  }
});

test("discard frees the station at once, and the thread that waited starts in it", async () => {
  const w = world({ max: 1 });
  try {
    const a = await w.ask("First");
    const b = await w.ask("Second");
    assert.equal(b.state, "sending");
    await w.h.tasks.discard(a.id, owner);
    assert.equal(w.stations.record(a.id), null);
    await until("the second launch", () => w.launches().length === 2);
    assert.equal(w.launches()[1].workspace.worktreePath, w.slot(0));
    assert.ok(existsSync(join(w.slot(0), ".git")), "the station is never removed");
    assert.equal(git(w.slot(0), "rev-parse", "--abbrev-ref", "HEAD"), b.branch);
    // The discarded thread's branch was free to delete: nothing has it checked out.
    assert.equal(git(w.h.project.root, "branch", "--list", a.branch as string), "");
  } finally {
    w.h.cleanup();
  }
});

test("a launch T3 refuses gives its station back", async () => {
  const w = world({ max: 1 });
  try {
    (w.h.t3 as unknown as Record<string, unknown>).launchThread = async () => {
      throw Object.assign(new Error("no such project"), { definite: true });
    };
    const task = await w.ask("First");
    assert.equal(task.state, "failed");
    await until("the station to be free", () => w.stations.record(task.id) === null);
    assert.equal(w.warm.held(w.slot(0)), false);
  } finally {
    w.h.cleanup();
  }
});

test("auto-park off: a thread that waits for its owner keeps its station until the owner parks it", async () => {
  const w = world({ max: 1, autoPark: false });
  try {
    const a = await w.ask("First");
    const b = await w.ask("Second");
    await w.endTurn(a);
    await new Promise((r) => setTimeout(r, 150));
    assert.equal(w.launches().length, 1);
    assert.equal(w.h.tasks.get(b.id).station?.text, "Waiting for a station");
    // Not while it works; once it waits for the owner, yes.
    const parked = await w.h.tasks.parkStation(a.id);
    assert.equal(parked.station?.desk?.state, "parked");
    await until("the second launch", () => w.launches().length === 2);
    // And the owner brings it back by hand: the second thread is still starting, so it has to wait.
    await assert.rejects(w.h.tasks.resumeStation(a.id), (e: { code?: string }) => e.code === "station_busy");
  } finally {
    w.h.cleanup();
  }
});

test("a thread at work cannot be parked", async () => {
  const w = world({ max: 1 });
  try {
    const a = await w.ask("First");
    await assert.rejects(w.h.tasks.parkStation(a.id), (e: { code?: string }) => e.code === "thread_busy");
    assert.equal(w.stations.record(a.id)?.state, "attached");
  } finally {
    w.h.cleanup();
  }
});

test("a parked thread's turn end captures nothing: the folder holds another thread's code", async () => {
  const w = world({ max: 1 });
  try {
    const a = await w.ask("First");
    const b = await w.ask("Second");
    await w.endTurn(a);
    await until("the second launch", () => w.launches().length === 2);
    await until("the second thread's state", () => w.h.tasks.get(b.id).state === "preparing");
    const tries = w.h.tasks.get(a.id).iterations.length;
    const captures = w.h.requests.length;
    // Its turn ran anyway (written to in T3) and ended before the guard brought it back.
    w.h.core.store.updateTask(a.id, { state: "working" });
    await w.h.tasks.turnEnded(a.id);
    const after = w.h.tasks.get(a.id);
    assert.equal(after.state, "review");
    assert.equal(after.iterations.length, tries, "no try was made from the second thread's code");
    assert.equal(w.h.requests.length, captures, "no capture was asked for");
    await assert.rejects(w.h.tasks.submitIteration({ taskId: a.id, label: "x", summary: "" }), (e: { code?: string }) => e.code === "no_worktree");
  } finally {
    w.h.cleanup();
  }
});
