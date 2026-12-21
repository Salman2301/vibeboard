// readHead and readRef answer what git answers, from git's files: branches, packed refs, detached heads, worktrees.
import assert from "node:assert/strict";
import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { test } from "node:test";
import { readHead, readRef } from "../../../src/core/git-head.ts";
import { createTempRepo } from "../../helpers/ctx.ts";

test("the head of a checkout is what git says: on a branch, packed, detached and in a worktree", () => {
  const repo = createTempRepo();
  const tree = join(mkdtempSync(join(tmpdir(), "vibeboard-wt-")), "w");
  try {
    const first = repo.git("rev-parse", "HEAD");
    assert.deepEqual(readHead(repo.root), { sha: first, branch: "main" });

    repo.git("checkout", "-q", "-b", "feat/deep/name");
    repo.write("a.txt", "a");
    repo.git("add", "-A");
    repo.git("commit", "-q", "-m", "second");
    const second = repo.git("rev-parse", "HEAD");
    assert.deepEqual(readHead(repo.root), { sha: second, branch: "feat/deep/name" });

    repo.git("pack-refs", "--all");
    assert.deepEqual(readHead(repo.root), { sha: second, branch: "feat/deep/name" });
    assert.equal(readRef(repo.root, "refs/heads/main"), first);
    assert.equal(readRef(repo.root, "refs/heads/deep/name"), null, "the end of another branch's name is not a branch");

    repo.git("worktree", "add", "-q", tree, "main");
    assert.deepEqual(readHead(tree), { sha: first, branch: "main" });
    assert.equal(readRef(tree, "refs/heads/feat/deep/name"), second);
    repo.git("-C", tree, "checkout", "-q", "--detach", second);
    assert.deepEqual(readHead(tree), { sha: second, branch: null });
  } finally {
    repo.cleanup();
    rmSync(join(tree, ".."), { recursive: true, force: true });
  }
});

test("a branch without a commit has no sha, and what is not a checkout's top folder is left to git", () => {
  const repo = createTempRepo({ "src/a.txt": "a" });
  try {
    repo.git("checkout", "-q", "--orphan", "empty");
    assert.deepEqual(readHead(repo.root), { sha: null, branch: "empty" });
    assert.equal(readHead(join(repo.root, "src")), undefined);
    assert.equal(readRef(join(repo.root, "src"), "refs/heads/main"), undefined);
  } finally {
    repo.cleanup();
  }
});
