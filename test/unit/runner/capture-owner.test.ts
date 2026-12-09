// Capturing a screen runs the flow that owns it (docs/plans/screen-flows-and-store.md, decision 3): only the owner
// records its versions, so a journey that merely passes through the screen would capture nothing for it, even when
// it comes first on the board. A task's new flow it captures by name is proposed first, so it is known as made for
// its screen (and ingest keeps its tries) without taking the screen from an applied flow, and read again each time
// the task captures it.
import assert from "node:assert/strict";
import { mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { test } from "node:test";
import { flowForScreen, screenOwners } from "../../../src/board/owners.ts";
import { realProcesses, type ExecResult, type ProcessAdapter } from "../../../src/runner/procs.ts";
import { RunnerServiceImpl } from "../../../src/runner/service.ts";
import { createBoardFixture } from "../../helpers/board.ts";

const spec = (title: string, ...screens: string[]) => `import { test } from "@playwright/test";
import { shot } from "./vibeboard";
test("${title}", async ({ page }, testInfo) => {
${screens.map((s) => `  await page.goto("/${s}");\n  await shot(page, testInfo, "${s}");`).join("\n")}
});
`;

/** Playwright that never runs: the test only reads which flows a capture queued. */
const noPlaywright: ProcessAdapter = {
  ...realProcesses,
  async exec(file, args, opts = {}) {
    if (!/playwright|npx/.test(file) || !args.includes("test")) return realProcesses.exec(file, args, opts);
    const result: ExecResult = { code: 1, signal: null, stdout: "", stderr: "not run in this test", timedOut: false, error: null };
    return result;
  },
};

const OWNER = { kind: "owner" as const, name: "Owner" };

test("a capture of a screen runs its owner, not the journey listed before it", async () => {
  // "a-tour" sorts first and passes through home; home.spec.ts is made for home, so it owns it.
  const fx = await createBoardFixture({ "e2e/a-tour.spec.ts": spec("tour", "home", "settings"), "e2e/home.spec.ts": spec("home", "home") });
  const runner = new RunnerServiceImpl(fx.ctx, { procs: noPlaywright });
  fx.ctx.services.runner = runner;
  try {
    const flows = await runner.refreshFlows(fx.project.id);
    assert.deepEqual(flows.map((f) => f.id), ["e2e/a-tour.spec.ts", "e2e/home.spec.ts"]);
    assert.equal(screenOwners(fx.ctx.db, fx.project.id).get("home"), "e2e/home.spec.ts");

    const runs = await runner.capture({ projectId: fx.project.id, screenIds: ["home"], trigger: "manual", priority: "manual", requestedBy: OWNER });
    assert.deepEqual(runs.flatMap((r) => r.flowIds), ["e2e/home.spec.ts"]);
    const tour = await runner.capture({ projectId: fx.project.id, screenIds: ["settings"], trigger: "manual", priority: "manual", requestedBy: OWNER });
    assert.ok(tour.flatMap((r) => r.flowIds).includes("e2e/a-tour.spec.ts"), "the journey still owns the screen it ends on");
    for (const run of [...runs, ...tour]) await runner.wait(run.id);
  } finally {
    await runner.stop();
    fx.cleanup();
  }
});

test("a task's capture of a new flow it names makes it a proposed lane, made for its screen, before it runs", async () => {
  const fx = await createBoardFixture({ "e2e/a-tour.spec.ts": spec("tour", "home", "settings") });
  const runner = new RunnerServiceImpl(fx.ctx, { procs: noPlaywright });
  fx.ctx.services.runner = runner;
  const dir = mkdtempSync(join(tmpdir(), "vibeboard-wt-"));
  try {
    await runner.refreshFlows(fx.project.id);
    const wt = join(dir, "wt");
    fx.repo.git("worktree", "add", "-q", "--detach", wt, "HEAD");
    writeFileSync(join(wt, "e2e/home.spec.ts"), spec("home", "home"));
    writeFileSync(join(wt, "e2e/draft.spec.ts"), spec("draft", "draft"));

    const runs = await runner.capture({ projectId: fx.project.id, taskId: "tsk_1", checkout: wt, flowIds: ["./e2e/home.spec.ts"], trigger: "manual", priority: "manual", requestedBy: OWNER });
    const home = fx.board.flows(fx.project.id).find((f) => f.id === "e2e/home.spec.ts");
    assert.equal(home?.proposedBy, "tsk_1");
    assert.equal(home?.targetScreen, "home", "so ingest keeps its try of home, a screen the tour owns");
    assert.equal(screenOwners(fx.ctx.db, fx.project.id).get("home"), "e2e/a-tour.spec.ts", "a proposal takes nothing from an applied flow");
    assert.ok(!fx.board.flows(fx.project.id).some((f) => f.id === "e2e/draft.spec.ts"), "only the flows it names");
    for (const run of runs) await runner.wait(run.id);

    // The task rewrites its flow to end on another screen: capturing it again reads it again, so its tries of that
    // screen count.
    writeFileSync(join(wt, "e2e/home.spec.ts"), spec("home", "home", "settings"));
    const again = await runner.capture({ projectId: fx.project.id, taskId: "tsk_1", checkout: wt, flowIds: ["e2e/home.spec.ts"], trigger: "manual", priority: "manual", requestedBy: OWNER });
    const rewritten = fx.board.flows(fx.project.id).find((f) => f.id === "e2e/home.spec.ts");
    assert.equal(rewritten?.targetScreen, "settings");
    assert.deepEqual(rewritten?.screenIds, ["home", "settings"]);
    assert.equal(rewritten?.proposedBy, "tsk_1");
    for (const run of again) await runner.wait(run.id);
  } finally {
    await runner.stop();
    rmSync(dir, { recursive: true, force: true });
    fx.cleanup();
  }
});

test("flowForScreen: the owner, else a flow made for the screen, else the first taker", () => {
  const tour = { id: "e2e/tour.spec.ts", targetScreen: "settings" };
  const home = { id: "e2e/home.spec.ts", targetScreen: "home" };
  const other = { id: "e2e/other.spec.ts", targetScreen: "other" };
  assert.equal(flowForScreen([tour, home], "home", home.id), home);
  assert.equal(flowForScreen([tour, home], "home", "e2e/quarantined.spec.ts"), home, "the owner cannot run: the flow made for it records its tries");
  assert.equal(flowForScreen([tour, other], "home", undefined), tour);
  assert.equal(flowForScreen([], "home", undefined), undefined);
});
