// The task panel's turn-end capture lines (web/src/task/turnCapture.ts).
import assert from "node:assert/strict";
import { test } from "node:test";
import type { Run } from "../../../src/shared/types.ts";
import { appCount, runLine, turnEndRuns } from "../../../web/src/task/turnCapture.ts";

const run = (over: Partial<Run>): Run =>
  ({ id: "run_1", app: "web", status: "queued", trigger: "turn-end", flowIds: ["a.spec.ts", "b.spec.ts"], shotIds: [], error: null, queuedAt: "2026-11-01T09:48:11.224Z", progress: { flowId: null, flowIndex: 0, flowCount: 2, step: null, stepIndex: 0, stepCount: null }, ...over }) as Run;

test("the latest turn-end capture is the runs queued together, not earlier ones or agent captures", () => {
  const runs = [
    run({ id: "old", queuedAt: "2026-11-01T09:20:00.000Z" }),
    run({ id: "agent", trigger: "task", queuedAt: "2026-11-01T09:48:11.000Z" }),
    run({ id: "web", app: "web" }),
    run({ id: "mobile", app: "mobile", queuedAt: "2026-11-01T09:48:11.225Z" }),
  ];
  assert.deepEqual(turnEndRuns(runs).map((r) => r.id), ["mobile", "web"]);
});

test("each run says where it is", () => {
  assert.equal(runLine(run({})), "2 flows, waiting for its turn");
  assert.equal(runLine(run({ status: "preparing", progress: { flowId: null, flowIndex: 0, flowCount: 12, step: "Starting worker", stepIndex: 0, stepCount: null } })), "Starting worker");
  assert.equal(
    runLine(run({ status: "running", progress: { flowId: "scripts/e2e/board/auth.spec.ts", flowIndex: 2, flowCount: 12, step: "sign in", stepIndex: 1, stepCount: null } })),
    "flow 2 of 12 · auth.spec.ts · sign in",
  );
  assert.equal(runLine(run({ status: "failed", error: "worker was not ready after 240 s on port 4400:\nlog" })), "worker was not ready after 240 s on port 4400:");
  assert.equal(runLine(run({ status: "passed", shotIds: ["s1"] })), "1 screenshot");
});

test("the capture counts apps, not runs, when one app has several runs", () => {
  const runs = [run({ id: "a" }), run({ id: "b" }), run({ id: "c", app: "mobile" })];
  assert.equal(appCount(runs), 2);
});
