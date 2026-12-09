// The Git panel's stash, branches and submodules (src/pages/gitrefs.ts) and their routes on temp repos: stash push
// and list (files with the untracked part, mine), apply, pop and drop by sha (stash_moved, a failed pop keeps its
// entry), branches (upstream track, the worktree a branch is checked out in), switch (local, remote-tracking, git's
// refusal, branch_in_worktree), create (with and without switch, bad names), a tag named like the branch, submodule
// states and update (an embedded repo beside them, nested ones with recursive), busy checkouts, and every route
// owner-only (access table, a guest refused by the real checkAccess).
import assert from "node:assert/strict";
import { mkdirSync, mkdtempSync, readFileSync, realpathSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { dirname, join } from "node:path";
import { test } from "node:test";
import { GitServiceImpl } from "../../../src/board/git.ts";
import { HttpError, type RequestCtx } from "../../../src/core/context.ts";
import { checkAccess, HttpRouter } from "../../../src/daemon/router.ts";
import { workTree } from "../../../src/pages/checkout.ts";
import { createBranch, listBranches, listStashes, listSubmodules, stashAction, stashPush, switchBranch, updateSubmodules } from "../../../src/pages/gitrefs.ts";
import { registerPageGitRoutes } from "../../../src/pages/gitroutes.ts";
import { registerGitRefRoutes, registerGitWorkRoutes } from "../../../src/pages/gitwork-routes.ts";
import type { BranchList, GitActionResult, Page, Project, StashEntry, SubmoduleEntry, Task, WorkCheckout } from "../../../src/shared/types.ts";
import { createTempRepo, createTestCtx } from "../../helpers/ctx.ts";
import { addSubmodule, addWorktree, gitIn, identity, isolateGit, rejects } from "../../helpers/git.ts";
import { FakeRouter, OWNER_VIEWER, guestViewer } from "../comments/fixtures.ts";

isolateGit();
// The code under test runs `submodule update` on a local-path submodule (a file:// transport).
Object.assign(process.env, { GIT_CONFIG_COUNT: "1", GIT_CONFIG_KEY_0: "protocol.file.allow", GIT_CONFIG_VALUE_0: "always" });

const SCREENS: Record<string, string[]> = { "src/app.ts": ["home"], "src/cart.ts": ["cart"], "src/new.ts": ["home", "new"], "libs/ui": ["home"] };

function setup(files: Record<string, string> = { "README.md": "# demo\n", "src/app.ts": "one\n", "src/cart.ts": "cart\n" }) {
  const repo = createTempRepo(files);
  identity(repo.root);
  const project = { id: "prj_1", slug: "demo", name: "Demo", root: repo.root, baseBranch: "main", t3ProjectId: null } as Project;
  const git = new GitServiceImpl({ project: () => project, apps: () => null, affectedScreens: () => [] });
  const busy = new Set<string>();
  const tasks = new Map<string, Task>();
  let onBusyCheck: (() => void) | null = null;
  const ctx = createTestCtx({
    projects: { get: () => project, config: () => ({ apps: { web: { inputs: ["src/**", "libs/ui/**"] }, docs: { inputs: ["docs/**"] } } }) },
    git,
    runner: {
      busyCheckout: (_projectId: string, path: string) => {
        onBusyCheck?.();
        return busy.has(realpathSync(path));
      },
    },
    board: { affectedScreens: (_id: string, paths: string[]) => [...new Set(paths.flatMap((p) => SCREENS[p] ?? []))] },
    tasks: {
      get: (id: string) => {
        const task = tasks.get(id);
        if (!task) throw new Error(`unknown task ${id}`);
        return task;
      },
    },
  } as never);
  const cleanups: (() => void)[] = [];
  return {
    repo,
    project,
    ctx,
    busy,
    tasks,
    cleanups,
    root: realpathSync(repo.root),
    onBusyCheck: (fn: (() => void) | null) => (onBusyCheck = fn),
    wc: (page: Page = basePage()): Promise<WorkCheckout> => workTree(ctx, project, page),
    write: (path: string, content: string) => {
      mkdirSync(dirname(join(repo.root, path)), { recursive: true });
      writeFileSync(join(repo.root, path), content);
    },
    read: (path: string) => readFileSync(join(repo.root, path), "utf8"),
    git: (...args: string[]) => gitIn(repo.root, ...args),
    cleanup: () => {
      cleanups.reverse().forEach((c) => c());
      ctx.cleanup();
      repo.cleanup();
    },
  };
}
type Setup = ReturnType<typeof setup>;

function basePage(): Page {
  return { id: "pg_base", projectId: "prj_1", kind: "explore", slug: "main", title: "main", branch: "main", base: true, worktree: false, basePageId: null, pr: null, issue: null, taskIds: [], checkout: null } as unknown as Page;
}

/** A bare clone as origin, fetched (origin/main exists). */
function addOrigin(s: Setup): string {
  const dir = mkdtempSync(join(tmpdir(), "vibeboard-origin-"));
  s.cleanups.push(() => rmSync(dir, { recursive: true, force: true }));
  const bare = join(dir, "o.git");
  gitIn(dir, "clone", "-q", "--bare", s.repo.root, bare);
  s.git("remote", "add", "origin", bare);
  s.git("fetch", "-q", "origin");
  return bare;
}

// ------------------------------------------------------------------ stash

test("stash push and list: the entry's files (its untracked part too), its screens, mine by branch; nothing to stash is ok: false", async () => {
  const s = setup();
  try {
    const wc = await s.wc();
    const nothing = await stashPush(s.ctx, s.project, wc, {});
    assert.equal(nothing.ok, false);
    assert.equal(nothing.exitCode, 0);
    assert.match(nothing.output, /No local changes to save/);

    s.write("src/app.ts", "two\n");
    s.write("src/new.ts", "new\n");
    const pushed = await stashPush(s.ctx, s.project, wc, { message: "half   done\nwork", untracked: true });
    assert.equal(pushed.ok, true, pushed.output);
    assert.equal(pushed.status.files.length, 0, "the working tree is clean after the stash");
    assert.equal(pushed.status.stashes, 1);
    s.write("src/cart.ts", "cart 2\n");
    assert.equal((await stashPush(s.ctx, s.project, wc, { message: "cart only" })).ok, true);

    const list = await listStashes(s.ctx, s.project, wc);
    assert.equal(list.length, 2);
    const [cart, first] = list;
    assert.deepEqual({ index: cart.index, message: cart.message, branch: cart.branch, mine: cart.mine, files: cart.files, screens: cart.screens }, { index: 0, message: "On main: cart only", branch: "main", mine: true, files: [{ path: "src/cart.ts", kind: "modified" }], screens: ["cart"] });
    assert.equal(first.index, 1);
    assert.equal(first.message, "On main: half done work");
    assert.deepEqual(first.files, [{ path: "src/app.ts", kind: "modified" }, { path: "src/new.ts", kind: "untracked" }]);
    assert.deepEqual(first.screens.sort(), ["home", "new"]);
    assert.equal(first.sha, s.git("rev-parse", "stash@{1}"));
    assert.equal(first.omittedFiles, 0);

    // Made on another branch: listed (refs/stash is shared), not mine.
    s.git("switch", "-q", "-c", "other");
    const other = await listStashes(s.ctx, s.project, wc);
    assert.deepEqual(other.map((e) => e.mine), [false, false]);
    await rejects(stashPush(s.ctx, s.project, wc, { message: 42 as unknown as string }), 400, "invalid_body");
  } finally {
    s.cleanup();
  }
});

test("stash list on a detached HEAD: an entry made detached at the very commit is mine, one made on a branch or at another commit is not", async () => {
  const s = setup();
  try {
    const wc = await s.wc();
    s.write("src/app.ts", "on main\n");
    assert.equal((await stashPush(s.ctx, s.project, wc, { message: "on main" })).ok, true);
    const first = s.git("rev-parse", "HEAD");
    s.git("switch", "-q", "--detach", "HEAD");
    s.write("src/app.ts", "detached here\n");
    assert.equal((await stashPush(s.ctx, s.project, wc, { message: "detached here" })).ok, true);
    s.write("README.md", "# next\n");
    s.git("commit", "-q", "-am", "next");
    s.write("src/app.ts", "detached later\n");
    assert.equal((await stashPush(s.ctx, s.project, wc, { message: "detached later" })).ok, true);

    // HEAD is at "next": only the entry made detached there is mine.
    const later = await listStashes(s.ctx, s.project, wc);
    assert.deepEqual(later.map((e) => [e.branch, e.mine]), [[null, true], [null, false], ["main", false]]);
    // Back at the first commit, detached: the entry made there is mine again; the one on main still is not.
    s.git("switch", "-q", "--detach", first);
    const back = await listStashes(s.ctx, s.project, wc);
    assert.deepEqual(back.map((e) => [e.branch, e.mine]), [[null, false], [null, true], ["main", false]]);
  } finally {
    s.cleanup();
  }
});

test("stash apply, pop and drop by sha: drop needs confirm; a gone sha is 404; stash_moved when an entry was pushed in between", async () => {
  const s = setup();
  try {
    const wc = await s.wc();
    s.write("src/app.ts", "two\n");
    await stashPush(s.ctx, s.project, wc, { message: "app" });
    s.write("src/cart.ts", "cart 2\n");
    await stashPush(s.ctx, s.project, wc, { message: "cart" });
    const [cart, app] = await listStashes(s.ctx, s.project, wc);

    const applied = await stashAction(s.ctx, s.project, wc, { sha: app.sha, action: "apply" });
    assert.equal(applied.ok, true, applied.output);
    assert.equal(s.read("src/app.ts"), "two\n");
    assert.equal((await listStashes(s.ctx, s.project, wc)).length, 2, "apply keeps the entry");
    s.git("checkout", "-q", "--", "src/app.ts");

    await rejects(stashAction(s.ctx, s.project, wc, { sha: cart.sha, action: "drop" }), 400, "confirm_required");
    await rejects(stashAction(s.ctx, s.project, wc, { sha: cart.sha, action: "squash" as never }), 400, "invalid_action");
    await rejects(stashAction(s.ctx, s.project, wc, { sha: "stash@{0}", action: "pop" }), 400, "invalid_sha");

    // An entry pushed in a terminal between the list read and acting: stash@{n} no longer names the sha.
    s.onBusyCheck(() => {
      s.onBusyCheck(null);
      s.write("README.md", "# moved\n");
      s.git("stash", "push", "-q", "-m", "from a terminal");
    });
    await rejects(stashAction(s.ctx, s.project, wc, { sha: app.sha, action: "pop" }), 409, "stash_moved");
    assert.equal((await listStashes(s.ctx, s.project, wc)).length, 3, "nothing was popped");

    // Addressed by sha, it is found at its new index.
    const popped = await stashAction(s.ctx, s.project, wc, { sha: app.sha, action: "pop" });
    assert.equal(popped.ok, true, popped.output);
    assert.equal(s.read("src/app.ts"), "two\n");
    assert.ok(!(await listStashes(s.ctx, s.project, wc)).some((e) => e.sha === app.sha));
    await rejects(stashAction(s.ctx, s.project, wc, { sha: app.sha, action: "pop" }), 404, "not_found");

    const dropped = await stashAction(s.ctx, s.project, wc, { sha: cart.sha, action: "drop", confirm: true });
    assert.equal(dropped.ok, true, dropped.output);
    assert.deepEqual((await listStashes(s.ctx, s.project, wc)).map((e) => e.message), ["On main: from a terminal"]);
  } finally {
    s.cleanup();
  }
});

test("a pop that conflicts is ok: false with git's output and keeps the entry; apply and pop wait for a capture, drop does not", async () => {
  const s = setup();
  try {
    const wc = await s.wc();
    s.write("src/app.ts", "stashed\n");
    await stashPush(s.ctx, s.project, wc, {});
    s.write("src/app.ts", "committed\n");
    s.git("commit", "-q", "-am", "conflicting");
    const [entry] = await listStashes(s.ctx, s.project, wc);
    assert.match(entry.message, /^WIP on main: /);

    const popped = await stashAction(s.ctx, s.project, wc, { sha: entry.sha, action: "pop" });
    assert.equal(popped.ok, false);
    assert.match(popped.output, /CONFLICT/);
    assert.match(popped.output, /stash entry is kept/);
    assert.ok(popped.status.files.some((f) => f.path === "src/app.ts" && f.conflicted));
    assert.deepEqual((await listStashes(s.ctx, s.project, wc)).map((e) => e.sha), [entry.sha]);
    s.git("reset", "-q", "--hard");

    s.busy.add(s.root);
    await rejects(stashAction(s.ctx, s.project, wc, { sha: entry.sha, action: "apply" }), 409, "checkout_busy");
    await rejects(stashAction(s.ctx, s.project, wc, { sha: entry.sha, action: "pop" }), 409, "checkout_busy");
    await rejects(stashPush(s.ctx, s.project, wc, {}), 409, "checkout_busy");
    assert.equal((await stashAction(s.ctx, s.project, wc, { sha: entry.sha, action: "drop", confirm: true })).ok, true);
  } finally {
    s.cleanup();
  }
});

test("a read-only checkout lists stashes and branches but refuses every write", async () => {
  const s = setup();
  try {
    const wt = addWorktree(s.repo.root, "vibeboard/home-12");
    s.cleanups.push(wt.cleanup);
    s.tasks.set("tsk_1", { id: "tsk_1", number: 12, kind: "comment", mode: "worktree", worktreePath: wt.path, branch: "vibeboard/home-12", targetBranch: "main", state: "review", iterations: [] } as unknown as Task);
    const wc = await s.wc({ ...basePage(), id: "pg_2", kind: "work", slug: "task-12", base: false, taskIds: ["tsk_1"] } as Page);
    assert.equal(wc.kind, "task");
    assert.deepEqual(await listStashes(s.ctx, s.project, wc), []);
    assert.equal((await listBranches(s.ctx, s.project, wc)).current, "vibeboard/home-12");
    for (const write of [
      () => stashPush(s.ctx, s.project, wc, {}),
      () => stashAction(s.ctx, s.project, wc, { sha: "a".repeat(40), action: "apply" }),
      () => switchBranch(s.ctx, s.project, wc, { branch: "main" }),
      () => createBranch(s.ctx, s.project, wc, { name: "x" }),
      () => updateSubmodules(s.ctx, s.project, wc, { all: true }),
    ]) {
      await rejects(write, 409, "read_only_checkout");
    }
  } finally {
    s.cleanup();
  }
});

// ------------------------------------------------------------------ branches

test("branches: local and remote-tracking, newest first, upstream ahead / behind, where each is checked out, position against the base", async () => {
  const s = setup();
  try {
    addOrigin(s);
    s.git("branch", "-q", "--set-upstream-to=origin/main", "main");
    s.write("src/app.ts", "ahead\n");
    s.git("commit", "-q", "-am", "ahead of origin");
    const wt = addWorktree(s.repo.root, "feature/wt");
    s.cleanups.push(wt.cleanup);
    s.git("branch", "old-branch", "HEAD~1");

    const list: BranchList = await listBranches(s.ctx, s.project, await s.wc());
    assert.equal(list.current, "main");
    assert.equal(list.detached, false);
    assert.equal(list.head, s.git("rev-parse", "HEAD"));
    assert.deepEqual([list.base, list.aheadBase, list.behindBase], ["main", 0, 0]);
    const main = list.local.find((b) => b.name === "main");
    assert.deepEqual({ upstream: main?.upstream, ahead: main?.ahead, behind: main?.behind, current: main?.current, worktree: main?.worktree }, { upstream: "origin/main", ahead: 1, behind: 0, current: true, worktree: s.root });
    assert.equal(list.local.find((b) => b.name === "feature/wt")?.worktree, wt.path);
    assert.equal(list.local.find((b) => b.name === "old-branch")?.worktree, null);
    assert.equal(list.local.at(-1)?.name, "old-branch", "the oldest commit last");
    assert.deepEqual(list.remote.map((b) => b.name), ["origin/main"], "no origin/HEAD");
    assert.equal(list.remote[0].remote, true);

    s.git("switch", "-q", "--detach", "HEAD~1");
    const detached = await listBranches(s.ctx, s.project, await s.wc());
    assert.deepEqual([detached.current, detached.detached, detached.behindBase], [null, true, 1]);
  } finally {
    s.cleanup();
  }
});

test("switch: a local branch, a remote-only one with --track, git's refusal as output, and a branch checked out elsewhere", async () => {
  const s = setup();
  try {
    const wc = await s.wc();
    s.git("branch", "other");
    const done: GitActionResult = await switchBranch(s.ctx, s.project, wc, { branch: "other" });
    assert.equal(done.ok, true, done.output);
    assert.equal(done.status.branch, "other");
    s.write("src/app.ts", "on other\n");
    s.git("commit", "-q", "-am", "other");
    await switchBranch(s.ctx, s.project, wc, { branch: "main" });

    // Uncommitted edits it would overwrite: git refuses, nothing is forced.
    s.write("src/app.ts", "my edit\n");
    const refused = await switchBranch(s.ctx, s.project, wc, { branch: "other" });
    assert.equal(refused.ok, false);
    assert.match(refused.output, /would be overwritten by checkout/);
    assert.equal(s.read("src/app.ts"), "my edit\n");
    assert.equal(refused.status.branch, "main");
    // Edits that do not collide are carried along.
    s.git("checkout", "-q", "--", "src/app.ts");
    s.write("src/cart.ts", "carried\n");
    assert.equal((await switchBranch(s.ctx, s.project, wc, { branch: "other" })).ok, true);
    assert.equal(s.read("src/cart.ts"), "carried\n");
    s.git("checkout", "-q", "--", "src/cart.ts");
    await switchBranch(s.ctx, s.project, wc, { branch: "main" });

    const bare = addOrigin(s);
    gitIn(s.repo.root, "push", "-q", bare, "other:refs/heads/remote-only");
    s.git("fetch", "-q", "origin");
    const tracked = await switchBranch(s.ctx, s.project, wc, { branch: "origin/remote-only" });
    assert.equal(tracked.ok, true, tracked.output);
    assert.deepEqual([tracked.status.branch, tracked.status.upstream], ["remote-only", "origin/remote-only"]);
    await switchBranch(s.ctx, s.project, wc, { branch: "main" });
    gitIn(s.repo.root, "push", "-q", bare, "other:refs/heads/by-name");
    s.git("fetch", "-q", "origin");
    assert.equal((await switchBranch(s.ctx, s.project, wc, { branch: "by-name" })).status.upstream, "origin/by-name", "a bare name on one remote");
    await switchBranch(s.ctx, s.project, wc, { branch: "main" });
    await rejects(switchBranch(s.ctx, s.project, wc, { branch: "origin/remote-only" }), 409, "branch_exists");

    const wt = addWorktree(s.repo.root, "in-wt");
    s.cleanups.push(wt.cleanup);
    const elsewhere = await rejects(switchBranch(s.ctx, s.project, wc, { branch: "in-wt" }), 409, "branch_in_worktree");
    assert.ok(elsewhere.message.includes(wt.path), elsewhere.message);
    await rejects(switchBranch(s.ctx, s.project, wc, { branch: "nope" }), 404, "unknown_branch");
    await rejects(switchBranch(s.ctx, s.project, wc, { branch: "--force" }), 400, "bad_branch");
    s.busy.add(s.root);
    await rejects(switchBranch(s.ctx, s.project, wc, { branch: "other" }), 409, "checkout_busy");
  } finally {
    s.cleanup();
  }
});

test("create a branch: at HEAD or from a ref, with or without switching; bad names and refs refused; a taken name is git's refusal", async () => {
  const s = setup();
  try {
    const wc = await s.wc();
    const first = s.git("rev-parse", "HEAD");
    s.write("src/app.ts", "two\n");
    s.git("commit", "-q", "-am", "two");

    const made = await createBranch(s.ctx, s.project, wc, { name: "feature/a" });
    assert.equal(made.ok, true, made.output);
    assert.equal(s.git("rev-parse", "feature/a"), s.git("rev-parse", "HEAD"));
    assert.equal(made.status.branch, "main", "without switch HEAD stays");

    const from = await createBranch(s.ctx, s.project, wc, { name: "fix/b", from: first, switch: true });
    assert.equal(from.ok, true, from.output);
    assert.equal(from.status.branch, "fix/b");
    assert.equal(s.git("rev-parse", "HEAD"), first);

    const taken = await createBranch(s.ctx, s.project, wc, { name: "feature/a" });
    assert.equal(taken.ok, false);
    assert.match(taken.output, /already exists/);
    for (const name of ["-b", "bad..name", "@{-1}", "a b", "x.lock", "HEAD", ""]) await rejects(createBranch(s.ctx, s.project, wc, { name }), 400, "bad_branch");
    await rejects(createBranch(s.ctx, s.project, wc, { name: "c", from: "no-such-ref" }), 400, "bad_ref");
    await rejects(createBranch(s.ctx, s.project, wc, { name: "c", from: "--orphan" }), 400, "bad_ref");
    s.busy.add(s.root);
    await rejects(createBranch(s.ctx, s.project, wc, { name: "c", switch: true }), 409, "checkout_busy");
    assert.equal((await createBranch(s.ctx, s.project, wc, { name: "c" })).ok, true, "a branch alone does not touch the files");
  } finally {
    s.cleanup();
  }
});

// ------------------------------------------------------------------ submodules

test("submodules: clean, out-of-sync and dirty with their recorded and checked-out commits and apps; uninitialized in a new worktree; none without .gitmodules", async () => {
  const s = setup();
  try {
    assert.deepEqual(await listSubmodules(s.ctx, s.project, await s.wc()), []);
    const { sub, cleanup } = addSubmodule(s.repo.root, "libs/ui", { "button.tsx": "1\n" });
    s.cleanups.push(cleanup);
    const recorded = s.git("rev-parse", "HEAD:libs/ui");
    const [clean]: SubmoduleEntry[] = await listSubmodules(s.ctx, s.project, await s.wc());
    assert.deepEqual(clean, { path: "libs/ui", url: sub.root, branch: null, recorded, checkedOut: recorded, state: "clean", dirty: { modified: false, untracked: false }, apps: ["web"] });

    const inSub = join(s.root, "libs/ui");
    writeFileSync(join(inSub, "button.tsx"), "2\n");
    writeFileSync(join(inSub, "new.tsx"), "n\n");
    const [dirty] = await listSubmodules(s.ctx, s.project, await s.wc());
    assert.deepEqual([dirty.state, dirty.dirty], ["clean", { modified: true, untracked: true }]);
    gitIn(inSub, "add", "-A");
    gitIn(inSub, "commit", "-q", "-m", "moved on");
    const [moved] = await listSubmodules(s.ctx, s.project, await s.wc());
    assert.equal(moved.state, "out-of-sync");
    assert.equal(moved.recorded, recorded);
    assert.equal(moved.checkedOut, gitIn(inSub, "rev-parse", "HEAD"));

    const wt = addWorktree(s.repo.root, "wt");
    s.cleanups.push(wt.cleanup);
    const page = { ...basePage(), id: "pg_wt", slug: "wt", base: false, worktree: true, checkout: wt.path } as Page;
    const [fresh] = await listSubmodules(s.ctx, s.project, await s.wc(page));
    assert.deepEqual({ state: fresh.state, checkedOut: fresh.checkedOut, dirty: fresh.dirty, recorded: fresh.recorded }, { state: "uninitialized", checkedOut: null, dirty: null, recorded });
  } finally {
    s.cleanup();
  }
});

test("a branch with a tag of the same name: the current branch is its name (not heads/…), and its stashes are mine", async () => {
  const s = setup();
  try {
    s.git("switch", "-q", "-c", "v1");
    s.git("tag", "v1");
    const wc = await s.wc();
    const list = await listBranches(s.ctx, s.project, wc);
    assert.equal(list.current, "v1");
    assert.ok(list.local.some((b) => b.name === list.current));
    s.write("src/app.ts", "two\n");
    assert.equal((await stashPush(s.ctx, s.project, wc, {})).ok, true);
    const [entry] = await listStashes(s.ctx, s.project, wc);
    assert.deepEqual([entry.branch, entry.mine], ["v1", true]);
  } finally {
    s.cleanup();
  }
});

test("submodules beside an embedded repo (a gitlink .gitmodules does not map) are listed; with recursive, a nested out-of-sync one needs confirm", async () => {
  const s = setup();
  try {
    const inner = createTempRepo({ "x.txt": "x\n" });
    const outer = createTempRepo({ "button.tsx": "1\n" });
    s.cleanups.push(inner.cleanup, outer.cleanup);
    gitIn(outer.root, "submodule", "add", "-q", inner.root, "vendor/x");
    gitIn(outer.root, "commit", "-q", "-m", "nested");
    s.git("submodule", "add", "-q", outer.root, "libs/ui");
    s.git("submodule", "update", "-q", "--init", "--recursive");
    s.git("commit", "-q", "-m", "add ui");
    // A repo added as a plain gitlink: `git submodule status` alone fails on it ("no submodule mapping").
    const emb = join(s.root, "emb");
    mkdirSync(emb);
    gitIn(emb, "init", "-q", "-b", "main");
    writeFileSync(join(emb, "e.txt"), "e\n");
    gitIn(emb, "add", "e.txt");
    gitIn(emb, "commit", "-q", "-m", "e");
    s.git("add", "emb");
    s.git("commit", "-q", "-m", "embedded");
    const wc = await s.wc();
    assert.deepEqual((await listSubmodules(s.ctx, s.project, wc)).map((e) => [e.path, e.state]), [["libs/ui", "clean"], ["libs/ui/vendor/x", "clean"]]);

    const nested = join(s.root, "libs/ui/vendor/x");
    writeFileSync(join(nested, "x.txt"), "moved\n");
    gitIn(nested, "commit", "-q", "-am", "moved on");
    const ahead = gitIn(nested, "rev-parse", "HEAD");
    // Without recursive the nested one is not touched: no confirm.
    const plain = await updateSubmodules(s.ctx, s.project, wc, { paths: ["libs/ui"] });
    assert.equal(plain.ok, true, plain.output);
    assert.equal(gitIn(nested, "rev-parse", "HEAD"), ahead);
    const asked = await rejects(updateSubmodules(s.ctx, s.project, wc, { paths: ["libs/ui"], recursive: true }), 409, "confirm_required");
    assert.match(asked.message, /libs\/ui\/vendor\/x is not on the recorded commit/);
    await rejects(updateSubmodules(s.ctx, s.project, wc, { all: true, recursive: true }), 409, "confirm_required");
    assert.equal(gitIn(nested, "rev-parse", "HEAD"), ahead, "nothing moved");
    const back = await updateSubmodules(s.ctx, s.project, wc, { paths: ["libs/ui"], recursive: true, confirm: true });
    assert.equal(back.ok, true, back.output);
    assert.notEqual(gitIn(nested, "rev-parse", "HEAD"), ahead);
  } finally {
    s.cleanup();
  }
});

test("submodule update: init in a new worktree; moving an out-of-sync one needs confirm; unknown paths refused; busy refused", async () => {
  const s = setup();
  try {
    const { cleanup } = addSubmodule(s.repo.root, "libs/ui", { "button.tsx": "1\n" });
    s.cleanups.push(cleanup);
    const wt = addWorktree(s.repo.root, "wt");
    s.cleanups.push(wt.cleanup);
    const wc = await s.wc({ ...basePage(), id: "pg_wt", slug: "wt", base: false, worktree: true, checkout: wt.path } as Page);
    assert.equal(wc.kind, "worktree");

    const inited = await updateSubmodules(s.ctx, s.project, wc, { paths: ["libs/ui"], init: true });
    assert.equal(inited.ok, true, inited.output);
    assert.equal(readFileSync(join(wt.path, "libs/ui/button.tsx"), "utf8"), "1\n");
    assert.equal((await listSubmodules(s.ctx, s.project, wc))[0].state, "clean");

    const inSub = join(wt.path, "libs/ui");
    writeFileSync(join(inSub, "button.tsx"), "2\n");
    gitIn(inSub, "commit", "-q", "-am", "moved on");
    const ahead = gitIn(inSub, "rev-parse", "HEAD");
    const asked = await rejects(updateSubmodules(s.ctx, s.project, wc, { all: true }), 409, "confirm_required");
    assert.match(asked.message, /libs\/ui is not on the recorded commit/);
    assert.equal(gitIn(inSub, "rev-parse", "HEAD"), ahead, "nothing moved");
    const back = await updateSubmodules(s.ctx, s.project, wc, { all: true, confirm: true });
    assert.equal(back.ok, true, back.output);
    assert.equal(gitIn(inSub, "rev-parse", "HEAD"), s.git("rev-parse", "HEAD:libs/ui"));

    await rejects(updateSubmodules(s.ctx, s.project, wc, { paths: ["libs/other"] }), 400, "unknown_submodule");
    await rejects(updateSubmodules(s.ctx, s.project, wc, { paths: ["../x"] }), 400);
    await rejects(updateSubmodules(s.ctx, s.project, wc, { paths: [] }), 400, "invalid_body");
    s.busy.add(wt.path);
    await rejects(updateSubmodules(s.ctx, s.project, wc, { all: true }), 409, "checkout_busy");
  } finally {
    s.cleanup();
  }
});

// ------------------------------------------------------------------ routes

const ROUTES = [
  "GET /api/p/:project/pages/:page/git/stashes",
  "POST /api/p/:project/pages/:page/git/stashes",
  "POST /api/p/:project/pages/:page/git/stashes/:sha/:action",
  "GET /api/p/:project/pages/:page/git/branches",
  "POST /api/p/:project/pages/:page/git/branches",
  "POST /api/p/:project/pages/:page/git/switch",
  "GET /api/p/:project/pages/:page/git/submodules",
  "POST /api/p/:project/pages/:page/git/submodules/update",
  "GET /api/p/:project/git/worktrees",
  "POST /api/p/:project/git/worktrees",
  "POST /api/p/:project/git/worktrees/board",
  "POST /api/p/:project/git/worktrees/remove",
];

function routeCtx(s: Setup, opts: { method: string; body?: unknown; params?: Record<string, string>; viewer?: RequestCtx["viewer"] }): RequestCtx {
  return {
    req: { headers: {}, method: opts.method } as unknown as RequestCtx["req"],
    res: {} as RequestCtx["res"],
    url: new URL("http://127.0.0.1/"),
    params: { project: "demo", page: "pg_base", ...opts.params },
    query: new URLSearchParams(),
    viewer: opts.viewer ?? OWNER_VIEWER,
    body: async <T>() => opts.body as T,
    raw: async () => Buffer.alloc(0),
    project: () => s.project,
  };
}

test("the stash, branch, submodule and worktree routes are all owner-only: the access table, and a guest refused by the real checkAccess", async () => {
  const s = setup();
  try {
    const router = new FakeRouter();
    registerGitRefRoutes(s.ctx, router);
    assert.deepEqual(Object.fromEntries(router.routes.map((r) => [`${r.method} ${r.path}`, r.access])), Object.fromEntries(ROUTES.map((r) => [r, "owner"])));
    for (const route of router.routes) {
      assert.throws(() => checkAccess(route.access, routeCtx(s, { method: route.method, viewer: guestViewer("g1") })), (error: HttpError) => error.status === 403 && error.code === "owner_only", `${route.method} ${route.path}`);
      assert.doesNotThrow(() => checkAccess(route.access, routeCtx(s, { method: route.method })));
    }
  } finally {
    s.cleanup();
  }
});

test("in the real router the new paths win over the page git actions, and stash entries take their sha and action", () => {
  const ctx = createTestCtx();
  try {
    const router = new HttpRouter();
    registerPageGitRoutes(ctx, router);
    registerGitWorkRoutes(ctx, router);
    registerGitRefRoutes(ctx, router);
    const found = (method: string, path: string) => {
      const m = router.match(method, path);
      assert.equal(m.kind, "found", `${method} ${path}`);
      return m.kind === "found" ? { path: m.route.path, params: m.params } : { path: "", params: {} };
    };
    const page = "/api/p/demo/pages/explore%3Amain/git";
    for (const action of ["stashes", "branches", "switch"]) assert.equal(found("POST", `${page}/${action}`).path, `/api/p/:project/pages/:page/git/${action}`);
    assert.equal(found("POST", `${page}/stash`).path, "/api/p/:project/pages/:page/git/:action", "vibeboard's own task stash keeps its route");
    const entry = found("POST", `${page}/stashes/${"a".repeat(40)}/pop`);
    assert.deepEqual([entry.path, entry.params.sha, entry.params.action], ["/api/p/:project/pages/:page/git/stashes/:sha/:action", "a".repeat(40), "pop"]);
    assert.equal(found("POST", `${page}/submodules/update`).path, "/api/p/:project/pages/:page/git/submodules/update");
  } finally {
    ctx.cleanup();
  }
});

test("the routes resolve the page's checkout and parse their bodies", async () => {
  const s = setup();
  try {
    (s.ctx.services as { pages?: unknown }).pages = { get: () => basePage() };
    const router = new FakeRouter();
    registerGitRefRoutes(s.ctx, router);
    const call = (method: string, path: string, opts: { body?: unknown; params?: Record<string, string> } = {}) =>
      Promise.resolve().then(() => router.route(method, `/api/p/:project/pages/:page/git/${path}`).handler(routeCtx(s, { method, ...opts })));
    s.write("src/app.ts", "two\n");
    assert.equal(((await call("POST", "stashes", { body: { message: "via route", untracked: true } })) as GitActionResult).ok, true);
    const [entry] = (await call("GET", "stashes")) as StashEntry[];
    assert.equal(entry.message, "On main: via route");
    await rejects(call("POST", "stashes/:sha/:action", { params: { sha: entry.sha, action: "drop" }, body: {} }), 400, "confirm_required");
    assert.equal(((await call("POST", "stashes/:sha/:action", { params: { sha: entry.sha, action: "pop" } })) as GitActionResult).ok, true);
    s.git("checkout", "-q", "--", "src/app.ts");
    assert.equal(((await call("POST", "branches", { body: { name: "made", switch: true } })) as GitActionResult).status.branch, "made");
    assert.equal(((await call("POST", "switch", { body: { branch: "main" } })) as GitActionResult).status.branch, "main");
    assert.equal(((await call("GET", "branches")) as BranchList).local.length, 2);
    assert.deepEqual(await call("GET", "submodules"), []);
    await rejects(call("POST", "switch", { body: {} }), 400, "invalid_body");
    await rejects(call("POST", "stashes", { body: { untracked: "yes" } }), 400, "invalid_body");
    await rejects(call("POST", "submodules/update", { body: { paths: "libs/ui" } }), 400, "invalid_body");
  } finally {
    s.cleanup();
  }
});
