// workTree (the checkout a page's Git panel and code editor act on), requireWritable, inCheckout and callerCheckout
// (src/pages/checkout.ts): the base page and a root-mode task are the main checkout, a worktree page the owner's
// worktree (both writable); a live task's worktree and a page worktree are read-only with the reason.
import assert from "node:assert/strict";
import { mkdirSync, mkdtempSync, realpathSync, rmSync, symlinkSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { test } from "node:test";
import { GitServiceImpl } from "../../../src/board/git.ts";
import { callerCheckout, inCheckout, isWorktreePage, requireWritable, workTree } from "../../../src/pages/checkout.ts";
import { pageCheckoutPath } from "../../../src/runner/pagecheckout.ts";
import type { Page, Project, Task } from "../../../src/shared/types.ts";
import { createTempRepo, createTestCtx } from "../../helpers/ctx.ts";
import { addWorktree, isolateGit, rejects } from "../../helpers/git.ts";

isolateGit();

function setup() {
  const repo = createTempRepo({ "README.md": "# demo\n", "src/app.ts": "one\n" });
  const project = { id: "prj_1", slug: "demo", name: "Demo", root: repo.root, baseBranch: "main", t3ProjectId: null } as Project;
  const git = new GitServiceImpl({ project: () => project, apps: () => null, affectedScreens: () => [] });
  const tasks = new Map<string, Task>();
  const ctx = createTestCtx({
    projects: { get: () => project },
    git,
    tasks: {
      get: (id: string) => {
        const task = tasks.get(id);
        if (!task) throw new Error(`unknown task ${id}`);
        return task;
      },
    },
  } as never);
  const cleanups: (() => void)[] = [];
  return { repo, project, ctx, tasks, cleanups, main: realpathSync(repo.root), cleanup: () => (cleanups.reverse().forEach((c) => c()), ctx.cleanup(), repo.cleanup()) };
}

function task(patch: Partial<Task>): Task {
  return { id: "tsk_1", number: 12, kind: "comment", mode: "worktree", worktreePath: null, branch: "vibeboard/home-12", targetBranch: "main", state: "review", threadId: "thr_1", thread: null, iterations: [], ...patch } as Task;
}

function page(patch: Partial<Page> & { worktree?: boolean }): Page {
  return { id: "pg_1", projectId: "prj_1", kind: "work", slug: "task-12", title: "Task 12", branch: null, base: false, basePageId: null, pr: null, issue: null, taskIds: [], checkout: null, ...patch } as Page;
}

test("the base page is the main checkout, writable", async () => {
  const s = setup();
  try {
    const wc = await workTree(s.ctx, s.project, page({ kind: "explore", slug: "main", base: true, branch: "main" }));
    assert.deepEqual(wc, { path: s.main, kind: "main", writable: true, reason: null, task: null, label: "main checkout" });
    assert.equal(requireWritable(wc), s.main);
  } finally {
    s.cleanup();
  }
});

test("a live task's worktree is read-only with the reason; once the task is over the page has no checkout", async () => {
  const s = setup();
  try {
    const wt = addWorktree(s.repo.root, "vibeboard/home-12");
    s.cleanups.push(wt.cleanup);
    s.tasks.set("tsk_1", task({ worktreePath: wt.path }));
    const work = page({ taskIds: ["tsk_1"] });
    const wc = await workTree(s.ctx, s.project, work);
    assert.deepEqual({ ...wc, task: wc.task?.id }, {
      path: wt.path,
      kind: "task",
      writable: false,
      reason: "Thread #12 works in this worktree: reply on the thread, or apply its try.",
      task: "tsk_1",
      label: "Thread #12's worktree",
    });
    const refused = await rejects(() => requireWritable(wc), 409, "read_only_checkout");
    assert.equal(refused.message, wc.reason);

    s.tasks.set("tsk_1", task({ worktreePath: wt.path, state: "applied" }));
    const none = await workTree(s.ctx, s.project, work);
    assert.deepEqual(none, { path: null, kind: "none", writable: false, reason: "This page has no checkout yet.", task: null, label: "no checkout" });
    await rejects(() => requireWritable(none), 409, "no_checkout");
  } finally {
    s.cleanup();
  }
});

test("a root-mode task works in the main checkout: kind main, writable, with its task", async () => {
  const s = setup();
  try {
    s.tasks.set("tsk_1", task({ mode: "root", worktreePath: s.repo.root, branch: null }));
    const wc = await workTree(s.ctx, s.project, page({ taskIds: ["tsk_1"] }));
    assert.deepEqual({ ...wc, task: wc.task?.id }, { path: s.main, kind: "main", writable: true, reason: null, task: "tsk_1", label: "main checkout" });
  } finally {
    s.cleanup();
  }
});

test("a vibeboard page worktree (under the pages dir) is read-only: vibeboard keeps it on the branch tip", async () => {
  const s = setup();
  try {
    const path = pageCheckoutPath(s.ctx.home, s.project.id, "pg_2");
    mkdirSync(join(path, ".."), { recursive: true });
    const wt = addWorktree(s.repo.root, null, { path });
    s.cleanups.push(wt.cleanup);
    const wc = await workTree(s.ctx, s.project, page({ id: "pg_2", kind: "explore", slug: "staging", branch: "main", checkout: path }));
    assert.deepEqual(wc, {
      path: realpathSync(path),
      kind: "page",
      writable: false,
      reason: "vibeboard keeps this page's worktree on its branch tip: open your own worktree's board to change code.",
      task: null,
      label: "page worktree",
    });
    await rejects(() => requireWritable(wc), 409, "read_only_checkout");
  } finally {
    s.cleanup();
  }
});

test("a worktree page is the owner's own worktree, writable; a removed one has no checkout", async () => {
  const s = setup();
  try {
    const wt = addWorktree(s.repo.root, "fix/mine");
    s.cleanups.push(wt.cleanup);
    const mine = page({ id: "pg_3", kind: "explore", slug: "fix-mine", branch: "fix/mine", checkout: wt.path, worktree: true });
    assert.equal(isWorktreePage(mine), true);
    assert.equal(isWorktreePage(page({ kind: "explore", checkout: wt.path })), false);
    const wc = await workTree(s.ctx, s.project, mine);
    assert.deepEqual(wc, { path: wt.path, kind: "worktree", writable: true, reason: null, task: null, label: "your worktree wt" });
    assert.equal(requireWritable(wc), wt.path);

    rmSync(wt.path, { recursive: true, force: true });
    const gone = await workTree(s.ctx, s.project, mine);
    assert.equal(gone.kind, "none");
    assert.equal(gone.reason, `Your worktree ${wt.path} is gone: open the board of a worktree that exists.`);
    await rejects(() => requireWritable(gone), 409, "no_checkout");
  } finally {
    s.cleanup();
  }
});

test("inCheckout runs one action at a time per checkout, whatever the path's spelling; other checkouts and failures do not block", async () => {
  const dir = realpathSync(mkdtempSync(join(tmpdir(), "vibeboard-queue-")));
  try {
    const checkout = join(dir, "repo");
    mkdirSync(checkout);
    const link = join(dir, "link");
    symlinkSync(checkout, link);
    const order: string[] = [];
    let release!: () => void;
    const gate = new Promise<void>((resolve) => (release = resolve));
    const first = inCheckout(checkout, async () => {
      order.push("first started");
      await gate;
      order.push("first done");
      return 1;
    });
    const second = inCheckout(link, async () => {
      order.push("second");
      return 2;
    });
    await inCheckout(join(dir, "elsewhere"), async () => void order.push("elsewhere"));
    assert.ok(order.includes("elsewhere"));
    assert.ok(!order.includes("second"), order.join(", "));
    release();
    assert.deepEqual(await Promise.all([first, second]), [1, 2]);
    assert.deepEqual(order.filter((o) => o !== "elsewhere"), ["first started", "first done", "second"]);

    await assert.rejects(
      inCheckout(link, async () => {
        throw new Error("git refused");
      }),
      /git refused/,
    );
    assert.equal(await inCheckout(checkout, async () => "next"), "next");
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
});

test("callerCheckout: the task's worktree, else the checkout around the cwd in this project, else the main checkout", async () => {
  const s = setup();
  const elsewhere = createTempRepo();
  try {
    const wt = addWorktree(s.repo.root, "vibeboard/home-12");
    s.cleanups.push(wt.cleanup);
    const own = task({ worktreePath: wt.path });
    assert.equal(await callerCheckout(s.ctx, s.project, own, null), wt.path);
    mkdirSync(join(wt.path, "src", "deep"), { recursive: true });
    assert.equal(await callerCheckout(s.ctx, s.project, null, join(wt.path, "src", "deep")), wt.path);
    assert.equal(await callerCheckout(s.ctx, s.project, task({ worktreePath: join(wt.path, "gone") }), join(wt.path, "src")), wt.path);
    assert.equal(await callerCheckout(s.ctx, s.project, null, elsewhere.root), s.project.root);
    assert.equal(await callerCheckout(s.ctx, s.project, null, null), s.project.root);
  } finally {
    elsewhere.cleanup();
    s.cleanup();
  }
});
