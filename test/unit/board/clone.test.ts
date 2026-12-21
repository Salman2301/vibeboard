// Add project's "Start from a template": what a pasted repository means, where clones go, and the clone itself
// (remote named upstream, a second try reusing the clone, refusals for a taken folder or nonsense).
import assert from "node:assert/strict";
import { execFileSync } from "node:child_process";
import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { test } from "node:test";
import { cloneRepo, defaultCloneParent, expandHome } from "../../../src/board/clone.ts";
import { APP_TEMPLATES, parseRepoRef } from "../../../src/shared/templates.ts";
import { createTempRepo } from "../../helpers/ctx.ts";
import { identity, isolateGit, rejects } from "../../helpers/git.ts";
import { commitConfigFile } from "../../../src/board/projects.ts";

isolateGit();

test("a pasted GitHub page, owner/repo, git URL or clone command all mean the same repository", () => {
  const want = { url: "https://github.com/remix-run/indie-stack.git", name: "indie-stack" };
  assert.deepEqual(parseRepoRef("remix-run/indie-stack"), want);
  assert.deepEqual(parseRepoRef("https://github.com/remix-run/indie-stack"), want);
  assert.deepEqual(parseRepoRef("https://github.com/remix-run/indie-stack.git"), want);
  assert.deepEqual(parseRepoRef("https://github.com/remix-run/indie-stack/tree/main/app"), want);
  assert.deepEqual(parseRepoRef("github.com/remix-run/indie-stack"), want);
  assert.deepEqual(parseRepoRef("  git clone https://github.com/remix-run/indie-stack.git  "), want);
  assert.deepEqual(parseRepoRef("git@github.com:remix-run/indie-stack.git"), { url: "git@github.com:remix-run/indie-stack.git", name: "indie-stack" });
  assert.deepEqual(parseRepoRef("https://gitlab.com/group/sub/app.git"), { url: "https://gitlab.com/group/sub/app.git", name: "app" });
});

test("text that is not a repository, or an option in disguise, is refused", () => {
  for (const bad of ["", "hello world", "--upload-pack=touch /tmp/x", "https://github.com/onlyowner", "file:///etc", "javascript:alert(1)"]) assert.equal(parseRepoRef(bad), null, bad);
});

test("every template has a clonable GitHub URL and a unique id", () => {
  const ids = new Set(APP_TEMPLATES.map((t) => t.id));
  assert.equal(ids.size, APP_TEMPLATES.length);
  for (const t of APP_TEMPLATES) assert.ok(parseRepoRef(t.repo), t.repo);
});

test("clones go next to most of the owner's projects, never into vibeboard's data folder", () => {
  assert.equal(defaultCloneParent(["/u/work/a", "/u/work/b", "/u/other/c", "/u/.vibeboard/demo/pulse"], "/u/.vibeboard", "/u"), "/u/work");
  assert.equal(defaultCloneParent(["/u/.vibeboard/demo/pulse"], "/u/.vibeboard", "/u"), "/u/vibeboard-apps");
  assert.equal(expandHome("~/x", "/u"), "/u/x");
});

test("a repository is cloned with its remote named upstream, and a second clone of it returns the first", async () => {
  const source = createTempRepo({ "package.json": '{"name":"app"}\n' });
  const parent = mkdtempSync(join(tmpdir(), "vibeboard-clones-"));
  try {
    const first = await cloneRepo(source.root, parent);
    assert.equal(first.existed, false);
    assert.equal(first.root, join(parent, source.root.split("/").pop() as string));
    const remotes = execFileSync("git", ["remote"], { cwd: first.root, encoding: "utf8" }).trim();
    assert.equal(remotes, "upstream", "no origin: vibeboard never pushes to someone else's repo");
    const again = await cloneRepo(source.root, parent);
    assert.equal(again.existed, true);
    assert.equal(again.root, first.root);
  } finally {
    source.cleanup();
    rmSync(parent, { recursive: true, force: true });
  }
});

test("a taken folder, a relative folder or a path that is not a repo is refused before cloning", async () => {
  const source = createTempRepo();
  const parent = mkdtempSync(join(tmpdir(), "vibeboard-clones-"));
  try {
    const name = source.root.split("/").pop() as string;
    mkdirSync(join(parent, name));
    writeFileSync(join(parent, name, "notes.txt"), "mine\n");
    await rejects(cloneRepo(source.root, parent), 409, "clone_exists");
    await rejects(cloneRepo(source.root, "relative/folder"), 400, "bad_parent");
    await rejects(cloneRepo(parent, parent), 400, "bad_repo");
    await rejects(cloneRepo("not a repo", parent), 400, "bad_repo");
  } finally {
    source.cleanup();
    rmSync(parent, { recursive: true, force: true });
  }
});

test("Add project's commit of vibeboard.config.json commits that file alone, and does nothing when it is committed", async () => {
  const repo = createTempRepo();
  try {
    identity(repo.root);
    repo.git("config", "commit.gpgsign", "false");
    repo.write("vibeboard.config.json", '{ "version": 1 }\n');
    repo.write("notes.txt", "mine, not staged\n");
    await commitConfigFile(repo.root);
    assert.equal(repo.git("log", "-1", "--format=%s"), "Add vibeboard config");
    assert.equal(repo.git("show", "--name-only", "--format=", "HEAD"), "vibeboard.config.json");
    assert.equal(repo.git("status", "--porcelain"), "?? notes.txt");
    const head = repo.git("rev-parse", "HEAD");
    await commitConfigFile(repo.root);
    assert.equal(repo.git("rev-parse", "HEAD"), head);
  } finally {
    repo.cleanup();
  }
});
