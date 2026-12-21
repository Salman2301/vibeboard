// Queue policy: a landed commit is recaptured once, whether Apply's confirm run or the git watcher asks first.
import { test } from "node:test";
import assert from "node:assert/strict";
import { supersededByConfirm, uncoveredFlows, type PendingRun } from "../../../src/runner/queue.ts";

const run = (id: string, over: Partial<PendingRun> = {}): PendingRun => ({ id, projectId: "p", app: "web", checkout: "/repo", status: "queued", priority: "auto", queuedAt: "2026-01-01", flowIds: ["a", "b"], trigger: "commit", ...over });
const at = { projectId: "p", app: "web", checkout: "/repo" };

test("a commit recapture skips the flows a queued or running confirm run of the same checkout already captures", () => {
  assert.deepEqual(uncoveredFlows(["a", "b", "c"], [run("r1", { trigger: "confirm", priority: "manual", status: "running" })], at), ["c"]);
  assert.deepEqual(uncoveredFlows(["a", "b"], [run("r1", { trigger: "confirm" })], at), []);
});

test("runs of another checkout, app or a finished run do not count as covering a commit recapture", () => {
  const pending = [run("r1", { checkout: "/other" }), run("r2", { app: "admin" }), run("r3", { status: "passed" })];
  assert.deepEqual(uncoveredFlows(["a"], pending, at), ["a"]);
});

test("a confirm run cancels a queued commit recapture it covers and trims one that has more flows", () => {
  const { cancel, trim } = supersededByConfirm([run("r1", { flowIds: ["a"] }), run("r2", { flowIds: ["a", "c"] }), run("r3", { trigger: "manual" }), run("r4", { status: "running" })], { ...at, flowIds: ["a", "b"] });
  assert.deepEqual(cancel.map((r) => r.id), ["r1"]);
  assert.deepEqual([...trim], [["r2", ["c"]]]);
});
