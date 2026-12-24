import assert from "node:assert/strict";
import { execFileSync } from "node:child_process";
import { existsSync, mkdirSync, mkdtempSync, readFileSync, rmSync, symlinkSync, unlinkSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { dirname, join } from "node:path";
import { test } from "node:test";
import { GitServiceImpl } from "../../../src/board/git.ts";
import { heldKey, isHeld, openInEditor, pageFile, pageFileDiff, pageFiles, pageGitAction, pageGitInfo, pageTree, safePath } from "../../../src/pages/gitpanel.ts";
import { inCheckout } from "../../../src/pages/checkout.ts";
import type { Page, Project, Task } from "../../../src/shared/types.ts";
import { createTempRepo, createTestCtx } from "../../helpers/ctx.ts";

// The git the code under test runs must not read the user's config (signing, hooks).
process.env.GIT_CONFIG_GLOBAL = "/dev/null";
process.env.GIT_CONFIG_NOSYSTEM = "1";

type Repo = ReturnType<typeof createTempRepo>;

function setup(files: Record<string, string> = { "README.md": "# demo\n", "src/app.ts": "one\n", "src/old.ts": "old\n", ".gitignore": "node_modules/\n" }) {
  const repo = createTempRepo(files);
  const project = { id: "prj_1", slug: "demo", name: "Demo", root: repo.root, baseBranch: "main", t3ProjectId: null } as Project;
  const git = new GitServiceImpl({ project: () => project, apps: () => null, affectedScreens: () => [] });
  const tasks = new Map<string, Task>();
  const calls: string[] = [];
  const ctx = createTestCtx({
    projects: { get: () => project },
    git,
    tasks: {
      get: (id: string) => {
        const task = tasks.get(id);
        if (!task) throw new Error(`unknown task ${id}`);
        return task;
      },
      askRebase: async (id: string, n: number) => void calls.push(`askRebase ${id} ${n}`),
    },
    t3: {
      status: () => ({ connected: false }),
      thread: () => null,
      interrupt: async (threadId: string, opts: { holdQueue?: boolean }) => void calls.push(`interrupt ${threadId} ${opts.holdQueue === true}`),
      waitIdle: async () => undefined,
      openInEditor: async (path: string) => void calls.push(`open ${path}`),
    },
    runner: { pageCheckout: async (_p: string, pageId: string) => void calls.push(`pageCheckout ${pageId}`) },
  } as never);
  return { repo, project, ctx, tasks, calls, cleanup: () => (ctx.cleanup(), repo.cleanup()) };
}

function taskIn(worktreePath: string, patch: Partial<Task> = {}): Task {
  return { id: "tsk_1", number: 1, kind: "comment", mode: "worktree", worktreePath, branch: "vibeboard/home-1", targetBranch: "main", state: "review", threadId: "thr_1", thread: null, iterations: [], ...patch } as Task;
}

function workPage(patch: Partial<Page> = {}): Page {
  return { id: "pg_1", projectId: "prj_1", kind: "work", slug: "task-1", title: "Task 1", branch: null, base: false, basePageId: null, pr: null, issue: null, taskIds: ["tsk_1"], checkout: null, ...patch } as Page;
}

function addWorktree(repo: Repo, branch = "vibeboard/home-1"): string {
  const wt = join(mkdtempSync(join(tmpdir(), "vibeboard-wt-")), "wt");
  repo.git("worktree", "add", "-q", "-b", branch, wt);
  return wt;
}

function write(root: string, path: string, content: string | Buffer): void {
  mkdirSync(dirname(join(root, path)), { recursive: true });
  writeFileSync(join(root, path), content);
}

const gitIn = (cwd: string, ...args: string[]) => execFileSync("git", args, { cwd, encoding: "utf8" }).trimEnd();

async function rejects(promise: Promise<unknown>, status: number, code: string): Promise<void> {
  await assert.rejects(promise, (error: { status?: number; code?: string }) => {
    assert.equal(error.status, status);
    assert.equal(error.code, code);
    return true;
  });
}

test("stash parks a task worktree under refs/vibeboard/pages and never touches the user's refs/stash", async () => {
  const s = setup();
  try {
    // The owner's own stash in the main checkout: refs/stash is shared by every worktree.
    s.repo.write("README.md", "# my wip\n");
    s.repo.git("stash", "push", "-q", "-m", "owner wip");
    const ownerStash = s.repo.git("rev-parse", "refs/stash");
    const wt = addWorktree(s.repo);
    s.tasks.set("tsk_1", taskIn(wt));
    write(wt, "src/app.ts", "two\n");
    write(wt, "src/new.ts", "new\n");
    unlinkSync(join(wt, "src/old.ts"));
    write(wt, "node_modules/dep.js", "dep\n");

    const before = await pageGitInfo(s.ctx, s.project, workPage());
    assert.equal(before.owner, "task");
    assert.equal(before.canStash, true);
    assert.deepEqual(before.dirty.map((f) => `${f.where} ${f.path}`).sort(), ["unstaged src/app.ts", "unstaged src/old.ts", "untracked src/new.ts"]);

    const after = await pageGitAction(s.ctx, s.project, workPage(), "stash");
    assert.deepEqual(after.dirty, []);
    assert.deepEqual(after.stashes.map((x) => x.ref), ["refs/vibeboard/pages/pg_1/stash/1"]);
    assert.match(after.stashes[0].message, /task #1/);
    assert.deepEqual(s.calls, ["interrupt thr_1 true"]);
    assert.equal(readFileSync(join(wt, "src/app.ts"), "utf8"), "one\n");
    assert.equal(existsSync(join(wt, "src/new.ts")), false);
    assert.equal(readFileSync(join(wt, "src/old.ts"), "utf8"), "old\n");
    // Ignored files stay (no clean -x).
    assert.equal(readFileSync(join(wt, "node_modules/dep.js"), "utf8"), "dep\n");
    assert.equal(isHeld(s.ctx, "tsk_1"), true);
    assert.equal((s.ctx.db.prepare("SELECT value FROM kv WHERE key = ?").get(heldKey("tsk_1")) as { value: string }).value, '"1"');
    // The owner's stash list is exactly what it was.
    assert.equal(s.repo.git("rev-parse", "refs/stash"), ownerStash);
    assert.equal(s.repo.git("stash", "list").split("\n").length, 1);
    assert.equal(s.repo.git("status", "--porcelain"), "");

    const restored = await pageGitAction(s.ctx, s.project, workPage(), "unstash");
    assert.deepEqual(restored.stashes, []);
    assert.equal(gitIn(wt, "status", "--porcelain"), [" M src/app.ts", " D src/old.ts", "?? src/new.ts"].join("\n"));
    assert.equal(readFileSync(join(wt, "src/new.ts"), "utf8"), "new\n");
    assert.equal(isHeld(s.ctx, "tsk_1"), false);
    assert.equal(s.repo.git("rev-parse", "refs/stash"), ownerStash);
  } finally {
    s.cleanup();
  }
});

test("unstash refuses a dirty worktree and stash refuses a clean one", async () => {
  const s = setup();
  try {
    const wt = addWorktree(s.repo);
    s.tasks.set("tsk_1", taskIn(wt));
    await rejects(pageGitAction(s.ctx, s.project, workPage(), "stash"), 409, "clean");
    assert.equal(isHeld(s.ctx, "tsk_1"), false);
    write(wt, "src/app.ts", "two\n");
    await pageGitAction(s.ctx, s.project, workPage(), "stash");
    write(wt, "src/other.ts", "x\n");
    await rejects(pageGitAction(s.ctx, s.project, workPage(), "unstash"), 409, "dirty");
    assert.equal(s.repo.git("for-each-ref", "--format=%(refname)", "refs/vibeboard/pages/"), "refs/vibeboard/pages/pg_1/stash/1");
  } finally {
    s.cleanup();
  }
});

test("stash never acts on the main checkout or on a bound thread's worktree", async () => {
  const s = setup();
  try {
    s.repo.write("src/app.ts", "owner edit\n");
    s.tasks.set("tsk_1", taskIn(s.repo.root));
    await rejects(pageGitAction(s.ctx, s.project, workPage(), "stash"), 409, "not_stashable");
    assert.equal((await pageGitInfo(s.ctx, s.project, workPage())).canStash, false);
    s.tasks.set("tsk_1", taskIn(s.repo.root, { mode: "root" }));
    await rejects(pageGitAction(s.ctx, s.project, workPage(), "stash"), 409, "not_stashable");
    assert.equal(readFileSync(join(s.repo.root, "src/app.ts"), "utf8"), "owner edit\n");

    const wt = addWorktree(s.repo, "feature/mine");
    write(wt, "src/app.ts", "two\n");
    s.tasks.set("tsk_1", taskIn(wt, { branch: "feature/mine" }));
    await rejects(pageGitAction(s.ctx, s.project, workPage(), "stash"), 409, "not_stashable");
    assert.equal(readFileSync(join(wt, "src/app.ts"), "utf8"), "two\n");
    assert.deepEqual(s.calls, []);
    assert.equal(s.repo.git("for-each-ref", "refs/vibeboard/"), "");
  } finally {
    s.cleanup();
  }
});

test("paths with .., absolute paths, .git and symlinks out of the worktree are refused", async () => {
  const s = setup();
  try {
    const wt = addWorktree(s.repo);
    s.tasks.set("tsk_1", taskIn(wt));
    symlinkSync(tmpdir(), join(wt, "escape"));
    for (const path of ["../etc/passwd", "/etc/passwd", "src/../../x", "..", ".git/config", "C:/x"]) {
      assert.throws(() => safePath(path), /relative|leave|\.git/);
      await rejects(pageFile(s.ctx, s.project, workPage(), path), 400, "invalid_path");
      await rejects(pageFileDiff(s.ctx, s.project, workPage(), path), 400, "invalid_path");
    }
    await rejects(pageTree(s.ctx, s.project, workPage(), "../"), 400, "invalid_path");
    await rejects(pageTree(s.ctx, s.project, workPage(), "escape"), 400, "outside_checkout");
    await rejects(openInEditor(s.ctx, s.project, workPage(), { path: "../x" }), 400, "invalid_path");
    await rejects(openInEditor(s.ctx, s.project, workPage(), { path: tmpdir() }), 400, "outside_checkout");
    assert.equal(safePath("./src//app.ts"), "src/app.ts");
    assert.equal(safePath("", { allowRoot: true }), "");
    // Inside the worktree it gets as far as T3 (not connected here).
    await rejects(openInEditor(s.ctx, s.project, workPage(), { path: "src/app.ts", line: 3 }), 503, "t3_offline");
  } finally {
    s.cleanup();
  }
});

test("files, diff, tree and file read the task worktree (uncommitted edits included) against the base", async () => {
  const s = setup();
  try {
    const wt = addWorktree(s.repo);
    s.tasks.set("tsk_1", taskIn(wt));
    write(wt, "src/app.ts", "two\n");
    gitIn(wt, "-c", "user.name=t", "-c", "user.email=t@t", "commit", "-qam", "edit app");
    write(wt, "src/new.ts", "new\n");
    write(wt, "big.txt", "x".repeat(600 * 1024));
    write(wt, "bin.dat", Buffer.from([1, 0, 2, 3]));

    const files = await pageFiles(s.ctx, s.project, workPage());
    assert.equal(files.base, "main");
    assert.equal(files.head, "vibeboard/home-1");
    assert.deepEqual(files.files.map((f) => `${f.where} ${f.kind} ${f.path}`).sort(), ["committed modified src/app.ts", "untracked untracked big.txt", "untracked untracked bin.dat", "untracked untracked src/new.ts"]);

    const diff = await pageFileDiff(s.ctx, s.project, workPage(), "src/app.ts");
    assert.match(diff.diff, /-one\n\+two/);
    assert.match((await pageFileDiff(s.ctx, s.project, workPage(), "src/new.ts")).diff, /\+new/);
    assert.equal((await pageFileDiff(s.ctx, s.project, workPage(), "bin.dat")).binary, true);

    const tree = await pageTree(s.ctx, s.project, workPage());
    assert.deepEqual(tree.entries.map((e) => `${e.type} ${e.path}`), ["dir src", "file .gitignore", "file big.txt", "file bin.dat", "file README.md"]);
    assert.deepEqual((await pageTree(s.ctx, s.project, workPage(), "src")).entries.map((e) => e.path), ["src/app.ts", "src/new.ts", "src/old.ts"]);

    const big = await pageFile(s.ctx, s.project, workPage(), "big.txt");
    assert.equal(big.truncated, true);
    assert.equal(big.content.length, 512 * 1024);
    assert.equal((await pageFile(s.ctx, s.project, workPage(), "bin.dat")).binary, true);
    assert.equal((await pageFile(s.ctx, s.project, workPage(), "src/new.ts")).content, "new\n");
    await rejects(pageFile(s.ctx, s.project, workPage(), "src"), 400, "not_a_file");

    // Without a live task the page reads its branch through git (ls-tree / show).
    s.tasks.set("tsk_1", taskIn(wt, { state: "discarded" }));
    const byRef = workPage({ branch: "vibeboard/home-1" });
    assert.deepEqual((await pageFiles(s.ctx, s.project, byRef)).files.map((f) => f.path), ["src/app.ts"]);
    assert.deepEqual((await pageTree(s.ctx, s.project, byRef, "src")).entries.map((e) => e.path), ["src/app.ts", "src/old.ts"]);
    assert.equal((await pageFile(s.ctx, s.project, byRef, "src/app.ts")).content, "two\n");
  } finally {
    s.cleanup();
  }
});

test("ff-base fast-forwards the checkout that has the base and refuses a non-fast-forward", async () => {
  const s = setup({ "README.md": "# demo\n" });
  const originDir = mkdtempSync(join(tmpdir(), "vibeboard-origin-"));
  try {
    execFileSync("git", ["clone", "-q", "--bare", s.repo.root, join(originDir, "o.git")]);
    s.repo.git("remote", "add", "origin", join(originDir, "o.git"));
    // GitHub merged a PR: origin/main moves ahead.
    s.repo.git("checkout", "-q", "-b", "elsewhere");
    s.repo.write("merged.txt", "from the PR\n");
    s.repo.git("add", "-A");
    s.repo.git("commit", "-q", "-m", "merged on GitHub");
    s.repo.git("push", "-q", "origin", "elsewhere:main");
    s.repo.git("checkout", "-q", "main");
    s.repo.git("branch", "-q", "-D", "elsewhere");
    const unmerged = workPage({ taskIds: [] });
    await rejects(pageGitAction(s.ctx, s.project, unmerged, "ff-base"), 409, "not_merged");
    const page = workPage({ taskIds: [], pr: { url: "https://github.com/o/r/pull/7", number: 7, state: "merged", checks: null } });

    const fetched = await pageGitAction(s.ctx, s.project, page, "fetch");
    assert.equal(fetched.baseBehindRemote, 1);
    assert.equal(s.repo.git("for-each-ref", "--format=%(refname)", "refs/tags"), "");
    // An owner action already running in the checkout that has main (a commit whose hook still runs) goes first.
    let release = () => {};
    const held = inCheckout(s.repo.root, () => new Promise<void>((r) => (release = r)));
    const ff = pageGitAction(s.ctx, s.project, page, "ff-base");
    await new Promise((r) => setTimeout(r, 1000));
    assert.notEqual(s.repo.git("rev-parse", "main"), s.repo.git("rev-parse", "origin/main"));
    release();
    await held;
    const done = await ff;
    assert.equal(done.baseBehindRemote, 0);
    assert.equal(s.repo.git("rev-parse", "main"), s.repo.git("rev-parse", "origin/main"));
    assert.equal(readFileSync(join(s.repo.root, "merged.txt"), "utf8"), "from the PR\n");

    // Diverged: a local commit origin lacks, and a new one on origin.
    s.repo.write("local.txt", "mine\n");
    s.repo.git("add", "-A");
    s.repo.git("commit", "-q", "-m", "local only");
    const local = s.repo.git("rev-parse", "main");
    s.repo.git("push", "-q", "origin", `${s.repo.git("commit-tree", "HEAD~1^{tree}", "-p", "HEAD~1", "-m", "remote only")}:refs/heads/main`);
    await rejects(pageGitAction(s.ctx, s.project, page, "ff-base"), 409, "not_ff");
    assert.equal(s.repo.git("rev-parse", "main"), local);
  } finally {
    rmSync(originDir, { recursive: true, force: true });
    s.cleanup();
  }
});

test("fetch on the base page also fetches the origin branch the main checkout tracks, after a switch off the base", async () => {
  const s = setup({ "README.md": "# demo\n" });
  const originDir = mkdtempSync(join(tmpdir(), "vibeboard-origin-"));
  try {
    const bare = join(originDir, "o.git");
    execFileSync("git", ["clone", "-q", "--bare", s.repo.root, bare]);
    s.repo.git("remote", "add", "origin", bare);
    s.repo.git("push", "-q", "origin", "main:refs/heads/feature/x");
    s.repo.git("fetch", "-q", "origin");
    s.repo.git("switch", "-q", "--track", "origin/feature/x");
    const before = s.repo.git("rev-parse", "origin/feature/x");
    // Someone pushes to feature/x.
    const pushed = s.repo.git("commit-tree", "HEAD^{tree}", "-p", "HEAD", "-m", "from elsewhere");
    s.repo.git("push", "-q", "origin", `${pushed}:refs/heads/feature/x`);
    s.repo.git("update-ref", "refs/remotes/origin/feature/x", before);
    const base = { ...workPage({ taskIds: [] }), kind: "explore", base: true, branch: "main" } as Page;
    await pageGitAction(s.ctx, s.project, base, "fetch");
    assert.equal(s.repo.git("rev-parse", "origin/feature/x"), pushed);
    assert.equal(s.repo.git("rev-parse", "HEAD"), before, "no local branch moves");
  } finally {
    rmSync(originDir, { recursive: true, force: true });
    s.cleanup();
  }
});

test("update asks a task to rebase its latest try and moves a page worktree otherwise", async () => {
  const s = setup();
  try {
    const wt = addWorktree(s.repo);
    s.tasks.set("tsk_1", taskIn(wt));
    await rejects(pageGitAction(s.ctx, s.project, workPage(), "update"), 409, "no_try");
    s.tasks.set("tsk_1", taskIn(wt, { iterations: [{ n: 1 }, { n: 2 }] as Task["iterations"] }));
    await pageGitAction(s.ctx, s.project, workPage(), "update");
    await pageGitAction(s.ctx, s.project, { ...workPage({ taskIds: [] }), kind: "explore", branch: "staging" } as Page, "update");
    await rejects(pageGitAction(s.ctx, s.project, { ...workPage({ taskIds: [] }), kind: "explore", base: true, branch: "main" } as Page, "update"), 409, "base_page");
    assert.deepEqual(s.calls, ["askRebase tsk_1 2", "pageCheckout pg_1"]);
  } finally {
    s.cleanup();
  }
});

test("unstash after new commits restores files they did not touch and refuses ones they did", async () => {
  const s = setup();
  try {
    const wt = addWorktree(s.repo);
    s.tasks.set("tsk_1", taskIn(wt));
    write(wt, "src/app.ts", "stashed\n");
    await pageGitAction(s.ctx, s.project, workPage(), "stash");
    write(wt, "README.md", "# agent\n");
    gitIn(wt, "-c", "user.name=t", "-c", "user.email=t@t", "commit", "-qam", "readme");
    await pageGitAction(s.ctx, s.project, workPage(), "unstash");
    assert.equal(readFileSync(join(wt, "src/app.ts"), "utf8"), "stashed\n");
    assert.equal(readFileSync(join(wt, "README.md"), "utf8"), "# agent\n");

    await pageGitAction(s.ctx, s.project, workPage(), "stash");
    write(wt, "src/app.ts", "committed\n");
    gitIn(wt, "-c", "user.name=t", "-c", "user.email=t@t", "commit", "-qam", "app");
    await rejects(pageGitAction(s.ctx, s.project, workPage(), "unstash"), 409, "stash_conflict");
    assert.equal(readFileSync(join(wt, "src/app.ts"), "utf8"), "committed\n");
    assert.equal((await pageGitInfo(s.ctx, s.project, workPage())).stashes.length, 1);
  } finally {
    s.cleanup();
  }
});

test("safePath refuses case-folded and 8.3 .git path segments", () => {
  for (const bad of [".GIT/config", ".Git/HEAD", "sub/.git./index", "git~1/config"]) {
    assert.throws(() => safePath(bad), /does not read inside \.git/, bad);
  }
  assert.equal(safePath("src/app.ts"), "src/app.ts");
});
