import assert from "node:assert/strict";
import { execFileSync } from "node:child_process";
import { existsSync, mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { test } from "node:test";
import { realProcesses } from "../../../src/runner/procs.ts";
import { WarmCheckouts } from "../../../src/runner/warm.ts";
import { isolateGit } from "../../helpers/git.ts";

// The git WarmCheckouts runs (and this file's) must not read the user's config: a global commit.gpgsign would sign
// through an SSH agent, which fails or prompts in a test.
isolateGit();

const git = (cwd: string, ...args: string[]) =>
  execFileSync("git", args, { cwd, encoding: "utf8", env: { ...process.env, GIT_CONFIG_GLOBAL: "/dev/null", GIT_CONFIG_NOSYSTEM: "1", GIT_AUTHOR_NAME: "t", GIT_AUTHOR_EMAIL: "t@t", GIT_COMMITTER_NAME: "t", GIT_COMMITTER_EMAIL: "t@t" } }).trim();

function repo(): { root: string; task: string; home: string; done: () => void } {
  const dir = mkdtempSync(join(tmpdir(), "vibeboard-warm-"));
  const root = join(dir, "repo");
  mkdirSync(root);
  git(root, "init", "-q", "-b", "main");
  writeFileSync(join(root, ".gitignore"), "node_modules/\n.env\n");
  writeFileSync(join(root, "app.ts"), "export const v = 1;\n");
  writeFileSync(join(root, "old.ts"), "gone later\n");
  git(root, "add", "-A");
  git(root, "commit", "-qm", "init");
  const task = join(dir, "task");
  git(root, "worktree", "add", "-q", "-b", "task", task);
  return { root, task, home: join(dir, "home"), done: () => rmSync(dir, { recursive: true, force: true }) };
}

test("warm checkouts: the task's working tree is synced in, ignored files stay, stale files go", async () => {
  const r = repo();
  try {
    const warm = new WarmCheckouts(r.home, realProcesses);
    // The agent's uncommitted edit, a new untracked file and a deleted file.
    writeFileSync(join(r.task, "app.ts"), "export const v = 2;\n");
    writeFileSync(join(r.task, "new.ts"), "new\n");
    rmSync(join(r.task, "old.ts"));
    const lease = await warm.acquire({ projectId: "p1", mainRoot: r.root, source: r.task, slots: 1, log: () => {} });
    assert.ok(lease);
    assert.equal(readFileSync(join(lease.path, "app.ts"), "utf8"), "export const v = 2;\n");
    assert.ok(existsSync(join(lease.path, "new.ts")));
    assert.ok(!existsSync(join(lease.path, "old.ts")));
    // The slot is busy until released.
    assert.equal(await warm.acquire({ projectId: "p1", mainRoot: r.root, source: r.task, slots: 1, log: () => {} }), null);
    // An install and a stray untracked file in the slot.
    mkdirSync(join(lease.path, "node_modules", "dep"), { recursive: true });
    writeFileSync(join(lease.path, "node_modules", "dep", "index.js"), "x");
    writeFileSync(join(lease.path, ".env"), "A=1");
    writeFileSync(join(lease.path, "stray.ts"), "stray");
    lease.release();
    // The source's index and status are untouched by the snapshot.
    assert.match(git(r.task, "status", "--porcelain"), /\?\? new\.ts/);
    // Another task (the main branch) syncs into the same slot: node_modules and .env stay, the rest follows it.
    const again = await warm.acquire({ projectId: "p1", mainRoot: r.root, source: r.root, slots: 1, log: () => {} });
    assert.ok(again);
    assert.equal(again.path, lease.path);
    assert.equal(readFileSync(join(again.path, "app.ts"), "utf8"), "export const v = 1;\n");
    assert.ok(existsSync(join(again.path, "old.ts")));
    assert.ok(!existsSync(join(again.path, "new.ts")));
    assert.ok(!existsSync(join(again.path, "stray.ts")));
    assert.ok(existsSync(join(again.path, "node_modules", "dep", "index.js")));
    assert.ok(existsSync(join(again.path, ".env")));
    again.release();
  } finally {
    r.done();
  }
});

test("warm checkouts: a slot already at the commit, with nothing changed, is not synced again (its devices stay)", async () => {
  const r = repo();
  try {
    const warm = new WarmCheckouts(r.home, realProcesses);
    const synced: string[] = [];
    warm.beforeSync = async (path) => void synced.push(path);
    const sha = git(r.root, "rev-parse", "HEAD");
    const first = await warm.acquire({ projectId: "p1", mainRoot: r.root, source: r.root, sha, ref: "main", slots: 1, log: () => {} });
    assert.ok(first);
    first.release();
    assert.equal(synced.length, 1);
    // Prepare again at the same main, then warm on send with a fork at main's tip: no sync, and the slot is still main.
    (await warm.acquire({ projectId: "p1", mainRoot: r.root, source: r.root, sha, ref: "main", slots: 1, log: () => {} }))!.release();
    (await warm.acquire({ projectId: "p1", mainRoot: r.root, source: r.root, sha, ref: "thread fork", slots: 1, log: () => {} }))!.release();
    assert.equal(synced.length, 1, "the sessions held on the slot were not ended");
    assert.equal(warm.slots("p1", 1)[0].ref, "main");
    // Something changed in the slot: it is synced again, and the stray file goes.
    writeFileSync(join(first.path, "stray.ts"), "stray");
    (await warm.acquire({ projectId: "p1", mainRoot: r.root, source: r.root, sha, ref: "thread fork", slots: 1, log: () => {} }))!.release();
    assert.equal(synced.length, 2);
    assert.ok(!existsSync(join(first.path, "stray.ts")));
    assert.equal(warm.slots("p1", 1)[0].ref, "thread fork");
  } finally {
    r.done();
  }
});
