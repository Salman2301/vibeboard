// The Git panel's working tree (src/pages/gitwork.ts, gitwork-routes.ts) on temp repos: status groups (staged,
// unstaged, untracked, renamed, conflicted from a real merge, a dirty submodule), operations, diffs per side, hunks
// staged / unstaged / discarded one at a time, stage and unstage (paths, all, all during a merge, before the first
// commit), discard of every side with its undo, ignore patterns, commit (hooks, SSH signing, amend, a pushed HEAD),
// push (settings, a bare origin), read-only checkouts, and the routes: all owner-only, a guest refused by the real
// checkAccess.
import assert from "node:assert/strict";
import { execFileSync } from "node:child_process";
import { chmodSync, existsSync, mkdirSync, mkdtempSync, readFileSync, readlinkSync, realpathSync, rmSync, statSync, symlinkSync, unlinkSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { dirname, join } from "node:path";
import { test } from "node:test";
import { GitServiceImpl } from "../../../src/board/git.ts";
import { HttpError, type RequestCtx } from "../../../src/core/context.ts";
import { checkAccess, HttpRouter } from "../../../src/daemon/router.ts";
import { defaultSettings, mergeSettings, validatePatch } from "../../../src/platform/settings.ts";
import { workTree } from "../../../src/pages/checkout.ts";
import { applyHunk, commit, commitMessage, discard, escapeIgnore, ignore, parseDiff, pull, push, stage, undoDiscard, unstage, workingDiff, workingStatus } from "../../../src/pages/gitwork.ts";
import { registerPageGitRoutes } from "../../../src/pages/gitroutes.ts";
import { registerGitWorkRoutes } from "../../../src/pages/gitwork-routes.ts";
import { RunnerServiceImpl } from "../../../src/runner/service.ts";
import { EMPTY_PROGRESS, insertRun } from "../../../src/runner/store.ts";
import type { GitActionResult, Page, Project, Run, Settings, Task, WorkCheckout, WorkingDiff, WorkingFile, WorkingStatus } from "../../../src/shared/types.ts";
import { createBoardFixture, type BoardFixture } from "../../helpers/board.ts";
import { createTempRepo, createTestCtx } from "../../helpers/ctx.ts";
import { addSubmodule, addWorktree, failingHook, gitIn, identity, isolateGit, rejects, signingKey } from "../../helpers/git.ts";
import { FakeRouter, OWNER_VIEWER, guestViewer } from "../comments/fixtures.ts";

isolateGit();

/** Screens per file, as the board would answer them. */
const SCREENS: Record<string, string[]> = { "src/app.ts": ["home"], "src/cart.ts": ["cart", "checkout"], "src/new.ts": ["home"] };

function setup(files: Record<string, string> = { "README.md": "# demo\n", "src/app.ts": "one\n", "src/cart.ts": "cart\n" }) {
  const repo = createTempRepo(files);
  identity(repo.root);
  const project = { id: "prj_1", slug: "demo", name: "Demo", root: repo.root, baseBranch: "main", t3ProjectId: null } as Project;
  const git = new GitServiceImpl({ project: () => project, apps: () => null, affectedScreens: () => [] });
  let settings: Settings = defaultSettings();
  const busy = new Set<string>();
  const tasks = new Map<string, Task>();
  const ctx = createTestCtx({
    projects: { get: () => project },
    git,
    settings: { get: () => structuredClone(settings) },
    runner: { busyCheckout: (_projectId: string, path: string) => busy.has(realpathSync(path)) },
    board: {
      affectedScreens: (_id: string, paths: string[]) => [...new Set(paths.flatMap((p) => SCREENS[p] ?? []))],
      affectedScreensEach: (_id: string, paths: string[]) => paths.map((p) => SCREENS[p] ?? []),
    },
    tasks: {
      get: (id: string) => {
        const task = tasks.get(id);
        if (!task) throw new Error(`unknown task ${id}`);
        return task;
      },
    },
  } as never);
  ctx.db.prepare("INSERT INTO projects (id, slug, name, root, color, created_at, updated_at) VALUES ('prj_1', 'demo', 'Demo', ?, '#000', 'now', 'now')").run(repo.root);
  for (const [id, title] of [["home", "Home"], ["cart", "Cart"], ["checkout", "Checkout"]]) {
    ctx.db.prepare("INSERT INTO screens (project_id, id, title, app, flow_id, first_seen_at) VALUES ('prj_1', ?, ?, 'web', 'e2e/a.spec.ts', 'now')").run(id, title);
  }
  const cleanups: (() => void)[] = [];
  const s = {
    repo,
    project,
    ctx,
    tasks,
    busy,
    cleanups,
    root: realpathSync(repo.root),
    setSettings: (patch: Partial<Settings["git"]>) => (settings = { ...settings, git: { ...settings.git, ...patch } }),
    wc: async (page: Page = basePage()): Promise<WorkCheckout> => workTree(ctx, project, page),
    write: (path: string, content: string | Buffer) => {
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
  return s;
}
type Setup = ReturnType<typeof setup>;

function basePage(): Page {
  return { id: "pg_base", projectId: "prj_1", kind: "explore", slug: "main", title: "main", branch: "main", base: true, basePageId: null, pr: null, issue: null, taskIds: [], checkout: null } as unknown as Page;
}

function file(status: WorkingStatus, path: string): WorkingFile {
  const found = status.files.find((f) => f.path === path);
  assert.ok(found, `${path} is not in the status: ${status.files.map((f) => f.path).join(", ")}`);
  return found;
}

/** A repo-local SSH signing key and gpgsign on (the global config stays isolated). */
function sign(s: Setup): void {
  const dir = mkdtempSync(join(tmpdir(), "vibeboard-key-"));
  s.cleanups.push(() => rmSync(dir, { recursive: true, force: true }));
  const key = signingKey(dir);
  s.git("config", "gpg.format", "ssh");
  s.git("config", "user.signingkey", key);
  s.git("config", "commit.gpgsign", "true");
}

/** A bare clone as origin, fetched (origin/main exists); main tracks it with `upstream`. */
function addOrigin(s: Setup, opts: { upstream?: boolean } = {}): string {
  const dir = mkdtempSync(join(tmpdir(), "vibeboard-origin-"));
  s.cleanups.push(() => rmSync(dir, { recursive: true, force: true }));
  const bare = join(dir, "o.git");
  gitIn(dir, "clone", "-q", "--bare", s.repo.root, bare);
  s.git("remote", "add", "origin", bare);
  s.git("fetch", "-q", "origin");
  if (opts.upstream) s.git("branch", "-q", "--set-upstream-to=origin/main", "main");
  return bare;
}

/** `git merge` that is expected to stop on a conflict. */
function conflict(s: Setup, ...args: string[]): void {
  assert.throws(() => s.git(...args));
}

const THREE_HUNKS = Array.from({ length: 30 }, (_, i) => `line ${i + 1}`).join("\n") + "\n";

function threeHunkEdit(): string {
  const lines = THREE_HUNKS.trimEnd().split("\n");
  lines[1] = "line 2 changed";
  lines[14] = "line 15 changed";
  lines[27] = "line 28 changed";
  return `${lines.join("\n")}\n`;
}

// ------------------------------------------------------------------ status

test("status groups staged, unstaged, untracked, renamed and conflicted files with their screens", async () => {
  const s = setup({ "README.md": "# demo\n", "src/app.ts": "one\n", "src/cart.ts": "cart\n", "src/old.ts": "old\n", "src/gone.ts": "gone\n" });
  try {
    s.write("src/app.ts", "two\n");
    s.git("add", "src/app.ts");
    s.write("src/app.ts", "three\n");
    s.write("src/cart.ts", "cart 2\n");
    s.write("src/new.ts", "new\n");
    s.git("mv", "src/old.ts", "src/renamed.ts");
    s.git("rm", "-q", "src/gone.ts");
    const status = await workingStatus(s.ctx, s.project, await s.wc());
    assert.deepEqual(status.checkout, { kind: "main", label: "main checkout", writable: true, reason: null, path: s.root });
    assert.deepEqual([status.branch, status.head, status.upstream, status.ahead, status.behind], ["main", s.git("rev-parse", "HEAD"), null, null, null]);
    assert.deepEqual([status.base, status.aheadBase, status.behindBase, status.operation], ["main", 0, 0, null]);
    assert.deepEqual(file(status, "src/app.ts"), { path: "src/app.ts", origPath: null, staged: "modified", unstaged: "modified", untracked: false, conflicted: false, conflict: null, submodule: null, screens: ["home"] });
    assert.deepEqual([file(status, "src/cart.ts").staged, file(status, "src/cart.ts").unstaged, file(status, "src/cart.ts").screens], [null, "modified", ["cart", "checkout"]]);
    assert.deepEqual([file(status, "src/new.ts").untracked, file(status, "src/new.ts").staged, file(status, "src/new.ts").unstaged], [true, null, null]);
    assert.deepEqual([file(status, "src/renamed.ts").staged, file(status, "src/renamed.ts").origPath], ["renamed", "src/old.ts"]);
    assert.equal(file(status, "src/gone.ts").staged, "deleted");
    assert.deepEqual(status.affectedScreens.sort(), ["cart", "checkout", "home"]);
    assert.deepEqual([status.stashes, status.omittedFiles, status.boardPush, status.pushPolicy], [0, 0, false, "ask"]);

    s.setSettings({ boardPush: true });
    assert.equal((await workingStatus(s.ctx, s.project, await s.wc())).boardPush, true);
    s.setSettings({ pushPolicy: "never" });
    assert.equal((await workingStatus(s.ctx, s.project, await s.wc())).boardPush, false);
  } finally {
    s.cleanup();
  }
});

test("status: a real merge conflict is its own group, listed first, and the merge shows as the operation; then cherry-pick, rebase and revert", async () => {
  const s = setup({ "a.txt": "1\n2\n3\n", "b.txt": "b\n", "z.txt": "z\n" });
  try {
    s.git("switch", "-q", "-c", "other");
    s.write("a.txt", "1\nother\n3\n");
    s.write("b.txt", "b other\n");
    s.git("commit", "-q", "-am", "other");
    s.git("switch", "-q", "main");
    s.write("a.txt", "1\nmain\n3\n");
    s.git("rm", "-q", "b.txt");
    s.git("commit", "-q", "-am", "main");
    // An unrelated edit the merge leaves alone.
    s.write("z.txt", "z2\n");
    conflict(s, "merge", "-q", "other");
    let status = await workingStatus(s.ctx, s.project, await s.wc());
    assert.equal(status.operation, "merge");
    assert.deepEqual(status.files.map((f) => f.path), ["a.txt", "b.txt", "z.txt"]);
    assert.deepEqual(file(status, "a.txt"), { path: "a.txt", origPath: null, staged: null, unstaged: null, untracked: false, conflicted: true, conflict: "both modified", submodule: null, screens: [] });
    // Deleted on main (us), modified on other (them).
    assert.deepEqual([file(status, "b.txt").conflicted, file(status, "b.txt").conflict], [true, "deleted by us"]);
    assert.deepEqual([file(status, "z.txt").conflicted, file(status, "z.txt").unstaged], [false, "modified"]);
    const combined = await workingDiff(s.ctx, s.project, await s.wc(), { path: "a.txt", side: "conflicted" });
    assert.match(combined.diff, /^diff --cc a\.txt/m);
    assert.equal(combined.hunkable, false);
    assert.equal(combined.hunks.length, 1);
    assert.match(combined.hunks[0].header, /^@@@ /);
    s.git("merge", "--abort");

    conflict(s, "cherry-pick", "other");
    assert.equal((await workingStatus(s.ctx, s.project, await s.wc())).operation, "cherry-pick");
    s.git("cherry-pick", "--abort");

    // rebase wants a clean working tree.
    s.git("restore", "z.txt");
    conflict(s, "rebase", "other");
    status = await workingStatus(s.ctx, s.project, await s.wc());
    assert.equal(status.operation, "rebase");
    assert.equal(file(status, "a.txt").conflicted, true);
    s.git("rebase", "--abort");
    assert.equal((await workingStatus(s.ctx, s.project, await s.wc())).operation, null);

    // Reverting "main" under a later edit of the same line.
    s.write("a.txt", "1\nmain 2\n3\n");
    s.git("commit", "-q", "-am", "main 2");
    conflict(s, "revert", "--no-edit", "HEAD~1");
    status = await workingStatus(s.ctx, s.project, await s.wc());
    assert.deepEqual([status.operation, file(status, "a.txt").conflict], ["revert", "both modified"]);
    s.git("revert", "--abort");
    assert.equal((await workingStatus(s.ctx, s.project, await s.wc())).operation, null);
  } finally {
    s.cleanup();
  }
});

test("status shows a dirty submodule (edits and untracked files inside it), whose diff is not split into hunks", async () => {
  const s = setup();
  try {
    const sub = addSubmodule(s.repo.root, "libs/ui");
    s.cleanups.push(sub.cleanup);
    s.write("libs/ui/lib.txt", "edited\n");
    s.write("libs/ui/extra.txt", "x\n");
    const status = await workingStatus(s.ctx, s.project, await s.wc());
    const ui = file(status, "libs/ui");
    assert.deepEqual(ui.submodule, { commitChanged: false, modified: true, untracked: true });
    assert.equal(ui.unstaged, "modified");
    const diff = await workingDiff(s.ctx, s.project, await s.wc(), { path: "libs/ui", side: "unstaged" });
    assert.match(diff.diff, /^\+Subproject commit [0-9a-f]+-dirty$/m);
    assert.equal(diff.hunkable, false);
  } finally {
    s.cleanup();
  }
});

test("status: ahead and behind against the upstream and the base branch", async () => {
  const s = setup();
  try {
    addOrigin(s, { upstream: true });
    s.write("src/app.ts", "two\n");
    s.git("commit", "-q", "-am", "local");
    s.git("switch", "-q", "-c", "fix/x");
    s.write("src/app.ts", "three\n");
    s.git("commit", "-q", "-am", "on fix");
    s.git("branch", "-q", "--set-upstream-to=origin/main");
    const status = await workingStatus(s.ctx, s.project, await s.wc());
    assert.deepEqual([status.branch, status.upstream, status.ahead, status.behind, status.aheadBase, status.behindBase], ["fix/x", "origin/main", 2, 0, 1, 0]);
  } finally {
    s.cleanup();
  }
});

test("with the real board and runner: each file's screens (app inputs, flow files, watch globs), and a queued capture on the checkout holds discards", async () => {
  const fx = await createBoardFixture({ "docs/guide.md": "guide\n", "README.md": "# demo\n", "e2e/cart.spec.ts": "// cart\n" });
  const runner = new RunnerServiceImpl(fx.ctx);
  fx.ctx.services.runner = runner;
  try {
    identity(fx.repo.root);
    await fx.board.syncFlows(fx.project.id, [
      { path: "e2e/home.spec.ts", app: "web", name: "Home", watch: ["docs/**"], roles: [], screens: [{ name: "home", screenId: "home", via: null }] },
      { path: "e2e/cart.spec.ts", app: "web", name: "Cart", watch: [], roles: [], screens: [{ name: "cart", screenId: "cart", via: null }] },
    ]);
    const files = ["src/app.ts", "docs/guide.md", "e2e/cart.spec.ts", "README.md"];
    const each = fx.board.affectedScreensEach(fx.project.id, files).map((ids) => ids.sort());
    assert.deepEqual(each, files.map((f) => fx.board.affectedScreens(fx.project.id, [f]).sort()));
    assert.deepEqual(each, [["cart", "home"], ["home"], ["cart"], []]);

    fx.repo.write("src/app.ts", "export const v = 2;\n");
    fx.repo.write("docs/guide.md", "guide 2\n");
    fx.repo.write("e2e/cart.spec.ts", "// cart 2\n");
    fx.repo.write("README.md", "# demo 2\n");
    const page = fx.addPage({ kind: "explore", slug: "main", branch: "main", base: true });
    const wc = await workTree(fx.ctx, fx.project, page);
    const status = await workingStatus(fx.ctx, fx.project, wc);
    assert.deepEqual(Object.fromEntries(status.files.map((f) => [f.path, f.screens.sort()])), Object.fromEntries(files.map((f, i) => [f, each[i]])));
    assert.deepEqual(status.affectedScreens.sort(), ["cart", "home"]);

    // A queued run on the main checkout (stored under the path the project was added with).
    assert.equal(runner.busyCheckout(fx.project.id, wc.path as string), false);
    const run = queuedRun(fx, fx.project.root);
    assert.equal(runner.busyCheckout(fx.project.id, wc.path as string), true);
    await rejects(discard(fx.ctx, fx.project, wc, { paths: ["README.md"], side: "unstaged", confirm: true }), 409, "checkout_busy");
    assert.equal(readFileSync(join(fx.repo.root, "README.md"), "utf8"), "# demo 2\n");
    fx.ctx.db.prepare("UPDATE runs SET status = 'passed' WHERE id = ?").run(run.id);
    assert.equal(runner.busyCheckout(fx.project.id, wc.path as string), false);
    const r = await discard(fx.ctx, fx.project, wc, { paths: ["README.md"], side: "unstaged", confirm: true });
    assert.equal(r.ok, true, r.output);
    assert.equal(readFileSync(join(fx.repo.root, "README.md"), "utf8"), "# demo\n");
  } finally {
    fx.cleanup();
  }
});

/** A queued capture run on `checkout`, straight into the runs table. */
function queuedRun(fx: BoardFixture, checkout: string): Run {
  const run: Run = {
    id: `run_${Math.random().toString(36).slice(2)}`,
    projectId: fx.project.id,
    app: "web",
    platform: "web",
    priority: "manual",
    flowIds: ["e2e/home.spec.ts"],
    tableId: null,
    checkout,
    git: null,
    treeAfter: null,
    tainted: false,
    trigger: "manual",
    taskId: null,
    pageId: null,
    interactive: false,
    threadId: null,
    requestedBy: { kind: "owner", name: "Owner" },
    status: "queued",
    progress: { ...EMPTY_PROGRESS },
    attempt: 1,
    retryReasons: [],
    error: null,
    failure: null,
    logTail: [],
    shotIds: [],
    newVersions: 0,
    queuedAt: new Date().toISOString(),
    startedAt: null,
    finishedAt: null,
  };
  insertRun(fx.ctx.db, run, null);
  return run;
}

// ------------------------------------------------------------------ diffs and hunks

test("diffs per side: staged, unstaged, untracked (new file, not hunkable), a staged rename and a binary file", async () => {
  const s = setup({ "README.md": "# demo\n", "src/app.ts": "one\n", "src/old.ts": "old\n", "img.bin": "a" });
  try {
    s.write("src/app.ts", "two\n");
    s.git("add", "src/app.ts");
    s.write("src/app.ts", "three\n");
    s.write("src/new.ts", "fresh\n");
    s.git("mv", "src/old.ts", "src/moved.ts");
    s.write("img.bin", Buffer.from([0, 1, 2, 0, 3]));
    const wc = await s.wc();
    const staged = await workingDiff(s.ctx, s.project, wc, { path: "src/app.ts", side: "staged" });
    assert.match(staged.diff, /^-one$/m);
    assert.match(staged.diff, /^\+two$/m);
    assert.deepEqual([staged.hunkable, staged.hunks.length, staged.binary, staged.truncated], [true, 1, false, false]);
    assert.deepEqual(staged.hunks[0].lines, ["-one", "+two"]);
    const unstaged = await workingDiff(s.ctx, s.project, wc, { path: "src/app.ts", side: "unstaged" });
    assert.deepEqual(unstaged.hunks[0].lines, ["-two", "+three"]);
    const fresh = await workingDiff(s.ctx, s.project, wc, { path: "src/new.ts", side: "untracked" });
    assert.match(fresh.diff, /^\+\+\+ b\/src\/new\.ts$/m);
    assert.deepEqual([fresh.hunkable, fresh.hunks[0].lines], [false, ["+fresh"]]);
    // A tracked file asked as untracked, and an untracked one asked as unstaged: nothing.
    assert.equal((await workingDiff(s.ctx, s.project, wc, { path: "src/app.ts", side: "untracked" })).diff, "");
    assert.equal((await workingDiff(s.ctx, s.project, wc, { path: "src/new.ts", side: "unstaged" })).diff, "");
    const moved = await workingDiff(s.ctx, s.project, wc, { path: "src/moved.ts", side: "staged" });
    assert.match(moved.diff, /^new file mode/m);
    assert.equal(moved.hunkable, false);
    const binary = await workingDiff(s.ctx, s.project, wc, { path: "img.bin", side: "unstaged" });
    assert.deepEqual([binary.binary, binary.diff, binary.hunks, binary.hunkable], [true, "", [], false]);
    await rejects(workingDiff(s.ctx, s.project, wc, { path: "../etc/passwd", side: "unstaged" }), 400, "invalid_path");
    await rejects(workingDiff(s.ctx, s.project, wc, { path: "src/app.ts", side: "sideways" as never }), 400, "invalid_body");
  } finally {
    s.cleanup();
  }
});

test("an untracked path behind a symlinked folder is never read through --no-index", async () => {
  const s = setup();
  const outside = mkdtempSync(join(tmpdir(), "vibeboard-outside-"));
  try {
    writeFileSync(join(outside, "secret.txt"), "secret\n");
    symlinkSync(outside, join(s.repo.root, "linked"));
    const diff = await workingDiff(s.ctx, s.project, await s.wc(), { path: "linked/secret.txt", side: "untracked" });
    assert.equal(diff.diff, "");
  } finally {
    rmSync(outside, { recursive: true, force: true });
    s.cleanup();
  }
});

test("parseDiff keeps '\\ No newline at end of file' in its hunk, names hunks by content and drops a cut last hunk", () => {
  const text = ["diff --git a/x b/x", "index 1..2 100644", "--- a/x", "+++ b/x", "@@ -1,2 +1,2 @@ ctx", " a", "-b", "\\ No newline at end of file", "+c", "\\ No newline at end of file", ""].join("\n");
  const parsed = parseDiff(text);
  assert.deepEqual(parsed.header, ["diff --git a/x b/x", "index 1..2 100644", "--- a/x", "+++ b/x"]);
  assert.equal(parsed.files, 1);
  assert.equal(parsed.hunks.length, 1);
  assert.deepEqual(parsed.hunks[0].lines, [" a", "-b", "\\ No newline at end of file", "+c", "\\ No newline at end of file"]);
  assert.deepEqual([parsed.hunks[0].oldStart, parsed.hunks[0].oldLines, parsed.hunks[0].newStart, parsed.hunks[0].newLines], [1, 2, 1, 2]);
  assert.match(parsed.hunks[0].id, /^[0-9a-f]{40}$/);
  assert.equal(parseDiff(text).hunks[0].id, parsed.hunks[0].id);
  // Cut in the middle of a hunk: the incomplete one goes.
  const cut = parseDiff(`${text}@@ -10,3 +10,3 @@\n a\n-b\n`);
  assert.equal(cut.hunks.length, 1);
  assert.equal(parseDiff("@@ -0,0 +1 @@\n+only\n").hunks[0].newLines, 1);
});

test("hunks of a three-hunk file: stage the second alone, unstage it, discard the third (with undo)", async () => {
  const s = setup({ "f.txt": THREE_HUNKS });
  try {
    s.write("f.txt", threeHunkEdit());
    const wc = await s.wc();
    const diff = await workingDiff(s.ctx, s.project, wc, { path: "f.txt", side: "unstaged" });
    assert.equal(diff.hunks.length, 3);
    assert.equal(diff.hunkable, true);
    const staged = await applyHunk(s.ctx, s.project, wc, { path: "f.txt", side: "unstaged", hunk: diff.hunks[1].id, action: "stage" });
    assert.equal(staged.ok, true, staged.output);
    assert.deepEqual([file(staged.status, "f.txt").staged, file(staged.status, "f.txt").unstaged], ["modified", "modified"]);
    const index = s.git("show", ":f.txt").split("\n");
    assert.deepEqual([index[1], index[14], index[27]], ["line 2", "line 15 changed", "line 28"]);

    const stagedDiff = await workingDiff(s.ctx, s.project, wc, { path: "f.txt", side: "staged" });
    assert.equal(stagedDiff.hunks.length, 1);
    const back = await applyHunk(s.ctx, s.project, wc, { path: "f.txt", side: "staged", hunk: stagedDiff.hunks[0].id, action: "unstage" });
    assert.equal(back.ok, true, back.output);
    assert.equal(s.git("show", ":f.txt"), THREE_HUNKS.trimEnd());
    assert.equal(file(back.status, "f.txt").staged, null);

    const third = (await workingDiff(s.ctx, s.project, wc, { path: "f.txt", side: "unstaged" })).hunks[2];
    await rejects(applyHunk(s.ctx, s.project, wc, { path: "f.txt", side: "unstaged", hunk: third.id, action: "discard" }), 400, "confirm_required");
    const dropped = await applyHunk(s.ctx, s.project, wc, { path: "f.txt", side: "unstaged", hunk: third.id, action: "discard", confirm: true });
    assert.equal(dropped.ok, true, dropped.output);
    const now = s.read("f.txt").split("\n");
    assert.deepEqual([now[1], now[14], now[27]], ["line 2 changed", "line 15 changed", "line 28"]);
    assert.ok(dropped.undo);
    assert.deepEqual(dropped.undo.paths, ["f.txt"]);
    // The file still has its other two hunks: the undo puts the third back all the same.
    const undone = await undoDiscard(s.ctx, s.project, wc, dropped.undo);
    assert.equal(undone.ok, true, undone.output);
    assert.deepEqual(undone.skipped, []);
    assert.equal(s.read("f.txt"), threeHunkEdit());

    await rejects(applyHunk(s.ctx, s.project, wc, { path: "f.txt", side: "staged", hunk: third.id, action: "stage" }), 400, "invalid_side");
  } finally {
    s.cleanup();
  }
});

test("hunks of a file without a trailing newline (and with a space and an accent in its path) stage and discard cleanly", async () => {
  const s = setup({ "dïr/n file.txt": "a\nb\nc" });
  try {
    s.write("dïr/n file.txt", "a\nb\nc changed");
    const wc = await s.wc();
    const diff = await workingDiff(s.ctx, s.project, wc, { path: "dïr/n file.txt", side: "unstaged" });
    assert.deepEqual(diff.hunks[0].lines.filter((l) => l.startsWith("\\")), ["\\ No newline at end of file", "\\ No newline at end of file"]);
    const r = await applyHunk(s.ctx, s.project, wc, { path: "dïr/n file.txt", side: "unstaged", hunk: diff.hunks[0].id, action: "stage" });
    assert.equal(r.ok, true, r.output);
    assert.equal(s.git("show", ":dïr/n file.txt"), "a\nb\nc changed");
    assert.equal(file(r.status, "dïr/n file.txt").unstaged, null);
    const staged = await workingDiff(s.ctx, s.project, wc, { path: "dïr/n file.txt", side: "staged" });
    assert.equal(staged.hunks[0].id, diff.hunks[0].id, "the same change: the same hunk id on either side");
    const back = await applyHunk(s.ctx, s.project, wc, { path: "dïr/n file.txt", side: "staged", hunk: staged.hunks[0].id, action: "unstage" });
    assert.equal(back.ok, true, back.output);
    assert.equal(s.git("show", ":dïr/n file.txt"), "a\nb\nc");
    assert.deepEqual([file(back.status, "dïr/n file.txt").staged, file(back.status, "dïr/n file.txt").unstaged], [null, "modified"]);
    await stage(s.ctx, s.project, wc, { paths: ["dïr/n file.txt"] });

    s.write("dïr/n file.txt", "a\nb\nc changed\nd");
    const more = await workingDiff(s.ctx, s.project, wc, { path: "dïr/n file.txt", side: "unstaged" });
    const gone = await applyHunk(s.ctx, s.project, wc, { path: "dïr/n file.txt", side: "unstaged", hunk: more.hunks[0].id, action: "discard", confirm: true });
    assert.equal(gone.ok, true, gone.output);
    assert.equal(s.read("dïr/n file.txt"), "a\nb\nc changed");
  } finally {
    s.cleanup();
  }
});

test("a hunk id from before the file changed is refused: 409 diff_changed", async () => {
  const s = setup({ "f.txt": THREE_HUNKS });
  try {
    s.write("f.txt", threeHunkEdit());
    const wc = await s.wc();
    const old = (await workingDiff(s.ctx, s.project, wc, { path: "f.txt", side: "unstaged" })).hunks[0];
    s.write("f.txt", threeHunkEdit().replace("line 2 changed", "line 2 changed again"));
    const refused = await rejects(applyHunk(s.ctx, s.project, wc, { path: "f.txt", side: "unstaged", hunk: old.id, action: "stage" }), 409, "diff_changed");
    assert.equal(refused.message, "The file changed since you looked: refresh the diff.");
    await rejects(applyHunk(s.ctx, s.project, wc, { path: "f.txt", side: "unstaged", hunk: "not-a-hunk", action: "stage" }), 400, "invalid_body");
  } finally {
    s.cleanup();
  }
});

test("hunks of a file that is not UTF-8 (Latin-1) stage and discard byte for byte", async () => {
  const s = setup({ "latin1.txt": "one\ntwo\nthree\n" });
  try {
    const wc = await s.wc();
    const edited = Buffer.concat([Buffer.from("one\ncaf"), Buffer.from([0xe9]), Buffer.from("\nthree\n")]);
    s.write("latin1.txt", edited);
    const diff = await workingDiff(s.ctx, s.project, wc, { path: "latin1.txt", side: "unstaged" });
    assert.equal(diff.hunkable, true);
    assert.ok(diff.hunks[0].lines.includes("+caf\uFFFD"), "shown as UTF-8");
    const r = await applyHunk(s.ctx, s.project, wc, { path: "latin1.txt", side: "unstaged", hunk: diff.hunks[0].id, action: "stage" });
    assert.equal(r.ok, true, r.output);
    assert.deepEqual(execFileSync("git", ["cat-file", "blob", ":latin1.txt"], { cwd: s.repo.root }), edited);
    assert.deepEqual([file(r.status, "latin1.txt").staged, file(r.status, "latin1.txt").unstaged], ["modified", null]);

    // Committed, then the line deleted in the file: discarding that hunk writes the Latin-1 byte back.
    s.git("commit", "-q", "-m", "latin1");
    s.write("latin1.txt", "one\nthree\n");
    const removed = await workingDiff(s.ctx, s.project, wc, { path: "latin1.txt", side: "unstaged" });
    const gone = await applyHunk(s.ctx, s.project, wc, { path: "latin1.txt", side: "unstaged", hunk: removed.hunks[0].id, action: "discard", confirm: true });
    assert.equal(gone.ok, true, gone.output);
    assert.deepEqual(readFileSync(join(s.repo.root, "latin1.txt")), edited);
  } finally {
    s.cleanup();
  }
});

test("diffs: a text file with a 'Subproject commit' line splits into hunks; a file untracked by `git rm --cached` has its untracked diff", async () => {
  const s = setup({ "notes.txt": "a\n", "kept.txt": "kept\n" });
  try {
    const wc = await s.wc();
    s.write("notes.txt", "a\nSubproject commit 1234\n");
    const notes = await workingDiff(s.ctx, s.project, wc, { path: "notes.txt", side: "unstaged" });
    assert.deepEqual([notes.hunkable, notes.hunks.length], [true, 1]);
    s.git("rm", "-q", "--cached", "kept.txt");
    const untracked = await workingDiff(s.ctx, s.project, wc, { path: "kept.txt", side: "untracked" });
    assert.match(untracked.diff, /^\+kept$/m);
    const staged = await workingDiff(s.ctx, s.project, wc, { path: "kept.txt", side: "staged" });
    assert.match(staged.diff, /^deleted file mode/m);
  } finally {
    s.cleanup();
  }
});

// ------------------------------------------------------------------ stage, unstage

test("stage and unstage paths and everything: deletions, renames whole, a submodule's commit, a conflict marked resolved", async () => {
  const s = setup({ "README.md": "# demo\n", "src/app.ts": "one\n", "src/cart.ts": "cart\n", "src/old.ts": "old\n", "odd [1].txt": "x\n" });
  try {
    const wc = await s.wc();
    s.write("src/app.ts", "two\n");
    unlinkSync(join(s.repo.root, "src/cart.ts"));
    s.write("odd [1].txt", "y\n");
    s.write("src/new.ts", "new\n");
    let r = await stage(s.ctx, s.project, wc, { paths: ["src/app.ts", "src/cart.ts", "odd [1].txt"] });
    assert.equal(r.ok, true, r.output);
    assert.deepEqual([file(r.status, "src/app.ts").staged, file(r.status, "src/cart.ts").staged, file(r.status, "odd [1].txt").staged, file(r.status, "src/new.ts").untracked], ["modified", "deleted", "modified", true]);
    r = await unstage(s.ctx, s.project, wc, { paths: ["odd [1].txt"] });
    assert.deepEqual([file(r.status, "odd [1].txt").staged, file(r.status, "odd [1].txt").unstaged], [null, "modified"]);
    r = await stage(s.ctx, s.project, wc, { all: true });
    assert.ok(r.status.files.every((f) => f.staged && !f.unstaged && !f.untracked), JSON.stringify(r.status.files));
    r = await unstage(s.ctx, s.project, wc, { all: true });
    assert.ok(r.status.files.every((f) => !f.staged), JSON.stringify(r.status.files));

    // A staged rename comes out of the index whole.
    s.git("mv", "src/old.ts", "src/moved.ts");
    r = await unstage(s.ctx, s.project, wc, { paths: ["src/moved.ts"] });
    assert.equal(s.git("ls-files", "src/old.ts"), "src/old.ts");
    assert.equal(file(r.status, "src/moved.ts").untracked, true);

    // git's own refusal (an ignored path) is a result.
    s.write(".gitignore", "*.log\n");
    s.write("debug.log", "x\n");
    r = await stage(s.ctx, s.project, wc, { paths: ["debug.log"] });
    assert.equal(r.ok, false);
    assert.match(r.output, /ignored/);

    await rejects(stage(s.ctx, s.project, wc, { paths: [] }), 400, "invalid_body");
    await rejects(stage(s.ctx, s.project, wc, { paths: [".git/config"] }), 400, "invalid_path");
  } finally {
    s.cleanup();
  }
});

test("stage records a submodule's new commit and marks a conflict resolved", async () => {
  const s = setup({ "a.txt": "1\n2\n3\n" });
  try {
    const sub = addSubmodule(s.repo.root, "libs/ui");
    s.cleanups.push(sub.cleanup);
    gitIn(join(s.repo.root, "libs/ui"), "commit", "-q", "--allow-empty", "-m", "bump");
    const wc = await s.wc();
    let r = await stage(s.ctx, s.project, wc, { paths: ["libs/ui"] });
    assert.deepEqual(file(r.status, "libs/ui").submodule, { commitChanged: false, modified: false, untracked: false });
    assert.equal(file(r.status, "libs/ui").staged, "modified");
    s.git("commit", "-q", "-m", "bump ui");

    s.git("switch", "-q", "-c", "other");
    s.write("a.txt", "1\nother\n3\n");
    s.git("commit", "-q", "-am", "other");
    s.git("switch", "-q", "main");
    s.write("a.txt", "1\nmain\n3\n");
    s.git("commit", "-q", "-am", "main");
    conflict(s, "merge", "-q", "other");
    s.write("a.txt", "1\nboth\n3\n");
    r = await stage(s.ctx, s.project, wc, { paths: ["a.txt"] });
    assert.deepEqual([file(r.status, "a.txt").conflicted, file(r.status, "a.txt").staged], [false, "modified"]);
    assert.equal(r.status.operation, "merge");
  } finally {
    s.cleanup();
  }
});

test("unstage during a merge leaves its conflicts: all unstages only what is staged, a conflicted path is refused", async () => {
  const s = setup({ "a.txt": "1\n2\n3\n", "b.txt": "b\n" });
  try {
    s.git("switch", "-q", "-c", "other");
    s.write("a.txt", "1\nother\n3\n");
    s.write("b.txt", "b other\n");
    s.git("commit", "-q", "-am", "other");
    s.git("switch", "-q", "main");
    s.write("a.txt", "1\nmain\n3\n");
    s.git("commit", "-q", "-am", "main");
    conflict(s, "merge", "-q", "other");
    const wc = await s.wc();
    const refused = await rejects(unstage(s.ctx, s.project, wc, { paths: ["a.txt"] }), 409, "conflicted");
    assert.match(refused.message, /^a\.txt is conflicted: .*abort the merge\.$/);
    await rejects(unstage(s.ctx, s.project, wc, { paths: ["b.txt", "a.txt"] }), 409, "conflicted");
    const r = await unstage(s.ctx, s.project, wc, { all: true });
    assert.equal(r.ok, true, r.output);
    assert.deepEqual([file(r.status, "a.txt").conflicted, file(r.status, "a.txt").conflict], [true, "both modified"]);
    assert.deepEqual([file(r.status, "b.txt").staged, file(r.status, "b.txt").unstaged], [null, "modified"]);
    assert.equal(r.status.operation, "merge");
    const again = await unstage(s.ctx, s.project, wc, { all: true });
    assert.deepEqual([again.ok, again.output], [true, "Nothing is staged."]);
  } finally {
    s.cleanup();
  }
});

test("stage all during a merge leaves its conflicts (markers and a delete/modify) and stages the rest: edits, deletions, untracked files", async () => {
  const s = setup({ "a.txt": "1\n2\n3\n", "b.txt": "b\n", "c.txt": "c\n", "d.txt": "d\n" });
  try {
    s.git("switch", "-q", "-c", "other");
    s.write("a.txt", "1\nother\n3\n");
    s.write("b.txt", "b other\n");
    s.git("commit", "-q", "-am", "other");
    s.git("switch", "-q", "main");
    s.write("a.txt", "1\nmain\n3\n");
    s.git("rm", "-q", "b.txt");
    s.git("commit", "-q", "-am", "main");
    conflict(s, "merge", "-q", "other");
    s.write("c.txt", "c2\n");
    unlinkSync(join(s.repo.root, "d.txt"));
    s.write("new.txt", "new\n");
    const wc = await s.wc();
    const r = await stage(s.ctx, s.project, wc, { all: true });
    assert.equal(r.ok, true, r.output);
    assert.match(r.output, /Left 2 conflicted files as they are: mark each resolved once its conflict is fixed\.$/);
    assert.deepEqual([file(r.status, "a.txt").conflict, file(r.status, "b.txt").conflict], ["both modified", "deleted by us"]);
    assert.match(s.read("a.txt"), /^<<<<<<< /m);
    assert.deepEqual([file(r.status, "c.txt").staged, file(r.status, "d.txt").staged, file(r.status, "new.txt").staged], ["modified", "deleted", "added"]);
    assert.ok(r.status.files.every((f) => f.conflicted || (!f.unstaged && !f.untracked)), JSON.stringify(r.status.files));
    const again = await stage(s.ctx, s.project, wc, { all: true });
    assert.deepEqual([again.ok, again.output], [true, "Nothing else to stage. Left 2 conflicted files as they are: mark each resolved once its conflict is fixed."]);
    assert.equal(again.status.files.filter((f) => f.conflicted).length, 2);
  } finally {
    s.cleanup();
  }
});

test("with copies detected (status.renames=copies), a staged copy is unstaged and discarded without its source", async () => {
  const s = setup({ "c.txt": Array.from({ length: 50 }, (_, i) => `line ${i}`).join("\n") + "\n" });
  try {
    s.git("config", "status.renames", "copies");
    s.write("d.txt", s.read("c.txt"));
    s.write("c.txt", `${s.read("c.txt")}more\n`);
    s.git("add", "c.txt", "d.txt");
    const wc = await s.wc();
    assert.equal(file(await workingStatus(s.ctx, s.project, wc), "d.txt").origPath, "c.txt");
    let r = await unstage(s.ctx, s.project, wc, { paths: ["d.txt"] });
    assert.deepEqual([file(r.status, "c.txt").staged, file(r.status, "d.txt").untracked], ["modified", true]);
    s.git("add", "d.txt");
    r = await discard(s.ctx, s.project, wc, { paths: ["d.txt"], side: "staged", confirm: true });
    assert.equal(r.ok, true, r.output);
    assert.deepEqual(r.undo?.paths, ["d.txt"]);
    assert.equal(existsSync(join(s.repo.root, "d.txt")), false);
    assert.match(s.read("c.txt"), /more\n$/);
    assert.equal(file(r.status, "c.txt").staged, "modified");
  } finally {
    s.cleanup();
  }
});

test("before the first commit, stage and unstage work on an unborn HEAD (also when the file changed after staging)", async () => {
  const dir = mkdtempSync(join(tmpdir(), "vibeboard-unborn-"));
  const s = setup();
  try {
    const root = realpathSync(dir);
    gitIn(root, "init", "-q", "-b", "main");
    identity(root);
    writeFileSync(join(root, "a.txt"), "a\n");
    mkdirSync(join(root, "d"));
    writeFileSync(join(root, "d/b.txt"), "b\n");
    const wc: WorkCheckout = { path: root, kind: "main", writable: true, reason: null, task: null, label: "main checkout" };
    let r = await stage(s.ctx, s.project, wc, { all: true });
    assert.equal(r.ok, true, r.output);
    assert.equal(r.status.head, null);
    assert.deepEqual(r.status.files.map((f) => [f.path, f.staged]), [["a.txt", "added"], ["d/b.txt", "added"]]);
    writeFileSync(join(root, "a.txt"), "a changed\n");
    r = await unstage(s.ctx, s.project, wc, { paths: ["a.txt"] });
    assert.equal(r.ok, true, r.output);
    assert.deepEqual([file(r.status, "a.txt").untracked, file(r.status, "d/b.txt").staged], [true, "added"]);
    r = await unstage(s.ctx, s.project, wc, { all: true });
    assert.ok(r.status.files.every((f) => f.untracked));
    r = await stage(s.ctx, s.project, wc, { paths: ["a.txt"] });
    const committed = await commit(s.ctx, s.project, wc, { message: "first" });
    assert.equal(committed.ok, true, committed.output);
    assert.equal(committed.sha, gitIn(root, "rev-parse", "HEAD"));
  } finally {
    rmSync(dir, { recursive: true, force: true });
    s.cleanup();
  }
});

// ------------------------------------------------------------------ discard and undo

test("discard unstaged, staged, all, untracked and a deleted file, each undone; unconfirmed is 400", async () => {
  const s = setup({ "README.md": "# demo\n", "src/app.ts": "one\n", "src/cart.ts": "cart\n", "src/del.ts": "del\n", "run.sh": "echo\n" });
  try {
    const wc = await s.wc();
    await rejects(discard(s.ctx, s.project, wc, { paths: ["src/app.ts"], side: "unstaged" }), 400, "confirm_required");
    await rejects(discard(s.ctx, s.project, wc, { paths: ["src/app.ts"], side: "sideways" as never, confirm: true }), 400, "invalid_body");

    // unstaged: back to the index, which keeps its staged version
    s.write("src/app.ts", "staged\n");
    s.git("add", "src/app.ts");
    s.write("src/app.ts", "unstaged\n");
    let r = await discard(s.ctx, s.project, wc, { paths: ["src/app.ts"], side: "unstaged", confirm: true });
    assert.equal(r.ok, true, r.output);
    assert.equal(s.read("src/app.ts"), "staged\n");
    assert.deepEqual(r.undo, { ref: "refs/vibeboard/discards/1", paths: ["src/app.ts"] });
    let u = await undoDiscard(s.ctx, s.project, wc, r.undo);
    assert.equal(s.read("src/app.ts"), "unstaged\n");
    assert.equal(s.git("show", ":src/app.ts"), "staged", "undo never touches the index");

    // all: back to HEAD, index and file
    r = await discard(s.ctx, s.project, wc, { paths: ["src/app.ts"], side: "all", confirm: true });
    assert.equal(r.ok, true, r.output);
    assert.equal(s.read("src/app.ts"), "one\n");
    assert.equal(r.status.files.length, 0);
    assert.equal(r.undo?.ref, "refs/vibeboard/discards/2");
    u = await undoDiscard(s.ctx, s.project, wc, r.undo as NonNullable<typeof r.undo>);
    assert.equal(s.read("src/app.ts"), "unstaged\n");
    assert.equal(file(u.status, "src/app.ts").unstaged, "modified");

    // staged: an added file goes from the index and the disk; undo brings it back untracked
    s.write("src/added.ts", "added\n");
    s.git("add", "src/added.ts");
    r = await discard(s.ctx, s.project, wc, { paths: ["src/added.ts"], side: "staged", confirm: true });
    assert.equal(existsSync(join(s.repo.root, "src/added.ts")), false);
    u = await undoDiscard(s.ctx, s.project, wc, r.undo as NonNullable<typeof r.undo>);
    assert.equal(s.read("src/added.ts"), "added\n");
    assert.equal(file(u.status, "src/added.ts").untracked, true);

    // untracked: deleted (with its now-empty folder), and back; an executable keeps its mode
    s.write("tmp/deep/new.sh", "#!/bin/sh\n");
    chmodSync(join(s.repo.root, "tmp/deep/new.sh"), 0o755);
    r = await discard(s.ctx, s.project, wc, { paths: ["tmp/deep/new.sh"], side: "untracked", confirm: true });
    assert.equal(r.ok, true, r.output);
    assert.equal(existsSync(join(s.repo.root, "tmp")), false);
    u = await undoDiscard(s.ctx, s.project, wc, r.undo as NonNullable<typeof r.undo>);
    assert.equal(s.read("tmp/deep/new.sh"), "#!/bin/sh\n");
    assert.ok(statSync(join(s.repo.root, "tmp/deep/new.sh")).mode & 0o100);
    await rejects(discard(s.ctx, s.project, wc, { paths: ["src/cart.ts"], side: "untracked", confirm: true }), 409, "not_untracked");
    await rejects(discard(s.ctx, s.project, wc, { paths: ["tmp"], side: "untracked", confirm: true }), 409, "not_untracked");

    // a deleted file: discard restores it, undo deletes it again
    unlinkSync(join(s.repo.root, "src/del.ts"));
    r = await discard(s.ctx, s.project, wc, { paths: ["src/del.ts"], side: "unstaged", confirm: true });
    assert.equal(s.read("src/del.ts"), "del\n");
    u = await undoDiscard(s.ctx, s.project, wc, r.undo as NonNullable<typeof r.undo>);
    assert.equal(existsSync(join(s.repo.root, "src/del.ts")), false);
    assert.equal(file(u.status, "src/del.ts").unstaged, "deleted");

    // a staged rename: both of its paths go back to HEAD; undo puts the moved file back (untracked) and the old one away
    s.git("restore", "src/del.ts");
    s.git("mv", "src/cart.ts", "src/basket.ts");
    r = await discard(s.ctx, s.project, wc, { paths: ["src/basket.ts"], side: "staged", confirm: true });
    assert.equal(r.ok, true, r.output);
    assert.deepEqual([s.read("src/cart.ts"), existsSync(join(s.repo.root, "src/basket.ts"))], ["cart\n", false]);
    assert.deepEqual(r.undo?.paths.sort(), ["src/basket.ts", "src/cart.ts"]);
    u = await undoDiscard(s.ctx, s.project, wc, r.undo as NonNullable<typeof r.undo>);
    assert.deepEqual([s.read("src/basket.ts"), existsSync(join(s.repo.root, "src/cart.ts"))], ["cart\n", false]);
    assert.deepEqual([file(u.status, "src/basket.ts").untracked, file(u.status, "src/cart.ts").unstaged], [true, "deleted"]);
  } finally {
    s.cleanup();
  }
});

test("undo skips a path changed since the discard and lists it; refs from elsewhere are refused", async () => {
  const s = setup();
  try {
    const wc = await s.wc();
    s.write("src/app.ts", "mine\n");
    s.write("src/cart.ts", "mine too\n");
    const r = await discard(s.ctx, s.project, wc, { paths: ["src/app.ts", "src/cart.ts"], side: "unstaged", confirm: true });
    const undo = r.undo as NonNullable<typeof r.undo>;
    s.write("src/cart.ts", "edited after\n");
    const u = await undoDiscard(s.ctx, s.project, wc, undo);
    assert.equal(u.ok, true, u.output);
    assert.deepEqual(u.skipped, ["src/cart.ts"]);
    assert.equal(s.read("src/app.ts"), "mine\n");
    assert.equal(s.read("src/cart.ts"), "edited after\n");
    assert.match(u.output, /Left alone \(changed since the discard\): src\/cart\.ts/);

    await rejects(undoDiscard(s.ctx, s.project, wc, { ref: "refs/heads/main", paths: ["src/app.ts"] }), 400, "invalid_ref");
    await rejects(undoDiscard(s.ctx, s.project, wc, { ref: "refs/vibeboard/discards/99", paths: ["src/app.ts"] }), 404, "no_undo");
    // Made in another checkout of the repo: undone from there only.
    const wt = addWorktree(s.repo.root, "fix/other");
    s.cleanups.push(wt.cleanup);
    const other: WorkCheckout = { path: wt.path, kind: "worktree", writable: true, reason: null, task: null, label: "your worktree wt" };
    await rejects(undoDiscard(s.ctx, s.project, other, undo), 409, "other_checkout");
  } finally {
    s.cleanup();
  }
});

test("discard keeps the newest 20 snapshots, refuses an untracked file too large to keep, and waits for a capture on the checkout", async () => {
  const s = setup();
  try {
    const wc = await s.wc();
    // 20 earlier snapshots, the 5th from 15 days ago.
    const head = s.git("rev-parse", "HEAD");
    const old = execFileSync("git", ["commit-tree", "-m", "old", `${head}^{tree}`], { cwd: s.repo.root, encoding: "utf8", env: { ...process.env, GIT_AUTHOR_NAME: "t", GIT_AUTHOR_EMAIL: "t@t", GIT_COMMITTER_NAME: "t", GIT_COMMITTER_EMAIL: "t@t", GIT_COMMITTER_DATE: new Date(Date.now() - 15 * 86_400_000).toISOString() } }).trim();
    for (let n = 1; n <= 20; n++) s.git("update-ref", `refs/vibeboard/discards/${n}`, n === 5 ? old : head);
    s.write("src/app.ts", "edit\n");
    const r = await discard(s.ctx, s.project, wc, { paths: ["src/app.ts"], side: "unstaged", confirm: true });
    assert.equal(r.undo?.ref, "refs/vibeboard/discards/21");
    const refs = s.git("for-each-ref", "--format=%(refname)", "refs/vibeboard/discards/").split("\n").map((ref) => Number(ref.split("/").pop()));
    assert.deepEqual(refs.sort((a, b) => a - b), [2, 3, 4, ...Array.from({ length: 16 }, (_, i) => i + 6)]);

    s.write("big.bin", Buffer.alloc(5 * 1024 * 1024 + 1));
    await rejects(discard(s.ctx, s.project, wc, { paths: ["big.bin"], side: "untracked", confirm: true }), 409, "too_large");
    assert.equal(existsSync(join(s.repo.root, "big.bin")), true);

    s.write("src/app.ts", "busy\n");
    s.busy.add(s.root);
    await rejects(discard(s.ctx, s.project, wc, { paths: ["src/app.ts"], side: "unstaged", confirm: true }), 409, "checkout_busy");
    const hunk = (await workingDiff(s.ctx, s.project, wc, { path: "src/app.ts", side: "unstaged" })).hunks[0];
    await rejects(applyHunk(s.ctx, s.project, wc, { path: "src/app.ts", side: "unstaged", hunk: hunk.id, action: "discard", confirm: true }), 409, "checkout_busy");
    // Staging is not refused: it leaves the files as they are.
    assert.equal((await applyHunk(s.ctx, s.project, wc, { path: "src/app.ts", side: "unstaged", hunk: hunk.id, action: "stage" })).ok, true);
    assert.equal(s.read("src/app.ts"), "busy\n");
  } finally {
    s.cleanup();
  }
});

test("discard before the first commit: staged files leave the index and the disk, and come back with undo", async () => {
  const dir = mkdtempSync(join(tmpdir(), "vibeboard-unborn-"));
  const s = setup();
  try {
    const root = realpathSync(dir);
    gitIn(root, "init", "-q", "-b", "main");
    identity(root);
    writeFileSync(join(root, "a.txt"), "a\n");
    gitIn(root, "add", "a.txt");
    writeFileSync(join(root, "a.txt"), "a changed\n");
    const wc: WorkCheckout = { path: root, kind: "main", writable: true, reason: null, task: null, label: "main checkout" };
    // Not in the index: never deleted as a "staged" discard.
    writeFileSync(join(root, "loose.txt"), "loose\n");
    await rejects(discard(s.ctx, s.project, wc, { paths: ["a.txt", "loose.txt"], side: "staged", confirm: true }), 409, "not_staged");
    assert.deepEqual([readFileSync(join(root, "a.txt"), "utf8"), readFileSync(join(root, "loose.txt"), "utf8")], ["a changed\n", "loose\n"]);
    const r = await discard(s.ctx, s.project, wc, { paths: ["a.txt"], side: "all", confirm: true });
    assert.equal(r.ok, true, r.output);
    assert.equal(existsSync(join(root, "a.txt")), false);
    assert.equal(gitIn(root, "ls-files"), "");
    await undoDiscard(s.ctx, s.project, wc, r.undo as NonNullable<typeof r.undo>);
    assert.equal(readFileSync(join(root, "a.txt"), "utf8"), "a changed\n");
  } finally {
    rmSync(dir, { recursive: true, force: true });
    s.cleanup();
  }
});

test("discard refuses a folder, a submodule (submodule.recurse set too) and an untracked symlink; undo names a symlink it cannot put back", async () => {
  const s = setup();
  try {
    const wc = await s.wc();
    const sub = addSubmodule(s.repo.root, "libs/ui");
    s.cleanups.push(sub.cleanup);
    s.git("config", "submodule.recurse", "true");
    s.write("libs/ui/lib.txt", "work in progress\n");
    for (const side of ["unstaged", "staged", "all"] as const) await rejects(discard(s.ctx, s.project, wc, { paths: ["libs/ui"], side, confirm: true }), 409, "submodule");
    assert.equal(s.read("libs/ui/lib.txt"), "work in progress\n");

    // A folder names no file of the status: refused on every side, nothing under it changes.
    s.write("src/app.ts", "edited\n");
    s.write("src/cart.ts", "edited\n");
    s.git("add", "src/cart.ts");
    s.write("src/new.ts", "new\n");
    s.git("add", "src/new.ts");
    for (const side of ["unstaged", "staged", "all"] as const) await rejects(discard(s.ctx, s.project, wc, { paths: ["src"], side, confirm: true }), 409, "not_changed");
    await rejects(discard(s.ctx, s.project, wc, { paths: ["README.md"], side: "unstaged", confirm: true }), 409, "not_changed");
    assert.deepEqual([s.read("src/app.ts"), s.read("src/cart.ts"), s.read("src/new.ts")], ["edited\n", "edited\n", "new\n"]);

    // An untracked symlink: undo could not bring it back, so it is not deleted.
    symlinkSync("README.md", join(s.repo.root, "alias"));
    await rejects(discard(s.ctx, s.project, wc, { paths: ["alias"], side: "untracked", confirm: true }), 409, "symlink");
    assert.equal(readlinkSync(join(s.repo.root, "alias")), "README.md");

    // A tracked symlink's new target is discarded; the undo says it is not put back (rather than "changed since").
    symlinkSync("README.md", join(s.repo.root, "link"));
    s.git("add", "link");
    s.git("commit", "-q", "-m", "link");
    unlinkSync(join(s.repo.root, "link"));
    symlinkSync("src/app.ts", join(s.repo.root, "link"));
    const r = await discard(s.ctx, s.project, wc, { paths: ["link"], side: "unstaged", confirm: true });
    assert.equal(r.ok, true, r.output);
    assert.equal(readlinkSync(join(s.repo.root, "link")), "README.md");
    const u = await undoDiscard(s.ctx, s.project, wc, r.undo as NonNullable<typeof r.undo>);
    assert.deepEqual(u.skipped, ["link"]);
    assert.match(u.output, /^Not put back \(a symlink or a submodule; refs\/vibeboard\/discards\/\d+ keeps it\): link\.$/m);
    assert.doesNotMatch(u.output, /changed since/);
  } finally {
    s.cleanup();
  }
});

test("a discard that stops half way (a file it cannot delete) is a result whose undo puts back what it did", { skip: process.getuid?.() === 0 && "root deletes from a read-only folder" }, async () => {
  const s = setup();
  const ro = join(s.repo.root, "ro");
  try {
    const wc = await s.wc();
    s.write("a.txt", "a\n");
    s.write("ro/b.txt", "b\n");
    chmodSync(ro, 0o555);
    const r = await discard(s.ctx, s.project, wc, { paths: ["a.txt", "ro/b.txt"], side: "untracked", confirm: true });
    assert.equal(r.ok, false);
    assert.match(r.output, /^The discard stopped half way: .*EACCES/m);
    assert.equal(existsSync(join(s.repo.root, "a.txt")), false);
    assert.equal(r.undo?.ref, "refs/vibeboard/discards/1");
    const u = await undoDiscard(s.ctx, s.project, wc, r.undo as NonNullable<typeof r.undo>);
    assert.equal(u.ok, true, u.output);
    assert.deepEqual([s.read("a.txt"), s.read("ro/b.txt")], ["a\n", "b\n"]);
  } finally {
    if (existsSync(ro)) chmodSync(ro, 0o755);
    s.cleanup();
  }
});

test("discard says a staged version it drops is not kept, refuses an untracked file it would overwrite that is too large, and undo waits for a capture", async () => {
  const s = setup();
  try {
    const wc = await s.wc();
    s.write("src/app.ts", "staged\n");
    s.git("add", "src/app.ts");
    s.write("src/app.ts", "file\n");
    const r = await discard(s.ctx, s.project, wc, { paths: ["src/app.ts"], side: "all", confirm: true });
    assert.equal(r.ok, true, r.output);
    assert.match(r.output, /^Undo brings back the files only: the staged version of src\/app\.ts \(it differed from the file\) is not kept\.$/m);
    s.busy.add(s.root);
    await rejects(undoDiscard(s.ctx, s.project, wc, r.undo as NonNullable<typeof r.undo>), 409, "checkout_busy");
    s.busy.delete(s.root);
    await undoDiscard(s.ctx, s.project, wc, r.undo as NonNullable<typeof r.undo>);
    assert.equal(s.read("src/app.ts"), "file\n");

    // Untracked again after `git rm --cached` and over the snapshot's limit: a staged discard would overwrite it.
    s.write("big.bin", Buffer.alloc(5 * 1024 * 1024 + 1));
    s.git("add", "big.bin");
    s.git("commit", "-q", "-m", "big");
    s.git("rm", "-q", "--cached", "big.bin");
    s.write("big.bin", Buffer.alloc(5 * 1024 * 1024 + 1, 1));
    await rejects(discard(s.ctx, s.project, wc, { paths: ["big.bin"], side: "staged", confirm: true }), 409, "too_large");
    assert.equal(readFileSync(join(s.repo.root, "big.bin"))[0], 1);
  } finally {
    s.cleanup();
  }
});

// ------------------------------------------------------------------ ignore

test("ignore appends an anchored file, folder or extension pattern to .gitignore, or to info/exclude", async () => {
  const s = setup();
  try {
    const wc = await s.wc();
    s.write(".gitignore", "node_modules/");
    s.write("logs/today.log", "x\n");
    s.write("notes [draft]*.txt", "x\n");
    s.write("out/a/b.js", "x\n");
    s.write("local.env", "x\n");
    let r = await ignore(s.ctx, s.project, wc, { path: "notes [draft]*.txt", pattern: "file" });
    assert.equal(r.ok, true);
    assert.equal(s.read(".gitignore"), "node_modules/\n/notes \\[draft]\\*.txt\n");
    assert.equal(r.status.files.some((f) => f.path === "notes [draft]*.txt"), false);
    r = await ignore(s.ctx, s.project, wc, { path: "logs/today.log", pattern: "extension" });
    assert.match(s.read(".gitignore"), /\n\*\.log\n$/);
    r = await ignore(s.ctx, s.project, wc, { path: "out/a", pattern: "folder" });
    assert.match(s.read(".gitignore"), /\n\/out\/a\/\n$/);
    assert.equal(r.status.files.some((f) => f.path.startsWith("out/")), false);
    r = await ignore(s.ctx, s.project, wc, { path: "local.env", pattern: "file", local: true });
    assert.equal(readFileSync(join(s.repo.root, ".git/info/exclude"), "utf8").trimEnd().split("\n").at(-1), "/local.env");
    assert.equal(r.status.files.some((f) => f.path === "local.env"), false);
    assert.match(r.output, /info\/exclude/);

    await rejects(ignore(s.ctx, s.project, wc, { path: "src/app.ts", pattern: "file" }), 409, "not_untracked");
    s.write("top.txt", "x\n");
    await rejects(ignore(s.ctx, s.project, wc, { path: "top.txt", pattern: "folder" }), 400, "no_folder");
    s.write("Makefile.local", "x\n");
    s.write("LICENSE2", "x\n");
    await rejects(ignore(s.ctx, s.project, wc, { path: "LICENSE2", pattern: "extension" }), 400, "no_extension");

    // The folder of an untracked file that has tracked files is not untracked: every new file in it would hide.
    s.write("src/new.ts", "x\n");
    await rejects(ignore(s.ctx, s.project, wc, { path: "src/new.ts", pattern: "folder" }), 409, "tracked_folder");
    await rejects(ignore(s.ctx, s.project, wc, { path: "src", pattern: "folder" }), 409, "tracked_folder");
    assert.doesNotMatch(s.read(".gitignore"), /\/src\//);

    // A symlinked .gitignore is never written through.
    const target = join(mkdtempSync(join(tmpdir(), "vibeboard-ign-")), "elsewhere");
    writeFileSync(target, "");
    s.cleanups.push(() => rmSync(dirname(target), { recursive: true, force: true }));
    unlinkSync(join(s.repo.root, ".gitignore"));
    symlinkSync(target, join(s.repo.root, ".gitignore"));
    await rejects(ignore(s.ctx, s.project, wc, { path: "top.txt", pattern: "file" }), 409, "symlinked_ignore_file");
    assert.equal(readFileSync(target, "utf8"), "");
  } finally {
    s.cleanup();
  }
});

test("escapeIgnore escapes glob characters and trailing spaces", () => {
  assert.equal(escapeIgnore("a*b?c[d]\\e"), "a\\*b\\?c\\[d]\\\\e");
  assert.equal(escapeIgnore("trail  "), "trail\\ \\ ");
  assert.equal(escapeIgnore("#not-a-comment"), "#not-a-comment");
});

// ------------------------------------------------------------------ commit

test("commit: the message from stdin, nothing staged refused, a failing pre-commit hook's output as a result", async () => {
  const s = setup();
  try {
    const wc = await s.wc();
    await rejects(commit(s.ctx, s.project, wc, { message: "x" }), 409, "nothing_staged");
    await rejects(commit(s.ctx, s.project, wc, { message: "  " }), 400, "message_required");
    s.write("src/app.ts", "two\n");
    await stage(s.ctx, s.project, wc, { paths: ["src/app.ts"] });
    const done = await commit(s.ctx, s.project, wc, { message: "Update app\n\nWith a body # not a comment\n" });
    assert.equal(done.ok, true, done.output);
    assert.equal(done.sha, s.git("rev-parse", "HEAD"));
    assert.equal(s.git("log", "-1", "--format=%B"), "Update app\n\nWith a body # not a comment");
    assert.equal(done.status.files.length, 0);

    failingHook(s.repo.root, "pre-commit", "lint failed: src/app.ts:1 unexpected token");
    s.write("src/app.ts", "three\n");
    await stage(s.ctx, s.project, wc, { paths: ["src/app.ts"] });
    const refused = await commit(s.ctx, s.project, wc, { message: "Broken" });
    assert.equal(refused.ok, false);
    assert.equal(refused.exitCode, 1);
    assert.match(refused.output, /lint failed: src\/app\.ts:1 unexpected token/);
    assert.equal(refused.sha, undefined);
    assert.equal(s.git("log", "-1", "--format=%s"), "Update app");
    assert.equal(file(refused.status, "src/app.ts").staged, "modified");
  } finally {
    s.cleanup();
  }
});

test("commit signs with the repo's SSH key exactly as git would in a terminal", async () => {
  const s = setup();
  try {
    sign(s);
    const wc = await s.wc();
    s.write("src/app.ts", "signed\n");
    await stage(s.ctx, s.project, wc, { all: true });
    const r = await commit(s.ctx, s.project, wc, { message: "Signed change" });
    assert.equal(r.ok, true, r.output);
    assert.match(s.git("cat-file", "-p", "HEAD"), /BEGIN SSH SIGNATURE/);
  } finally {
    s.cleanup();
  }
});

test("amend: with a new message, without one (--no-edit), and a pushed HEAD needs confirm", async () => {
  const s = setup();
  try {
    const wc = await s.wc();
    s.write("src/app.ts", "two\n");
    await stage(s.ctx, s.project, wc, { all: true });
    await commit(s.ctx, s.project, wc, { message: "First try" });
    const first = s.git("rev-parse", "HEAD");
    assert.deepEqual(await commitMessage(s.ctx, s.project, wc, { amend: true }), { subject: "First try", body: "" });
    let r = await commit(s.ctx, s.project, wc, { message: "Second try\n\nbody", amend: true });
    assert.equal(r.ok, true, r.output);
    assert.notEqual(r.sha, first);
    assert.equal(s.git("rev-list", "--count", "HEAD"), "2");
    assert.deepEqual(await commitMessage(s.ctx, s.project, wc, { amend: true }), { subject: "Second try", body: "body" });
    s.write("src/cart.ts", "more\n");
    await stage(s.ctx, s.project, wc, { all: true });
    r = await commit(s.ctx, s.project, wc, { amend: true });
    assert.equal(r.ok, true, r.output);
    assert.equal(s.git("log", "-1", "--format=%s"), "Second try");
    assert.equal(s.git("show", "--name-only", "--format=", "HEAD"), "src/app.ts\nsrc/cart.ts");

    // Pushed: amending rewrites what origin has.
    addOrigin(s, { upstream: true });
    const refused = await rejects(commit(s.ctx, s.project, wc, { message: "Rewrite", amend: true }), 409, "confirm_required");
    assert.equal(refused.message, "HEAD is already pushed: amending rewrites published history.");
    r = await commit(s.ctx, s.project, wc, { message: "Rewrite", amend: true, confirm: true });
    assert.equal(r.ok, true, r.output);
    // A new local commit on top is not pushed: amending it needs nothing.
    s.write("src/app.ts", "local\n");
    await stage(s.ctx, s.project, wc, { all: true });
    await commit(s.ctx, s.project, wc, { message: "Local" });
    assert.equal((await commit(s.ctx, s.project, wc, { message: "Local, amended", amend: true })).ok, true);
  } finally {
    s.cleanup();
  }
});

test("commit-message suggests from what is staged: screen titles, the repo's conventional style, files with their kind", async () => {
  const s = setup();
  try {
    const wc = await s.wc();
    assert.deepEqual(await commitMessage(s.ctx, s.project, wc), { subject: "", body: "" });
    for (const subject of ["feat: add cart", "fix(cart): rounding", "chore: bump deps"]) s.git("commit", "-q", "--allow-empty", "-m", subject);
    s.write("src/cart.ts", "cart 2\n");
    s.write("src/app.ts", "two\n");
    s.write("src/unstaged.ts", "u\n");
    await stage(s.ctx, s.project, wc, { paths: ["src/cart.ts", "src/app.ts"] });
    const suggested = await commitMessage(s.ctx, s.project, wc);
    assert.equal(suggested.subject, "fix: update Home, Cart and Checkout screens");
    assert.equal(suggested.body, "Screens: Home, Cart, Checkout\n\nM src/app.ts\nM src/cart.ts");
  } finally {
    s.cleanup();
  }
});

// ------------------------------------------------------------------ push

test("pull: fast-forwards from the upstream, refuses a diverged branch (a result, HEAD unmoved), and needs a branch with an upstream and no capture running", async () => {
  const s = setup();
  try {
    const wc = await s.wc();
    const bare = addOrigin(s);
    await rejects(pull(s.ctx, s.project, wc), 409, "no_upstream");
    s.git("branch", "-q", "--set-upstream-to=origin/main", "main");

    // Someone else pushed: main is behind origin/main by one, and pull fast-forwards to it (a local edit to another file stays).
    const elsewhere = join(dirname(bare), "elsewhere");
    gitIn(dirname(bare), "clone", "-q", bare, elsewhere);
    identity(elsewhere);
    writeFileSync(join(elsewhere, "README.md"), "# from elsewhere\n");
    gitIn(elsewhere, "commit", "-q", "-am", "remote one");
    gitIn(elsewhere, "push", "-q", "origin", "main");
    s.git("fetch", "-q", "origin");
    s.write("src/app.ts", "local edit\n");
    let r = await pull(s.ctx, s.project, wc);
    assert.equal(r.ok, true, r.output);
    assert.equal(s.git("rev-parse", "HEAD"), gitIn(bare, "rev-parse", "refs/heads/main"));
    assert.equal(s.read("README.md"), "# from elsewhere\n");
    assert.equal(s.read("src/app.ts"), "local edit\n");
    assert.deepEqual([r.status.ahead, r.status.behind], [0, 0]);

    // Diverged (a local commit and a remote one): git refuses to fast-forward, never merges or rebases.
    s.git("config", "pull.rebase", "true");
    gitIn(elsewhere, "commit", "-q", "--allow-empty", "-m", "remote two");
    gitIn(elsewhere, "push", "-q", "origin", "main");
    s.git("commit", "-q", "-am", "local only");
    const local = s.git("rev-parse", "HEAD");
    r = await pull(s.ctx, s.project, wc);
    assert.equal(r.ok, false);
    assert.match(r.output, /fast-forward|diverg/i);
    assert.equal(s.git("rev-parse", "HEAD"), local);

    s.busy.add(s.root);
    await rejects(pull(s.ctx, s.project, wc), 409, "checkout_busy");
    s.busy.delete(s.root);
    s.git("switch", "-q", "--detach");
    await rejects(pull(s.ctx, s.project, wc), 409, "detached");
  } finally {
    s.cleanup();
  }
});

test("push: off by default (403), ask needs confirm, then sets origin as upstream; never pushes with policy never; detached is refused", async () => {
  const s = setup();
  try {
    const wc = await s.wc();
    const bare = addOrigin(s);
    s.write("src/app.ts", "two\n");
    await stage(s.ctx, s.project, wc, { all: true });
    await commit(s.ctx, s.project, wc, { message: "To push" });
    await rejects(push(s.ctx, s.project, wc, {}), 403, "push_disabled");
    s.setSettings({ boardPush: true });
    await rejects(push(s.ctx, s.project, wc, {}), 400, "confirm_required");
    let r = await push(s.ctx, s.project, wc, { confirm: true });
    assert.equal(r.ok, true, r.output);
    assert.equal(gitIn(bare, "rev-parse", "refs/heads/main"), s.git("rev-parse", "HEAD"));
    assert.equal(s.git("rev-parse", "--abbrev-ref", "main@{u}"), "origin/main");
    assert.deepEqual([r.status.upstream, r.status.ahead, r.status.behind], ["origin/main", 0, 0]);

    s.setSettings({ pushPolicy: "always" });
    s.write("src/app.ts", "three\n");
    await stage(s.ctx, s.project, wc, { all: true });
    await commit(s.ctx, s.project, wc, { message: "Again" });
    r = await push(s.ctx, s.project, wc);
    assert.equal(r.ok, true, r.output);
    assert.equal(gitIn(bare, "rev-parse", "refs/heads/main"), s.git("rev-parse", "HEAD"));

    // Someone else pushed meanwhile: a non-fast-forward is git's refusal, a result, never a force push.
    const elsewhere = join(dirname(bare), "elsewhere");
    gitIn(dirname(bare), "clone", "-q", bare, elsewhere);
    gitIn(elsewhere, "commit", "-q", "--allow-empty", "-m", "remote only");
    gitIn(elsewhere, "push", "-q", "origin", "main");
    const remoteOnly = gitIn(bare, "rev-parse", "refs/heads/main");
    s.write("README.md", "# local\n");
    s.git("commit", "-q", "-am", "local only");
    r = await push(s.ctx, s.project, wc);
    assert.equal(r.ok, false);
    assert.match(r.output, /rejected|fetch first|non-fast-forward/);
    assert.equal(gitIn(bare, "rev-parse", "refs/heads/main"), remoteOnly);

    s.setSettings({ pushPolicy: "never" });
    await rejects(push(s.ctx, s.project, wc, { confirm: true }), 403, "push_disabled");
    s.setSettings({ pushPolicy: "always" });
    s.git("switch", "-q", "--detach");
    await rejects(push(s.ctx, s.project, wc), 409, "detached");
  } finally {
    s.cleanup();
  }
});

test("push without an origin remote: 409 no_remote", async () => {
  const s = setup();
  try {
    s.setSettings({ boardPush: true, pushPolicy: "always" });
    await rejects(push(s.ctx, s.project, await s.wc()), 409, "no_remote");
  } finally {
    s.cleanup();
  }
});

// ------------------------------------------------------------------ read-only checkouts

test("a live task's worktree is read: status and diffs work, every write is 409 read_only_checkout", async () => {
  const s = setup();
  try {
    const wt = addWorktree(s.repo.root, "vibeboard/home-12");
    s.cleanups.push(wt.cleanup);
    writeFileSync(join(wt.path, "src/app.ts"), "agent edit\n");
    s.tasks.set("tsk_1", { id: "tsk_1", number: 12, kind: "comment", mode: "worktree", worktreePath: wt.path, branch: "vibeboard/home-12", targetBranch: "main", state: "review", threadId: "thr_1", thread: null, iterations: [] } as unknown as Task);
    const page = { id: "pg_1", projectId: "prj_1", kind: "work", slug: "task-12", title: "Task 12", branch: null, base: false, basePageId: null, pr: null, issue: null, taskIds: ["tsk_1"], checkout: null } as unknown as Page;
    const wc = await s.wc(page);
    assert.equal(wc.kind, "task");
    const status = await workingStatus(s.ctx, s.project, wc);
    assert.deepEqual([status.checkout.writable, status.checkout.reason, file(status, "src/app.ts").unstaged], [false, wc.reason, "modified"]);
    assert.match((await workingDiff(s.ctx, s.project, wc, { path: "src/app.ts", side: "unstaged" })).diff, /^\+agent edit$/m);
    const hunk = (await workingDiff(s.ctx, s.project, wc, { path: "src/app.ts", side: "unstaged" })).hunks[0].id;
    s.setSettings({ boardPush: true, pushPolicy: "always" });
    for (const write of [
      () => stage(s.ctx, s.project, wc, { all: true }),
      () => unstage(s.ctx, s.project, wc, { all: true }),
      () => discard(s.ctx, s.project, wc, { paths: ["src/app.ts"], side: "unstaged", confirm: true }),
      () => undoDiscard(s.ctx, s.project, wc, { ref: "refs/vibeboard/discards/1", paths: ["src/app.ts"] }),
      () => applyHunk(s.ctx, s.project, wc, { path: "src/app.ts", side: "unstaged", hunk, action: "stage" }),
      () => ignore(s.ctx, s.project, wc, { path: "src/app.ts", pattern: "file" }),
      () => commit(s.ctx, s.project, wc, { message: "no" }),
      () => push(s.ctx, s.project, wc, {}),
    ]) {
      await rejects(write, 409, "read_only_checkout");
    }
    assert.equal(readFileSync(join(wt.path, "src/app.ts"), "utf8"), "agent edit\n");
    // vibeboard's own page worktree (kept on its branch tip) is read-only the same way.
    const pageWt = addWorktree(s.repo.root, null);
    s.cleanups.push(pageWt.cleanup);
    const pageWc = await s.wc({ ...basePage(), id: "pg_2", slug: "feature", base: false, checkout: pageWt.path } as Page);
    assert.equal(pageWc.kind, "page");
    assert.equal((await workingStatus(s.ctx, s.project, pageWc)).checkout.writable, false);
    await rejects(stage(s.ctx, s.project, pageWc, { all: true }), 409, "read_only_checkout");
    await rejects(discard(s.ctx, s.project, pageWc, { paths: ["src/app.ts"], side: "unstaged", confirm: true }), 409, "read_only_checkout");
    const none: WorkCheckout = { path: null, kind: "none", writable: false, reason: "This page has no checkout yet.", task: null, label: "no checkout" };
    await rejects(workingStatus(s.ctx, s.project, none), 409, "no_checkout");
  } finally {
    s.cleanup();
  }
});

// ------------------------------------------------------------------ routes

const ROUTES = [
  "GET /api/p/:project/pages/:page/git/status",
  "GET /api/p/:project/pages/:page/git/diff",
  "POST /api/p/:project/pages/:page/git/stage",
  "POST /api/p/:project/pages/:page/git/unstage",
  "POST /api/p/:project/pages/:page/git/discard",
  "POST /api/p/:project/pages/:page/git/undo-discard",
  "POST /api/p/:project/pages/:page/git/hunk",
  "POST /api/p/:project/pages/:page/git/ignore",
  "GET /api/p/:project/pages/:page/git/commit-message",
  "POST /api/p/:project/pages/:page/git/commit",
  "POST /api/p/:project/pages/:page/git/push",
  "POST /api/p/:project/pages/:page/git/pull",
];

function routeCtx(s: Setup, opts: { method: string; body?: unknown; query?: Record<string, string>; viewer?: RequestCtx["viewer"] }): RequestCtx {
  return {
    req: { headers: {}, method: opts.method } as unknown as RequestCtx["req"],
    res: {} as RequestCtx["res"],
    url: new URL("http://127.0.0.1/"),
    params: { project: "demo", page: "pg_base" },
    query: new URLSearchParams(opts.query ?? {}),
    viewer: opts.viewer ?? OWNER_VIEWER,
    body: async <T>() => opts.body as T,
    raw: async () => Buffer.alloc(0),
    project: () => s.project,
  };
}

test("the working-tree routes are all owner-only: the access table, and a guest refused by the real checkAccess", async () => {
  const s = setup();
  try {
    (s.ctx.services as { pages?: unknown }).pages = { get: () => basePage() };
    const router = new FakeRouter();
    registerGitWorkRoutes(s.ctx, router);
    assert.deepEqual(Object.fromEntries(router.routes.map((r) => [`${r.method} ${r.path}`, r.access])), Object.fromEntries(ROUTES.map((r) => [r, "owner"])));
    for (const route of router.routes) {
      const guest = routeCtx(s, { method: route.method, viewer: guestViewer("g1") });
      assert.throws(() => checkAccess(route.access, guest), (error: HttpError) => error.status === 403 && error.code === "owner_only", `${route.method} ${route.path}`);
      assert.doesNotThrow(() => checkAccess(route.access, routeCtx(s, { method: route.method })));
    }
  } finally {
    s.cleanup();
  }
});

test("in the real router the static paths win over the page git actions (POST …/git/:action), which keep working", () => {
  const ctx = createTestCtx();
  try {
    const router = new HttpRouter();
    registerPageGitRoutes(ctx, router);
    registerGitWorkRoutes(ctx, router);
    const found = (method: string, path: string) => {
      const m = router.match(method, `/api/p/demo/pages/explore%3Amain/git/${path}`);
      assert.equal(m.kind, "found", `${method} ${path}`);
      return m.kind === "found" ? m.route.path : "";
    };
    for (const action of ["stage", "unstage", "discard", "undo-discard", "hunk", "ignore", "commit", "push", "pull"]) assert.equal(found("POST", action), `/api/p/:project/pages/:page/git/${action}`);
    for (const action of ["fetch", "update", "stash", "unstash", "ff-base"]) assert.equal(found("POST", action), "/api/p/:project/pages/:page/git/:action");
    assert.equal(found("GET", "commit"), "/api/p/:project/pages/:page/git/commit");
    assert.equal(found("GET", "commit-message"), "/api/p/:project/pages/:page/git/commit-message");
    assert.equal(found("GET", "status"), "/api/p/:project/pages/:page/git/status");
  } finally {
    ctx.cleanup();
  }
});

test("settings: git.boardPush and git.recaptureOnSave are off by default and take booleans only", () => {
  assert.deepEqual([defaultSettings().git.boardPush, defaultSettings().git.recaptureOnSave], [false, false]);
  assert.doesNotThrow(() => validatePatch({ git: { boardPush: true, recaptureOnSave: true } }));
  assert.throws(() => validatePatch({ git: { boardPush: "yes" } }), (error: HttpError) => error.code === "bad_setting");
  assert.equal(mergeSettings(defaultSettings(), { git: { boardPush: true } }).git.boardPush, true);
});

test("the routes resolve the page's checkout and parse their bodies", async () => {
  const s = setup();
  try {
    (s.ctx.services as { pages?: unknown }).pages = { get: () => basePage() };
    const router = new FakeRouter();
    registerGitWorkRoutes(s.ctx, router);
    const call = (method: string, path: string, opts: { body?: unknown; query?: Record<string, string> } = {}) =>
      Promise.resolve().then(() => router.route(method, `/api/p/:project/pages/:page/git/${path}`).handler(routeCtx(s, { method, ...opts })));
    s.write("src/app.ts", "two\n");
    const status = (await call("GET", "status")) as WorkingStatus;
    assert.equal(file(status, "src/app.ts").unstaged, "modified");
    const diff = (await call("GET", "diff", { query: { path: "src/app.ts", side: "unstaged" } })) as WorkingDiff;
    const staged = (await call("POST", "hunk", { body: { path: "src/app.ts", side: "unstaged", hunk: diff.hunks[0].id, action: "stage" } })) as GitActionResult;
    assert.equal(file(staged.status, "src/app.ts").staged, "modified");
    assert.equal(((await call("POST", "unstage", { body: { all: true } })) as GitActionResult).ok, true);
    assert.equal(((await call("POST", "stage", { body: { paths: ["src/app.ts"] } })) as GitActionResult).ok, true);
    assert.equal(((await call("GET", "commit-message")) as { subject: string }).subject, "Update Home screen");
    const done = (await call("POST", "commit", { body: { message: "Via the route" } })) as GitActionResult;
    assert.equal(done.ok, true, done.output);
    assert.equal(((await call("GET", "commit-message", { query: { amend: "1" } })) as { subject: string }).subject, "Via the route");
    await rejects(call("POST", "stage", { body: { paths: "src/app.ts" } }), 400, "invalid_body");
    await rejects(call("POST", "stage", { body: [] }), 400, "invalid_body");
    await rejects(call("POST", "discard", { body: { paths: ["src/app.ts"], side: "unstaged", confirm: "yes" } }), 400, "invalid_body");
    await rejects(call("POST", "discard", { body: { paths: ["src/app.ts"], side: "unstaged" } }), 400, "confirm_required");
    await rejects(call("POST", "push", {}), 403, "push_disabled");
  } finally {
    s.cleanup();
  }
});
