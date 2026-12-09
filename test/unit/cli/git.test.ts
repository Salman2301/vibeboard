// `vibeboard git` (src/cli/commands/git.ts) and the routes it reads (registerCheckoutGitRoutes in
// src/pages/gitwork-routes.ts): the formatting of status (read-only checkouts, the recapture hint only for the checkout
// you are in), worktrees and submodules as pure units; the routes owner-only, taking only a checkout of the project
// (`?checkout=`), labelled as the Git panel would, beside the other git routes in the real router; and the command end
// to end against a real daemon HTTP server on a temp repo with a worktree and a submodule (the project found from
// --checkout outside every project), including an older daemon without the routes.
import assert from "node:assert/strict";
import { mkdirSync, realpathSync, writeFileSync } from "node:fs";
import { dirname, join } from "node:path";
import { test } from "node:test";
import { GitServiceImpl } from "../../../src/board/git.ts";
import { registerBoardRoutes } from "../../../src/board/routes.ts";
import type { Io } from "../../../src/cli/args.ts";
import { formatStatus, formatSubmodules, formatWorktrees } from "../../../src/cli/commands/git.ts";
import { main } from "../../../src/cli/main.ts";
import { HttpError, type RequestCtx } from "../../../src/core/context.ts";
import { checkAccess, HttpRouter } from "../../../src/daemon/router.ts";
import { registerPageGitRoutes } from "../../../src/pages/gitroutes.ts";
import { registerCheckoutGitRoutes, registerGitRefRoutes, registerGitWorkRoutes } from "../../../src/pages/gitwork-routes.ts";
import { pageCheckoutPath } from "../../../src/runner/pagecheckout.ts";
import type { CheckoutStatus, Project, SubmoduleEntry, Task, WorkingFile, WorktreeEntry } from "../../../src/shared/types.ts";
import { createTempRepo, createTestCtx } from "../../helpers/ctx.ts";
import { addSubmodule, addWorktree, gitIn, identity, isolateGit, rejects } from "../../helpers/git.ts";
import { FakeRouter, OWNER_VIEWER, guestViewer } from "../comments/fixtures.ts";
import { MCP_TOKEN, startTestServer } from "../platform/harness.ts";

isolateGit();

const SCREENS: Record<string, string[]> = { "src/app.ts": ["home"], "src/cart.ts": ["cart", "checkout"] };

// ------------------------------------------------------------------ formatting

function file(patch: Partial<WorkingFile>): WorkingFile {
  return { path: "x", origPath: null, staged: null, unstaged: null, untracked: false, conflicted: false, conflict: null, submodule: null, screens: [], ...patch };
}

function status(patch: Partial<CheckoutStatus> = {}): CheckoutStatus {
  return {
    checkout: { kind: "main", label: "main checkout", writable: true, reason: null, path: "/repo" },
    branch: "main",
    head: "a".repeat(40),
    upstream: null,
    ahead: null,
    behind: null,
    base: "main",
    aheadBase: 0,
    behindBase: 0,
    operation: null,
    files: [],
    omittedFiles: 0,
    stashes: 0,
    affectedScreens: [],
    boardPush: false,
    pushPolicy: "ask",
    quality: "ok",
    dirtySubmodules: [],
    ...patch,
  };
}

test("formatStatus: the checkout, its branch against upstream and base, files by group with their screens, and the warnings", () => {
  const out = formatStatus(
    status({
      checkout: { kind: "worktree", label: "your worktree demo-fix", writable: true, reason: null, path: "/repo-fix" },
      branch: "fix/login",
      upstream: "origin/fix/login",
      ahead: 2,
      behind: 1,
      aheadBase: 3,
      behindBase: 4,
      operation: "merge",
      files: [
        file({ path: "src/a.ts", conflicted: true, conflict: "both modified", screens: ["home"] }),
        file({ path: "src/app.ts", staged: "modified", unstaged: "modified", screens: ["home"] }),
        file({ path: "src/new.ts", origPath: "src/old.ts", staged: "renamed" }),
        file({ path: "libs/ui", unstaged: "modified", submodule: { commitChanged: true, modified: false, untracked: true } }),
        file({ path: "notes.md", untracked: true }),
      ],
      omittedFiles: 7,
      stashes: 2,
      affectedScreens: ["home", "cart"],
      quality: "partial",
      dirtySubmodules: ["libs/ui"],
    }),
  );
  assert.equal(
    out,
    [
      "your worktree demo-fix  /repo-fix",
      "On fix/login, tracking origin/fix/login: 2 ahead, 1 behind. Against main: 3 ahead, 4 behind.",
      "A merge is in progress: resolve the conflicts and commit, or abort it in a terminal.",
      "",
      "WHERE       CHANGE                                     PATH                      SCREENS",
      "conflicted  both modified                              src/a.ts                  home",
      "staged      modified                                   src/app.ts                home",
      "staged      renamed                                    src/old.ts -> src/new.ts  -",
      "unstaged    modified                                   src/app.ts                home",
      "unstaged    modified (new commits, untracked content)  libs/ui                   -",
      "untracked   new                                        notes.md                  -",
      "… and 7 more files.",
      "! 2 screens stale: home, cart (recapture: vibeboard capture --screen home,cart)",
      "! Edits inside 1 submodule the apps read: libs/ui.",
      "! Partial: some untracked files are over 5 MB and are not hashed, so the board cannot tell when they change.",
      "2 stash entries (refs/stash is shared by every worktree of the repo).",
    ].join("\n"),
  );
});

test("formatStatus: clean on the base branch, detached, no commits yet, no upstream, an unknown state and many stale screens", () => {
  assert.equal(formatStatus(status()), "main checkout  /repo\nOn main (no upstream).\n\n✓ Nothing to commit: the working tree is clean.");
  assert.match(formatStatus(status({ branch: null, head: "0123456789abcdef" })), /^HEAD detached at 0123456789\. Against main: 0 ahead, 0 behind\.$/m);
  assert.match(formatStatus(status({ head: null })), /^On main, no commits yet\.$/m);
  const screens = Array.from({ length: 25 }, (_, i) => `s${i}`);
  const many = formatStatus(status({ quality: "unknown", affectedScreens: screens, files: [file({ path: "a", unstaged: "deleted" })] }));
  assert.match(many, /^! 25 screens stale: s0, .*, s19 and 5 more$/m, "named up to 20, no recapture hint past 10");
  assert.match(many, /^! Unknown: the board could not read this checkout's state \(git failed\), so its screens count as stale\.$/m);
  assert.match(many, /^unstaged  deleted  a     -$/m);
});

test("formatStatus: a read-only checkout says so and why; the recapture hint only for the checkout you are in", () => {
  const reason = "Task #12 works in this worktree: reply on the task, or apply its try.";
  const theirs = formatStatus(status({ checkout: { kind: "task", label: "Task #12's worktree", writable: false, reason, path: "/wt/12" }, branch: "vibeboard/task-12" }));
  assert.deepEqual(theirs.split("\n").slice(0, 3), ["Task #12's worktree · read-only  /wt/12", reason, "On vibeboard/task-12 (no upstream). Against main: 0 ahead, 0 behind."]);
  const stale = status({ affectedScreens: ["home"], files: [file({ path: "src/app.ts", unstaged: "modified", screens: ["home"] })] });
  assert.match(formatStatus(stale), /^! 1 screen stale: home \(recapture: vibeboard capture --screen home\)$/m);
  assert.match(formatStatus(stale, { here: false }), /^! 1 screen stale: home$/m);
});

test("formatWorktrees: whose each one is, its branch or detached HEAD, dirty, ahead / behind and its board", () => {
  const entry = (patch: Partial<WorktreeEntry>): WorktreeEntry => ({
    path: "/repo",
    branch: "main",
    head: "b".repeat(40),
    detached: false,
    locked: null,
    prunable: null,
    kind: "main",
    label: "main checkout",
    taskId: null,
    taskNumber: null,
    pageId: null,
    pageSlug: null,
    dirty: false,
    ahead: null,
    behind: null,
    removeRefusal: null,
    ...patch,
  });
  const out = formatWorktrees([
    entry({ dirty: true, ahead: 2, behind: 0, pageSlug: "main" }),
    entry({ path: "/wt/12", branch: "vibeboard/task-12", kind: "task", label: "Task #12", taskNumber: 12, pageSlug: "task-12" }),
    entry({ path: "/vb/pages/pg_2", branch: null, detached: true, kind: "page", label: "vibeboard page staging" }),
    entry({ path: "/repo-old", branch: "old", kind: "user", label: "your worktree", locked: "on a USB disk", prunable: "gitdir file points to non-existent location", dirty: null }),
  ]);
  assert.equal(
    out,
    [
      "PATH            BRANCH              KIND                             DIRTY  AHEAD/BEHIND  BOARD",
      "/repo           main                main checkout                    yes    +2 -0         main",
      "/wt/12          vibeboard/task-12   Task #12                         no     -             task-12",
      "/vb/pages/pg_2  (detached bbbbbbb)  vibeboard page staging           no     -             -",
      "/repo-old       old                 your worktree, locked, prunable  -      -             -",
    ].join("\n"),
  );
  assert.equal(formatWorktrees([]), "No worktrees.");
});

test("formatSubmodules: recorded and checked-out commits, state, edits inside and the apps it feeds", () => {
  const sub = (patch: Partial<SubmoduleEntry>): SubmoduleEntry => ({ path: "libs/ui", url: "../ui", branch: null, recorded: "c".repeat(40), checkedOut: "c".repeat(40), state: "clean", dirty: { modified: false, untracked: false }, apps: ["web"], ...patch });
  const out = formatSubmodules([
    sub({}),
    sub({ path: "libs/kit", checkedOut: "d".repeat(40), state: "out-of-sync", dirty: { modified: true, untracked: true }, apps: ["web", "admin"] }),
    sub({ path: "vendor/x", checkedOut: null, state: "uninitialized", dirty: null, apps: [] }),
  ]);
  assert.equal(
    out,
    [
      "PATH      RECORDED    CHECKED OUT  STATE          DIRTY                APPS",
      "libs/ui   cccccccccc  cccccccccc   clean          no                   web",
      "libs/kit  cccccccccc  dddddddddd   out-of-sync    modified, untracked  web, admin",
      "vendor/x  cccccccccc  -            uninitialized  -                    -",
    ].join("\n"),
  );
  assert.equal(formatSubmodules([]), "No submodules.");
});

// ------------------------------------------------------------------ routes

function setup() {
  const repo = createTempRepo({ "README.md": "# demo\n", "src/app.ts": "one\n", "src/cart.ts": "cart\n" });
  identity(repo.root);
  const root = realpathSync(repo.root);
  const project = { id: "prj_1", slug: "demo", name: "Demo", root: repo.root, baseBranch: "main", t3ProjectId: null } as Project;
  const git = new GitServiceImpl({ project: () => project, apps: () => null, affectedScreens: () => [] });
  const live = new Map<string, Task>();
  /** Worktrees T3 threads work in (T3 connected). */
  const t3Threads: string[] = [];
  const ctx = createTestCtx({
    projects: {
      get: (ref: string) => {
        if (ref !== project.id && ref !== project.slug) throw new HttpError(404, "Project not found.", "not_found");
        return project;
      },
    },
    git,
    board: { affectedScreens: (_id: string, paths: string[]) => [...new Set(paths.flatMap((p) => SCREENS[p] ?? []))] },
    tasks: { byCheckout: (path: string) => live.get(realpathSync(path)) ?? null, list: () => [...live.values()] },
    t3: { status: () => ({ connected: true }), threads: () => t3Threads.map((worktreePath) => ({ worktreePath })) },
  } as never);
  const cleanups: (() => void)[] = [];
  return { repo, root, project, ctx, live, t3Threads, cleanups, cleanup: () => (cleanups.reverse().forEach((c) => c()), ctx.cleanup(), repo.cleanup()) };
}

function routeCtx(s: ReturnType<typeof setup>, opts: { query?: Record<string, string>; viewer?: RequestCtx["viewer"] } = {}): RequestCtx {
  return {
    req: { headers: {}, method: "GET" } as unknown as RequestCtx["req"],
    res: {} as RequestCtx["res"],
    url: new URL("http://127.0.0.1/"),
    params: { project: "demo" },
    query: new URLSearchParams(opts.query ?? {}),
    viewer: opts.viewer ?? OWNER_VIEWER,
    body: async <T>() => ({}) as T,
    raw: async () => Buffer.alloc(0),
    project: () => s.project,
  };
}

test("the checkout routes are owner-only, take only a checkout of the project, and label it as the Git panel would", async () => {
  const s = setup();
  const elsewhere = createTempRepo();
  try {
    const router = new FakeRouter();
    registerCheckoutGitRoutes(s.ctx, router);
    assert.deepEqual(
      router.routes.map((r) => `${r.access} ${r.method} ${r.path}`),
      ["owner GET /api/p/:project/git/status", "owner GET /api/p/:project/git/submodules"],
    );
    for (const route of router.routes) {
      assert.throws(() => checkAccess(route.access, routeCtx(s, { viewer: guestViewer("g1") })), (error: HttpError) => error.status === 403 && error.code === "owner_only");
    }
    const status = (query?: Record<string, string>) => Promise.resolve().then(() => router.route("GET", "/api/p/:project/git/status").handler(routeCtx(s, { query }))) as Promise<CheckoutStatus>;

    writeFileSync(join(s.root, "src/app.ts"), "two\n");
    const main = await status();
    assert.deepEqual([main.checkout.kind, main.checkout.path, main.quality], ["main", s.root, "ok"]);
    assert.deepEqual(main.files.map((f) => [f.path, f.unstaged, f.screens]), [["src/app.ts", "modified", ["home"]]]);
    assert.deepEqual(main.dirtySubmodules, []);

    const wt = addWorktree(s.root, "fix/login");
    s.cleanups.push(wt.cleanup);
    const mine = await status({ checkout: join(wt.path, "src") });
    assert.deepEqual([mine.checkout.kind, mine.checkout.path, mine.checkout.writable, mine.branch], ["worktree", wt.path, true, "fix/login"]);
    assert.match(mine.checkout.label, /^your worktree /);

    s.live.set(wt.path, { id: "tsk_12", number: 12, projectId: "prj_1", mode: "worktree", worktreePath: wt.path, state: "working" } as Task);
    const theirs = await status({ checkout: wt.path });
    assert.deepEqual([theirs.checkout.kind, theirs.checkout.label, theirs.checkout.writable], ["task", "Thread #12's worktree", false]);

    // vibeboard's page worktree, another of its checkouts (in its home) and a T3 thread's worktree: read-only, with why.
    const pagePath = pageCheckoutPath(s.ctx.home, s.project.id, "pg_2");
    mkdirSync(dirname(pagePath), { recursive: true });
    const page = addWorktree(s.root, null, { path: pagePath });
    s.cleanups.push(page.cleanup);
    const scratchPath = join(s.ctx.home, "scratch", "wt");
    mkdirSync(dirname(scratchPath), { recursive: true });
    const scratch = addWorktree(s.root, null, { path: scratchPath });
    s.cleanups.push(scratch.cleanup);
    const t3 = addWorktree(s.root, "t3/feature");
    s.cleanups.push(t3.cleanup);
    s.t3Threads.push(t3.path);
    const seen = async (path: string) => {
      const c = (await status({ checkout: path })).checkout;
      return [c.kind, c.label, c.writable, c.reason];
    };
    assert.deepEqual(await seen(page.path), ["page", "page worktree", false, "This is a vibeboard page worktree: vibeboard resets it to its page's branch tip, so nothing changed here is kept. Change code in your own checkout."]);
    assert.deepEqual(await seen(scratch.path), ["page", "vibeboard checkout", false, "vibeboard keeps this checkout for its captures and resets or removes it: change code in your own checkout."]);
    assert.deepEqual(await seen(t3.path), ["worktree", "T3 thread's worktree wt", false, "A T3 thread works in this worktree: change it there."]);

    for (const bad of [elsewhere.root, "src", join(s.root, "missing"), "/"]) await rejects(status({ checkout: bad }), 400, "not_a_checkout");
    const submodules = await Promise.resolve(router.route("GET", "/api/p/:project/git/submodules").handler(routeCtx(s, { query: { checkout: wt.path } })));
    assert.deepEqual(submodules, []);
    await rejects(Promise.resolve().then(() => router.route("GET", "/api/p/:project/git/submodules").handler(routeCtx(s, { query: { checkout: elsewhere.root } }))), 400, "not_a_checkout");
  } finally {
    elsewhere.cleanup();
    s.cleanup();
  }
});

test("in the real router the checkout routes sit beside the project's git routes (git, log, refs, worktrees) and the page ones", () => {
  const ctx = createTestCtx();
  try {
    const router = new HttpRouter();
    registerBoardRoutes(router, { ctx } as never);
    registerPageGitRoutes(ctx, router);
    registerGitWorkRoutes(ctx, router);
    registerGitRefRoutes(ctx, router);
    registerCheckoutGitRoutes(ctx, router);
    const found = (path: string) => {
      const m = router.match("GET", `/api/p/demo${path}`);
      return m.kind === "found" ? m.route.path : m.kind;
    };
    assert.equal(found("/git/status"), "/api/p/:project/git/status");
    assert.equal(found("/git/submodules"), "/api/p/:project/git/submodules");
    for (const path of ["/git", "/git/log", "/git/refs", "/git/worktrees"]) assert.equal(found(path), `/api/p/:project${path}`);
    assert.equal(found("/pages/explore%3Amain/git/status"), "/api/p/:project/pages/:page/git/status");
    assert.equal(found("/pages/explore%3Amain/git/submodules"), "/api/p/:project/pages/:page/git/submodules");
  } finally {
    ctx.cleanup();
  }
});

// ------------------------------------------------------------------ end to end

function fakeIo(home: string, cwd: string): Io & { stdout: string[]; stderr: string[] } {
  const stdout: string[] = [];
  const stderr: string[] = [];
  return { home, cwd, stdout, stderr, out: (line = "") => void stdout.push(line), err: (line = "") => void stderr.push(line), interactive: false, ask: async () => "" };
}

/** A real daemon HTTP server on the temp repo (health, projects and, unless `old`, the git routes), found through <home>/daemon.json. */
async function serve(s: ReturnType<typeof setup>, opts: { old?: boolean } = {}) {
  const server = await startTestServer(s.ctx);
  server.router.get("/api/health", () => ({ ok: true, version: "test" }), { access: "public" });
  server.router.get("/api/projects", () => [{ ...s.project, apps: [], branch: "main", dirty: false }]);
  if (!opts.old) {
    registerGitRefRoutes(s.ctx, server.router);
    registerCheckoutGitRoutes(s.ctx, server.router);
  }
  writeFileSync(join(s.ctx.home, "daemon.json"), JSON.stringify({ port: server.port, pid: process.pid, token: MCP_TOKEN, startedAt: new Date().toISOString(), version: "test" }));
  return server;
}

test("vibeboard git status, worktrees and submodules against a daemon: the checkout you are in, --checkout, --json, and the refusals", async () => {
  const s = setup();
  const elsewhere = createTempRepo();
  const server = await serve(s);
  try {
    const wt = addWorktree(s.root, "fix/login");
    s.cleanups.push(wt.cleanup);
    writeFileSync(join(wt.path, "src/cart.ts"), "cart 2\n");
    writeFileSync(join(s.root, "src/app.ts"), "two\n");

    const inWorktree = fakeIo(s.ctx.home, join(wt.path, "src"));
    assert.equal(await main(["git", "status", "--json"], inWorktree), 0, inWorktree.stderr.join("\n"));
    const json = JSON.parse(inWorktree.stdout.join("\n")) as CheckoutStatus;
    assert.deepEqual([json.checkout.path, json.branch, json.quality], [wt.path, "fix/login", "ok"]);
    assert.deepEqual(json.files.map((f) => f.path), ["src/cart.ts"]);
    assert.deepEqual(json.affectedScreens, ["cart", "checkout"]);

    const inMain = fakeIo(s.ctx.home, s.root);
    assert.equal(await main(["git"], inMain), 0, inMain.stderr.join("\n"));
    const text = inMain.stdout.join("\n");
    assert.match(text, /^main checkout  /);
    assert.match(text, /^unstaged  modified  src\/app\.ts  home$/m);
    assert.match(text, /^! 1 screen stale: home \(recapture: vibeboard capture --screen home\)$/m);

    const named = fakeIo(s.ctx.home, s.root);
    assert.equal(await main(["git", "status", "--checkout", wt.path, "--json"], named), 0);
    assert.equal((JSON.parse(named.stdout.join("\n")) as CheckoutStatus).checkout.path, wt.path);
    // Another checkout than the one you are in: `vibeboard capture` here would not capture it, so no recapture hint.
    const other = fakeIo(s.ctx.home, s.root);
    assert.equal(await main(["git", "status", "--checkout", wt.path], other), 0, other.stderr.join("\n"));
    assert.match(other.stdout.join("\n"), /^! 2 screens stale: cart, checkout$/m);
    const inIt = fakeIo(s.ctx.home, wt.path);
    assert.equal(await main(["git", "status", "--checkout", wt.path], inIt), 0, inIt.stderr.join("\n"));
    assert.match(inIt.stdout.join("\n"), /^! 2 screens stale: cart, checkout \(recapture: vibeboard capture --screen cart,checkout\)$/m);
    // Outside every project, --checkout names the project too.
    const byCheckout = fakeIo(s.ctx.home, elsewhere.root);
    assert.equal(await main(["git", "status", "--checkout", join(wt.path, "src"), "--json"], byCheckout), 0, byCheckout.stderr.join("\n"));
    assert.equal((JSON.parse(byCheckout.stdout.join("\n")) as CheckoutStatus).checkout.path, wt.path);

    const fromElsewhere = fakeIo(s.ctx.home, elsewhere.root);
    assert.equal(await main(["git", "status", "--project", "demo", "--json"], fromElsewhere), 0, "another repo's cwd: the main checkout");
    assert.equal((JSON.parse(fromElsewhere.stdout.join("\n")) as CheckoutStatus).checkout.path, s.root);
    const foreign = fakeIo(s.ctx.home, s.root);
    assert.equal(await main(["git", "status", "--checkout", elsewhere.root], foreign), 1);
    assert.match(foreign.stderr.join("\n"), /is not a checkout of Demo/);

    const worktrees = fakeIo(s.ctx.home, s.root);
    assert.equal(await main(["git", "worktrees"], worktrees), 0, worktrees.stderr.join("\n"));
    const table = worktrees.stdout.join("\n").split("\n");
    assert.match(table[0], /^PATH +BRANCH +KIND +DIRTY +AHEAD\/BEHIND +BOARD$/);
    assert.ok(table.some((l) => l.startsWith(s.root) && /main checkout +yes/.test(l)), table.join("\n"));
    assert.ok(table.some((l) => l.startsWith(wt.path) && /fix\/login +your worktree +yes/.test(l)), table.join("\n"));
    const worktreesJson = fakeIo(s.ctx.home, s.root);
    assert.equal(await main(["git", "worktrees", "--json"], worktreesJson), 0);
    assert.deepEqual((JSON.parse(worktreesJson.stdout.join("\n")) as WorktreeEntry[]).map((w) => w.kind), ["main", "user"]);

    const submodules = fakeIo(s.ctx.home, wt.path);
    assert.equal(await main(["git", "submodules"], submodules), 0);
    assert.deepEqual(submodules.stdout, ["No submodules."]);
    const submodulesJson = fakeIo(s.ctx.home, wt.path);
    assert.equal(await main(["git", "submodules", "--json"], submodulesJson), 0);
    assert.deepEqual(JSON.parse(submodulesJson.stdout.join("\n")), []);

    const usage = fakeIo(s.ctx.home, s.root);
    assert.equal(await main(["git", "push"], usage), 2);
    assert.match(usage.stderr.join("\n"), /Unknown git command "push": use status, worktrees or submodules\./);
    assert.equal(await main(["git", "worktrees", "--checkout", wt.path], fakeIo(s.ctx.home, s.root)), 2);
    assert.equal(await main(["git", "status", "extra"], fakeIo(s.ctx.home, s.root)), 2);
  } finally {
    await server.close();
    elsewhere.cleanup();
    s.cleanup();
  }
});

test("vibeboard git submodules lists a real submodule: recorded and checked-out commits, state, edits inside", async () => {
  const s = setup();
  const server = await serve(s);
  try {
    const sub = addSubmodule(s.root, "libs/ui");
    s.cleanups.push(sub.cleanup);
    writeFileSync(join(s.root, "libs/ui/new.txt"), "new\n");
    const recorded = gitIn(s.root, "rev-parse", "HEAD:libs/ui").slice(0, 10);
    const io = fakeIo(s.ctx.home, s.root);
    assert.equal(await main(["git", "submodules"], io), 0, io.stderr.join("\n"));
    assert.deepEqual(io.stdout.join("\n").split("\n"), [
      "PATH     RECORDED    CHECKED OUT  STATE  DIRTY      APPS",
      `libs/ui  ${recorded}  ${recorded}   clean  untracked  -`,
    ]);
  } finally {
    await server.close();
    s.cleanup();
  }
});

test("vibeboard git against an older daemon without the routes says to restart it", async () => {
  const s = setup();
  const server = await serve(s, { old: true });
  try {
    for (const verb of ["status", "worktrees", "submodules"]) {
      const io = fakeIo(s.ctx.home, s.root);
      assert.equal(await main(["git", verb], io), 1, verb);
      assert.match(io.stderr.join("\n"), /cannot answer `vibeboard git` yet: restart it/);
      assert.deepEqual(io.stdout, []);
    }
  } finally {
    await server.close();
    s.cleanup();
  }
});
