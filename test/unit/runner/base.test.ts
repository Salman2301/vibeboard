// The warm-up's base: the latest main, fetched from its upstream remote into vibeboard's own ref; the local branch
// when it already contains that tip; the local tip (with a note) when the fetch fails or there is no remote; an
// error when there is no such branch at all. The owner's branches, remote-tracking refs and tree are never written.
import assert from "node:assert/strict";
import { execFileSync } from "node:child_process";
import { existsSync, mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { test } from "node:test";
import { baseRef, resolveBase } from "../../../src/runner/base.ts";
import { realProcesses } from "../../../src/runner/procs.ts";
import { createTempRepo } from "../../helpers/ctx.ts";
import { gitIn, identity, isolateGit } from "../../helpers/git.ts";

isolateGit();

/** An upstream repo and a clone of it (origin, main tracking origin/main). */
function cloned() {
  const upstream = createTempRepo({ "app.ts": "export const v = 1;\n" });
  const dir = mkdtempSync(join(tmpdir(), "vibeboard-base-"));
  const root = join(dir, "clone");
  execFileSync("git", ["clone", "-q", upstream.root, root], { env: process.env, stdio: "ignore" });
  identity(root);
  return {
    upstream,
    root,
    refs: () => gitIn(root, "for-each-ref", "--format=%(refname) %(objectname)", "refs/heads", "refs/remotes"),
    cleanup: () => (upstream.cleanup(), rmSync(dir, { recursive: true, force: true })),
  };
}

const resolve = (root: string, branch = "main") => resolveBase({ procs: realProcesses, root, projectId: "prj_1", branch });

test("fetch ok: the remote's tip, in vibeboard's own ref; the owner's refs and tree untouched", async () => {
  const r = cloned();
  try {
    r.upstream.write("app.ts", "export const v = 2;\n");
    r.upstream.git("commit", "-qam", "two");
    const tip = r.upstream.git("rev-parse", "HEAD");
    const before = r.refs();
    const base = await resolve(r.root);
    assert.deepEqual(base, { branch: "main", sha: tip, source: "remote", note: null });
    assert.equal(gitIn(r.root, "rev-parse", baseRef("prj_1")), tip);
    assert.equal(r.refs(), before, "no local branch or remote-tracking ref moved");
    assert.equal(gitIn(r.root, "status", "--porcelain"), "");
    assert.equal(existsSync(join(r.root, ".git", "FETCH_HEAD")), false);
  } finally {
    r.cleanup();
  }
});

test("local main already contains the fetched tip: the local tip", async () => {
  const r = cloned();
  try {
    r.upstream.write("app.ts", "export const v = 2;\n");
    r.upstream.git("commit", "-qam", "two");
    gitIn(r.root, "pull", "-q", "--ff-only");
    gitIn(r.root, "commit", "-q", "--allow-empty", "-m", "local work");
    const local = gitIn(r.root, "rev-parse", "HEAD");
    const base = await resolve(r.root);
    assert.equal(base.sha, local);
    assert.equal(base.source, "local");
  } finally {
    r.cleanup();
  }
});

test("the fetch fails: the local tip with a note", async () => {
  const r = cloned();
  try {
    gitIn(r.root, "remote", "set-url", "origin", join(tmpdir(), "vibeboard-no-such-remote"));
    const local = gitIn(r.root, "rev-parse", "main");
    const base = await resolve(r.root);
    assert.deepEqual(base, { branch: "main", sha: local, source: "local", note: "could not fetch origin: using local main" });
  } finally {
    r.cleanup();
  }
});

test("no remote: the local tip with a note; no such branch anywhere: an error with the reason", async () => {
  const repo = createTempRepo();
  const r = cloned();
  try {
    const base = await resolve(repo.root);
    assert.equal(base.sha, repo.git("rev-parse", "main"));
    assert.equal(base.note, "no remote to fetch from: using local main");
    await assert.rejects(resolve(r.root, "release"), /No branch release to warm at/);
    await assert.rejects(resolve(repo.root, "--upload-pack=x"), /not a branch name/);
  } finally {
    repo.cleanup();
    r.cleanup();
  }
});
