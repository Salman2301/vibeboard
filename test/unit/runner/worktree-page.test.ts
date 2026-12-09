// Worktree pages in the runner and the board (docs/plans/git-and-code.md, decision 7): preparePage hands back the
// owner's worktree untouched (a dirty file and its branch survive, nothing is fetched or recorded) and refuses one that
// is gone or no longer the project's (worktree_gone); ensurePageWorktree refuses any path outside the pages dir; the
// page's board tips at the worktree's HEAD, its shots are page shots on its branch, and it is stale as the working
// lens is: its inputs moved (uncommitted edits too), not merely because the edits were committed. Guests' reads reuse
// the worktree's state for a few seconds (they never force a git status each).
import assert from "node:assert/strict";
import { existsSync, mkdirSync, mkdtempSync, readFileSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { dirname, join } from "node:path";
import { test } from "node:test";
import { ensurePageWorktree, pageCheckoutPath, pageWorktreesDir } from "../../../src/runner/pagecheckout.ts";
import { RunnerServiceImpl } from "../../../src/runner/service.ts";
import type { Page, Viewer } from "../../../src/shared/types.ts";
import { createBoardFixture, type BoardFixture } from "../../helpers/board.ts";
import { createTempRepo, solidPng } from "../../helpers/ctx.ts";
import { addWorktree, gitIn, isolateGit, rejects } from "../../helpers/git.ts";

isolateGit();

const RED: [number, number, number, number] = [220, 30, 30, 255];
const BLUE: [number, number, number, number] = [30, 30, 220, 255];
const FLOW = { path: "e2e/orders.spec.ts", app: "web", name: "Orders", watch: [], roles: [], screens: [{ name: "orders", screenId: "orders", via: null }] };

function pngFile(rgba: [number, number, number, number]): string {
  const path = join(mkdtempSync(join(tmpdir(), "vibeboard-png-")), "shot.png");
  writeFileSync(path, solidPng(8, 8, rgba));
  return path;
}

/** A board over a temp repo with a worktree of it on branch `mine` and its worktree page. */
async function setup() {
  const fx = await createBoardFixture();
  const wt = addWorktree(fx.project.root, "mine");
  const page = fx.addPage({ kind: "explore", slug: "wt", title: "wt (worktree)", branch: "mine", worktree: true, checkout: wt.path });
  return { fx, wt: wt.path, page, cleanup: () => (wt.cleanup(), fx.cleanup()) };
}

async function pageShot(fx: BoardFixture, page: Page, rgba: [number, number, number, number]) {
  return fx.board.ingest({ projectId: fx.project.id, runId: "run_1", app: "web", flowId: FLOW.path, git: await fx.git.state(fx.project.id, page.checkout as string), trigger: "page", taskId: null, pageId: page.id, tainted: false, files: [{ name: "orders", path: pngFile(rgba) }] });
}

async function orders(fx: BoardFixture, page: Page) {
  const board = await fx.board.board(fx.project.id, { pageId: page.id });
  return { board, screen: board.screens.find((s) => s.id === "orders") };
}

test("preparePage hands back a worktree page's checkout untouched: dirty files, its branch, no fetch, nothing recorded", async () => {
  const { fx, wt, page, cleanup } = await setup();
  const runner = new RunnerServiceImpl(fx.ctx);
  try {
    writeFileSync(join(wt, "src/app.ts"), "export const v = 'mine, unsaved';\n");
    writeFileSync(join(wt, "scratch.txt"), "untracked\n");
    const head = gitIn(wt, "rev-parse", "HEAD");
    assert.equal(await runner.pageCheckout(fx.project.id, page.id), wt);
    // fetch: the repo has no origin, so a fetch would fail; a worktree page never fetches.
    assert.equal(await runner.pageCheckout(fx.project.id, page.id, { fetch: true }), wt);
    assert.equal(readFileSync(join(wt, "src/app.ts"), "utf8"), "export const v = 'mine, unsaved';\n");
    assert.equal(readFileSync(join(wt, "scratch.txt"), "utf8"), "untracked\n");
    assert.equal(gitIn(wt, "rev-parse", "HEAD"), head);
    assert.equal(gitIn(wt, "symbolic-ref", "--short", "HEAD"), "mine", "still on its branch, not detached");
    assert.equal(page.checkout, wt, "nothing recorded on the page");
    assert.ok(!existsSync(pageCheckoutPath(fx.ctx.home, fx.project.id, page.id)), "no vibeboard worktree made for it");
  } finally {
    cleanup();
  }
});

test("preparePage refuses a worktree page whose worktree is gone, is the main checkout, or belongs to another repo (worktree_gone)", async () => {
  const { fx, page, cleanup } = await setup();
  const runner = new RunnerServiceImpl(fx.ctx);
  const other = createTempRepo();
  try {
    const at = (checkout: string | null) => Object.assign(page, { checkout });
    at(join(tmpdir(), "vibeboard-no-such-worktree"));
    await rejects(runner.pageCheckout(fx.project.id, page.id), 409, "worktree_gone");
    at(fx.project.root);
    await rejects(runner.pageCheckout(fx.project.id, page.id), 409, "worktree_gone");
    at(other.root);
    await rejects(runner.pageCheckout(fx.project.id, page.id), 409, "worktree_gone");
    at(null);
    await rejects(runner.pageCheckout(fx.project.id, page.id), 409, "worktree_gone");
    // vibeboard's own warm checkout is a worktree of the project, but never the owner's.
    const warm = join(fx.ctx.home, "projects", fx.project.id, "warm", "0");
    mkdirSync(dirname(warm), { recursive: true });
    const slot = addWorktree(fx.project.root, null, { path: warm });
    try {
      at(slot.path);
      await rejects(runner.pageCheckout(fx.project.id, page.id), 409, "worktree_gone");
    } finally {
      slot.cleanup();
    }
  } finally {
    other.cleanup();
    cleanup();
  }
});

test("ensurePageWorktree refuses any path outside the pages dir (it resets and deletes); inside it works", async () => {
  const { fx, wt, cleanup } = await setup();
  try {
    writeFileSync(join(wt, "src/app.ts"), "unsaved\n");
    const pagesDir = pageWorktreesDir(fx.ctx.home, fx.project.id);
    const sha = fx.repo.git("rev-parse", "HEAD");
    await assert.rejects(ensurePageWorktree({ git: fx.git, root: fx.project.root, pagesDir, path: wt, sha, stopDevServers: async () => {} }), /refusing to reset/);
    await assert.rejects(ensurePageWorktree({ git: fx.git, root: fx.project.root, pagesDir, path: join(pagesDir, "..", "elsewhere"), sha, stopDevServers: async () => {} }), /refusing to reset/);
    assert.equal(readFileSync(join(wt, "src/app.ts"), "utf8"), "unsaved\n");
    const own = pageCheckoutPath(fx.ctx.home, fx.project.id, "pg_env");
    assert.deepEqual(await ensurePageWorktree({ git: fx.git, root: fx.project.root, pagesDir, path: own, sha, stopDevServers: async () => {} }), { changed: true });
  } finally {
    cleanup();
  }
});

test("a worktree page's board: tip at its HEAD, page shots on its branch, stale when its inputs move, not when the same edits are committed", async () => {
  const { fx, wt, page, cleanup } = await setup();
  try {
    await fx.board.syncFlows(fx.project.id, [FLOW]);
    const first = await pageShot(fx, page, RED);
    assert.equal(first.newVersions, 0, "page shots are never versions");
    assert.deepEqual([first.shots[0].pageId, first.shots[0].version, first.shots[0].git.branch, first.shots[0].git.checkout], [page.id, null, "mine", wt]);
    let { board, screen } = await orders(fx, page);
    assert.equal(board.lens.kind === "page" && board.lens.sha, gitIn(wt, "rev-parse", "HEAD"));
    assert.equal(screen?.current?.id, first.shots[0].id);
    assert.ok(!screen?.badges.includes("stale"));

    writeFileSync(join(wt, "src/app.ts"), "export const v = 2;\n");
    ({ screen } = await orders(fx, page));
    assert.ok(screen?.badges.includes("stale"), "an uncommitted edit in the worktree");
    assert.deepEqual(screen?.staleBecause, ["src/app.ts"]);

    // Captured with the edit, then the same edit committed: nothing the screen depends on changed.
    const dirtyShot = await pageShot(fx, page, BLUE);
    assert.equal(dirtyShot.shots[0].git.dirty, true);
    ({ screen } = await orders(fx, page));
    assert.ok(!screen?.badges.includes("stale"));
    assert.ok(screen?.badges.includes("uncommitted"));
    gitIn(wt, "commit", "-q", "-am", "v2");
    ({ board, screen } = await orders(fx, page));
    assert.equal(board.lens.kind === "page" && board.lens.sha, gitIn(wt, "rev-parse", "HEAD"), "the tip follows the worktree's commits");
    assert.ok(!screen?.badges.includes("stale"), JSON.stringify(screen?.badges));

    // An edit outside the app's inputs does not make it stale either.
    writeFileSync(join(wt, "README.md"), "# changed\n");
    ({ screen } = await orders(fx, page));
    assert.ok(!screen?.badges.includes("stale"));
    // The main board never shows the worktree page's shots.
    const main = (await fx.board.board(fx.project.id)).screens.find((s) => s.id === "orders");
    assert.equal(main?.current, null);
  } finally {
    cleanup();
  }
});

test("guests' reads of a worktree page's board reuse its git state for a few seconds; the owner's always read it fresh", async () => {
  const { fx, wt, page, cleanup } = await setup();
  try {
    await fx.board.syncFlows(fx.project.id, [FLOW]);
    await pageShot(fx, page, RED);
    const reads: string[] = [];
    const state = fx.git.state.bind(fx.git);
    fx.git.state = ((projectId: string, checkout?: string) => {
      if (checkout === wt) reads.push(checkout);
      return state(projectId, checkout);
    }) as typeof fx.git.state;
    const guest: Viewer = { role: "guest", name: "Ana", guestId: "gst_1", projectIds: "all", canComment: false };
    await fx.board.boardFor(fx.project.id, { pageId: page.id }, null);
    assert.equal(reads.length, 1);
    for (let i = 0; i < 3; i++) await fx.board.boardFor(fx.project.id, { pageId: page.id }, guest);
    await fx.board.board(fx.project.id, { pageId: page.id, guest: true });
    assert.equal(reads.length, 1, "guests reuse the owner's fresh state");
    writeFileSync(join(wt, "src/app.ts"), "export const v = 3;\n");
    const fresh = (await fx.board.boardFor(fx.project.id, { pageId: page.id }, null)).screens.find((s) => s.id === "orders");
    assert.equal(reads.length, 2);
    assert.ok(fresh?.badges.includes("stale"), "the owner sees the edit at once");
  } finally {
    cleanup();
  }
});
