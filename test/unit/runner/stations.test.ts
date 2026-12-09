import assert from "node:assert/strict";
import { execFileSync } from "node:child_process";
import { existsSync, mkdirSync, mkdtempSync, readFileSync, rmSync, statSync, utimesSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { DatabaseSync } from "node:sqlite";
import { test } from "node:test";
import { realProcesses } from "../../../src/runner/procs.ts";
import { parkedRef, StationBusyError, Stations, STATION_REF_PREFIX } from "../../../src/runner/stations.ts";
import { snapshotWorkingTree, WarmCheckouts } from "../../../src/runner/warm.ts";
import { isolateGit } from "../../helpers/git.ts";

// Real git in temp repos: a station switches, saves and restores a working tree, and that is only worth testing for real.
isolateGit();

const ENV = { ...process.env, GIT_CONFIG_GLOBAL: "/dev/null", GIT_CONFIG_NOSYSTEM: "1", GIT_AUTHOR_NAME: "t", GIT_AUTHOR_EMAIL: "t@t", GIT_COMMITTER_NAME: "t", GIT_COMMITTER_EMAIL: "t@t" };
const git = (cwd: string, ...args: string[]) => execFileSync("git", args, { cwd, encoding: "utf8", env: ENV, stdio: ["ignore", "pipe", "pipe"] }).trimEnd();

const quiet = { debug() {}, info() {}, warn() {}, error() {} };

interface World {
  root: string;
  home: string;
  main: string;
  warm: WarmCheckouts;
  stations: Stations;
  freed: string[];
  switched: string[];
  db: DatabaseSync;
  done: () => void;
}

function world(): World {
  const dir = mkdtempSync(join(tmpdir(), "vibeboard-stations-"));
  const root = join(dir, "repo");
  mkdirSync(root);
  git(root, "init", "-q", "-b", "main");
  writeFileSync(join(root, ".gitignore"), "node_modules/\n.env\n");
  writeFileSync(join(root, "app.ts"), "export const v = 1;\n");
  writeFileSync(join(root, "old.ts"), "removed by a thread\n");
  git(root, "add", "-A");
  git(root, "commit", "-qm", "init");
  const db = new DatabaseSync(":memory:");
  db.exec("CREATE TABLE kv (key TEXT PRIMARY KEY, value TEXT, updated_at TEXT)");
  const home = join(dir, "home");
  const warm = new WarmCheckouts(home, realProcesses);
  const freed: string[] = [];
  const switched: string[] = [];
  const stations = new Stations({ db, procs: realProcesses, warm, log: quiet, onFreed: (p) => freed.push(p), beforeSwitch: async (path) => void switched.push(path) });
  return { root, home, main: git(root, "rev-parse", "HEAD"), warm, stations, freed, switched, db, done: () => rmSync(dir, { recursive: true, force: true }) };
}

const claim = (w: World, taskId: string, branch: string, extra: { max?: number; parkable?: string[]; sha?: string } = {}) =>
  w.stations.claim({ projectId: "p1", root: w.root, taskId, sha: extra.sha ?? w.main, branch, max: extra.max ?? 2, parkable: extra.parkable });

test("a thread moves into a station: a new folder on its branch at its fork, held against syncs", async () => {
  const w = world();
  try {
    const res = await claim(w, "t1", "vibeboard/login-1");
    assert.ok(res.ok);
    assert.equal(res.fresh, true);
    assert.equal(res.record.slot, 0);
    assert.equal(res.record.path, w.warm.slotPath("p1", 0));
    assert.equal(git(res.record.path, "rev-parse", "--abbrev-ref", "HEAD"), "vibeboard/login-1");
    assert.equal(git(res.record.path, "rev-parse", "HEAD"), w.main);
    assert.equal(w.warm.held(res.record.path), true);
    // Asking again (a launch retried) answers the same station.
    const again = await claim(w, "t1", "vibeboard/login-1");
    assert.ok(again.ok);
    assert.equal(again.record.path, res.record.path);
    assert.equal(again.fresh, false);
    // A capture of another checkout never syncs over the thread: with one slot there is none for it.
    assert.equal(await w.warm.acquire({ projectId: "p1", mainRoot: w.root, source: w.root, slots: 1, log: () => {} }), null);
    // With two, it gets the other one.
    const lease = await w.warm.acquire({ projectId: "p1", mainRoot: w.root, source: w.root, slots: 2, log: () => {} });
    assert.equal(lease?.path, w.warm.slotPath("p1", 1));
    lease?.release();
  } finally {
    w.done();
  }
});

test("park and resume: the branch, its commits and the uncommitted work come back as they were; caches stay for the next thread", async () => {
  const w = world();
  try {
    const first = await claim(w, "t1", "vibeboard/login-1", { max: 1 });
    assert.ok(first.ok);
    const at = first.record.path;
    // The thread's work: a commit, then an edit, a new file and a deleted file left uncommitted. And an install.
    writeFileSync(join(at, "committed.ts"), "committed\n");
    git(at, "add", "committed.ts");
    git(at, "commit", "-qm", "thread commit");
    const tip = git(at, "rev-parse", "HEAD");
    writeFileSync(join(at, "app.ts"), "export const v = 2;\n");
    writeFileSync(join(at, "new.ts"), "untracked\n");
    rmSync(join(at, "old.ts"));
    mkdirSync(join(at, "node_modules", "dep"), { recursive: true });
    writeFileSync(join(at, "node_modules", "dep", "index.js"), "x");

    const parked = await w.stations.park("t1");
    assert.equal(parked.state, "parked");
    assert.equal(parked.branch, "vibeboard/login-1");
    assert.equal(w.warm.held(at), false);
    assert.deepEqual(w.freed, ["p1"]);
    // The folder is detached at the thread's commit, with nothing of its uncommitted work, and the install is still there.
    assert.equal(git(at, "rev-parse", "--abbrev-ref", "HEAD"), "HEAD");
    assert.equal(git(at, "status", "--porcelain"), "");
    assert.equal(readFileSync(join(at, "app.ts"), "utf8"), "export const v = 1;\n");
    assert.ok(existsSync(join(at, "old.ts")));
    assert.ok(!existsSync(join(at, "new.ts")));
    assert.ok(existsSync(join(at, "node_modules", "dep", "index.js")));
    // The work is a commit on the thread's tip, kept by the thread's own ref.
    assert.equal(git(w.root, "rev-parse", `${parkedRef("t1")}^`), tip);
    assert.equal(git(w.root, "show", `${parkedRef("t1")}:app.ts`), "export const v = 2;");

    // The next thread takes the same folder (one station): warm, on its own branch at its fork.
    const second = await claim(w, "t2", "vibeboard/signup-2", { max: 1 });
    assert.ok(second.ok);
    assert.equal(second.fresh, false);
    assert.equal(second.record.path, at);
    assert.equal(git(at, "rev-parse", "--abbrev-ref", "HEAD"), "vibeboard/signup-2");
    assert.equal(git(at, "rev-parse", "HEAD"), w.main);
    assert.ok(!existsSync(join(at, "committed.ts")));
    assert.ok(existsSync(join(at, "node_modules", "dep", "index.js")));
    writeFileSync(join(at, "second.ts"), "the second thread's file\n");

    // The first thread wants back: not while the second holds the station, unless it may be parked.
    const refused = await w.stations.resume({ taskId: "t1", root: w.root });
    assert.deepEqual(refused, { ok: false, holder: "t2" });
    const back = await w.stations.resume({ taskId: "t1", root: w.root, parkable: ["t2"] });
    assert.ok(back.ok);
    assert.equal(back.parked, "t2");
    assert.equal(back.note, null);
    assert.equal(git(at, "rev-parse", "--abbrev-ref", "HEAD"), "vibeboard/login-1");
    assert.equal(git(at, "rev-parse", "HEAD"), tip);
    assert.equal(readFileSync(join(at, "app.ts"), "utf8"), "export const v = 2;\n");
    assert.equal(readFileSync(join(at, "new.ts"), "utf8"), "untracked\n");
    assert.ok(!existsSync(join(at, "old.ts")));
    assert.ok(!existsSync(join(at, "second.ts")));
    // Uncommitted again, as the agent left it: nothing staged.
    assert.deepEqual(git(at, "status", "--porcelain").split("\n").sort(), [" D old.ts", " M app.ts", "?? new.ts"].sort());
    // The second thread's file is in its own parked commit.
    assert.equal(git(w.root, "show", `${parkedRef("t2")}:second.ts`), "the second thread's file");
    assert.equal(w.stations.record("t2")?.state, "parked");
  } finally {
    w.done();
  }
});

test("release: the station is detached and clean, the branch is free to delete, the record is gone", async () => {
  const w = world();
  try {
    const res = await claim(w, "t1", "vibeboard/login-1");
    assert.ok(res.ok);
    const at = res.record.path;
    writeFileSync(join(at, "app.ts"), "export const v = 3;\n");
    writeFileSync(join(at, ".env"), "A=1");
    assert.equal(await w.stations.release("t1"), true);
    assert.equal(w.stations.record("t1"), null);
    assert.equal(w.warm.held(at), false);
    assert.equal(git(at, "rev-parse", "--abbrev-ref", "HEAD"), "HEAD");
    assert.equal(git(at, "status", "--porcelain"), "");
    assert.ok(existsSync(join(at, ".env")));
    // Not `saved` by the caller: the uncommitted edit was kept as stray work, never dropped.
    const strays = git(w.root, "for-each-ref", "--format=%(refname)", `${STATION_REF_PREFIX}/p1/0/`).split("\n").filter(Boolean);
    assert.equal(strays.length, 1);
    assert.equal(git(w.root, "show", `${strays[0]}:app.ts`), "export const v = 3;");
    git(w.root, "branch", "-D", "vibeboard/login-1");
    assert.equal(await w.stations.release("t1"), false);
    assert.deepEqual(w.freed, ["p1"]);
  } finally {
    w.done();
  }
});

test("release with `saved`: nothing is kept twice", async () => {
  const w = world();
  try {
    const res = await claim(w, "t1", "vibeboard/login-1");
    assert.ok(res.ok);
    writeFileSync(join(res.record.path, "app.ts"), "export const v = 3;\n");
    await w.stations.release("t1", { saved: true });
    assert.equal(git(w.root, "for-each-ref", "--format=%(refname)", `${STATION_REF_PREFIX}/`), "");
    assert.equal(git(res.record.path, "status", "--porcelain"), "");
  } finally {
    w.done();
  }
});

test("stations fill up to max, then a thread waits unless one may be parked", async () => {
  const w = world();
  try {
    const a = await claim(w, "t1", "vibeboard/a-1");
    const b = await claim(w, "t2", "vibeboard/b-2");
    assert.ok(a.ok && b.ok);
    assert.deepEqual([a.record.slot, b.record.slot], [0, 1]);
    const full = await claim(w, "t3", "vibeboard/c-3");
    assert.deepEqual(full, { ok: false, holders: ["t1", "t2"] });
    // t2 may be parked (its turn ended): t3 takes its station.
    const c = await claim(w, "t3", "vibeboard/c-3", { parkable: ["t2"] });
    assert.ok(c.ok);
    assert.equal(c.parked, "t2");
    assert.equal(c.record.slot, 1);
    assert.equal(w.stations.record("t2")?.state, "parked");
    // A free station with no parked thread is taken before one a parked thread will want back.
    await w.stations.release("t1");
    const d = await claim(w, "t4", "vibeboard/d-4");
    assert.ok(d.ok);
    assert.equal(d.record.slot, 0);
  } finally {
    w.done();
  }
});

test("a free station already at the fork is the one a thread gets", async () => {
  const w = world();
  try {
    const a = await claim(w, "t1", "vibeboard/a-1");
    const b = await claim(w, "t2", "vibeboard/b-2");
    assert.ok(a.ok && b.ok);
    writeFileSync(join(b.record.path, "b.ts"), "b\n");
    git(b.record.path, "add", "-A");
    git(b.record.path, "commit", "-qm", "b");
    const forkOfB = git(b.record.path, "rev-parse", "HEAD");
    await w.stations.release("t1");
    await w.stations.release("t2");
    const c = await claim(w, "t3", "vibeboard/c-3", { sha: forkOfB });
    assert.ok(c.ok);
    assert.equal(c.record.slot, 1);
    // Nothing changed in that folder, so the devices held on its code were left alone.
    assert.ok(!w.switched.includes(c.record.path));
  } finally {
    w.done();
  }
});

test("work nobody holds is kept before a free station is switched", async () => {
  const w = world();
  try {
    const a = await claim(w, "t1", "vibeboard/a-1", { max: 1 });
    assert.ok(a.ok);
    await w.stations.release("t1");
    // An agent of a thread that no longer has the station writes into it.
    writeFileSync(join(a.record.path, "stray.ts"), "written into a free station\n");
    const b = await claim(w, "t2", "vibeboard/b-2", { max: 1 });
    assert.ok(b.ok);
    assert.ok(!existsSync(join(b.record.path, "stray.ts")));
    const strays = git(w.root, "for-each-ref", "--format=%(refname)", `${STATION_REF_PREFIX}/p1/0/`).split("\n").filter(Boolean);
    assert.equal(strays.length, 1);
    assert.equal(git(w.root, "show", `${strays[0]}:stray.ts`), "written into a free station");
    assert.ok(w.switched.includes(b.record.path));
  } finally {
    w.done();
  }
});

test("a station is never parked or switched under a capture", async () => {
  const w = world();
  try {
    const a = await claim(w, "t1", "vibeboard/a-1", { max: 1 });
    assert.ok(a.ok);
    const done = w.warm.use(a.record.path);
    await assert.rejects(w.stations.park("t1"), StationBusyError);
    // And it is not offered to a waiting thread, even when its thread may be parked.
    assert.deepEqual(await claim(w, "t2", "vibeboard/b-2", { max: 1, parkable: ["t1"] }), { ok: false, holders: ["t1"] });
    done();
    assert.equal((await w.stations.park("t1")).state, "parked");
  } finally {
    w.done();
  }
});

test("a restart keeps threads in their stations", async () => {
  const w = world();
  try {
    const a = await claim(w, "t1", "vibeboard/a-1");
    assert.ok(a.ok);
    const warm = new WarmCheckouts(w.home, realProcesses);
    const again = new Stations({ db: w.db, procs: realProcesses, warm, log: quiet });
    assert.equal(warm.held(a.record.path), true);
    assert.equal(again.holderAt(a.record.path)?.taskId, "t1");
    assert.deepEqual(await again.head(a.record.path), { branch: "vibeboard/a-1", sha: w.main });
  } finally {
    w.done();
  }
});

test("a parked thread whose folder was deleted comes back from its branch and its parked commit", async () => {
  const w = world();
  try {
    const a = await claim(w, "t1", "vibeboard/a-1", { max: 1 });
    assert.ok(a.ok);
    writeFileSync(join(a.record.path, "wip.ts"), "wip\n");
    await w.stations.park("t1");
    git(w.root, "worktree", "remove", "--force", a.record.path);
    const back = await w.stations.resume({ taskId: "t1", root: w.root });
    assert.ok(back.ok);
    assert.equal(git(a.record.path, "rev-parse", "--abbrev-ref", "HEAD"), "vibeboard/a-1");
    assert.equal(readFileSync(join(a.record.path, "wip.ts"), "utf8"), "wip\n");
    assert.equal(git(a.record.path, "status", "--porcelain"), "?? wip.ts");
  } finally {
    w.done();
  }
});

test("a capture of another checkout does not wait for folders that threads work in", async () => {
  const w = world();
  try {
    const a = await claim(w, "t1", "vibeboard/a-1");
    const b = await claim(w, "t2", "vibeboard/b-2");
    assert.ok(a.ok && b.ok);
    const started = Date.now();
    // Both of its two slots hold a thread: no slot, at once (the run then uses its own checkout), not after the wait.
    assert.equal(await w.warm.acquire({ projectId: "p1", mainRoot: w.root, source: w.root, slots: 2, log: () => {}, waitMs: 60_000 }), null);
    assert.ok(Date.now() - started < 5_000);
    // With a third folder allowed it gets that one.
    const lease = await w.warm.acquire({ projectId: "p1", mainRoot: w.root, source: w.root, slots: 3, log: () => {}, waitMs: 60_000 });
    assert.equal(lease?.path, w.warm.slotPath("p1", 2));
    lease?.release();
  } finally {
    w.done();
  }
});

test("a station whose folder was left broken is made again, not failed for ever", async () => {
  const w = world();
  try {
    const a = await claim(w, "t1", "vibeboard/a-1", { max: 1 });
    assert.ok(a.ok);
    await w.stations.release("t1", { saved: true });
    // Its worktree entry is gone (pruned by hand), the folder is still there: git no longer works in it.
    rmSync(join(w.root, ".git", "worktrees"), { recursive: true, force: true });
    const b = await claim(w, "t2", "vibeboard/b-2", { max: 1 });
    assert.ok(b.ok);
    assert.equal(b.fresh, true);
    assert.equal(git(b.record.path, "rev-parse", "--abbrev-ref", "HEAD"), "vibeboard/b-2");
  } finally {
    w.done();
  }
});

test("a snapshot keeps an edit git's stat cache cannot see: the same size, in the second the index was written", async () => {
  const w = world();
  try {
    const a = await claim(w, "t1", "vibeboard/a-1", { max: 1 });
    assert.ok(a.ok);
    const at = a.record.path;
    // ctime moves with every write and cannot be set back: leave it out, so only size and mtime say "unchanged".
    git(at, "config", "core.trustctime", "false");
    const file = join(at, "app.ts");
    const before = statSync(file);
    // The index as git leaves it right after a checkout: written in the same second as the files it lists.
    const index = git(at, "rev-parse", "--path-format=absolute", "--git-path", "index");
    utimesSync(index, before.atime, before.mtime);
    // An edit of the same length in that same second: size and mtime match what the index remembers.
    writeFileSync(file, "export const v = 9;\n");
    utimesSync(file, before.atime, before.mtime);
    assert.equal(statSync(file).size, before.size);
    // Later than that second: a copy of the index with a fresh mtime would trust the remembered size and mtime.
    await new Promise((r) => setTimeout(r, 1100));
    const sha = await snapshotWorkingTree(realProcesses, at, "a snapshot");
    assert.equal(git(w.root, "show", `${sha}:app.ts`), "export const v = 9;");
    // And so does a parked thread: its work is in its parked commit, and comes back.
    await w.stations.park("t1");
    assert.equal(git(w.root, "show", `${parkedRef("t1")}:app.ts`), "export const v = 9;");
    assert.equal(readFileSync(file, "utf8"), "export const v = 1;\n", "the folder is clean for the next thread");
    const back = await w.stations.resume({ taskId: "t1", root: w.root });
    assert.ok(back.ok);
    assert.equal(readFileSync(file, "utf8"), "export const v = 9;\n");
  } finally {
    w.done();
  }
});
