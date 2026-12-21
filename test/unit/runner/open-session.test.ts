// An open session through the runner service, with a fake Playwright: it leases a table, holds it while
// the screen is open (interactive), and releases it on Done testing or idle; nothing reaches the board.
import assert from "node:assert/strict";
import { existsSync, realpathSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { test } from "node:test";
import type { PagesService, SettingsService, TasksService } from "../../../src/core/context.ts";
import { defaultSettings } from "../../../src/platform/settings.ts";
import { READY_STEP } from "../../../src/runner/open.ts";
import { pageCheckoutPath, runFlowsFrom } from "../../../src/runner/pagecheckout.ts";
import { realProcesses, type ExecResult, type ProcessAdapter } from "../../../src/runner/procs.ts";
import { RunnerServiceImpl } from "../../../src/runner/service.ts";
import { leases } from "../../../src/runner/store.ts";
import type { Run, Task } from "../../../src/shared/types.ts";
import { createBoardFixture, type BoardFixture } from "../../helpers/board.ts";
import { onAbort } from "../../helpers/abort.ts";

const SPEC = `import { test } from "@playwright/test";
import { shot } from "./vibeboard";
test("checkout", async ({ page }, testInfo) => {
  await page.goto("/cart");
  await shot(page, testInfo, "cart");
  await page.getByText("Checkout").click();
  await shot(page, testInfo, "checkout");
});
`;

interface FakePlaywright {
  calls: { args: string[]; env: Record<string, string | undefined> }[];
  /** Write ready as the shot runtime does (false: a helper without the runtime hook). */
  reachesScreen: boolean;
}

/** `playwright test` that "holds" like the runtime: ready, then wait for stop (or a kill); git and the rest run for real. */
function fakePlaywright(fake: FakePlaywright): ProcessAdapter {
  return {
    ...realProcesses,
    async exec(file, args, opts = {}) {
      if (!/playwright|npx/.test(file) || !args.includes("test")) return realProcesses.exec(file, args, opts);
      const env = opts.env ?? {};
      fake.calls.push({ args, env });
      const result = (code: number | null): ExecResult => ({ code, signal: code === null ? "SIGTERM" : null, stdout: "", stderr: "", timedOut: false, error: null });
      if (!fake.reachesScreen) {
        // The spec passes without ever stopping (its shot() never calls the runtime).
        const spec = args.find((a) => a.endsWith("checkout\\.spec\\.ts$"))?.replace(/\\/g, "").replace(/\$$/, "");
        const report = { suites: [{ file: spec, specs: [{ title: "checkout", tests: [{ status: "expected", results: [{ status: "passed", attachments: [] }] }] }] }] };
        writeFileSync(env.PLAYWRIGHT_JSON_OUTPUT_NAME as string, JSON.stringify(report));
        return result(0);
      }
      const dir = env.VIBEBOARD_OPEN_DIR as string;
      writeFileSync(join(dir, "ready"), new Date().toISOString());
      return new Promise((resolve) => {
        const timer = setInterval(() => {
          if (existsSync(join(dir, "stop"))) finish(1);
        }, 20);
        const finish = (code: number | null) => {
          clearInterval(timer);
          resolve(result(code));
        };
        onAbort(opts.signal, () => finish(null));
      });
    },
  };
}

async function setup(idleMinutes = 30, reachesScreen = true): Promise<{ fx: BoardFixture; runner: RunnerServiceImpl; fake: FakePlaywright }> {
  const fx = await createBoardFixture({ "e2e/checkout.spec.ts": SPEC });
  const settings = { ...defaultSettings(), open: { idleMinutes } };
  fx.ctx.services.settings = { get: () => settings, update: () => settings } as SettingsService;
  const fake: FakePlaywright = { calls: [], reachesScreen };
  const runner = new RunnerServiceImpl(fx.ctx, { procs: fakePlaywright(fake) });
  fx.ctx.services.runner = runner;
  await runner.refreshFlows(fx.project.id);
  return { fx, runner, fake };
}

async function until(runner: RunnerServiceImpl, runId: string, check: (run: Run) => boolean, what: string): Promise<Run> {
  const end = Date.now() + 15_000;
  for (;;) {
    const run = runner.run(runId);
    if (check(run)) return run;
    if (Date.now() > end) throw new Error(`timed out waiting for ${what} (status ${run.status}, step ${run.progress.step}, error ${run.error})`);
    await new Promise((r) => setTimeout(r, 20));
  }
}

/** The ended run is emitted a moment before the service frees its table. */
async function released(fx: BoardFixture): Promise<void> {
  const end = Date.now() + 5000;
  while (leases(fx.ctx.db).length) {
    if (Date.now() > end) throw new Error("the table was not released");
    await new Promise((r) => setTimeout(r, 20));
  }
}

const OWNER = { kind: "owner" as const, name: "Owner" };

test("an open session holds its table while the screen is open and releases it on Done testing", async () => {
  const { fx, runner, fake } = await setup();
  try {
    const opened = await runner.openScreen(fx.project.id, "checkout", {}, OWNER);
    assert.equal(opened.trigger, "open");
    assert.equal(opened.priority, "manual");
    assert.equal(opened.interactive, false);
    assert.deepEqual(opened.flowIds, ["e2e/checkout.spec.ts"]);

    const held = await until(runner, opened.id, (r) => r.interactive, "the screen to be ready");
    assert.equal(held.status, "running");
    assert.equal(held.progress.step, READY_STEP);
    const lease = leases(fx.ctx.db).find((l) => l.holder.runId === opened.id);
    assert.ok(lease, "the table is leased while the owner tests");
    assert.match(lease.holder.label, /\(open\)$/);

    const call = fake.calls[0];
    assert.equal(call.env.VIBEBOARD_OPEN_AT, "checkout", "the screenshot name, before screens.map");
    assert.equal(call.env.VIBEBOARD_OPEN_DIR, runner.runDir(held));
    assert.ok(call.args.some((a) => a.endsWith("vibeboard.playwright.config.mjs")));
    assert.equal(call.args.filter((a) => a.includes("checkout")).length, 1, "only that spec");

    // Still held a while later: the run's own end does not come by itself.
    await new Promise((r) => setTimeout(r, 300));
    assert.equal(runner.run(opened.id).status, "running");

    runner.done(opened.id);
    const ended = await runner.wait(opened.id);
    assert.equal(ended.status, "passed");
    assert.equal(ended.interactive, false);
    assert.equal(ended.progress.step, "ended: done testing");
    await released(fx);
    assert.deepEqual(ended.shotIds, []);
    assert.deepEqual(fx.board.shots(fx.project.id, { runId: opened.id }), [], "nothing reaches the board");
    assert.equal(existsSync(join(runner.runDir(ended), "flows.json")), false, "no flow health is recorded");
    assert.equal(fx.board.flows(fx.project.id)[0].health.lastRunId ?? null, null);
    assert.deepEqual(runner.runs(fx.project.id, { active: true }), [], "never queued again");
    assert.throws(() => runner.done("run_missing"), /not found/i);
  } finally {
    await runner.stop();
    fx.cleanup();
  }
});

test("opening the same screen again while it opens or is open returns that session, not a second queued run", async () => {
  const { fx, runner } = await setup();
  try {
    const first = await runner.openScreen(fx.project.id, "checkout", {}, OWNER);
    const again = await runner.openScreen(fx.project.id, "checkout", {}, OWNER);
    assert.equal(again.id, first.id);
    await until(runner, first.id, (r) => r.interactive, "the screen to be ready");
    assert.equal((await runner.openScreen(fx.project.id, "checkout", {}, OWNER)).id, first.id);
    assert.equal(runner.runs(fx.project.id, { active: true }).length, 1);
    runner.done(first.id);
    await runner.wait(first.id);
  } finally {
    await runner.stop();
    fx.cleanup();
  }
});

test("a held session nobody uses ends after the idle limit", async () => {
  const { fx, runner } = await setup(0.004);
  try {
    const opened = await runner.openScreen(fx.project.id, "checkout", {}, OWNER);
    const ended = await runner.wait(opened.id);
    assert.equal(ended.status, "passed");
    assert.match(ended.progress.step ?? "", /^ended: idle/);
    await released(fx);
  } finally {
    await runner.stop();
    fx.cleanup();
  }
});

test("a helper without the runtime hook runs to its end: the run says to update it", async () => {
  const { fx, runner } = await setup(30, false);
  try {
    const opened = await runner.openScreen(fx.project.id, "checkout", {}, OWNER);
    const ended = await runner.wait(opened.id);
    assert.equal(ended.status, "failed");
    assert.match(ended.error ?? "", /ran to its end without stopping at/);
    await released(fx);
    // Done on a finished session changes nothing; other runs are not open sessions.
    assert.equal(runner.done(opened.id).status, "failed");
  } finally {
    await runner.stop();
    fx.cleanup();
  }
});

test("opening asks for a flow that reaches the screen", async () => {
  const { fx, runner } = await setup();
  try {
    await assert.rejects(runner.openScreen(fx.project.id, "checkout", { flowId: "e2e/nope.spec.ts" }, OWNER), (err: { code?: string }) => err.code === "unknown_flow");
    await assert.rejects(runner.openScreen(fx.project.id, "nowhere", {}, OWNER), (err: { status?: number }) => err.status === 404);
  } finally {
    await runner.stop();
    fx.cleanup();
  }
});

test("the checkout follows the card: base page, environment worktree (base flows), work page after (task) and before", async () => {
  const { fx, runner } = await setup();
  const open = async (input: Parameters<RunnerServiceImpl["openScreen"]>[2]) => {
    const run = await runner.openScreen(fx.project.id, "checkout", input, OWNER);
    runner.cancel(run.id);
    await runner.wait(run.id);
    return run;
  };
  try {
    const base = fx.addPage({ kind: "explore", slug: "main", branch: "main", base: true });
    (fx.ctx.services.pages as PagesService).basePage = () => base;
    assert.equal((await open({ page: { kind: "explore", slug: "main" } })).checkout, fx.project.root);

    fx.repo.git("branch", "staging");
    const staging = fx.addPage({ kind: "explore", slug: "staging", branch: "staging" });
    const env = await open({ page: staging.id });
    assert.equal(env.checkout, realpathSync(pageCheckoutPath(fx.ctx.home, fx.project.id, staging.id)));
    assert.equal(env.pageId, staging.id);
    assert.equal(runFlowsFrom(fx.ctx.db, env), "base", "an environment replays the base flows");

    const worktree = join(fx.ctx.home, "task-7");
    fx.repo.git("worktree", "add", "-q", "--detach", worktree);
    const tasks: Record<string, Partial<Task>> = { tsk_old: { id: "tsk_old", state: "applied", worktreePath: worktree }, tsk_live: { id: "tsk_live", state: "review", worktreePath: worktree } };
    fx.ctx.services.tasks = { get: (id: string) => tasks[id] as Task } as unknown as TasksService;
    const work = fx.addPage({ kind: "work", slug: "task-7", taskIds: ["tsk_live", "tsk_old"], basePageId: staging.id });
    const after = await open({ page: { kind: "work", slug: "task-7" } });
    assert.equal(after.checkout, worktree, "the newest live task's worktree");
    assert.equal(after.pageId, null);
    assert.equal((await open({ page: work.id, side: "before" })).pageId, staging.id, "before: the page it compares with");
    fx.pages.get(work.id)!.basePageId = null;
    assert.equal((await open({ page: work.id, side: "before" })).checkout, fx.project.root, "before without one: the base page");
    tasks.tsk_live.state = "discarded";
    await assert.rejects(open({ page: work.id }), (err: { code?: string }) => err.code === "nothing_to_open");
  } finally {
    await runner.stop();
    fx.cleanup();
  }
});
