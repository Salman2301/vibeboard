// The git output parsers (src/board/git-parse.ts) against real output from temp repos built into each state:
// upstream ahead/behind and gone, renames, conflicts, dirty submodules, locked/detached/prunable worktrees,
// stashes with and without untracked files, submodule status, local and remote branches.
import assert from "node:assert/strict";
import { mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { test } from "node:test";
import { GitServiceImpl, runGit } from "../../../src/board/git.ts";
import {
  BRANCH_FORMAT,
  BRANCH_REFS,
  STASH_FORMAT,
  parseBranches,
  parsePorcelainV2,
  parseStashList,
  parseSubmoduleStatus,
  parseWorktrees,
  submoduleChange,
  workingFiles,
} from "../../../src/board/git-parse.ts";
import { createTempRepo, type TempRepo } from "../../helpers/ctx.ts";
import { addSubmodule, addWorktree, gitIn, identity, isolateGit } from "../../helpers/git.ts";

isolateGit();

/** git's raw stdout (NULs, leading spaces and all): what the parsers get in production. */
async function raw(cwd: string, ...args: string[]): Promise<string> {
  const r = await runGit(cwd, args);
  assert.equal(r.code, 0, r.stderr);
  return r.stdout;
}

const status = async (cwd: string) => parsePorcelainV2(await raw(cwd, "status", "--porcelain=v2", "-z", "--branch", "--untracked-files=all"));

/** A repo with a bare origin at <dir>/origin.git that has its main branch; `dir` holds both (and anything else). */
function withOrigin(files?: Record<string, string>): { repo: TempRepo; dir: string; origin: string; cleanup: () => void } {
  const repo = createTempRepo(files);
  const dir = mkdtempSync(join(tmpdir(), "vibeboard-origin-"));
  const origin = join(dir, "origin.git");
  gitIn(dir, "clone", "-q", "--bare", repo.root, origin);
  repo.git("remote", "add", "origin", origin);
  repo.git("fetch", "-q", "origin");
  repo.git("branch", "-q", "-u", "origin/main");
  return { repo, dir, origin, cleanup: () => (repo.cleanup(), rmSync(dir, { recursive: true, force: true })) };
}

/** A commit on origin's main made from another clone (the repo is then behind once it fetches). */
function pushFromElsewhere(dir: string, origin: string, file: string): void {
  const other = join(dir, `other-${file}`);
  gitIn(dir, "clone", "-q", origin, other);
  writeFileSync(join(other, file), "theirs\n");
  gitIn(other, "add", "-A");
  gitIn(other, "commit", "-q", "-m", `theirs ${file}`);
  gitIn(other, "push", "-q", "origin", "main");
}

const commitAll = (cwd: string, message: string) => (gitIn(cwd, "add", "-A"), gitIn(cwd, "commit", "-q", "-m", message));

// ------------------------------------------------------------------ status

test("porcelain v2: upstream and ahead/behind, a rename, conflicts, dirty submodules and untracked files with spaces", async () => {
  const o = withOrigin({ "a.txt": "a\n", "r.txt": "r\n", "keep.txt": "k\n" });
  const subs: { cleanup: () => void }[] = [];
  try {
    const root = o.repo.root;
    // The merge below runs through runGit (the code under test), which reads the repo's identity: CI has none.
    identity(root);
    subs.push(addSubmodule(root, "libs/my ui", { "ui.txt": "ui\n" }));
    subs.push(addSubmodule(root, "libs/other", { "o.txt": "o\n" }));
    // A conflict: both sides change a.txt and add both.txt.
    gitIn(root, "checkout", "-q", "-b", "side");
    o.repo.write("a.txt", "side\n");
    o.repo.write("both.txt", "side\n");
    commitAll(root, "side");
    gitIn(root, "checkout", "-q", "main");
    o.repo.write("a.txt", "main\n");
    o.repo.write("both.txt", "main\n");
    commitAll(root, "main");
    pushFromElsewhere(o.dir, o.origin, "theirs.txt");
    gitIn(root, "fetch", "-q", "origin");
    assert.equal((await runGit(root, ["merge", "side"])).code, 1);
    gitIn(root, "mv", "r.txt", "r 2.txt");
    // Submodules: tracked edits in one; a new commit plus an untracked file in the other.
    writeFileSync(join(root, "libs/my ui/ui.txt"), "edited\n");
    writeFileSync(join(root, "libs/other/o.txt"), "next\n");
    commitAll(join(root, "libs/other"), "inside");
    writeFileSync(join(root, "libs/other/scratch.txt"), "x\n");
    writeFileSync(join(root, "new file.txt"), "new\n");

    const s = await status(root);
    const [behind, ahead] = gitIn(root, "rev-list", "--left-right", "--count", "origin/main...HEAD").split(/\s+/).map(Number);
    assert.deepEqual([ahead, behind], [3, 1]);
    assert.equal(s.head, gitIn(root, "rev-parse", "HEAD"));
    assert.equal(s.branch, "main");
    assert.equal(s.upstream, "origin/main");
    assert.equal(s.ahead, 3);
    assert.equal(s.behind, 1);

    const byPath = new Map(s.entries.map((e) => [e.path, e]));
    assert.deepEqual(byPath.get("r 2.txt"), { type: "renamed", x: "R", y: ".", sub: "N...", path: "r 2.txt", origPath: "r.txt" });
    assert.deepEqual(byPath.get("a.txt"), { type: "unmerged", x: "U", y: "U", sub: "N...", path: "a.txt", origPath: null });
    assert.deepEqual(byPath.get("both.txt"), { type: "unmerged", x: "A", y: "A", sub: "N...", path: "both.txt", origPath: null });
    assert.deepEqual(byPath.get("new file.txt"), { type: "untracked", x: "?", y: "?", sub: "N...", path: "new file.txt", origPath: null });
    assert.deepEqual(byPath.get("libs/my ui"), { type: "changed", x: ".", y: "M", sub: "S.M.", path: "libs/my ui", origPath: null });
    assert.deepEqual(byPath.get("libs/other"), { type: "changed", x: ".", y: "M", sub: "SC.U", path: "libs/other", origPath: null });
    assert.deepEqual(submoduleChange(byPath.get("libs/my ui")!.sub), { commit: false, tracked: true, untracked: false });
    assert.deepEqual(submoduleChange(byPath.get("libs/other")!.sub), { commit: true, tracked: false, untracked: true });
    assert.equal(submoduleChange(byPath.get("a.txt")!.sub), null);
    // Untracked files inside a submodule are its business: only its sub field says so.
    assert.ok(![...byPath.keys()].some((p) => p.includes("scratch")));
    // Existing callers keep their view: an unmerged file is an unstaged modification.
    assert.ok(workingFiles(s.entries).some((f) => f.path === "a.txt" && f.kind === "modified" && f.where === "unstaged"));
    // The state computation's flags hide dirt inside submodules, as before.
    const ignored = parsePorcelainV2(await raw(root, "status", "--porcelain=v2", "-z", "--branch", "--untracked-files=all", "--ignore-submodules=dirty"));
    assert.equal(ignored.entries.find((e) => e.path === "libs/my ui"), undefined);
    assert.equal(ignored.entries.find((e) => e.path === "libs/other")?.sub, "SC..");
  } finally {
    for (const s of subs) s.cleanup();
    o.cleanup();
  }
});

test("porcelain v2: a gone upstream, no upstream, a detached HEAD and an unborn branch have no ahead/behind", async () => {
  const o = withOrigin();
  const wts: { cleanup: () => void }[] = [];
  const unborn = mkdtempSync(join(tmpdir(), "vibeboard-unborn-"));
  try {
    const root = o.repo.root;
    gitIn(root, "branch", "-q", "gone");
    gitIn(root, "push", "-q", "-u", "origin", "gone");
    gitIn(root, "push", "-q", "origin", "--delete", "gone");
    gitIn(root, "fetch", "-q", "--prune", "origin");
    const gone = addWorktree(root, "gone", { existing: true });
    wts.push(gone);
    assert.deepEqual(await status(gone.path).then(({ branch, upstream, ahead, behind }) => ({ branch, upstream, ahead, behind })), { branch: "gone", upstream: "origin/gone", ahead: null, behind: null });

    const plain = addWorktree(root, "plain");
    wts.push(plain);
    assert.deepEqual(await status(plain.path).then(({ branch, upstream, ahead }) => ({ branch, upstream, ahead })), { branch: "plain", upstream: null, ahead: null });

    const detached = addWorktree(root, null);
    wts.push(detached);
    const d = await status(detached.path);
    assert.equal(d.branch, null);
    assert.equal(d.head, gitIn(root, "rev-parse", "HEAD"));
    assert.equal(d.upstream, null);

    // In sync with the upstream: 0 and 0, not null.
    assert.deepEqual(await status(root).then(({ ahead, behind }) => ({ ahead, behind })), { ahead: 0, behind: 0 });

    gitIn(unborn, "init", "-q", "-b", "trunk");
    const u = await status(unborn);
    assert.deepEqual({ head: u.head, branch: u.branch, upstream: u.upstream, entries: u.entries }, { head: null, branch: "trunk", upstream: null, entries: [] });
  } finally {
    for (const w of wts) w.cleanup();
    rmSync(unborn, { recursive: true, force: true });
    o.cleanup();
  }
});

// ------------------------------------------------------------------ worktrees

test("worktree list: the main checkout first, then locked (with and without a reason), detached, prunable; a bare repo; an unborn branch", async () => {
  const o = withOrigin();
  const wts: { cleanup: () => void }[] = [];
  try {
    const root = o.repo.root;
    const locked = addWorktree(root, "locked-one", { lock: "on a USB\ndrive" });
    wts.push(locked);
    const plainLock = addWorktree(root, "locked-two", { lock: true });
    wts.push(plainLock);
    const detached = addWorktree(root, null, { from: "HEAD" });
    wts.push(detached);
    const prunable = addWorktree(root, "prunable");
    rmSync(prunable.path, { recursive: true, force: true });
    wts.push(prunable);

    const list = parseWorktrees(await raw(root, "worktree", "list", "--porcelain", "-z"));
    const head = gitIn(root, "rev-parse", "HEAD");
    const realRoot = gitIn(root, "rev-parse", "--show-toplevel");
    assert.deepEqual(list[0], { path: realRoot, head, branch: "main", detached: false, locked: null, prunable: null, bare: false });
    const at = (path: string) => list.find((w) => w.path === path);
    assert.deepEqual(at(locked.path), { path: locked.path, head, branch: "locked-one", detached: false, locked: "on a USB\ndrive", prunable: null, bare: false });
    assert.equal(at(plainLock.path)?.locked, "locked");
    assert.deepEqual(at(detached.path), { path: detached.path, head, branch: null, detached: true, locked: null, prunable: null, bare: false });
    assert.match(at(prunable.path)?.prunable ?? "", /gitdir file points to non-existent location/);
    assert.equal(at(prunable.path)?.branch, "prunable");

    // The git service answers the same, typed.
    const git = new GitServiceImpl({ project: () => ({ root }) as never, apps: () => null, affectedScreens: () => [] });
    assert.deepEqual(await git.worktrees(root), list);

    assert.deepEqual(parseWorktrees(await raw(o.origin, "worktree", "list", "--porcelain", "-z")), [
      { path: gitIn(o.origin, "rev-parse", "--absolute-git-dir"), head: null, branch: null, detached: false, locked: null, prunable: null, bare: true },
    ]);

    // A repo without a commit: git prints the null id as HEAD, the parser says "no commit".
    const fresh = join(o.dir, "fresh");
    gitIn(o.dir, "init", "-q", "-b", "trunk", fresh);
    assert.deepEqual(parseWorktrees(await raw(fresh, "worktree", "list", "--porcelain", "-z")), [
      { path: gitIn(fresh, "rev-parse", "--show-toplevel"), head: null, branch: "trunk", detached: false, locked: null, prunable: null, bare: false },
    ]);
  } finally {
    for (const w of wts) w.cleanup();
    o.cleanup();
  }
});

// ------------------------------------------------------------------ stashes

test("stash list: by sha and index, the branch each was made on (none when detached), parents with -u", async () => {
  const repo = createTempRepo({ "a.txt": "a\n" });
  const wts: { cleanup: () => void }[] = [];
  try {
    const root = repo.root;
    assert.deepEqual(parseStashList(await raw(root, "stash", "list", `--format=${STASH_FORMAT}`)), []);
    repo.write("a.txt", "one\n");
    gitIn(root, "stash", "push", "-q");
    repo.write("a.txt", "two\n");
    repo.write("untracked.txt", "u\n");
    gitIn(root, "stash", "push", "-q", "-u", "-m", "with: untracked");
    // refs/stash is shared by every worktree: a stash from a detached one lands in the same list.
    const detached = addWorktree(root, null);
    wts.push(detached);
    writeFileSync(join(detached.path, "a.txt"), "detached\n");
    gitIn(detached.path, "stash", "push", "-q");
    gitIn(root, "checkout", "-q", "-b", "fix/x");
    repo.write("a.txt", "three\n");
    gitIn(root, "stash", "push", "-q", "-m", "on a branch");

    const list = parseStashList(await raw(root, "stash", "list", `--format=${STASH_FORMAT}`));
    const head = gitIn(root, "rev-parse", "HEAD");
    assert.deepEqual(
      list.map((s) => ({ index: s.index, branch: s.branch, message: s.message, parents: s.parents.length })),
      [
        { index: 0, branch: "fix/x", message: "On fix/x: on a branch", parents: 2 },
        { index: 1, branch: null, message: `WIP on (no branch): ${head.slice(0, 7)} initial`, parents: 2 },
        { index: 2, branch: "main", message: "On main: with: untracked", parents: 3 },
        { index: 3, branch: "main", message: `WIP on main: ${head.slice(0, 7)} initial`, parents: 2 },
      ],
    );
    list.forEach((s, n) => {
      assert.equal(s.sha, gitIn(root, "rev-parse", `stash@{${n}}`));
      assert.equal(s.parents[0], head);
      assert.ok(!Number.isNaN(Date.parse(s.createdAt)), s.createdAt);
    });
    // The untracked part is the third parent.
    assert.equal(gitIn(root, "ls-tree", "--name-only", list[2].parents[2]), "untracked.txt");
  } finally {
    for (const w of wts) w.cleanup();
    repo.cleanup();
  }
});

// ------------------------------------------------------------------ submodules

test("submodule status: clean with a describe, out of sync, uninitialized in a new worktree, a conflict; paths with spaces", async () => {
  const repo = createTempRepo({ "a.txt": "a\n" });
  const cleanups: (() => void)[] = [];
  try {
    const root = repo.root;
    identity(root); // for the merge through runGit below (CI has no git identity)
    const ui = addSubmodule(root, "libs/my ui", { "ui.txt": "ui\n" });
    cleanups.push(ui.cleanup);
    const other = addSubmodule(root, "libs/other", { "o.txt": "o\n" });
    cleanups.push(other.cleanup);
    const read = async (cwd: string) => parseSubmoduleStatus(await raw(cwd, "submodule", "status", "--recursive"));

    const recordedUi = gitIn(root, "rev-parse", "HEAD:libs/my ui");
    assert.deepEqual(await read(root), [
      { path: "libs/my ui", sha: recordedUi, state: "clean", describe: "heads/main" },
      { path: "libs/other", sha: gitIn(root, "rev-parse", "HEAD:libs/other"), state: "clean", describe: "heads/main" },
    ]);

    // A commit inside the submodule that the superproject does not record yet.
    writeFileSync(join(root, "libs/my ui/ui.txt"), "next\n");
    commitAll(join(root, "libs/my ui"), "next");
    const moved = gitIn(join(root, "libs/my ui"), "rev-parse", "HEAD");
    assert.deepEqual((await read(root))[0], { path: "libs/my ui", sha: moved, state: "out-of-sync", describe: "heads/main" });

    // A new worktree does not initialize submodules.
    const wt = addWorktree(root, "fresh");
    cleanups.push(wt.cleanup);
    assert.deepEqual(await read(wt.path), [
      { path: "libs/my ui", sha: recordedUi, state: "uninitialized", describe: null },
      { path: "libs/other", sha: gitIn(root, "rev-parse", "HEAD:libs/other"), state: "uninitialized", describe: null },
    ]);

    // Both sides move libs/other to diverging commits: the merge leaves the gitlink conflicted.
    gitIn(root, "submodule", "update", "-q", "--", "libs/my ui");
    const lib = join(root, "libs/other");
    gitIn(root, "checkout", "-q", "-b", "one");
    writeFileSync(join(lib, "one.txt"), "1\n");
    commitAll(lib, "one");
    commitAll(root, "other at one");
    gitIn(root, "checkout", "-q", "main");
    gitIn(root, "submodule", "update", "-q", "--", "libs/other");
    gitIn(lib, "checkout", "-q", "-b", "two");
    writeFileSync(join(lib, "two.txt"), "2\n");
    commitAll(lib, "two");
    commitAll(root, "other at two");
    assert.equal((await runGit(root, ["merge", "one"])).code, 1);
    const conflicted = (await read(root)).find((s) => s.path === "libs/other");
    assert.deepEqual(conflicted, { path: "libs/other", sha: "0".repeat(40), state: "conflict", describe: null });
  } finally {
    for (const c of cleanups.reverse()) c();
    repo.cleanup();
  }
});

test("submodule status lines: a describe-less commit, a path ending in parentheses, junk lines", () => {
  const sha = "a".repeat(40);
  assert.deepEqual(parseSubmoduleStatus(` ${sha} libs/ui (v1.2-3-gabcdef0)\n+${sha} vendor/x y (heads/main)\n-${sha} old (2019)\n ${sha} bare\n\nfatal: nope\n`), [
    { path: "libs/ui", sha, state: "clean", describe: "v1.2-3-gabcdef0" },
    { path: "vendor/x y", sha, state: "out-of-sync", describe: "heads/main" },
    // Uninitialized ones print no describe: the parentheses are the path's.
    { path: "old (2019)", sha, state: "uninitialized", describe: null },
    { path: "bare", sha, state: "clean", describe: null },
  ]);
});

// ------------------------------------------------------------------ branches

test("branches: local and remote, upstream ahead/behind and gone, the current one and where each is checked out", async () => {
  const o = withOrigin({ "a.txt": "a\n" });
  const wts: { cleanup: () => void }[] = [];
  try {
    const root = o.repo.root;
    gitIn(root, "remote", "set-head", "origin", "main");
    // fix/x: pushed, then one more local commit (ahead 1).
    gitIn(root, "checkout", "-q", "-b", "fix/x");
    o.repo.write("a.txt", "x\n");
    commitAll(root, "fix x: first");
    gitIn(root, "push", "-q", "-u", "origin", "fix/x");
    o.repo.write("a.txt", "x2\n");
    commitAll(root, "fix x: second");
    gitIn(root, "checkout", "-q", "main");
    // main: one commit behind origin/main.
    pushFromElsewhere(o.dir, o.origin, "theirs.txt");
    gitIn(root, "fetch", "-q", "origin");
    // gone: its upstream was deleted on the remote and pruned.
    gitIn(root, "branch", "-q", "gone");
    gitIn(root, "push", "-q", "-u", "origin", "gone");
    gitIn(root, "push", "-q", "origin", "--delete", "gone");
    gitIn(root, "fetch", "-q", "--prune", "origin");
    // side: no upstream, checked out in another worktree.
    const side = addWorktree(root, "side");
    wts.push(side);

    const list = parseBranches(await raw(root, "for-each-ref", `--format=${BRANCH_FORMAT}`, ...BRANCH_REFS));
    const by = new Map(list.map((b) => [b.name, b]));
    assert.deepEqual([...by.keys()].sort(), ["fix/x", "gone", "main", "origin/fix/x", "origin/main", "side"]);
    const realRoot = gitIn(root, "rev-parse", "--show-toplevel");
    assert.deepEqual(by.get("main"), {
      name: "main",
      ref: "refs/heads/main",
      remote: false,
      sha: gitIn(root, "rev-parse", "main"),
      upstream: "origin/main",
      ahead: 0,
      behind: 1,
      gone: false,
      current: true,
      worktree: realRoot,
      date: gitIn(root, "log", "-1", "--format=%cI", "main"),
      subject: "initial",
    });
    assert.deepEqual(
      ["fix/x", "gone", "side", "origin/fix/x", "origin/main"].map((name) => {
        const b = by.get(name)!;
        return { name, remote: b.remote, upstream: b.upstream, ahead: b.ahead, behind: b.behind, gone: b.gone, current: b.current, worktree: b.worktree };
      }),
      [
        { name: "fix/x", remote: false, upstream: "origin/fix/x", ahead: 1, behind: 0, gone: false, current: false, worktree: null },
        { name: "gone", remote: false, upstream: "origin/gone", ahead: 0, behind: 0, gone: true, current: false, worktree: null },
        { name: "side", remote: false, upstream: null, ahead: 0, behind: 0, gone: false, current: false, worktree: side.path },
        { name: "origin/fix/x", remote: true, upstream: null, ahead: 0, behind: 0, gone: false, current: false, worktree: null },
        { name: "origin/main", remote: true, upstream: null, ahead: 0, behind: 0, gone: false, current: false, worktree: null },
      ],
    );
    assert.equal(by.get("fix/x")?.subject, "fix x: second");
    assert.equal(by.get("origin/main")?.subject, "theirs theirs.txt");
    assert.equal(by.get("origin/main")?.ref, "refs/remotes/origin/main");
    // In the other worktree, side is the current branch.
    const there = parseBranches(await raw(side.path, "for-each-ref", `--format=${BRANCH_FORMAT}`, ...BRANCH_REFS));
    assert.deepEqual(there.filter((b) => b.current).map((b) => b.name), ["side"]);
  } finally {
    for (const w of wts) w.cleanup();
    o.cleanup();
  }
});
