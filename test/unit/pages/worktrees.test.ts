// The project's worktrees (src/pages/worktrees.ts) and worktree pages (pages service, checkout.ts) on temp repos: the
// labelled list (main checkout, vibeboard page, task, T3-bound task, T3 thread, yours with and without a board, locked,
// prunable; dirty and ahead / behind), add (default path beside the repo, an existing branch, a new one from a ref,
// the path refusals, openBoard), remove (every refusal, confirm, a dirty worktree needs force, dev servers stopped,
// its board archived, queued behind the worktree's own actions, a worktree with a checked-out submodule needs force),
// vibeboard's own checkouts (warm, verify) and T3's (under ~/.t3/worktrees) never the owner's, and worktree pages: one
// per path, owner only, checked like workTree (a T3 thread's read-only), guests stripped and never writing.
import assert from "node:assert/strict";
import { existsSync, mkdirSync, mkdtempSync, readFileSync, realpathSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { basename, dirname, join } from "node:path";
import { test } from "node:test";
import { GitServiceImpl } from "../../../src/board/git.ts";
import { inCheckout, workTree } from "../../../src/pages/checkout.ts";
import { guestPage, PagesServiceImpl } from "../../../src/pages/service.ts";
import { addWorktree, defaultWorktreePath, listWorktrees, removeWorktree, worktreeBoard } from "../../../src/pages/worktrees.ts";
import { pageCheckoutPath } from "../../../src/runner/pagecheckout.ts";
import type { Author, Page, Project, Task, WorktreeEntry } from "../../../src/shared/types.ts";
import { createTempRepo, createTestCtx } from "../../helpers/ctx.ts";
import { addSubmodule, addWorktree as worktreeOf, gitIn, identity, isolateGit, rejects } from "../../helpers/git.ts";

isolateGit();

const OWNER: Author = { kind: "owner", name: "Alex" };
const AGENT: Author = { kind: "agent", name: "Claude" };

function setup() {
  const repo = createTempRepo({ "README.md": "# demo\n", "src/app.ts": "one\n" });
  identity(repo.root);
  const root = realpathSync(repo.root);
  const project = { id: "prj_1", slug: "demo", name: "Demo", root, baseBranch: "main", t3ProjectId: null, icon: null, color: "#000", configError: null, createdAt: "now", updatedAt: "now", archivedAt: null } as Project;
  const git = new GitServiceImpl({ project: () => project, apps: () => null, affectedScreens: () => [] });
  const tasks: Task[] = [];
  const threads: { worktreePath: string | null }[] = [];
  const stopped: string[] = [];
  const busy = new Set<string>();
  const ctx = createTestCtx({
    projects: { get: () => project, config: () => ({ apps: {} }) },
    git,
    tasks: {
      list: () => tasks,
      get: (id: string) => {
        const task = tasks.find((t) => t.id === id);
        if (!task) throw new Error(`unknown task ${id}`);
        return task;
      },
      byCheckout: (path: string) => tasks.find((t) => t.worktreePath && realpathSync(t.worktreePath) === realpathSync(path) && !["applied", "discarded", "failed"].includes(t.state)) ?? null,
    },
    t3: { status: () => ({ connected: true }), threads: () => threads },
    runner: {
      runs: () => [],
      stopDevServers: async (path: string) => void stopped.push(path),
      busyCheckout: (_projectId: string, path: string) => busy.has(realpathSync(path)),
    },
  } as never);
  ctx.db.prepare("INSERT INTO projects (id, slug, name, root, color, base_branch, created_at, updated_at) VALUES ('prj_1', 'demo', 'Demo', ?, '#000', 'main', 'now', 'now')").run(root);
  const pages = new PagesServiceImpl(ctx);
  ctx.services.pages = pages;
  const cleanups: (() => void)[] = [];
  return {
    repo,
    root,
    project,
    ctx,
    pages,
    tasks,
    threads,
    stopped,
    busy,
    cleanups,
    git: (...args: string[]) => gitIn(root, ...args),
    /** A worktree of the repo on a new branch (null: detached) in a temp dir, removed after the test. */
    worktree: (branch: string | null, opts: Parameters<typeof worktreeOf>[2] = {}) => {
      const wt = worktreeOf(root, branch, opts);
      cleanups.push(wt.cleanup);
      return wt.path;
    },
    cleanup: () => {
      cleanups.reverse().forEach((c) => c());
      ctx.cleanup();
      repo.cleanup();
    },
  };
}
type Setup = ReturnType<typeof setup>;

function task(s: Setup, patch: Partial<Task>): Task {
  const t = { id: `tsk_${s.tasks.length + 1}`, projectId: "prj_1", number: 12, kind: "comment", mode: "worktree", worktreePath: null, branch: "vibeboard/home-12", targetBranch: "main", state: "working", threadId: "thr_1", thread: null, iterations: [], createdAt: "2026-10-01", ...patch } as Task;
  s.tasks.push(t);
  return t;
}

const byPath = (list: WorktreeEntry[], path: string): WorktreeEntry => {
  const found = list.find((w) => w.path === path);
  assert.ok(found, `${path} is not listed: ${list.map((w) => w.path).join(", ")}`);
  return found;
};

// ------------------------------------------------------------------ list

test("the worktree list labels each one: main checkout, vibeboard page, task, T3-bound task, T3 thread, yours (with its board), locked, prunable", async () => {
  const s = setup();
  try {
    s.git("branch", "staging");
    const env = await s.pages.create(s.project.id, { kind: "explore", branch: "staging" }, OWNER);
    const pagePath = pageCheckoutPath(s.ctx.home, s.project.id, env.id);
    mkdirSync(dirname(pagePath), { recursive: true });
    s.worktree(null, { path: pagePath });
    const taskPath = s.worktree("vibeboard/home-12");
    task(s, { worktreePath: taskPath });
    const boundPath = s.worktree("feature/bound");
    task(s, { number: 13, branch: "feature/bound", worktreePath: boundPath, state: "review" });
    const threadPath = s.worktree("t3/thread");
    s.threads.push({ worktreePath: threadPath });
    const minePath = s.worktree("mine");
    s.git("branch", "-q", "--set-upstream-to=main", "mine");
    writeFileSync(join(minePath, "src/app.ts"), "ahead\n");
    gitIn(minePath, "commit", "-q", "-am", "ahead of main");
    writeFileSync(join(minePath, "dirty.txt"), "x\n");
    const boardPage = await s.pages.create(s.project.id, { kind: "explore", worktree: minePath }, OWNER);
    const lockedPath = s.worktree("locked", { lock: "on a usb disk" });
    const gonePath = s.worktree("gone");
    rmSync(gonePath, { recursive: true, force: true });

    const list = await listWorktrees(s.ctx, s.project);
    const main = byPath(list, s.root);
    assert.deepEqual({ kind: main.kind, label: main.label, branch: main.branch, dirty: main.dirty, pageSlug: main.pageSlug }, { kind: "main", label: "main checkout", branch: "main", dirty: false, pageSlug: "main" });
    assert.match(main.removeRefusal ?? "", /main checkout/);
    const page = byPath(list, realpathSync(pagePath));
    assert.deepEqual({ kind: page.kind, label: page.label, pageId: page.pageId, detached: page.detached }, { kind: "page", label: `vibeboard page ${env.slug}`, pageId: env.id, detached: true });
    assert.match(page.removeRefusal ?? "", /archive the page/);
    const t = byPath(list, taskPath);
    assert.deepEqual({ kind: t.kind, label: t.label, taskNumber: t.taskNumber }, { kind: "task", label: "Task #12", taskNumber: 12 });
    assert.match(t.removeRefusal ?? "", /apply or discard Task #12/);
    const bound = byPath(list, boundPath);
    assert.deepEqual({ kind: bound.kind, label: bound.label }, { kind: "t3-bound", label: "Task #13 (T3 thread)" });
    const thread = byPath(list, threadPath);
    assert.deepEqual({ kind: thread.kind, label: thread.label }, { kind: "t3", label: "T3 thread" });
    assert.match(thread.removeRefusal ?? "", /remove it in T3/);
    const mine = byPath(list, minePath);
    assert.deepEqual(
      { kind: mine.kind, label: mine.label, branch: mine.branch, dirty: mine.dirty, ahead: mine.ahead, behind: mine.behind, pageId: mine.pageId, removeRefusal: mine.removeRefusal },
      { kind: "user", label: "your worktree", branch: "mine", dirty: true, ahead: 1, behind: 0, pageId: boardPage.id, removeRefusal: null },
    );
    const locked = byPath(list, lockedPath);
    assert.deepEqual({ kind: locked.kind, locked: locked.locked }, { kind: "user", locked: "on a usb disk" });
    assert.match(locked.removeRefusal ?? "", /locked \(on a usb disk\): unlock it first/);
    const gone = list.find((w) => basename(w.path) === basename(gonePath) && w.prunable);
    assert.ok(gone, "the prunable one is listed");
    assert.deepEqual([gone.dirty, gone.ahead], [null, null]);

    // The task is over: its leftover worktree may go.
    s.tasks[0].state = "applied";
    const ended = byPath(await listWorktrees(s.ctx, s.project), taskPath);
    assert.deepEqual([ended.label, ended.removeRefusal], ["Task #12 (applied)", null]);
  } finally {
    s.cleanup();
  }
});

// ------------------------------------------------------------------ add

test("add: a new branch at the default path beside the repo, an existing branch, openBoard; the path and branch refusals", async () => {
  const s = setup();
  try {
    assert.equal(defaultWorktreePath(s.root, "Feature/New Thing_2"), join(dirname(s.root), `${basename(s.root)}-feature-new-thing-2`));
    const where = defaultWorktreePath(s.root, "Feature/New-UI");
    s.cleanups.push(() => rmSync(where, { recursive: true, force: true }));
    const added = await addWorktree(s.ctx, s.project, { branch: "Feature/New-UI", create: true, openBoard: true }, OWNER);
    assert.equal(added.result.ok, true, added.result.output);
    assert.equal(added.result.status.checkout.kind, "main", "the main checkout's fresh status");
    assert.equal(added.worktree?.path, realpathSync(where));
    assert.equal(basename(where), `${basename(s.root)}-feature-new-ui`);
    assert.equal(added.worktree?.branch, "Feature/New-UI");
    assert.equal(added.page?.worktree, true);
    assert.equal(added.page?.checkout, realpathSync(where));
    assert.equal(added.worktree?.kind, "user");

    s.git("branch", "existing");
    const dir = mkdtempSync(join(tmpdir(), "vibeboard-wt-"));
    s.cleanups.push(() => rmSync(dir, { recursive: true, force: true }));
    const into = join(dir, "existing");
    const existing = await addWorktree(s.ctx, s.project, { branch: "existing", path: into }, OWNER);
    assert.equal(existing.result.ok, true, existing.result.output);
    assert.equal(existing.page, null);
    assert.equal(gitIn(into, "symbolic-ref", "--short", "HEAD"), "existing");

    const empty = join(dir, "empty");
    mkdirSync(empty);
    const from = await addWorktree(s.ctx, s.project, { branch: "from-ref", create: true, from: "HEAD", path: empty }, OWNER);
    assert.equal(from.result.ok, true, "an empty folder is fine");

    const full = join(dir, "full");
    mkdirSync(full);
    writeFileSync(join(full, "x"), "x");
    await rejects(addWorktree(s.ctx, s.project, { branch: "a", create: true, path: full }, OWNER), 400, "bad_path");
    await rejects(addWorktree(s.ctx, s.project, { branch: "a", create: true, path: join(s.root, "nested") }, OWNER), 400, "bad_path");
    await rejects(addWorktree(s.ctx, s.project, { branch: "a", create: true, path: join(into, "inside") }, OWNER), 400, "bad_path");
    await rejects(addWorktree(s.ctx, s.project, { branch: "a", create: true, path: join(s.ctx.home, "wt") }, OWNER), 400, "bad_path");
    await rejects(addWorktree(s.ctx, s.project, { branch: "a", create: true, path: "relative/path" }, OWNER), 400, "bad_path");
    await rejects(addWorktree(s.ctx, s.project, { branch: "a", create: true, path: join(dir, "nul\0name") }, OWNER), 400, "bad_path");
    await rejects(addWorktree(s.ctx, s.project, { branch: "a", create: true, path: join(dir, "new\nline") }, OWNER), 400, "bad_path");
    await rejects(removeWorktree(s.ctx, s.project, { path: join(dir, "nul\0name"), confirm: true }), 400, "bad_path");
    await rejects(worktreeBoard(s.ctx, s.project, join(dir, "nul\0name"), OWNER), 400, "bad_path");
    await rejects(addWorktree(s.ctx, s.project, { branch: "existing", path: join(dir, "again") }, OWNER), 409, "branch_in_worktree");
    await rejects(addWorktree(s.ctx, s.project, { branch: "existing", create: true, path: join(dir, "again") }, OWNER), 409, "branch_exists");
    await rejects(addWorktree(s.ctx, s.project, { branch: "nope", path: join(dir, "again") }, OWNER), 404, "unknown_branch");
    await rejects(addWorktree(s.ctx, s.project, { branch: "bad..name", create: true, path: join(dir, "again") }, OWNER), 400, "bad_branch");
    await rejects(addWorktree(s.ctx, s.project, { branch: "b", create: true, from: "no-such-ref", path: join(dir, "again") }, OWNER), 400, "bad_ref");
    assert.ok(!existsSync(join(dir, "again")));
  } finally {
    s.cleanup();
  }
});

// ------------------------------------------------------------------ remove

test("remove: every refusal with its code, confirm first, a dirty worktree needs force, dev servers stopped, its board archived", async () => {
  const s = setup();
  try {
    const env = await s.pages.create(s.project.id, { kind: "explore", branch: "staging" }, OWNER);
    const pagePath = pageCheckoutPath(s.ctx.home, s.project.id, env.id);
    mkdirSync(dirname(pagePath), { recursive: true });
    s.worktree(null, { path: pagePath });
    const taskPath = s.worktree("vibeboard/home-12");
    task(s, { worktreePath: taskPath });
    const threadPath = s.worktree("t3/thread");
    s.threads.push({ worktreePath: threadPath });
    const lockedPath = s.worktree("locked", { lock: true });
    const minePath = s.worktree("mine");
    const board = await worktreeBoard(s.ctx, s.project, minePath, OWNER);

    await rejects(removeWorktree(s.ctx, s.project, { path: minePath }), 400, "confirm_required");
    await rejects(removeWorktree(s.ctx, s.project, { path: s.root, confirm: true }), 409, "main_checkout");
    await rejects(removeWorktree(s.ctx, s.project, { path: pagePath, confirm: true }), 409, "page_worktree");
    await rejects(removeWorktree(s.ctx, s.project, { path: taskPath, confirm: true, force: true }), 409, "task_worktree");
    await rejects(removeWorktree(s.ctx, s.project, { path: threadPath, confirm: true }), 409, "t3_worktree");
    await rejects(removeWorktree(s.ctx, s.project, { path: lockedPath, confirm: true, force: true }), 409, "locked");
    await rejects(removeWorktree(s.ctx, s.project, { path: join(tmpdir(), "not-a-worktree"), confirm: true }), 404, "not_found");
    s.busy.add(minePath);
    await rejects(removeWorktree(s.ctx, s.project, { path: minePath, confirm: true }), 409, "checkout_busy");
    s.busy.clear();

    writeFileSync(join(minePath, "src/app.ts"), "unsaved work\n");
    const refused = await removeWorktree(s.ctx, s.project, { path: minePath, confirm: true });
    assert.equal(refused.ok, false);
    assert.equal(refused.needsForce, true);
    assert.match(refused.output, /modified or untracked files/);
    assert.equal(readFileSync(join(minePath, "src/app.ts"), "utf8"), "unsaved work\n", "nothing removed");
    assert.equal(s.pages.get(s.project.id, board.id).archivedAt, null);

    const forced = await removeWorktree(s.ctx, s.project, { path: minePath, confirm: true, force: true });
    assert.equal(forced.ok, true, forced.output);
    assert.equal(forced.needsForce, undefined);
    assert.ok(!existsSync(minePath));
    assert.ok(s.stopped.includes(minePath), "its dev servers were stopped first");
    const archived = s.pages.get(s.project.id, board.id);
    assert.ok(archived.archivedAt, "its board is archived");
    assert.equal(archived.checkout, minePath, "and keeps its binding");
    assert.ok(!(await listWorktrees(s.ctx, s.project)).some((w) => w.path === minePath));

    // A clean one goes without force; an ended task's leftover too.
    const clean = s.worktree("clean");
    assert.equal((await removeWorktree(s.ctx, s.project, { path: clean, confirm: true })).ok, true);
    s.tasks[0].state = "discarded";
    assert.equal((await removeWorktree(s.ctx, s.project, { path: taskPath, confirm: true })).ok, true);
  } finally {
    s.cleanup();
  }
});

// ------------------------------------------------------------------ worktree pages

test("a worktree page: one per path (found again, back from the archive), on the worktree's branch, owner only, writable in workTree", async () => {
  const s = setup();
  try {
    const path = s.worktree("fix/mine");
    const page = await s.pages.create(s.project.id, { kind: "explore", worktree: path }, OWNER);
    assert.deepEqual(
      { kind: page.kind, worktree: page.worktree, checkout: page.checkout, branch: page.branch, slug: page.slug, title: page.title, base: page.base },
      { kind: "explore", worktree: true, checkout: path, branch: "fix/mine", slug: "wt", title: "wt (worktree)", base: false },
    );
    assert.equal((await s.pages.create(s.project.id, { kind: "explore", worktree: path }, OWNER)).id, page.id, "found, not made again");
    s.pages.update(s.project.id, page.id, { archivedAt: new Date().toISOString() });
    assert.equal(s.pages.get(s.project.id, page.id).checkout, path, "archiving keeps the binding");
    const back = await worktreeBoard(s.ctx, s.project, path, OWNER);
    assert.deepEqual([back.id, back.archivedAt], [page.id, null]);

    const wc = await workTree(s.ctx, s.project, back);
    assert.deepEqual([wc.kind, wc.writable, wc.path], ["worktree", true, path]);
    // Its branch follows the worktree's when its board is read; the branch is not the owner's to patch here.
    gitIn(path, "switch", "-q", "-c", "fix/other");
    await s.pages.board(s.project.id, page.id).catch(() => null);
    assert.equal(s.pages.get(s.project.id, page.id).branch, "fix/other");
    assert.throws(() => s.pages.update(s.project.id, page.id, { branch: "main" }), (e: { code?: string }) => e.code === "worktree_page");
    // A tag of the branch's name: still the branch's name (symbolic-ref --short would say heads/fix/tagged).
    gitIn(path, "switch", "-q", "-c", "fix/tagged");
    gitIn(path, "tag", "fix/tagged");
    await s.pages.board(s.project.id, page.id).catch(() => null);
    assert.equal(s.pages.get(s.project.id, page.id).branch, "fix/tagged");
    // A guest's read never writes: the branch follows on the owner's next read.
    gitIn(path, "switch", "-q", "-c", "fix/later");
    await s.pages.board(s.project.id, page.id, { viewer: { role: "guest", name: "g", guestId: "g1", projectIds: "all", canComment: false } }).catch(() => null);
    assert.equal(s.pages.get(s.project.id, page.id).branch, "fix/tagged");
    await s.pages.board(s.project.id, page.id).catch(() => null);
    assert.equal(s.pages.get(s.project.id, page.id).branch, "fix/later");
    // A detached worktree has no branch: fine for a worktree page.
    const detached = await s.pages.create(s.project.id, { kind: "explore", worktree: s.worktree(null) }, OWNER);
    assert.deepEqual([detached.branch, detached.worktree], [null, true]);
    assert.notEqual(detached.slug, page.slug);

    await rejects(s.pages.create(s.project.id, { kind: "explore", worktree: path }, AGENT), 403, "owner_only");
    await rejects(s.pages.create(s.project.id, { kind: "explore", worktree: "relative" }, OWNER), 400, "invalid_body");
  } finally {
    s.cleanup();
  }
});

test("only the owner's own worktrees get a board: not the main checkout, a page worktree, a live task's, another repo's, a subfolder", async () => {
  const s = setup();
  const other = createTempRepo();
  try {
    await rejects(worktreeBoard(s.ctx, s.project, s.root, OWNER), 400, "not_worktree");
    const pagePath = pageCheckoutPath(s.ctx.home, s.project.id, "pg_env");
    mkdirSync(dirname(pagePath), { recursive: true });
    s.worktree(null, { path: pagePath });
    await rejects(worktreeBoard(s.ctx, s.project, pagePath, OWNER), 400, "not_worktree");
    const taskPath = s.worktree("vibeboard/home-12");
    task(s, { worktreePath: taskPath });
    const refused = await rejects(worktreeBoard(s.ctx, s.project, taskPath, OWNER), 400, "not_worktree");
    assert.match(refused.message, /Thread #12 works in/);
    await rejects(worktreeBoard(s.ctx, s.project, other.root, OWNER), 400, "not_worktree");
    const mine = s.worktree("mine");
    mkdirSync(join(mine, "src", "deep"), { recursive: true });
    await rejects(worktreeBoard(s.ctx, s.project, join(mine, "src"), OWNER), 400, "not_worktree");
    await rejects(worktreeBoard(s.ctx, s.project, join(tmpdir(), "no-such-folder"), OWNER), 400, "not_worktree");
    await rejects(worktreeBoard(s.ctx, s.project, "relative", OWNER), 400, "bad_path");

    // A page whose checkout stopped being the owner's worktree is no checkout in workTree.
    const page = await worktreeBoard(s.ctx, s.project, mine, OWNER);
    task(s, { number: 14, worktreePath: mine, branch: "mine" });
    const wc = await workTree(s.ctx, s.project, page);
    assert.equal(wc.kind, "none");
    assert.match(wc.reason ?? "", /Thread #14 works in/);
    assert.equal((await workTree(s.ctx, s.project, { ...page, checkout: s.root })).kind, "none", "never the main checkout through a worktree page");
    assert.equal((await workTree(s.ctx, s.project, { ...page, checkout: other.root })).kind, "none");
  } finally {
    other.cleanup();
    s.cleanup();
  }
});

test("vibeboard's own checkouts (a warm checkout, a verify worktree) are vibeboard's: never removed from here, never the owner's board", async () => {
  const s = setup();
  try {
    const warmPath = join(s.ctx.home, "projects", s.project.id, "warm", "0");
    mkdirSync(dirname(warmPath), { recursive: true });
    s.worktree(null, { path: warmPath });
    const verifyPath = realpathSync(mkdtempSync(join(tmpdir(), "vibeboard-verify-")));
    s.worktree(null, { path: verifyPath });
    const list = await listWorktrees(s.ctx, s.project);
    const warm = byPath(list, realpathSync(warmPath));
    assert.deepEqual({ kind: warm.kind, label: warm.label, pageId: warm.pageId }, { kind: "vibeboard", label: "vibeboard warm checkout", pageId: null });
    assert.match(warm.removeRefusal ?? "", /vibeboard keeps this checkout/);
    const verify = byPath(list, verifyPath);
    assert.deepEqual([verify.kind, verify.label], ["vibeboard", "vibeboard verify worktree"]);

    await rejects(removeWorktree(s.ctx, s.project, { path: warmPath, confirm: true, force: true }), 409, "vibeboard_worktree");
    await rejects(removeWorktree(s.ctx, s.project, { path: verifyPath, confirm: true }), 409, "vibeboard_worktree");
    assert.ok(existsSync(warmPath) && existsSync(verifyPath));
    assert.deepEqual(s.stopped, [], "no dev servers stopped");
    await rejects(worktreeBoard(s.ctx, s.project, warmPath, OWNER), 400, "not_worktree");
    await rejects(worktreeBoard(s.ctx, s.project, verifyPath, OWNER), 400, "not_worktree");
    // A worktree page bound to one anyway has no checkout.
    const page = await worktreeBoard(s.ctx, s.project, s.worktree("mine"), OWNER);
    assert.equal((await workTree(s.ctx, s.project, { ...page, checkout: realpathSync(warmPath) })).kind, "none");
  } finally {
    s.cleanup();
  }
});

test("T3's worktrees: any folder under ~/.t3/worktrees is T3's even while T3 does not list its thread; a T3 thread's board is read-only", async () => {
  const s = setup();
  const home = process.env.HOME;
  const fakeHome = realpathSync(mkdtempSync(join(tmpdir(), "vibeboard-home-")));
  process.env.HOME = fakeHome;
  try {
    const orphan = join(fakeHome, ".t3", "worktrees", "demo", "t3-1");
    mkdirSync(dirname(orphan), { recursive: true });
    s.worktree("t3/orphan", { path: orphan });
    const listed = byPath(await listWorktrees(s.ctx, s.project), orphan);
    assert.deepEqual([listed.kind, listed.label], ["t3", "T3 thread"], "T3 is connected and does not know it");
    await rejects(removeWorktree(s.ctx, s.project, { path: orphan, confirm: true }), 409, "t3_worktree");

    const known = s.worktree("t3/known");
    s.threads.push({ worktreePath: known });
    for (const path of [orphan, known]) {
      const wc = await workTree(s.ctx, s.project, await worktreeBoard(s.ctx, s.project, path, OWNER));
      assert.deepEqual([wc.kind, wc.writable, wc.path], ["worktree", false, path]);
      assert.match(wc.reason ?? "", /A T3 thread works in this worktree/);
    }
  } finally {
    process.env.HOME = home;
    s.cleanup();
    rmSync(fakeHome, { recursive: true, force: true });
  }
});

test("remove: a worktree with a checked-out submodule needs force (git refuses it), and waits for an action running in that worktree", async () => {
  const s = setup();
  try {
    const { cleanup } = addSubmodule(s.root, "libs/ui");
    s.cleanups.push(cleanup);
    const path = s.worktree("with-sub");
    gitIn(path, "-c", "protocol.file.allow=always", "submodule", "update", "-q", "--init");
    const refused = await removeWorktree(s.ctx, s.project, { path, confirm: true });
    assert.deepEqual([refused.ok, refused.needsForce], [false, true], refused.output);
    assert.ok(existsSync(join(path, "libs/ui/lib.txt")));

    // A long action queued on the worktree itself (a commit's hooks…) ends before the folder goes.
    let release: () => void = () => {};
    const held = inCheckout(path, () => new Promise<void>((resolve) => (release = resolve)));
    let removed = false;
    const removing = removeWorktree(s.ctx, s.project, { path, confirm: true, force: true }).then((r) => ((removed = true), r));
    await new Promise((resolve) => setTimeout(resolve, 300));
    assert.equal(removed, false, "queued behind the worktree's action");
    assert.ok(existsSync(path));
    release();
    await held;
    const forced = await removing;
    assert.equal(forced.ok, true, forced.output);
    assert.ok(!existsSync(path));
  } finally {
    s.cleanup();
  }
});

test("guests get a worktree page without its checkout, branch or worktree flag (field by field)", async () => {
  const s = setup();
  try {
    const page = await s.pages.create(s.project.id, { kind: "explore", worktree: s.worktree("mine") }, OWNER);
    const guest = guestPage(page);
    assert.deepEqual([guest.checkout, guest.branch, guest.worktree, guest.taskIds], [null, null, false, []]);
    assert.deepEqual(Object.keys(guest).sort(), Object.keys(page).sort(), "every field listed");
    const listed = s.pages.list(s.project.id, { role: "guest", name: "g", guestId: "g1", projectIds: "all", canComment: true });
    const seen = listed.find((p) => p.id === page.id);
    assert.ok(seen);
    assert.deepEqual([seen.checkout, seen.worktree], [null, false]);
    const extra = { ...page, secret: "x" } as Page & { secret: string };
    assert.equal("secret" in guestPage(extra), false, "an allow-list: unknown fields stay out");
  } finally {
    s.cleanup();
  }
});

test("a worktree page migrates in: v7 adds pages.worktree with 0 for existing pages", async () => {
  const { DatabaseSync } = await import("node:sqlite");
  const { applySchema, SCHEMA_VERSION } = await import("../../../src/core/db.ts");
  const dir = mkdtempSync(join(tmpdir(), "vibeboard-db-"));
  try {
    const db = new DatabaseSync(join(dir, "v.db"));
    db.exec(`CREATE TABLE meta (key TEXT PRIMARY KEY, value TEXT NOT NULL);
      INSERT INTO meta (key, value) VALUES ('schema_version', '6');
      CREATE TABLE pages (id TEXT PRIMARY KEY, project_id TEXT NOT NULL, kind TEXT NOT NULL, slug TEXT NOT NULL, title TEXT NOT NULL, branch TEXT, base INTEGER NOT NULL DEFAULT 0,
        production INTEGER NOT NULL DEFAULT 0, url TEXT, budget INTEGER NOT NULL DEFAULT 20, base_page_id TEXT, issue TEXT, pr TEXT, task_ids TEXT NOT NULL DEFAULT '[]',
        scope TEXT NOT NULL DEFAULT '{}', hidden_apps TEXT NOT NULL DEFAULT '[]', checkout TEXT, ord INTEGER NOT NULL DEFAULT 0, created_at TEXT NOT NULL, updated_at TEXT NOT NULL,
        archived_at TEXT, settled_at TEXT, UNIQUE (project_id, kind, slug));
      INSERT INTO pages (id, project_id, kind, slug, title, created_at, updated_at) VALUES ('pg_old', 'prj_1', 'explore', 'staging', 'Staging', 'now', 'now');`);
    assert.ok(SCHEMA_VERSION >= 7);
    applySchema(db);
    assert.deepEqual({ ...(db.prepare("SELECT worktree FROM pages WHERE id = 'pg_old'").get() as object) }, { worktree: 0 });
    db.close();
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
});

test("worktreePageFor: a capture from the owner's own worktree (a T3 thread's branch) finds or makes its page; none for the main checkout or a task's", async () => {
  const s = setup();
  try {
    const mine = s.worktree("feat/upload-log");
    const page = await s.pages.worktreePageFor(s.project.id, mine);
    assert.ok(page, "a page for the owner's worktree");
    assert.equal(page.worktree, true);
    assert.equal(page.branch, "feat/upload-log");
    assert.equal((await s.pages.worktreePageFor(s.project.id, mine))?.id, page.id, "found again, not made twice");
    assert.equal(await s.pages.worktreePageFor(s.project.id, s.root), null, "the main checkout is the base page");
    const taskPath = s.worktree("vibeboard/home-12");
    task(s, { worktreePath: taskPath });
    assert.equal(await s.pages.worktreePageFor(s.project.id, taskPath), null, "a task captures on its own work page");
  } finally {
    s.cleanup();
  }
});
