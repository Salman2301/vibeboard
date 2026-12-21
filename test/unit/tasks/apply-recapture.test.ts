// The recapture after Apply: a run that failed before any flow (the dev server never started) is reported as a
// failed recapture, not as a regression of the applied try, and not silently as new versions.
import assert from "node:assert/strict";
import { test } from "node:test";
import { brokenRuns } from "../../../src/tasks/apply.ts";

test("a recapture run that failed before any flow counts as broken, with the first line of its error", () => {
  const runs = [
    { status: "failed" as const, error: "web exited (code 127) before it was ready: sh: cross-env: command not found\nlog tail", failure: null, shotIds: [] },
    { status: "failed" as const, error: "flow failed", failure: { flowId: "home", step: "tap", stepIndex: 2, imageUrl: null }, shotIds: [] },
    { status: "passed" as const, error: null, failure: null, shotIds: ["s1"] },
  ];
  assert.deepEqual(brokenRuns(runs), ["web exited (code 127) before it was ready: sh: cross-env: command not found"]);
});

test("a failed run that captured shots, or one with no error, is not a broken recapture", () => {
  assert.deepEqual(brokenRuns([{ status: "failed", error: "late", failure: null, shotIds: ["s1"] }, { status: "failed", error: null, failure: null, shotIds: [] }]), []);
});
