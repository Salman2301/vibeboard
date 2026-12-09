// The thread's station line (web/src/task/stationText.ts): the daemon's Task.station with the elapsed time while it is
// busy, a line derived from the state for an older daemon, and the conversation's "Working · 3m 12s · editing x" footer.
import assert from "node:assert/strict";
import { test } from "node:test";
import type { TaskStation } from "../../../src/shared/station.ts";
import type { Task } from "../../../src/shared/types.ts";
import { activityLine, isBusy, longElapsed, shortElapsed, stationLine, stationOf } from "../../../web/src/task/stationText.ts";

const NOW = Date.parse("2026-11-02T10:00:00Z");

function station(over: Partial<TaskStation> = {}): TaskStation {
  return { phase: "working", text: "Working", since: null, table: null, queuePosition: null, warm: null, localEnv: "off", action: null, ...over };
}

function task(over: Partial<Task> = {}): Task {
  return { id: "tsk_1", number: 3, state: "working", createdAt: "2026-11-02T09:50:00Z", updatedAt: "2026-11-02T09:58:00Z", thread: null, error: null, apply: null, ...over } as unknown as Task;
}

test("elapsed times read short in the line and with seconds in the footer", () => {
  assert.equal(shortElapsed(45_000), "45s");
  assert.equal(shortElapsed(2 * 60_000 + 5_000), "2m");
  assert.equal(shortElapsed(65 * 60_000), "1h 5m");
  assert.equal(longElapsed(3 * 60_000 + 12_000), "3m 12s");
  assert.equal(longElapsed(-5), "0s");
});

test("a busy station gets its elapsed time, an idle one does not", () => {
  assert.equal(stationLine(station({ phase: "working", since: NOW - 2 * 60_000 }), NOW), "Working · 2m");
  assert.equal(stationLine(station({ phase: "queued", text: "Queued #2 for a web table", since: NOW - 30_000 }), NOW), "Queued #2 for a web table · 30s");
  assert.equal(stationLine(station({ phase: "preparing", text: "Setting up web-1 · installing deps", since: null }), NOW), "Setting up web-1 · installing deps");
  assert.equal(stationLine(station({ phase: "failed", text: "web exited (code 1)", since: NOW - 1000 }), NOW), "web exited (code 1)");
  assert.equal(stationLine(null, NOW), "");
});

test("the daemon's station wins, null included", () => {
  const st = station({ phase: "capturing", text: "Capturing 2 of 3" });
  assert.equal(stationOf(task({ station: st })), st);
  assert.equal(stationOf(task({ station: null })), null);
  assert.equal(isBusy(task({ station: null })), false);
  assert.equal(isBusy(task({ station: st })), true);
});

test("an older daemon (no station field) still gets a line from the state", () => {
  assert.equal(stationOf(task({ state: "working" }))?.text, "Working");
  assert.equal(stationOf(task({ state: "working", thread: { activity: "editing src/x.tsx", startedAt: null } as Task["thread"] }))?.text, "Working · editing src/x.tsx");
  assert.equal(stationOf(task({ state: "failed", error: "\n  web exited\nmore" }))?.text, "web exited");
  assert.equal(stationOf(task({ state: "waiting-t3" }))?.phase, "queued");
  assert.equal(stationOf(task({ state: "review" })), null);
  assert.equal(isBusy(task({ state: "review" })), false);
});

test("the conversation footer shows while the agent works", () => {
  const th = { state: "working", activity: "editing src/x.tsx", startedAt: null } as unknown as Task["thread"];
  const t = task({ thread: th, station: station({ phase: "working", since: NOW - (3 * 60_000 + 12_000) }) });
  assert.equal(activityLine(t, NOW), "Working · 3m 12s · editing src/x.tsx");
  assert.equal(activityLine(task({ state: "review", thread: { state: "idle" } as unknown as Task["thread"] }), NOW), null);
});
