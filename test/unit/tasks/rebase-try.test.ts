// A rebase that keeps the same files: the worktree HEAD moved onto a new base, so the turn makes a new try (Apply
// re-plans against it) instead of refreshing the old try, whose parent is the old base.
import assert from "node:assert/strict";
import { test } from "node:test";
import type { Services } from "../../../src/core/context.ts";
import { owner, taskHarness } from "../../helpers/task-harness.ts";

test("a turn whose HEAD moved but whose files did not makes a new try; the same HEAD again only refreshes it", async () => {
  const h = taskHarness({ captureScope: "app" });
  try {
    const base = h.repo.git("rev-parse", "HEAD");
    const tree = h.repo.git("rev-parse", "HEAD^{tree}");
    // Try 1's snapshot sits on the old base; then main gets a commit and the agent rebases onto it.
    const try1 = h.repo.git("commit-tree", tree, "-p", base, "-m", "try 1");
    h.repo.write("other.txt", "main moved\n");
    h.repo.git("add", "other.txt");
    h.repo.git("commit", "-q", "-m", "main moved");
    const moved = h.repo.git("rev-parse", "HEAD");
    const try2 = h.repo.git("commit-tree", tree, "-p", moved, "-m", "try 2");
    let head = base;
    let snap = try1;
    Object.assign(h.ctx.services.git as Services["git"], {
      state: async () => ({ quality: "ok", head, branch: null, dirty: true, tree: "changed-tree", inputs: {} }),
      snapshot: async () => ({ sha: snap, tree: "changed-tree" }),
    });
    const task = await h.tasks.sendComment("cmt_1", { kind: "new" }, owner);
    h.core.store.updateTask(task.id, { state: "working", worktreePath: h.worktree() });
    await h.tasks.turnEnded(task.id);
    assert.equal(h.tasks.get(task.id).iterations.length, 1);

    h.core.store.updateTask(task.id, { state: "working" });
    await h.tasks.turnEnded(task.id);
    assert.equal(h.tasks.get(task.id).iterations.length, 1, "same HEAD, same files: no new try");

    head = moved;
    snap = try2;
    h.core.store.updateTask(task.id, { state: "working" });
    await h.tasks.turnEnded(task.id);
    assert.equal(h.tasks.get(task.id).iterations.length, 2, "rebased onto a new base: a new try");
  } finally {
    h.cleanup();
  }
});
