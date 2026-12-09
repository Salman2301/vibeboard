// Where a pin goes by default (web/src/board/model.ts liveTaskForPin): a pin on a live task's try screenshot carries
// on in that task ("Continue the flow with X" on the screen task #10 shot goes to task #10, not a new task #11).
import assert from "node:assert/strict";
import { test } from "node:test";
import type { Comment, Task } from "../../../src/shared/types.ts";
import { liveTaskForPin } from "../../../web/src/board/model.ts";

const task = (id: string, number: number, state: Task["state"]): Task => ({ id, number, state }) as unknown as Task;
const comment = (screenId: string, taskIds: string[], status: Comment["status"] = "open"): Comment => ({ screenId, taskIds, status }) as unknown as Comment;

const tasks = { t10: task("t10", 10, "review"), t9: task("t9", 9, "working"), t8: task("t8", 8, "applied") };

test("a pin on a live task's try screenshot defaults to that task", () => {
  assert.equal(liveTaskForPin("onboarding-start-code", { taskId: "t10" }, [], tasks)?.id, "t10");
  // Even when another live task has an open comment on the screen: the pinned shot says which try it is about.
  assert.equal(liveTaskForPin("onboarding-start-code", { taskId: "t10" }, [comment("onboarding-start-code", ["t9"])], tasks)?.id, "t10");
});

test("a shot of a closed task, or of no task, falls back to the screen's live comment task, else none", () => {
  assert.equal(liveTaskForPin("home", { taskId: "t8" }, [comment("home", ["t9"])], tasks)?.id, "t9");
  assert.equal(liveTaskForPin("home", { taskId: null }, [comment("home", ["t9"])], tasks)?.id, "t9");
  assert.equal(liveTaskForPin("home", null, [comment("home", ["t9"], "resolved")], tasks), null);
  assert.equal(liveTaskForPin("home", { taskId: "t8" }, [], tasks), null);
});
