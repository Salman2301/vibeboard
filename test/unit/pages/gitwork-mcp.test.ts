// The MCP git tools (src/pages/gitwork-mcp.ts) on temp repos, called as an agent would: git_status and git_diff read
// the caller's checkout; git_stage, git_commit and git_stash write it (bad paths and pathspec magic refused, a failing
// hook's output, signing untouched, a pushed HEAD never amended, stash entries by sha and only the checkout's own
// popped or dropped, a detached HEAD and a repo without commits); and the refusals that keep agents in their own
// checkout: vibeboard's page worktrees and other checkouts, a task_id naming another worktree or given from outside the
// project, a task of another project, a cwd outside the project, while a task found only from the cwd yields to the
// checkout the cwd is in. Plus the tool list itself: every tool hidden outside projects (in the real server too),
// read-only hints.
import assert from "node:assert/strict";
import { existsSync, mkdirSync, mkdtempSync, readFileSync, realpathSync, rmSync, writeFileSync } from "node:fs";
import { createServer } from "node:http";
import type { AddressInfo } from "node:net";
import { tmpdir } from "node:os";
import { dirname, join } from "node:path";
import { test } from "node:test";
import { GitServiceImpl } from "../../../src/board/git.ts";
import type { McpCallCtx, McpToolResult } from "../../../src/core/context.ts";
import { CWD_HEADER } from "../../../src/mcp/protocol.ts";
import { createMcpServer } from "../../../src/mcp/server.ts";
import { registerGitWorkMcp } from "../../../src/pages/gitwork-mcp.ts";
import { isInside, pageCheckoutPath } from "../../../src/runner/pagecheckout.ts";
import type { Project, Task } from "../../../src/shared/types.ts";
import { createTempRepo, createTestCtx } from "../../helpers/ctx.ts";
import { addWorktree, failingHook, gitIn, identity, isolateGit, signingKey } from "../../helpers/git.ts";
import { FakeMcp, OWNER_VIEWER } from "../comments/fixtures.ts";
import { send } from "../platform/harness.ts";

isolateGit();

const SCREENS: Record<string, string[]> = { "src/app.ts": ["home"], "src/cart.ts": ["cart", "checkout"], "src/new.ts": ["home"] };
const TOOLS = ["git_status", "git_diff", "git_stage", "git_commit", "git_stash"];

interface At {
  /** The caller's cwd (default: the main checkout); null for an HTTP client that sends none. */
  cwd?: string | null;
  task?: Task | null;
}

/** A repo without commits yet, on main. */
function unbornRepo(): { root: string; cleanup: () => void } {
  const root = mkdtempSync(join(tmpdir(), "vibeboard-unborn-"));
  gitIn(root, "init", "-q", "-b", "main");
  return { root, cleanup: () => rmSync(root, { recursive: true, force: true }) };
}

function setup(opts: { unborn?: boolean } = {}) {
  const repo = opts.unborn ? unbornRepo() : createTempRepo({ "README.md": "# demo\n", "src/app.ts": "one\n", "src/cart.ts": "cart\n" });
  identity(repo.root);
  const root = realpathSync(repo.root);
  const project = { id: "prj_1", slug: "demo", name: "Demo", root: repo.root, baseBranch: "main", t3ProjectId: null } as Project;
  const git = new GitServiceImpl({ project: () => project, apps: () => null, affectedScreens: () => [] });
  /** Worktrees T3 threads work in (T3 connected). */
  const t3Threads: string[] = [];
  const ctx = createTestCtx({
    projects: { get: () => project, byPath: (path: string) => (path === root || isInside(path, root) ? project : null) },
    git,
    runner: { busyCheckout: () => false },
    board: {
      affectedScreens: (_id: string, paths: string[]) => [...new Set(paths.flatMap((p) => SCREENS[p] ?? []))],
      affectedScreensEach: (_id: string, paths: string[]) => paths.map((p) => SCREENS[p] ?? []),
    },
    tasks: { byCheckout: () => null },
    t3: { status: () => ({ connected: true }), threads: () => t3Threads.map((worktreePath) => ({ worktreePath })) },
  } as never);
  const mcp = new FakeMcp();
  registerGitWorkMcp(ctx, mcp);
  const cleanups: (() => void)[] = [];
  const mc = (at: At): McpCallCtx => ({
    cwd: at.cwd === undefined ? root : at.cwd,
    clientName: "test",
    project: () => project,
    task: () => at.task ?? null,
    progress() {},
    log() {},
    signal: new AbortController().signal,
    author: { kind: "agent", name: "Claude" },
  });
  return {
    repo,
    root,
    project,
    ctx,
    mcp,
    t3Threads,
    cleanups,
    call: (name: string, args: Record<string, unknown> = {}, at: At = {}): Promise<McpToolResult> => (mcp.tools.get(name) ?? assert.fail(`no tool ${name}`)).handler(args, mc(at)),
    write: (path: string, content: string, at = root) => {
      mkdirSync(dirname(join(at, path)), { recursive: true });
      writeFileSync(join(at, path), content);
    },
    read: (path: string, at = root) => readFileSync(join(at, path), "utf8"),
    git: (...args: string[]) => gitIn(root, ...args),
    cleanup: () => {
      cleanups.reverse().forEach((c) => c());
      ctx.cleanup();
      repo.cleanup();
    },
  };
}
type Setup = ReturnType<typeof setup>;

const text = (r: McpToolResult): string => r.content.map((c) => (c.type === "text" ? c.text : "")).join("\n");
const data = (r: McpToolResult): any => r.structuredContent ?? assert.fail(`no structured content: ${text(r)}`);

function succeeded(r: McpToolResult): McpToolResult {
  assert.notEqual(r.isError, true, text(r));
  return r;
}

function failed(r: McpToolResult, includes: string | RegExp): McpToolResult {
  assert.equal(r.isError, true, `expected an error result, got: ${text(r)}`);
  if (typeof includes === "string") assert.ok(text(r).includes(includes), `"${includes}" is not in: ${text(r)}`);
  else assert.match(text(r), includes);
  return r;
}

const stagedNames = (s: Setup, cwd = s.root) => gitIn(cwd, "diff", "--cached", "--name-only");

/** A bare clone as origin, fetched, main tracking origin/main. */
function addOrigin(s: Setup): string {
  const dir = mkdtempSync(join(tmpdir(), "vibeboard-origin-"));
  s.cleanups.push(() => rmSync(dir, { recursive: true, force: true }));
  const bare = join(dir, "o.git");
  gitIn(dir, "clone", "-q", "--bare", s.repo.root, bare);
  s.git("remote", "add", "origin", bare);
  s.git("fetch", "-q", "origin");
  s.git("branch", "-q", "--set-upstream-to=origin/main", "main");
  return bare;
}

function task(patch: Partial<Task>): Task {
  return { id: "tsk_12", number: 12, projectId: "prj_1", kind: "comment", mode: "worktree", worktreePath: null, branch: "vibeboard/task-12", targetBranch: "main", state: "working", threadId: "thr_1", thread: null, iterations: [], ...patch } as Task;
}

// ------------------------------------------------------------------ the tool list

test("the five git tools: each declares project and task_id (hidden outside projects), the reads are read-only, and there is no discard, force, switch or push tool", () => {
  const s = setup();
  try {
    assert.deepEqual([...s.mcp.tools.keys()].sort(), [...TOOLS].sort());
    for (const name of TOOLS) {
      const def = s.mcp.tools.get(name);
      const props = (def?.inputSchema as { properties: Record<string, unknown> }).properties;
      assert.ok(props.project && typeof props.project === "object", `${name} declares project`);
      assert.ok(props.task_id && typeof props.task_id === "object", `${name} declares task_id`);
      assert.ok(def?.title, `${name} has a title`);
      assert.equal(def?.annotations?.openWorldHint, false, name);
    }
    for (const name of ["git_status", "git_diff"]) assert.deepEqual(s.mcp.tools.get(name)?.annotations, { readOnlyHint: true, idempotentHint: true, openWorldHint: false });
    assert.equal(s.mcp.tools.get("git_stage")?.annotations?.readOnlyHint, false);
    assert.equal(s.mcp.tools.get("git_stage")?.annotations?.destructiveHint, false);
    for (const name of ["git_commit", "git_stash"]) assert.equal(s.mcp.tools.get(name)?.annotations?.destructiveHint, true, name);
    assert.match(s.mcp.tools.get("git_commit")?.description ?? "", /Never pushes\. Only call this when the user explicitly asks you to\.$/);
    const stash = s.mcp.tools.get("git_stash")?.description ?? "";
    assert.match(stash, /shared by every worktree/);
    assert.match(stash, /Only pop or drop when the user explicitly asks you to\.$/);
  } finally {
    s.cleanup();
  }
});

// ------------------------------------------------------------------ reads

test("git_status: the caller's files by group with their screens, the checkout and its branch", async () => {
  const s = setup();
  try {
    s.write("src/app.ts", "two\n");
    s.write("src/cart.ts", "cart 2\n");
    s.git("add", "src/cart.ts");
    s.write("src/new.ts", "new\n");
    const r = succeeded(await s.call("git_status"));
    const status = data(r);
    assert.deepEqual(status.checkout, { kind: "main", label: "main checkout", writable: true, reason: null, path: s.root });
    assert.equal(status.branch, "main");
    assert.deepEqual(status.staged, [{ path: "src/cart.ts", change: "modified", screens: ["cart", "checkout"] }]);
    assert.deepEqual(status.unstaged, [{ path: "src/app.ts", change: "modified", screens: ["home"] }]);
    assert.deepEqual(status.untracked, [{ path: "src/new.ts", screens: ["home"] }]);
    assert.deepEqual(status.conflicted, []);
    assert.deepEqual([...status.affectedScreens].sort(), ["cart", "checkout", "home"]);
    assert.match(text(r), /^main checkout \(.+\), on main, no upstream: 1 staged, 1 unstaged, 1 untracked; 3 screens stale\./);
  } finally {
    s.cleanup();
  }
});

test("git_diff: unstaged, staged, limited to paths, untracked files listed, cut at 64 KB; bad paths and pathspec magic are errors or literal", async () => {
  const s = setup();
  try {
    s.write("src/app.ts", "two\n");
    s.write("src/cart.ts", "cart 2\n");
    s.write("src/new.ts", "new\n");
    const unstaged = succeeded(await s.call("git_diff"));
    const d = data(unstaged);
    assert.match(d.diff, /^-one\n\+two$/m);
    assert.match(d.diff, /^\+cart 2$/m);
    assert.deepEqual(d.files, [
      { path: "src/app.ts", kind: "modified" },
      { path: "src/cart.ts", kind: "modified" },
    ]);
    assert.deepEqual(d.untracked, ["src/new.ts"]);
    assert.equal(d.cut, false);
    assert.match(text(unstaged), /2 files with unstaged changes in main checkout\. 1 untracked file is not in it: src\/new\.ts\./);
    assert.ok(text(unstaged).includes("+two"), "the text carries the diff itself");

    const one = data(succeeded(await s.call("git_diff", { paths: ["src/cart.ts"] })));
    assert.deepEqual(one.files, [{ path: "src/cart.ts", kind: "modified" }]);
    assert.doesNotMatch(one.diff, /two/);
    assert.deepEqual(one.untracked, []);
    assert.deepEqual(data(succeeded(await s.call("git_diff", { paths: ["src"] }))).files.length, 2, "a folder takes the files under it");

    s.git("add", "src/app.ts");
    const staged = data(succeeded(await s.call("git_diff", { staged: true })));
    assert.deepEqual(staged.files, [{ path: "src/app.ts", kind: "modified" }]);
    assert.match(staged.diff, /^\+two$/m);
    assert.deepEqual(staged.untracked, []);

    s.write("big.txt", `${"x".repeat(99)}\n`.repeat(3000));
    const cut = succeeded(await s.call("git_diff", { paths: ["big.txt"] }));
    assert.equal(data(cut).cut, false, "untracked: not in the unstaged diff");
    s.git("add", "big.txt");
    const big = succeeded(await s.call("git_diff", { staged: true, paths: ["big.txt"] }));
    assert.equal(data(big).cut, true);
    assert.ok(data(big).diff.length <= 64 * 1024 && data(big).diff.endsWith("\n"), "cut at a line end, within 64 KB");
    assert.ok(text(big).length < 65 * 1024, "the text is cut too");
    assert.match(text(big), /The diff is cut at 64 KB: pass paths to see the rest\./);

    for (const bad of ["../x", "/etc/passwd", ".git/config"]) failed(await s.call("git_diff", { paths: [bad] }), /relative to the repository|leave the repository|inside \.git/);
    failed(await s.call("git_diff", { paths: "src/app.ts" }), "paths must be a list");
    // Literal paths: a glob or pathspec magic names no file, never every file it would match.
    s.write("src/cart.ts", "cart 3\n");
    for (const magic of ["src/*", ":(glob)src/**", ":(top)src", "--cached", "-R"]) {
      const none = data(succeeded(await s.call("git_diff", { paths: [magic] })));
      assert.deepEqual([none.files, none.diff], [[], ""], magic);
    }
  } finally {
    s.cleanup();
  }
});

// ------------------------------------------------------------------ stage

test("git_stage: paths and everything, staged and unstaged; bad paths are errors that stage nothing", async () => {
  const s = setup();
  try {
    s.write("src/app.ts", "two\n");
    s.write("src/new.ts", "new\n");
    const staged = data(succeeded(await s.call("git_stage", { paths: ["src/app.ts"] })));
    assert.equal(staged.ok, true);
    assert.deepEqual(staged.status.staged, [{ path: "src/app.ts", change: "modified", screens: ["home"] }]);
    assert.equal(stagedNames(s), "src/app.ts");
    succeeded(await s.call("git_stage", { paths: ["src/app.ts"], unstage: true }));
    assert.equal(stagedNames(s), "");
    assert.equal(s.read("src/app.ts"), "two\n", "unstaging leaves the file");

    const all = succeeded(await s.call("git_stage", { all: true }));
    assert.match(text(all), /^Staged everything\./);
    assert.equal(stagedNames(s), "src/app.ts\nsrc/new.ts");
    succeeded(await s.call("git_stage", { all: true, unstage: true }));
    assert.equal(stagedNames(s), "");

    for (const bad of ["../x", "/etc/passwd", ".git/config", "src/../../x"]) {
      failed(await s.call("git_stage", { paths: ["src/app.ts", bad] }), /relative to the repository|leave the repository|inside \.git/);
      assert.equal(stagedNames(s), "", `nothing staged for ${bad}`);
    }
    // Literal paths: a glob, pathspec magic or an option names no file (git says so), and nothing is staged.
    for (const magic of ["src/*", ":(glob)src/**", ":/", "-A", "--all"]) {
      failed(await s.call("git_stage", { paths: [magic] }), /did not match any files/);
      assert.equal(stagedNames(s), "", `nothing staged for ${magic}`);
    }
    failed(await s.call("git_stage", {}), "Name the paths to stage");
    failed(await s.call("git_stage", { paths: [] }), "Name the paths to stage");
    failed(await s.call("git_stage", { paths: ["src/app.ts"], all: true }), "not both");
    failed(await s.call("git_stage", { paths: [1] }), "paths must be a list");
    // A client that always sends paths: an empty list beside all is everything.
    succeeded(await s.call("git_stage", { all: true, paths: [] }));
    assert.equal(stagedNames(s), "src/app.ts\nsrc/new.ts");
  } finally {
    s.cleanup();
  }
});

// ------------------------------------------------------------------ commit

test("git_commit commits what is staged and never pushes; a failing hook is an error carrying its output; nothing staged is an error", async () => {
  const s = setup();
  try {
    const bare = addOrigin(s);
    const pushed = gitIn(bare, "rev-parse", "main");
    failed(await s.call("git_commit", { message: "Nothing yet" }), "Nothing is staged");

    s.write("src/app.ts", "two\n");
    succeeded(await s.call("git_stage", { paths: ["src/app.ts"] }));
    const done = data(succeeded(await s.call("git_commit", { message: "Update the home screen\n\nWith a body." })));
    assert.equal(done.ok, true);
    assert.equal(done.sha, s.git("rev-parse", "HEAD"));
    assert.equal(s.git("log", "-1", "--format=%B").trim(), "Update the home screen\n\nWith a body.");
    assert.equal(gitIn(bare, "rev-parse", "main"), pushed, "nothing was pushed");
    assert.equal(done.status.ahead, 1);

    failingHook(s.root, "pre-commit", "lint failed: src/cart.ts:1 no semicolons");
    s.write("src/cart.ts", "cart 2\n");
    succeeded(await s.call("git_stage", { paths: ["src/cart.ts"] }));
    const head = s.git("rev-parse", "HEAD");
    const refused = failed(await s.call("git_commit", { message: "Cart" }), "lint failed: src/cart.ts:1 no semicolons");
    assert.match(text(refused), /^git commit failed \(exit 1\); git's output:/);
    assert.equal(data(refused).ok, false);
    assert.equal(s.git("rev-parse", "HEAD"), head, "no commit");
    assert.equal(stagedNames(s), "src/cart.ts", "the staged change stays");
    failed(await s.call("git_commit", { message: 42 }), "message must be a string");
  } finally {
    s.cleanup();
  }
});

test("git_commit amends a local HEAD (keeping its message without one) and refuses to amend a pushed one, with no way around it", async () => {
  const s = setup();
  try {
    addOrigin(s);
    s.write("src/app.ts", "two\n");
    s.git("add", "src/app.ts");
    s.git("commit", "-q", "-m", "Local commit");
    s.write("src/cart.ts", "cart 2\n");
    succeeded(await s.call("git_stage", { paths: ["src/cart.ts"] }));
    succeeded(await s.call("git_commit", { amend: true }));
    assert.equal(s.git("log", "-1", "--format=%s"), "Local commit");
    assert.equal(s.git("show", "--name-only", "--format=", "HEAD"), "src/app.ts\nsrc/cart.ts");
    succeeded(await s.call("git_commit", { amend: true, message: "Local commit, reworded" }));
    assert.equal(s.git("log", "-1", "--format=%s"), "Local commit, reworded");

    s.git("push", "-q", "origin", "main");
    const head = s.git("rev-parse", "HEAD");
    s.write("README.md", "# demo 2\n");
    s.git("add", "README.md");
    failed(await s.call("git_commit", { amend: true, message: "Rewrite" }), "HEAD is already pushed");
    failed(await s.call("git_commit", { amend: true, message: "Rewrite", confirm: true }), "HEAD is already pushed");
    assert.equal(s.git("rev-parse", "HEAD"), head, "HEAD is not rewritten");
  } finally {
    s.cleanup();
  }
});

test("git_commit signs with the repo's SSH key exactly as git would in a terminal", async () => {
  const s = setup();
  try {
    const dir = mkdtempSync(join(tmpdir(), "vibeboard-key-"));
    s.cleanups.push(() => rmSync(dir, { recursive: true, force: true }));
    s.git("config", "gpg.format", "ssh");
    s.git("config", "user.signingkey", signingKey(dir));
    s.git("config", "commit.gpgsign", "true");
    s.write("src/app.ts", "signed\n");
    succeeded(await s.call("git_stage", { all: true }));
    succeeded(await s.call("git_commit", { message: "Signed change" }));
    assert.match(s.git("cat-file", "-p", "HEAD"), /BEGIN SSH SIGNATURE/);
  } finally {
    s.cleanup();
  }
});

test("before the first commit: the status says so, the staged diff shows the new files, and git_commit makes the first commit", async () => {
  const s = setup({ unborn: true });
  try {
    s.write("src/app.ts", "one\n");
    assert.match(text(succeeded(await s.call("git_status"))), /^main checkout \(.+\), on main, no commits yet: 1 untracked; 1 screen stale\./);
    succeeded(await s.call("git_stage", { paths: ["src/app.ts"] }));
    const staged = data(succeeded(await s.call("git_diff", { staged: true })));
    assert.deepEqual(staged.files, [{ path: "src/app.ts", kind: "added" }]);
    assert.match(staged.diff, /^\+one$/m);
    succeeded(await s.call("git_stage", { paths: ["src/app.ts"], unstage: true }));
    assert.equal(stagedNames(s), "");
    succeeded(await s.call("git_stage", { all: true }));
    const done = data(succeeded(await s.call("git_commit", { message: "First commit" })));
    assert.equal(done.sha, s.git("rev-parse", "HEAD"));
    assert.equal(s.git("log", "--format=%s"), "First commit");
    assert.match(text(succeeded(await s.call("git_status"))), /, on main, no upstream: nothing to commit\./);
  } finally {
    s.cleanup();
  }
});

// ------------------------------------------------------------------ stash

test("git_stash: push, list, apply and drop by sha (a short one too); another branch's entry is applied but never popped or dropped", async () => {
  const s = setup();
  try {
    s.write("src/app.ts", "two\n");
    const pushed = succeeded(await s.call("git_stash", { action: "push", message: "half done" }));
    assert.match(text(pushed), /^Stashed the changes of main checkout\./);
    assert.equal(s.read("src/app.ts"), "one\n");

    const list = data(succeeded(await s.call("git_stash")));
    assert.equal(list.stashes.length, 1);
    const [entry] = list.stashes;
    assert.equal(entry.mine, true);
    assert.equal(entry.branch, "main");
    assert.match(entry.message, /half done/);
    assert.deepEqual(entry.files, [{ path: "src/app.ts", kind: "modified" }]);
    assert.deepEqual(entry.screens, ["home"]);

    succeeded(await s.call("git_stash", { action: "apply", sha: entry.sha.slice(0, 8) }));
    assert.equal(s.read("src/app.ts"), "two\n");
    assert.equal(data(succeeded(await s.call("git_stash"))).stashes.length, 1, "apply keeps the entry");
    succeeded(await s.call("git_stash", { action: "drop", sha: entry.sha }));
    assert.equal(data(succeeded(await s.call("git_stash"))).stashes.length, 0);

    s.git("checkout", "--", "src/app.ts");
    failed(await s.call("git_stash", { action: "push" }), /^git stash push failed; git's output:\n\nNo local changes to save/);

    // Made in another worktree, on another branch: refs/stash is shared.
    const wt = addWorktree(s.root, "other");
    s.cleanups.push(wt.cleanup);
    writeFileSync(join(wt.path, "README.md"), "# other\n");
    gitIn(wt.path, "stash", "push", "-q", "-m", "the other worktree's");
    const theirs = data(succeeded(await s.call("git_stash"))).stashes[0];
    assert.deepEqual([theirs.branch, theirs.mine], ["other", false]);
    failed(await s.call("git_stash", { action: "pop", sha: theirs.sha }), "made on other, not on main checked out here");
    failed(await s.call("git_stash", { action: "drop", sha: theirs.sha }), "ask the user to drop it");
    succeeded(await s.call("git_stash", { action: "apply", sha: theirs.sha }));
    assert.equal(s.read("README.md"), "# other\n");
    assert.equal(data(succeeded(await s.call("git_stash"))).stashes.length, 1, "their entry stays");

    failed(await s.call("git_stash", { action: "apply" }), "Name the stash entry by its sha");
    failed(await s.call("git_stash", { action: "apply", sha: "xyz" }), "Name the stash entry by its sha");
    failed(await s.call("git_stash", { action: "drop", sha: "0000000" }), "No stash entry has the sha 0000000");
    failed(await s.call("git_stash", { action: "clear" }), "action must be list, push, apply, pop, drop");
  } finally {
    s.cleanup();
  }
});

test("git_stash pops the caller's own entry, stashes new files with untracked: true, and names entries past the newest 50 by sha", async () => {
  const s = setup();
  try {
    s.write("src/app.ts", "two\n");
    s.write("src/new.ts", "new\n");
    succeeded(await s.call("git_stash", { action: "push", message: "with a new file", untracked: true }));
    assert.equal(s.read("src/app.ts"), "one\n");
    assert.equal(existsSync(join(s.root, "src/new.ts")), false, "the untracked file is stashed too");
    const [entry] = data(succeeded(await s.call("git_stash"))).stashes;
    assert.deepEqual(entry.files, [
      { path: "src/app.ts", kind: "modified" },
      { path: "src/new.ts", kind: "untracked" },
    ]);
    const popped = succeeded(await s.call("git_stash", { action: "pop", sha: entry.sha }));
    assert.match(text(popped), new RegExp(`^Popped ${entry.sha.slice(0, 10)} `));
    assert.deepEqual([s.read("src/app.ts"), s.read("src/new.ts")], ["two\n", "new\n"]);
    assert.equal(s.git("stash", "list"), "", "a pop removes the entry");

    // 51 entries: the oldest is past the list, and still named by its sha.
    s.git("stash", "push", "-q", "--include-untracked", "-m", "the oldest");
    const oldest = s.git("rev-parse", "stash@{0}");
    s.write("README.md", "# newer\n");
    for (let i = 0; i < 50; i++) s.git("stash", "store", "-m", `On main: newer ${i}`, s.git("stash", "create", `newer ${i}`));
    s.git("checkout", "--", "README.md");
    const list = succeeded(await s.call("git_stash"));
    assert.equal(data(list).stashes.length, 50);
    assert.equal(data(list).omittedStashes, 1);
    assert.match(text(list), /^51 stash entries \(the newest 50 listed; an older one is named by its sha/);
    assert.ok(!data(list).stashes.some((e: { sha: string }) => e.sha === oldest));
    succeeded(await s.call("git_stash", { action: "pop", sha: oldest.slice(0, 12) }));
    assert.deepEqual([s.read("src/app.ts"), s.read("src/new.ts")], ["two\n", "new\n"]);
    assert.ok(!s.git("stash", "list", "--format=%H").split("\n").includes(oldest), "popped");
  } finally {
    s.cleanup();
  }
});

test("on a detached HEAD: the status says so, and git_stash pops or drops only what was stashed detached at that commit", async () => {
  const s = setup();
  try {
    const wt = addWorktree(s.root, null);
    s.cleanups.push(wt.cleanup);
    const at = { cwd: wt.path };
    s.write("src/app.ts", "detached\n", wt.path);
    const head = gitIn(wt.path, "rev-parse", "HEAD");
    assert.match(text(succeeded(await s.call("git_status", {}, at))), new RegExp(`^worktree wt \\(.+\\), HEAD detached at ${head.slice(0, 10)}: 1 unstaged`));
    succeeded(await s.call("git_stash", { action: "push", message: "detached work" }, at));
    s.write("src/cart.ts", "cart 2\n");
    s.git("stash", "push", "-q", "-m", "main's work");

    const list = data(succeeded(await s.call("git_stash", {}, at))).stashes as { sha: string; message: string; branch: string | null; mine: boolean }[];
    const ours = list.find((e) => e.message.includes("detached work")) ?? assert.fail("no detached entry");
    const mains = list.find((e) => e.message.includes("main's work")) ?? assert.fail("no main entry");
    assert.deepEqual([ours.branch, ours.mine, mains.branch, mains.mine], [null, true, "main", false]);
    failed(await s.call("git_stash", { action: "drop", sha: mains.sha }, at), `made on main, not detached at ${head.slice(0, 10)} as this checkout is`);
    succeeded(await s.call("git_stash", { action: "pop", sha: ours.sha }, at));
    assert.equal(s.read("src/app.ts", wt.path), "detached\n");

    // After a commit there, an entry stashed detached at the commit before is not its own any more.
    succeeded(await s.call("git_stash", { action: "push", message: "before the commit" }, at));
    const before = data(succeeded(await s.call("git_stash", {}, at))).stashes[0];
    s.write("README.md", "# moved\n", wt.path);
    gitIn(wt.path, "commit", "-q", "-am", "Detached commit");
    failed(await s.call("git_stash", { action: "pop", sha: before.sha }, at), "made on a detached HEAD, not detached at");
    assert.equal(data(succeeded(await s.call("git_stash", {}, at))).stashes.length, 2, "both entries stay");
  } finally {
    s.cleanup();
  }
});

// ------------------------------------------------------------------ whose checkout

test("a caller in a vibeboard page worktree reads it but never writes to it", async () => {
  const s = setup();
  try {
    const path = pageCheckoutPath(s.ctx.home, s.project.id, "pg_2");
    mkdirSync(dirname(path), { recursive: true });
    const wt = addWorktree(s.root, null, { path });
    s.cleanups.push(wt.cleanup);
    s.write("src/app.ts", "two\n", wt.path);
    const at = { cwd: join(wt.path, "src") };

    const status = data(succeeded(await s.call("git_status", {}, at)));
    assert.equal(status.checkout.kind, "page");
    assert.equal(status.checkout.writable, false);
    assert.equal(status.checkout.path, wt.path);
    assert.deepEqual(status.unstaged.map((f: { path: string }) => f.path), ["src/app.ts"]);
    assert.match(data(succeeded(await s.call("git_diff", {}, at))).diff, /^\+two$/m);
    succeeded(await s.call("git_stash", {}, at));

    failed(await s.call("git_stage", { paths: ["src/app.ts"] }, at), "vibeboard page worktree");
    failed(await s.call("git_stage", { all: true }, at), "vibeboard page worktree");
    assert.equal(stagedNames(s, wt.path), "", "nothing staged there");
    failed(await s.call("git_commit", { message: "No" }, at), "vibeboard page worktree");
    failed(await s.call("git_stash", { action: "push" }, at), "vibeboard page worktree");
    assert.equal(s.read("src/app.ts", wt.path), "two\n", "its files stay");
  } finally {
    s.cleanup();
  }
});

test("a task's agent writes in its own worktree; a task_id naming another checkout, a task of another project and a cwd outside the project are read-only", async () => {
  const s = setup();
  const elsewhere = createTempRepo();
  try {
    const wt = addWorktree(s.root, "vibeboard/task-12");
    s.cleanups.push(wt.cleanup);
    identity(wt.path);
    const own = task({ worktreePath: wt.path });
    const mainHead = s.git("rev-parse", "HEAD");

    s.write("src/app.ts", "task edit\n", wt.path);
    const inside = { cwd: wt.path, task: own };
    const staged = data(succeeded(await s.call("git_stage", { paths: ["src/app.ts"] }, inside)));
    assert.deepEqual([staged.status.checkout.kind, staged.status.checkout.label, staged.status.checkout.path], ["task", "Thread #12's worktree", wt.path]);
    succeeded(await s.call("git_commit", { message: "Task 12 edit" }, inside));
    assert.equal(gitIn(wt.path, "log", "-1", "--format=%s"), "Task 12 edit");
    assert.equal(s.git("rev-parse", "HEAD"), mainHead, "the main checkout is untouched");

    // task_id names #12 while the caller works in the main checkout: its worktree is read, never written.
    s.write("src/cart.ts", "cart 2\n", wt.path);
    const named = { cwd: s.root, task: own };
    const read = data(succeeded(await s.call("git_status", { task_id: "#12" }, named)));
    assert.deepEqual([read.checkout.path, read.checkout.writable], [wt.path, false]);
    assert.match(read.checkout.reason, /task_id names Task #12/);
    failed(await s.call("git_stage", { task_id: "#12", paths: ["src/cart.ts"] }, named), "the git tools change only the checkout you work in");
    assert.equal(stagedNames(s, wt.path), "");

    failed(await s.call("git_status", { task_id: "tsk_99" }, { cwd: wt.path, task: task({ id: "tsk_99", projectId: "prj_other", worktreePath: wt.path }) }), "is not a task of Demo");

    s.write("src/app.ts", "two\n");
    const outside = { cwd: elsewhere.root };
    const fromOutside = data(succeeded(await s.call("git_status", {}, outside)));
    assert.deepEqual([fromOutside.checkout.path, fromOutside.checkout.writable], [s.root, false]);
    failed(await s.call("git_stage", { paths: ["src/app.ts"] }, outside), "is not in a checkout of Demo");
    failed(await s.call("git_stash", { action: "push" }, outside), "is not in a checkout of Demo");
    assert.equal(stagedNames(s), "");

    // An HTTP client sends no cwd: the main checkout, writable.
    succeeded(await s.call("git_stage", { paths: ["src/app.ts"] }, { cwd: null }));
    assert.equal(stagedNames(s), "src/app.ts");
  } finally {
    elsewhere.cleanup();
    s.cleanup();
  }
});

test("a task's worktree named by task_id from a cwd outside the project is read-only; a task found only from the cwd yields to the checkout the cwd is in", async () => {
  const s = setup();
  const elsewhere = createTempRepo();
  try {
    const wt = addWorktree(s.root, "vibeboard/task-12");
    s.cleanups.push(wt.cleanup);
    const own = task({ worktreePath: wt.path });
    s.write("src/app.ts", "task edit\n", wt.path);
    const outside = { cwd: elsewhere.root, task: own };
    const read = data(succeeded(await s.call("git_status", { task_id: "#12" }, outside)));
    assert.deepEqual([read.checkout.path, read.checkout.writable], [wt.path, false]);
    assert.match(read.checkout.reason, /is not in a checkout of Demo \(task_id names Task #12\)/);
    failed(await s.call("git_stage", { task_id: "#12", paths: ["src/app.ts"] }, outside), "the git tools change only the checkout you work in");
    assert.equal(stagedNames(s, wt.path), "");

    // A worktree nested in the main checkout (as Claude Code makes them) while a root-mode task's thread runs: the
    // cwd's task is that root task (it covers every folder under the main checkout), yet the caller works in the nested one.
    const nested = addWorktree(s.root, "nested", { path: join(s.root, ".claude", "worktrees", "x") });
    s.cleanups.push(nested.cleanup);
    s.write("src/cart.ts", "nested edit\n", nested.path);
    const rootTask = task({ id: "tsk_7", number: 7, mode: "root", worktreePath: s.root });
    const inNested = { cwd: join(nested.path, "src"), task: rootTask };
    const status = data(succeeded(await s.call("git_status", {}, inNested)));
    assert.deepEqual([status.checkout.path, status.checkout.writable, status.checkout.label], [nested.path, true, "worktree x"]);
    assert.deepEqual(status.unstaged.map((f: { path: string }) => f.path), ["src/cart.ts"]);
    succeeded(await s.call("git_stage", { paths: ["src/cart.ts"] }, inNested));
    assert.equal(stagedNames(s, nested.path), "src/cart.ts");
    // Named with task_id, the root task's checkout is the main one: read, never written from the nested worktree.
    const named = data(succeeded(await s.call("git_status", { task_id: "#7" }, inNested)));
    assert.deepEqual([named.checkout.path, named.checkout.writable], [s.root, false]);
    assert.match(named.checkout.reason, /task_id names Task #7/);

    // The cwd's task of another project (a project passed explicitly): no error, just this project's checkout.
    const foreign = data(succeeded(await s.call("git_status", {}, { cwd: s.root, task: task({ projectId: "prj_other", worktreePath: wt.path }) })));
    assert.deepEqual([foreign.checkout.path, foreign.checkout.writable], [s.root, true]);
  } finally {
    elsewhere.cleanup();
    s.cleanup();
  }
});

test("vibeboard's other checkouts are read-only; a T3 thread's worktree is its agent's to change", async () => {
  const s = setup();
  try {
    const path = join(s.ctx.home, "scratch", "wt");
    mkdirSync(dirname(path), { recursive: true });
    const scratch = addWorktree(s.root, null, { path });
    s.cleanups.push(scratch.cleanup);
    s.write("src/app.ts", "two\n", scratch.path);
    const inHome = { cwd: scratch.path };
    const status = data(succeeded(await s.call("git_status", {}, inHome)));
    assert.deepEqual([status.checkout.kind, status.checkout.label, status.checkout.writable], ["page", "vibeboard checkout", false]);
    failed(await s.call("git_stage", { all: true }, inHome), "vibeboard keeps this checkout for its captures");
    assert.equal(stagedNames(s, scratch.path), "");

    const t3 = addWorktree(s.root, "t3/feature");
    s.cleanups.push(t3.cleanup);
    s.t3Threads.push(t3.path);
    s.write("src/app.ts", "t3 edit\n", t3.path);
    const staged = data(succeeded(await s.call("git_stage", { paths: ["src/app.ts"] }, { cwd: t3.path })));
    assert.deepEqual([staged.status.checkout.label, staged.status.checkout.writable], ["T3 thread's worktree wt", true]);
    assert.equal(stagedNames(s, t3.path), "src/app.ts");
  } finally {
    s.cleanup();
  }
});

test("the real MCP server lists the git tools in a project and hides them from a cwd outside every project", async () => {
  const s = setup();
  const elsewhere = createTempRepo();
  const server = createMcpServer(s.ctx);
  registerGitWorkMcp(s.ctx, server.registry);
  const http = createServer((req, res) => void server.handle(req, res, OWNER_VIEWER));
  await new Promise<void>((resolve) => http.listen(0, "127.0.0.1", resolve));
  const port = (http.address() as AddressInfo).port;
  try {
    const listed = async (cwd: string): Promise<string[]> => {
      const headers = { "content-type": "application/json", accept: "application/json, text/event-stream", [CWD_HEADER]: encodeURIComponent(cwd) };
      const init = await send(port, "POST", "/mcp", { headers, body: { jsonrpc: "2.0", id: 1, method: "initialize", params: { protocolVersion: "2025-06-18", capabilities: {}, clientInfo: { name: "test", version: "1" } } } });
      assert.equal(init.status, 200, init.text);
      const session = String(init.headers["mcp-session-id"]);
      const list = await send(port, "POST", "/mcp", { headers: { ...headers, "mcp-session-id": session }, body: { jsonrpc: "2.0", id: 2, method: "tools/list" } });
      assert.equal(list.status, 200, list.text);
      return (list.json.result.tools as { name: string }[]).map((t) => t.name).sort();
    };
    assert.deepEqual(await listed(join(s.root, "src")), [...TOOLS].sort());
    assert.deepEqual(await listed(elsewhere.root), []);
  } finally {
    server.close();
    await new Promise<void>((resolve) => http.close(() => resolve()));
    elsewhere.cleanup();
    s.cleanup();
  }
});
