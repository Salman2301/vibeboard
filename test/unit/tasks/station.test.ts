// The station: every phase's sentence, from the pure function and from a real task, and the task.updated that
// follows a run or the tables; task.message while a T3 turn streams.
import assert from "node:assert/strict";
import { test } from "node:test";
import type { Run, TableQueueEntry, ThreadInfo } from "../../../src/shared/types.ts";
import { lastToolActivity } from "../../../src/t3/commands.ts";
import { summarize } from "../../../src/t3/shell.ts";
import type { WireThreadShell, WireTurnItem } from "../../../src/t3/wire.ts";
import { computeStation, type StationInput } from "../../../src/tasks/station.ts";
import { owner, taskHarness } from "../../helpers/task-harness.ts";

const thread = (patch: Partial<ThreadInfo> = {}): ThreadInfo => ({ threadId: "th_1", state: "working", startedAt: "2026-01-01T10:00:00.000Z", activity: null, latestMessage: null, pendingRequest: null, ...patch }) as ThreadInfo;
const run = (patch: Partial<Omit<Run, "progress">> & { progress?: Partial<Run["progress"]> }): Run =>
  ({ id: "run_1", platform: "web", status: "queued", queuedAt: "2026-01-01T10:05:00.000Z", startedAt: null, ...patch, progress: { flowId: null, flowIndex: 0, flowCount: 0, step: null, stepIndex: 0, stepCount: null, ...patch.progress } }) as Run;
const queued = (runId: string, platform: Run["platform"] = "web"): TableQueueEntry => ({ runId, projectId: "prj_1", platform, priority: "task", label: runId, queuedAt: "x" });
const input = (patch: Partial<StationInput> = {}): StationInput => ({ state: "working", error: null, updatedAt: "2026-01-01T10:00:00.000Z", thread: thread(), runs: [], queue: [], table: null, warm: null, localEnv: "off", tries: 0, ...patch });

test("working shows the last tool; waiting for the person says what", () => {
  assert.equal(computeStation(input({ thread: thread({ activity: "editing src/x.tsx" }) }))?.text, "Working · editing src/x.tsx");
  assert.equal(computeStation(input({ thread: thread() }))?.text, "Working");
  const station = computeStation(input({ thread: thread({ activity: "x" }) }));
  assert.equal(station?.phase, "working");
  assert.equal(station?.since, Date.parse("2026-01-01T10:00:00.000Z"), "since is when the turn started");
  const needs = computeStation(input({ state: "needs-you", thread: thread({ state: "needs", pendingRequest: { id: "r", kind: "approval", createdAt: "x", summary: "Approve running tests" } }) }));
  assert.equal(needs?.text, "Waiting for you · Approve running tests");
});

test("starting: sending, waiting for T3, and T3 preparing the thread", () => {
  assert.deepEqual(["sending", "waiting-t3", "preparing"].map((state) => computeStation(input({ state: state as StationInput["state"] }))?.text), ["Sending to T3", "Waiting for T3", "T3 is preparing the thread"]);
  assert.equal(computeStation(input({ state: "preparing" }))?.phase, "starting");
});

test("preparing: the warm checkout's step while it is not ready", () => {
  const station = computeStation(input({ state: "preparing", warm: { slot: 0, ready: false, step: "Installing dependencies" } }));
  assert.equal(station?.phase, "preparing");
  assert.equal(station?.text, "Setting up warm checkout 0 · installing dependencies");
  assert.deepEqual(station?.warm, { slot: 0, ready: false, step: "Installing dependencies" });
  assert.equal(computeStation(input({ state: "preparing", warm: { slot: 0, ready: true, step: null } }))?.phase, "starting", "a ready slot has nothing to say");
});

test("queued: the position among the queued runs of the same platform", () => {
  const mine = run({ id: "run_mine", platform: "web", status: "queued" });
  const queue = [queued("run_ios", "ios"), queued("run_other"), queued("run_mine")];
  const station = computeStation(input({ state: "capturing", runs: [mine], queue }));
  assert.equal(station?.phase, "queued");
  assert.equal(station?.text, "Queued #2 for a web table");
  assert.equal(station?.queuePosition, 2);
  assert.equal(station?.since, Date.parse("2026-01-01T10:05:00.000Z"));
});

test("preparing a table and capturing: the table, the step and 2 of 3", () => {
  const table = { id: "tbl_1", name: "web-1" };
  const preparing = computeStation(input({ state: "capturing", table, runs: [run({ status: "preparing", progress: { step: "Starting web" } })] }));
  assert.equal(preparing?.phase, "preparing");
  assert.equal(preparing?.text, "Setting up web-1 · starting web");
  assert.deepEqual(preparing?.table, table);
  const capturing = computeStation(input({ state: "capturing", table, runs: [run({ status: "running", startedAt: "2026-01-01T10:06:00.000Z", progress: { flowIndex: 1, flowCount: 3 } })] }));
  assert.equal(capturing?.phase, "capturing");
  assert.equal(capturing?.text, "Capturing · 2 of 3");
  assert.equal(computeStation(input({ state: "capturing" }))?.text, "Capturing", "no run yet");
});

test("failed shows the first line of the cause; settled threads are idle; applied and discarded have none", () => {
  const failed = computeStation(input({ state: "failed", error: "Capture failed: flow home failed\nmore detail" }));
  assert.equal(failed?.phase, "failed");
  assert.equal(failed?.text, "Capture failed: flow home failed");
  assert.equal(computeStation(input({ state: "review", tries: 2 }))?.text, "Try 2 is ready");
  assert.equal(computeStation(input({ state: "review", tries: 1 }))?.text, "Ready to review");
  assert.equal(computeStation(input({ state: "answered" }))?.phase, "idle");
  assert.equal(computeStation(input({ state: "applied" })), null);
  assert.equal(computeStation(input({ state: "discarded" })), null);
});

test("a local stack that is down is said and offers Start; a working thread keeps its text", () => {
  const waiting = computeStation(input({ state: "capturing", localEnv: "down", runs: [run({ status: "queued" })], queue: [queued("run_1")] }));
  assert.equal(waiting?.text, "The local stack is down");
  assert.equal(waiting?.action, "start-local-env");
  const working = computeStation(input({ localEnv: "down", thread: thread({ activity: "editing a.ts" }) }));
  assert.equal(working?.text, "Working · editing a.ts");
  assert.equal(working?.action, "start-local-env");
  assert.equal(computeStation(input({ localEnv: "up" }))?.action, null);
  assert.equal(computeStation(input({ state: "review", localEnv: "down" }))?.action, null, "nothing waits on it");
});

test("a task carries its station; a guest does not see it", async () => {
  const h = taskHarness();
  try {
    const task = await h.tasks.launch(h.project.id, "ask", { text: "Change the header" }, owner);
    assert.equal(task.station?.phase, "starting");
    assert.equal(task.station?.text, "Waiting for T3");
    h.core.store.updateTask(task.id, { state: "capturing" });
    Object.assign(h.runner, { runs: () => [run({ status: "queued" })], tables: () => ({ tables: [], queue: [queued("run_1")], devServers: [] }) });
    assert.equal(h.tasks.get(task.id).station?.text, "Queued #1 for a web table");
    const guest = h.tasks.forViewer(h.tasks.get(task.id), { role: "owner", name: "x" } as never);
    assert.ok(guest?.station);
    const comment = await h.tasks.sendComment("cmt_1", { kind: "new" }, owner);
    const asGuest = h.tasks.forViewer(comment, { role: "guest", projectIds: "all", guestId: "g1", name: "G" } as never);
    assert.equal(asGuest, null, "a guest sees no thread of the owner's comments");
  } finally {
    h.cleanup();
  }
});

test("a run of the task and a table change re-emit task.updated with the new station, once", async () => {
  const h = taskHarness();
  try {
    const task = await h.tasks.launch(h.project.id, "ask", { text: "Change the header" }, owner);
    h.core.store.updateTask(task.id, { state: "capturing" });
    h.core.emit(task.id);
    const updates = () => h.ctx.events.filter((e) => e.type === "task.updated" && e.task.id === task.id);
    const before = updates().length;
    // Nothing changed: no event.
    h.core.stationsChanged(task.id);
    await new Promise((r) => setTimeout(r, 450));
    assert.equal(updates().length, before);
    // A run got queued: the station changes, one event.
    Object.assign(h.runner, { runs: () => [run({ status: "queued" })], tables: () => ({ tables: [], queue: [queued("run_1")], devServers: [] }) });
    h.core.stationsChanged(task.id);
    h.core.stationsChanged();
    await new Promise((r) => setTimeout(r, 450));
    const events = updates();
    assert.equal(events.length, before + 1);
    const last = events.at(-1);
    assert.equal(last?.type === "task.updated" && last.task.station?.text, "Queued #1 for a web table");
  } finally {
    h.cleanup();
  }
});

test("task.message fires when the thread's latest message changes, and streams until the turn ends", async () => {
  const h = taskHarness({ connected: true });
  try {
    const task = await h.tasks.launch(h.project.id, "ask", { text: "Change the header" }, owner);
    const messages = () => h.ctx.events.filter((e) => e.type === "task.message");
    const t = (text: string, at: string, state: ThreadInfo["state"] = "working") => thread({ state, latestMessage: { id: "msg_1", role: "assistant", text, updatedAt: at } });
    const first = t("Looking at", "2026-01-01T10:00:01.000Z");
    h.tasks.onThread(first, null);
    assert.equal(messages().length, 1);
    h.tasks.onThread(t("Looking at the header", "2026-01-01T10:00:02.000Z"), first);
    h.tasks.onThread(t("Looking at the header", "2026-01-01T10:00:02.000Z"), t("Looking at the header", "2026-01-01T10:00:02.000Z"));
    const events = messages();
    assert.equal(events.length, 2, "an unchanged message is not repeated");
    const last = events.at(-1);
    assert.ok(last?.type === "task.message");
    assert.equal(last.taskId, task.id);
    assert.deepEqual({ id: last.message.id, role: last.message.role, text: last.message.text, streaming: last.message.streaming }, { id: "msg_1", role: "assistant", text: "Looking at the header", streaming: true });
  } finally {
    h.cleanup();
  }
});

test("a thread's activity is the title of its last tool item, a running one first", () => {
  const item = (patch: Partial<WireTurnItem> & { type: string }): WireTurnItem => ({ id: patch.type + (patch.updatedAt ?? ""), runId: "r", startedAt: null, completedAt: null, updatedAt: "2026-01-01T10:00:00.000Z", ...patch });
  assert.equal(lastToolActivity([]), null);
  assert.equal(lastToolActivity([item({ type: "assistant_message", text: "hello" })]), null, "messages are not tool activity");
  assert.equal(
    lastToolActivity([item({ type: "tool_call", title: "Reading a.ts", updatedAt: "2026-01-01T10:00:01.000Z" }), item({ type: "tool_call", title: "Editing src/x.tsx", status: "in_progress", updatedAt: "2026-01-01T10:00:02.000Z" }), item({ type: "tool_call", title: "Ran tsc", status: "completed", updatedAt: "2026-01-01T10:00:03.000Z" })]),
    "Editing src/x.tsx",
  );
  assert.equal(lastToolActivity([item({ type: "tool_call", title: "x".repeat(200) })])?.length, 80);
  const shell = { id: "th_1", title: "t", status: "running", activeRunId: "run_1", latestVisibleMessage: { id: "m1", role: "assistant", text: "Hi", updatedAt: "2026-01-01T10:00:00.000Z" }, pullRequests: [] } as unknown as WireThreadShell;
  const ctx = { label: () => null, link: () => null, activity: () => "Editing src/x.tsx" };
  const info = summarize(shell, ctx);
  assert.equal(info.activity, "Editing src/x.tsx");
  assert.equal(info.latestMessage?.id, "m1");
  assert.equal(summarize({ ...shell, activeRunId: null, status: "completed" }, ctx).activity, null, "an idle thread does nothing");
});

test("a thread's desk: waiting for a station, the station getting ready, parked, and waiting to come back", () => {
  const waiting = computeStation(input({ state: "sending", thread: null, desk: { n: 0, state: "waiting", step: null } }));
  assert.equal(waiting?.phase, "queued");
  assert.equal(waiting?.text, "Waiting for a station");
  const installing = computeStation(input({ state: "sending", thread: null, desk: { n: 2, state: "attached", step: "Installing dependencies" } }));
  assert.equal(installing?.phase, "preparing");
  assert.equal(installing?.text, "Station 2 · installing dependencies");
  assert.deepEqual(installing?.desk, { n: 2, state: "attached", step: "Installing dependencies" });
  assert.equal(computeStation(input({ state: "preparing", desk: { n: 1, state: "attached", step: "Starting web" } }))?.text, "Station 1 · starting web");
  assert.equal(computeStation(input({ state: "sending", thread: null, desk: { n: 1, state: "attached", step: null } }))?.text, "Sending to T3");
  // Parked while it waits for its owner: the line says so. With a message on its way, it waits for its station.
  assert.equal(computeStation(input({ state: "review", tries: 2, desk: { n: 1, state: "parked", step: null } }))?.text, "Try 2 is ready · parked");
  const back = computeStation(input({ state: "review", tries: 1, desk: { n: 3, state: "waiting", step: null } }));
  assert.equal(back?.phase, "queued");
  assert.equal(back?.text, "Waiting for station 3");
  // No desk: the station line is what it was before stations, with no desk field at all.
  assert.equal("desk" in (computeStation(input({ state: "working" })) ?? {}), false);
});
