// A /work/task-N address names a thread; other work and explore pages name nothing.
import assert from "node:assert/strict";
import { test } from "node:test";
import { taskOfWorkSlug } from "../../../web/src/board/model.ts";

test("a work page address task-N gives the thread number; other pages give null", () => {
  assert.equal(taskOfWorkSlug({ kind: "work", slug: "task-3" }), 3);
  assert.equal(taskOfWorkSlug({ kind: "work", slug: "pr-3" }), null);
  assert.equal(taskOfWorkSlug({ kind: "explore", slug: "task-3" }), null);
  assert.equal(taskOfWorkSlug({ kind: "work", slug: "task-3-2" }), null);
});
