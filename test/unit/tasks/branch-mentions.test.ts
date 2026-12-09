import assert from "node:assert/strict";
import { test } from "node:test";
import { branchMentions } from "../../../src/tasks/launch.ts";
test("branch mentions", () => {
  assert.deepEqual(branchMentions("Committed Oct 29 on `fix/2064-prefill-homepage-prompt`; no PR"), ["fix/2064-prefill-homepage-prompt"]);
  assert.deepEqual(branchMentions("see https://github.com/a/b/pull/1 and feat/x-y."), ["feat/x-y"]);
});
