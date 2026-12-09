// A git killed while writing vibeboard's own index leaves <git dir>/vibeboard-index.lock behind. The git state
// then read "unknown" for good; now a lock older than STALE_LOCK_MS is removed, and a fresh one (a live git) is not.
import assert from "node:assert/strict";
import { existsSync, utimesSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { test } from "node:test";
import { GitServiceImpl, STALE_LOCK_MS } from "../../../src/board/git.ts";
import { createTempRepo } from "../../helpers/ctx.ts";
import { gitIn, isolateGit } from "../../helpers/git.ts";

isolateGit();

test("a stale lock on vibeboard's index is removed and the git state reads; a fresh lock is left to its git", async () => {
  const repo = createTempRepo({ "a.txt": "a\n" });
  try {
    const root = repo.root;
    writeFileSync(join(root, "a.txt"), "changed\n");
    const lock = gitIn(root, "rev-parse", "--path-format=absolute", "--git-path", "vibeboard-index.lock");
    const git = () => new GitServiceImpl({ project: () => ({ root }) as never, apps: () => null, affectedScreens: () => [] });

    // Fresh: another git may be writing the index right now, so it stays and this read is unknown.
    writeFileSync(lock, "");
    const busy = await git().computeState(root, null, root);
    assert.equal(busy.quality, "unknown");
    assert.ok(existsSync(lock));

    // Left over from a git that died: removed, and the state reads (the edit shows as dirty).
    const old = (Date.now() - STALE_LOCK_MS - 60_000) / 1000;
    utimesSync(lock, old, old);
    const state = await git().computeState(root, null, root);
    assert.equal(state.quality, "ok");
    assert.equal(state.dirty, true);
    assert.ok(!existsSync(lock));
  } finally {
    repo.cleanup();
  }
});
