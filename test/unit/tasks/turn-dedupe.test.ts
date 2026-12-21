// A turn end is captured once: a run-ended event replayed after a daemon restart is not a new turn, a finished task
// is never captured again, and a checkout on another task's branch is not this task's work.
import assert from "node:assert/strict";
import { test } from "node:test";
import type { Services } from "../../../src/core/context.ts";
import { handledRunKey, Turns } from "../../../src/tasks/turns.ts";
import { owner, taskHarness } from "../../helpers/task-harness.ts";

test("a run end handled before a restart is not captured again by the next daemon", async () => {
  const h = taskHarness({ captureScope: "app" });
  try {
    const task = await h.tasks.sendComment("cmt_1", { kind: "new" }, owner);
    h.core.store.updateTask(task.id, { state: "working", worktreePath: h.worktree() });
    let calls = 0;
    const first = new Turns(h.core);
    first.turnEnded = async () => {
      calls++;
    };
    first.handleRunEnded(task.id, "run-1");
    assert.equal(calls, 1);
    assert.equal(h.core.store.kvGet(handledRunKey(task.id), null), "run-1");

    // The next daemon: a fresh in-memory set, the same event replayed on reconnect.
    const second = new Turns(h.core);
    second.turnEnded = async () => {
      calls++;
    };
    second.handleRunEnded(task.id, "run-1");
    assert.equal(calls, 1, "the replayed run end is skipped");
    second.handleRunEnded(task.id, "run-2");
    assert.equal(calls, 2, "a new run is a new turn");
    await new Promise((resolve) => setImmediate(resolve)); // let each handled run free its turn lease
  } finally {
    h.cleanup();
  }
});

test("a finished task's run end captures nothing", async () => {
  const h = taskHarness({ captureScope: "app" });
  try {
    const task = await h.tasks.sendComment("cmt_1", { kind: "new" }, owner);
    for (const state of ["applied", "discarded", "failed"] as const) {
      h.core.store.updateTask(task.id, { state });
      let calls = 0;
      const turns = new Turns(h.core);
      turns.turnEnded = async () => {
        calls++;
      };
      turns.handleRunEnded(task.id, `run-${state}`);
      assert.equal(calls, 0, `${state}: nothing captured`);
    }
  } finally {
    h.cleanup();
  }
});

test("a turn end whose checkout is on another task's branch records no try and says why", async () => {
  const h = taskHarness({ captureScope: "app" });
  try {
    const head = h.repo.git("rev-parse", "HEAD");
    const tree = h.repo.git("rev-parse", "HEAD^{tree}");
    const snap = h.repo.git("commit-tree", tree, "-p", head, "-m", "try");
    let branch = "vibeboard/other-thread";
    Object.assign(h.ctx.services.git as Services["git"], {
      state: async () => ({ quality: "ok", head, branch, dirty: true, tree: "changed-tree", inputs: {} }),
      snapshot: async () => ({ sha: snap, tree: "changed-tree" }),
    });
    const other = await h.tasks.sendComment("cmt_1", { kind: "new" }, owner);
    h.core.store.updateTask(other.id, { state: "applied", branch: "vibeboard/other-thread" });
    const task = await h.tasks.sendComment("cmt_1", { kind: "new" }, owner);
    h.core.store.updateTask(task.id, { state: "working", worktreePath: h.worktree(), branch: "vibeboard/my-thread" });
    await h.tasks.turnEnded(task.id);
    assert.equal(h.tasks.get(task.id).iterations.length, 0);
    assert.match(h.core.store.task(task.id)?.error ?? "", new RegExp(`on vibeboard/other-thread, the branch of task #${other.number}`));

    branch = "agent-made-branch"; // a branch the agent made itself is still its work
    h.core.store.updateTask(task.id, { state: "working" });
    await h.tasks.turnEnded(task.id);
    assert.equal(h.tasks.get(task.id).iterations.length, 1, "on a branch no other task owns: captured");
  } finally {
    h.cleanup();
  }
});
