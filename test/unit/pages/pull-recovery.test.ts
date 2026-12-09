// Pull recovery on real scratch repos (docs/plans/core-flow-redesign.md, decisions 25 and 26): a failed pull is classified
// from the repository (local edits in the way, untracked files in the way, diverged, network), stash mode pulls and
// reapplies the edits (restored when the pull fails, stashKept when they clash), and merge and rebase need confirm.
import assert from "node:assert/strict";
import { test } from "node:test";
import { classifyPull, pull, workingStatus } from "../../../src/pages/gitwork.ts";
import { edit, scratch, TWENTY } from "../../helpers/gitfix.ts";
import { rejects } from "../../helpers/git.ts";

test("pull blocked by local edits: classified local-changes with the files in the way, nothing moved", async () => {
  const s = scratch();
  try {
    s.remote({ "src/app.ts": edit(1, "remote first line") });
    s.write("src/app.ts", edit(20, "my last line"));
    s.write("notes.txt", "mine\n");
    const head = s.git("rev-parse", "HEAD");
    const r = await pull(s.ctx, s.project, await s.wc());
    assert.equal(r.ok, false);
    assert.equal(r.pull?.kind, "local-changes");
    assert.deepEqual(r.pull?.files, ["src/app.ts"]);
    assert.equal(r.pull?.behind, 1);
    assert.equal(r.pull?.upstream, "origin/main");
    assert.equal(s.git("rev-parse", "HEAD"), head);
  } finally {
    s.cleanup();
  }
});

test("stash, pull and reapply: the branch is updated and the edits (untracked too) are back", async () => {
  const s = scratch();
  try {
    s.remote({ "src/app.ts": edit(1, "remote first line") });
    s.write("src/app.ts", edit(20, "my last line"));
    s.write("notes.txt", "mine\n");
    const r = await pull(s.ctx, s.project, await s.wc(), { mode: "stash" });
    assert.equal(r.ok, true, r.output);
    assert.equal(r.stashKept, undefined);
    assert.equal(s.git("rev-parse", "HEAD"), s.git("rev-parse", "origin/main"));
    const lines = s.read("src/app.ts").split("\n");
    assert.equal(lines[0], "remote first line");
    assert.equal(lines[19], "my last line");
    assert.equal(s.read("notes.txt"), "mine\n");
    assert.equal(r.status.stashes, 0);
    assert.equal(s.git("stash", "list"), "");
  } finally {
    s.cleanup();
  }
});

test("stash mode with edits that clash with the pull: ok, the stash is kept and the file is conflicted", async () => {
  const s = scratch();
  try {
    s.remote({ "src/app.ts": edit(5, "remote five") });
    s.write("src/app.ts", edit(5, "my five"));
    const r = await pull(s.ctx, s.project, await s.wc(), { mode: "stash" });
    assert.equal(r.ok, true);
    assert.equal(r.stashKept, true);
    assert.equal(r.status.stashes, 1);
    assert.equal(s.git("rev-parse", "HEAD"), s.git("rev-parse", "origin/main"));
    assert.equal(r.status.files.find((f) => f.path === "src/app.ts")?.conflicted, true);
    assert.match(s.read("src/app.ts"), /<<<<<<<[\s\S]*remote five[\s\S]*=======[\s\S]*my five[\s\S]*>>>>>>>/);
  } finally {
    s.cleanup();
  }
});

test("stash mode with nothing to stash is a plain pull", async () => {
  const s = scratch();
  try {
    s.remote({ "README.md": "# changed\n" });
    const r = await pull(s.ctx, s.project, await s.wc(), { mode: "stash" });
    assert.equal(r.ok, true, r.output);
    assert.equal(s.read("README.md"), "# changed\n");
    assert.equal(r.status.stashes, 0);
  } finally {
    s.cleanup();
  }
});

test("untracked files in the way are classified, and stash mode (with untracked) moves them aside and back", async () => {
  const s = scratch();
  try {
    s.remote({ "new.txt": "from remote\n" });
    s.write("new.txt", "mine\n");
    const failed = await pull(s.ctx, s.project, await s.wc());
    assert.equal(failed.ok, false);
    assert.equal(failed.pull?.kind, "untracked-in-way");
    assert.deepEqual(failed.pull?.files, ["new.txt"]);
    // Reapplying would clash with the pulled file: the stash is kept, and the pull itself worked.
    const r = await pull(s.ctx, s.project, await s.wc(), { mode: "stash" });
    assert.equal(r.ok, true, r.output);
    assert.equal(r.stashKept, true);
    assert.equal(s.read("new.txt"), "from remote\n");
    assert.equal(r.status.stashes, 1);
  } finally {
    s.cleanup();
  }
});

test("diverged: classified with ahead and behind; merge and rebase are refused without confirm; stash mode puts the edits back", async () => {
  const s = scratch();
  try {
    s.remote({ "README.md": "# remote\n" });
    s.write("src/app.ts", edit(3, "local three"));
    s.git("commit", "-q", "-am", "local commit");
    s.write("notes.txt", "uncommitted\n");
    const wc = await s.wc();
    const head = s.git("rev-parse", "HEAD");

    const failed = await pull(s.ctx, s.project, wc);
    assert.equal(failed.pull?.kind, "diverged");
    assert.deepEqual([failed.pull?.ahead, failed.pull?.behind], [1, 1]);

    await rejects(pull(s.ctx, s.project, wc, { mode: "rebase" }), 400, "confirm_required");
    await rejects(pull(s.ctx, s.project, wc, { mode: "merge" }), 400, "confirm_required");
    assert.equal(s.git("rev-parse", "HEAD"), head);

    const stashed = await pull(s.ctx, s.project, wc, { mode: "stash" });
    assert.equal(stashed.ok, false);
    assert.equal(stashed.restored, true);
    assert.equal(stashed.pull?.kind, "diverged");
    assert.equal(s.read("notes.txt"), "uncommitted\n");
    assert.equal(stashed.status.stashes, 0);

    s.git("stash", "-q", "-u");
    const rebased = await pull(s.ctx, s.project, wc, { mode: "rebase", confirm: true });
    assert.equal(rebased.ok, true, rebased.output);
    assert.equal(s.git("rev-list", "--merges", "--count", "HEAD"), "0");
    assert.deepEqual([rebased.status.ahead, rebased.status.behind], [1, 0]);
    assert.equal(s.read("README.md"), "# remote\n");
  } finally {
    s.cleanup();
  }
});

test("merge with confirm makes a merge commit", async () => {
  const s = scratch();
  try {
    s.remote({ "README.md": "# remote\n" });
    s.write("src/app.ts", edit(3, "local three"));
    s.git("commit", "-q", "-am", "local commit");
    const r = await pull(s.ctx, s.project, await s.wc(), { mode: "merge", confirm: true });
    assert.equal(r.ok, true, r.output);
    assert.equal(s.git("rev-list", "--merges", "--count", "HEAD"), "1");
    assert.equal(r.pull, undefined);
  } finally {
    s.cleanup();
  }
});

test("an unreachable remote is classified network from git's text; auth from its text; anything else is other", async () => {
  const s = scratch();
  try {
    s.git("remote", "set-url", "origin", "http://127.0.0.1:1/x.git");
    const r = await pull(s.ctx, s.project, await s.wc());
    assert.equal(r.ok, false);
    assert.equal(r.pull?.kind, "network", r.output);
    const status = await workingStatus(s.ctx, s.project, await s.wc());
    assert.equal((await classifyPull(s.root, "fatal: Authentication failed for 'https://github.com/x/y.git/'", status)).kind, "auth");
    assert.equal((await classifyPull(s.root, "fatal: could not read Username for 'https://github.com': terminal prompts disabled", status)).kind, "auth");
    assert.equal((await classifyPull(s.root, "something odd", status)).kind, "other");
  } finally {
    s.cleanup();
  }
});

test("pull mode is validated", async () => {
  const s = scratch();
  try {
    await rejects(pull(s.ctx, s.project, await s.wc(), { mode: "force" as never }), 400, "invalid_body");
    assert.equal(s.read("src/app.ts"), TWENTY);
  } finally {
    s.cleanup();
  }
});
