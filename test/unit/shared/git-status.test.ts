// groupFiles sorts a working tree's files the way `git status` shows them.
import assert from "node:assert/strict";
import { test } from "node:test";
import { groupFiles } from "../../../src/shared/git-status.ts";
import type { WorkingFile } from "../../../src/shared/types.ts";

const file = (path: string, over: Partial<WorkingFile> = {}): WorkingFile => ({
  screens: [],
  path,
  origPath: null,
  staged: null,
  unstaged: null,
  untracked: false,
  conflicted: false,
  conflict: null,
  submodule: null,
  ...over,
});

test("each file lands in its group, in the order given", () => {
  const files = [
    file("b.ts", { staged: "modified" }),
    file("new.txt", { untracked: true }),
    file("a.ts", { unstaged: "modified" }),
    file("merge.ts", { conflicted: true, conflict: "both modified" }),
    file("c.ts", { staged: "added" }),
  ] as WorkingFile[];
  const groups = groupFiles(files);
  assert.deepEqual(groups.staged.map((f) => f.path), ["b.ts", "c.ts"]);
  assert.deepEqual(groups.unstaged.map((f) => f.path), ["a.ts"]);
  assert.deepEqual(groups.untracked.map((f) => f.path), ["new.txt"]);
  assert.deepEqual(groups.conflicted.map((f) => f.path), ["merge.ts"]);
});

test("a file staged and edited again is in both staged and unstaged; conflicts and untracked files are in one group only", () => {
  const both = file("both.ts", { staged: "modified", unstaged: "modified" });
  const conflicted = file("x.ts", { conflicted: true, staged: "modified", unstaged: "modified" });
  const groups = groupFiles([both, conflicted] as WorkingFile[]);
  assert.deepEqual(groups.staged, [both]);
  assert.deepEqual(groups.unstaged, [both]);
  assert.deepEqual(groups.conflicted, [conflicted]);
  assert.deepEqual(groupFiles([]), { conflicted: [], staged: [], unstaged: [], untracked: [] });
});
