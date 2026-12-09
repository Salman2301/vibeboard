import assert from "node:assert/strict";
import { execFileSync } from "node:child_process";
import { mkdtempSync, realpathSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { test } from "node:test";
import type { DiscoveredFlow } from "../../../src/core/context.ts";
import { parseFlowFile, rolesInFlow } from "../../../src/runner/discovery.ts";
import { budgetUsedKey, recordBudgetUse } from "../../../src/runner/mcp.ts";
import { pageCheckoutPath, runFlowsRoot, setRunFlowsFrom } from "../../../src/runner/pagecheckout.ts";
import { RunnerServiceImpl } from "../../../src/runner/service.ts";
import { EMPTY_PROGRESS, insertRun } from "../../../src/runner/store.ts";
import type { AppConfig } from "../../../src/shared/config.ts";
import type { Run, Task } from "../../../src/shared/types.ts";
import { BOARD_CONFIG, createBoardFixture, type BoardFixture } from "../../helpers/board.ts";
import { solidPng } from "../../helpers/ctx.ts";

const web = BOARD_CONFIG.apps.web as AppConfig;

test("a flow's roles: the <ROLE>_EMAIL / <ROLE>_PASSWORD it reads, as role ids in order of use", () => {
  assert.deepEqual(rolesInFlow("await page.fill('#e', process.env.ADMIN_EMAIL!);\nawait page.fill('#p', process.env.ADMIN_PASSWORD!);\n// GYM_OWNER_EMAIL later"), ["admin", "gym-owner"]);
  assert.deepEqual(rolesInFlow("- inputText: ${MEMBER_PASSWORD}\n- runFlow: { file: login.yaml, env: { EMAIL: ${COACH_EMAIL} } }"), ["member", "coach"]);
  assert.deepEqual(rolesInFlow("const adminEmail = 'x'; EMAIL_FROM; ADMIN_EMAIL_DOMAIN"), []);
  // P12: git's identity variables are no sign-in roles.
  assert.deepEqual(rolesInFlow("env: { GIT_AUTHOR_EMAIL: 'a@x', GIT_COMMITTER_EMAIL: 'a@x' }, MEMBER_EMAIL"), ["member"]);
  const flow = parseFlowFile({ root: "/repo", appId: "web", app: web, config: BOARD_CONFIG, repoRelPath: "e2e/admin.spec.ts", text: "test('a', async () => { process.env.ADMIN_EMAIL; });" });
  assert.deepEqual(flow.roles, ["admin"]);
});

test("discovered roles are kept on the lanes", async () => {
  const fx = await createBoardFixture();
  try {
    const flow: DiscoveredFlow = { path: "e2e/a.spec.ts", app: "web", name: "A", watch: [], roles: ["admin"], screens: [{ name: "a", screenId: "a", via: null }] };
    assert.deepEqual((await fx.board.syncFlows(fx.project.id, [flow]))[0].roles, ["admin"]);
    assert.deepEqual((await fx.board.syncFlows(fx.project.id, [{ ...flow, roles: [] }]))[0].roles, []);
  } finally {
    fx.cleanup();
  }
});

function queuedRun(fx: BoardFixture, checkout: string, pageId: string | null): Run {
  const run: Run = {
    id: `run_${Math.random().toString(36).slice(2)}`,
    projectId: fx.project.id,
    app: "web",
    platform: "web",
    priority: "manual",
    flowIds: ["e2e/a.spec.ts"],
    tableId: null,
    checkout,
    git: null,
    treeAfter: null,
    tainted: false,
    trigger: "page",
    taskId: null,
    pageId,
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

test("page worktrees: detached on the branch tip, moved when it moves, never under a run; the base page is the main checkout", async () => {
  const fx = await createBoardFixture();
  const runner = new RunnerServiceImpl(fx.ctx);
  try {
    const base = fx.addPage({ kind: "explore", slug: "main", branch: "main", base: true });
    assert.equal(await runner.pageCheckout(fx.project.id, base.id), fx.project.root);

    fx.repo.git("branch", "staging");
    const page = fx.addPage({ kind: "explore", slug: "staging", branch: "staging" });
    const wt = await runner.pageCheckout(fx.project.id, page.id);
    assert.equal(wt, realpathSync(pageCheckoutPath(fx.ctx.home, fx.project.id, page.id)));
    assert.equal(fx.repo.git("-C", wt, "rev-parse", "HEAD"), fx.repo.git("rev-parse", "staging"));
    assert.throws(() => fx.repo.git("-C", wt, "symbolic-ref", "-q", "HEAD"), "detached: no branch is checked out there");
    assert.equal(page.checkout, wt, "recorded on the page");

    writeFileSync(join(wt, "src/app.ts"), "export const v = 2;\n");
    fx.repo.git("-C", wt, "commit", "-qam", "staging change");
    const tip = fx.repo.git("-C", wt, "rev-parse", "HEAD");
    fx.repo.git("update-ref", "refs/heads/staging", tip);
    fx.repo.git("-C", wt, "checkout", "-q", "--detach", "HEAD~1");
    assert.equal(await runner.pageCheckout(fx.project.id, page.id), wt);
    assert.equal(fx.repo.git("-C", wt, "rev-parse", "HEAD"), tip);

    queuedRun(fx, wt, page.id);
    await assert.rejects(runner.pageCheckout(fx.project.id, page.id), (err: { status?: number; code?: string }) => err.status === 409 && err.code === "page_busy");

    const unknown = fx.addPage({ kind: "explore", slug: "qa", branch: "qa" });
    await assert.rejects(runner.pageCheckout(fx.project.id, unknown.id), (err: { code?: string }) => err.code === "unknown_branch");
    const bad = fx.addPage({ kind: "explore", slug: "bad", branch: "--upload-pack=x" });
    await assert.rejects(runner.pageCheckout(fx.project.id, bad.id), (err: { code?: string }) => err.code === "bad_branch");
  } finally {
    fx.cleanup();
  }
});

test("fetching: a remote-only branch into its remote-tracking ref, a PR head into vibeboard's ref; no local branch is made", async () => {
  const fx = await createBoardFixture();
  const remote = mkdtempSync(join(tmpdir(), "vibeboard-remote-"));
  const runner = new RunnerServiceImpl(fx.ctx);
  try {
    execFileSync("git", ["init", "-q", "--bare", remote]);
    fx.repo.git("remote", "add", "origin", remote);
    fx.repo.git("push", "-q", "origin", "main:production");
    fx.repo.git("update-ref", "-d", "refs/remotes/origin/production");
    fx.repo.git("push", "-q", "origin", "main:refs/pull/7/head");
    const sha = fx.repo.git("rev-parse", "main");

    const production = fx.addPage({ kind: "explore", slug: "production", branch: "production", production: true });
    await assert.rejects(runner.pageCheckout(fx.project.id, production.id), (err: { code?: string }) => err.code === "unknown_branch");
    const wt = await runner.pageCheckout(fx.project.id, production.id, { fetch: true });
    assert.equal(fx.repo.git("rev-parse", "refs/remotes/origin/production"), sha);
    assert.equal(fx.repo.git("-C", wt, "rev-parse", "HEAD"), sha);
    assert.throws(() => fx.repo.git("rev-parse", "--verify", "-q", "refs/heads/production"));

    const pr = fx.addPage({ kind: "work", slug: "pr-7", branch: "feature", pr: { number: 7, url: "https://example.com/pr/7", state: "open", checks: null } });
    const prWt = await runner.pageCheckout(fx.project.id, pr.id);
    assert.equal(fx.repo.git("rev-parse", "refs/vibeboard/pr/7"), sha);
    assert.equal(fx.repo.git("-C", prWt, "rev-parse", "HEAD"), sha);
  } finally {
    fx.cleanup();
    rmSync(remote, { recursive: true, force: true });
  }
});

test("a page run reads the base flows from the main checkout unless it asked for its own", async () => {
  const fx = await createBoardFixture();
  try {
    const page = queuedRun(fx, "/wt/page", "pg_1");
    assert.equal(runFlowsRoot(fx.ctx.db, page, fx.project.root), fx.project.root);
    setRunFlowsFrom(fx.ctx.db, page.id, "checkout");
    assert.equal(runFlowsRoot(fx.ctx.db, page, fx.project.root), "/wt/page");
    const task = queuedRun(fx, "/wt/task", null);
    assert.equal(runFlowsRoot(fx.ctx.db, task, fx.project.root), "/wt/task");
  } finally {
    fx.cleanup();
  }
});

test("an explore task's budget counts the screens of its proposed lanes that had no version at launch", async () => {
  const fx = await createBoardFixture();
  try {
    const known: DiscoveredFlow = { path: "e2e/home.spec.ts", app: "web", name: "Home", watch: [], roles: [], screens: [{ name: "home", screenId: "home", via: null }] };
    await fx.board.syncFlows(fx.project.id, [known]);
    const png = join(mkdtempSync(join(tmpdir(), "vibeboard-png-")), "home.png");
    writeFileSync(png, solidPng(4, 4, [10, 10, 10, 255]));
    await fx.board.ingest({ projectId: fx.project.id, runId: "run_1", app: "web", flowId: known.path, git: await fx.git.state(fx.project.id), trigger: "manual", taskId: null, tainted: false, files: [{ name: "home", path: png }] });

    const task = { id: "tsk_1", projectId: fx.project.id, kind: "explore", budget: 1, budgetUsed: 0, pageId: null, createdAt: new Date(Date.now() + 1000).toISOString() } as Task;
    const proposed: DiscoveredFlow = { path: "e2e/admin.spec.ts", app: "web", name: "Admin", watch: [], roles: ["admin"], screens: ["home", "admin-users", "admin-billing"].map((id) => ({ name: id, screenId: id, via: null })) };
    await fx.board.syncFlows(fx.project.id, [known, proposed]);
    fx.board.setProposed(fx.project.id, [proposed.path], task.id);

    assert.deepEqual(recordBudgetUse(fx.ctx, task), { used: 2, budget: 1 });
    const row = fx.ctx.db.prepare("SELECT value FROM kv WHERE key = ?").get(budgetUsedKey(task.id)) as { value: string };
    assert.equal(JSON.parse(row.value), 2);
    assert.equal(recordBudgetUse(fx.ctx, { ...task, kind: "ask" }), null);
    assert.equal(recordBudgetUse(fx.ctx, { ...task, budget: null }), null);
    // Counted like the tasks module counts it when it noted the known screens at launch.
    fx.ctx.db.prepare("INSERT INTO kv (key, value, updated_at) VALUES (?, ?, ?)").run(`explore-known:${task.id}`, JSON.stringify(["home", "admin-users"]), new Date().toISOString());
    assert.deepEqual(recordBudgetUse(fx.ctx, task), { used: 1, budget: 1 });
  } finally {
    fx.cleanup();
  }
});
