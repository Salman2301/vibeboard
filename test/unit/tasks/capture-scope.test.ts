// Scoped captures (t3.captureScope "screen"): the turn-end capture asks only for the asked screens' flows and says
// where each stops; "app" keeps the old behaviour; capture-rest adds the rest of the app to the same try. And the
// runner's half: the Playwright env and report, the Maestro cut, the shot runtime's plan.
import assert from "node:assert/strict";
import { mkdtempSync, readFileSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { test } from "node:test";
import { cutForStop, setStopAt, stopAtOf } from "../../../src/runner/open.ts";
import { outcomesFromReport, playwrightInvocation, SHOT_RUNTIME, type PwReport } from "../../../src/runner/playwright.ts";
import { HttpError } from "../../../src/core/context.ts";
import { defaultSettings, mergeSettings, validatePatch } from "../../../src/platform/settings.ts";
import { owner, taskHarness } from "../../helpers/task-harness.ts";
import { createTestCtx } from "../../helpers/ctx.ts";

const { stopPlan } = (await import(SHOT_RUNTIME)) as { stopPlan(env: Record<string, string | undefined>, file: string): string[] | null };

async function endTurn(h: ReturnType<typeof taskHarness>) {
  const task = await h.tasks.sendComment("cmt_1", { kind: "new" }, owner);
  h.core.store.updateTask(task.id, { state: "working", worktreePath: h.worktree() });
  await h.tasks.turnEnded(task.id);
  return task;
}

test("captureScope screen: only the asked screen's flow, and the capture says where to stop", async () => {
  const h = taskHarness({ captureScope: "screen" });
  try {
    await endTurn(h);
    assert.equal(h.requests.length, 1);
    assert.deepEqual(h.requests[0].flowIds, ["e2e/home.spec.ts"], "the changed app's other flow is left for capture-rest");
    assert.deepEqual(h.requests[0].stopAtScreens, ["home"]);
  } finally {
    h.cleanup();
  }
});

test("captureScope screen: a flow the task edited runs whole, so the screens it added after the asked one reach the try", async () => {
  const h = taskHarness({ captureScope: "screen" });
  try {
    // "Continue the flow with X": the agent extended the asked screen's flow past it.
    Object.assign(h.ctx.services.git, { changedBetween: async () => ["e2e/home.spec.ts"] });
    await endTurn(h);
    assert.deepEqual(h.requests[0].flowIds, ["e2e/home.spec.ts"], "still only the asked screen's flow");
    assert.equal(h.requests[0].stopAtScreens, undefined, "not cut after the asked screen");
  } finally {
    h.cleanup();
  }
});

test("captureScope app: every flow of the changed app, no stop", async () => {
  const h = taskHarness({ captureScope: "app" });
  try {
    await endTurn(h);
    assert.deepEqual(h.requests[0].flowIds, ["e2e/home.spec.ts", "e2e/other.spec.ts"]);
    assert.equal(h.requests[0].stopAtScreens, undefined);
  } finally {
    h.cleanup();
  }
});

test("a scoped capture falls back to the changed apps when no flow reaches the asked screen", async () => {
  const h = taskHarness({ captureScope: "screen" });
  try {
    ((h.ctx.services.board.flows as unknown as () => { screenIds: string[] }[])()).forEach((f) => (f.screenIds = ["elsewhere"]));
    await endTurn(h);
    assert.deepEqual(h.requests[0].flowIds, ["e2e/home.spec.ts", "e2e/other.spec.ts"]);
    assert.equal(h.requests[0].stopAtScreens, undefined);
  } finally {
    h.cleanup();
  }
});

test("capture-rest captures every flow of the app into the same try, unscoped; a moved worktree is refused", async () => {
  const h = taskHarness({ captureScope: "screen" });
  try {
    const task = await endTurn(h);
    const first = h.tasks.get(task.id);
    assert.equal(first.iterations.length, 1);
    assert.equal(first.state, "review");
    const it = await h.tasks.captureRest(task.id, 1);
    assert.equal(it.n, 1, "the same try");
    assert.equal(h.tasks.get(task.id).iterations.length, 1);
    assert.equal(h.tasks.get(task.id).state, "review");
    assert.deepEqual(h.requests[1].flowIds, ["e2e/home.spec.ts", "e2e/other.spec.ts"]);
    assert.equal(h.requests[1].stopAtScreens, undefined);
    assert.equal(h.requests[1].taskId, task.id);
    await assert.rejects(h.tasks.captureRest(task.id, 7), (e: HttpError) => e.status === 404 && e.code === "unknown_try");
    Object.assign(h.ctx.services.git, { state: async () => ({ quality: "fast", head: h.head, branch: "main", dirty: true, tree: "moved" }) });
    await assert.rejects(h.tasks.captureRest(task.id, 1), (e: HttpError) => e.status === 409 && e.code === "try_stale");
  } finally {
    h.cleanup();
  }
});

test("the stop screens are kept with the run", () => {
  const ctx = createTestCtx();
  try {
    assert.deepEqual(stopAtOf(ctx.db, "run_1"), []);
    setStopAt(ctx.db, "run_1", ["home", "cart"]);
    assert.deepEqual(stopAtOf(ctx.db, "run_1"), ["home", "cart"]);
  } finally {
    ctx.cleanup();
  }
});

test("Playwright: the stop plan reaches the runtime by spec file, and a spec that stopped counts as passed", async () => {
  const run = playwrightInvocation({ wrapper: "/run/w.mjs", projects: [], files: ["/repo/e2e/home.spec.ts"], stopAfter: { "/repo/e2e/home.spec.ts": ["home"] } });
  assert.deepEqual(JSON.parse(run.env.VIBEBOARD_STOP_AFTER), { "/repo/e2e/home.spec.ts": ["home"] });
  assert.equal(playwrightInvocation({ wrapper: "/run/w.mjs", projects: [], files: [] }).env.VIBEBOARD_STOP_AFTER, undefined);
  assert.deepEqual(stopPlan({ VIBEBOARD_STOP_AFTER: run.env.VIBEBOARD_STOP_AFTER }, "/repo/e2e/home.spec.ts"), ["home"]);
  assert.equal(stopPlan({ VIBEBOARD_STOP_AFTER: run.env.VIBEBOARD_STOP_AFTER }, "/repo/e2e/other.spec.ts"), null, "a spec that is not named runs in full");
  assert.equal(stopPlan({}, "/repo/e2e/home.spec.ts"), null);
  assert.equal(stopPlan({ VIBEBOARD_STOP_AFTER: "{nope" }, "/repo/e2e/home.spec.ts"), null);

  const dir = mkdtempSync(join(tmpdir(), "vibeboard-stop-"));
  writeFileSync(join(dir, "home.png"), "png");
  const report: PwReport = {
    config: { rootDir: "/repo/e2e" },
    suites: [{ file: "home.spec.ts", specs: [{ title: "home", file: "home.spec.ts", tests: [{ projectName: "chromium", status: "skipped", results: [{ status: "skipped", attachments: [{ name: "vibeboard:home", contentType: "image/png", path: join(dir, "home.png") }, { name: "vibeboard-stop", contentType: "text/plain", body: "c3RvcA==" }] }] }] }] }],
  };
  const [outcome] = await outcomesFromReport(report, [{ flowId: "e2e/home.spec.ts", name: "Home", file: "/repo/e2e/home.spec.ts", shotNames: ["home"] }], dir);
  assert.equal(outcome.status, "passed");
  assert.deepEqual(outcome.files.map((f) => f.name), ["home"]);
  // A skipped test with no stop marker is still a test that did not run.
  const plain = structuredClone(report);
  plain.suites![0].specs![0].tests![0].results![0].attachments = [];
  const [skipped] = await outcomesFromReport(plain, [{ flowId: "e2e/home.spec.ts", name: "Home", file: "/repo/e2e/home.spec.ts", shotNames: ["home"] }], dir);
  assert.equal(skipped.status, "failed");
});

test("Maestro: a flow that takes asked screens runs as a copy cut after the last of them; others run in full", () => {
  const dir = mkdtempSync(join(tmpdir(), "vibeboard-cut-"));
  const flow = join(dir, "flow.yaml");
  writeFileSync(flow, ["appId: com.demo", "---", "- launchApp", "- takeScreenshot: home", "- tapOn: Next", "- takeScreenshot: detail", "- tapOn: Back", "- takeScreenshot: end", ""].join("\n"));
  const other = join(dir, "other.yaml");
  writeFileSync(other, "appId: com.demo\n---\n- takeScreenshot: x\n");
  const jobs = [
    { flowId: "flow.yaml", name: "Flow", file: flow, shotNames: ["home", "detail", "end"] },
    { flowId: "other.yaml", name: "Other", file: other, shotNames: ["x"] },
  ];
  const lines: string[] = [];
  const out = cutForStop(jobs, new Map([["flow.yaml", ["home", "detail"]]]), dir, (l) => lines.push(l));
  assert.notEqual(out[0].file, flow);
  assert.equal(out[1].file, other, "no asked screen: in full");
  const cut = readFileSync(out[0].file, "utf8");
  assert.match(cut, /takeScreenshot: detail/);
  assert.doesNotMatch(cut, /takeScreenshot: end/);
  assert.doesNotMatch(cut, /tapOn: Back/);
  // A flow that never takes the shot runs in full.
  const missing = cutForStop([jobs[0]], new Map([["flow.yaml", ["nope"]]]), dir, (l) => lines.push(l));
  assert.equal(missing[0].file, flow);
  assert.match(lines.at(-1) ?? "", /runs in full/);
});

test("t3.captureScope is a setting: screen by default, screen or app only", () => {
  assert.equal(defaultSettings().t3.captureScope, "screen");
  assert.doesNotThrow(() => validatePatch({ t3: { captureScope: "app" } }));
  assert.throws(() => validatePatch({ t3: { captureScope: "everything" } }), (e: HttpError) => e.status === 400);
  assert.equal(mergeSettings(defaultSettings(), { t3: { captureOnTurnEnd: false } }).t3.captureScope, "screen", "saved settings that predate it get the default");
});
