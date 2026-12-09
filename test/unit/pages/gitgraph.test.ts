import assert from "node:assert/strict";
import { execFileSync } from "node:child_process";
import { mkdtempSync, realpathSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { test } from "node:test";
import type { RequestCtx } from "../../../src/core/context.ts";
import { layoutLanes, pageCommit, pageCommitDiff, pageGitGraph, type LaneRow } from "../../../src/pages/gitpanel.ts";
import { registerPageGitRoutes } from "../../../src/pages/gitroutes.ts";
import type { GitCommitDetail, GitGraph, GitGraphRow, Page, Project } from "../../../src/shared/types.ts";
import { createTempRepo, createTestCtx } from "../../helpers/ctx.ts";
import { FakeRouter, OWNER_VIEWER } from "../comments/fixtures.ts";

// The git the code under test runs must not read the user's config (signing, hooks).
process.env.GIT_CONFIG_GLOBAL = "/dev/null";
process.env.GIT_CONFIG_NOSYSTEM = "1";

type Commit = { sha: string; parents: string[] };

const c = (sha: string, ...parents: string[]): Commit => ({ sha, parents });

/**
 * Replays the drawing rule over the rows: each line carries the commit it heads for, so a line may end only at that
 * commit's dot, a pass-through only carries another commit on, and every parent leaves the dot with its own line.
 */
function assertDrawable(commits: Commit[], rows: LaneRow[]): void {
  assert.equal(rows.length, commits.length);
  let carried = new Map<number, string>();
  commits.forEach((commit, i) => {
    const row = rows[i];
    const at = `row ${i} (${commit.sha})`;
    assert.deepEqual(row.up, [...carried.keys()].sort((a, b) => a - b), `${at}: up is where the lines above end`);
    const first = row.up.find((col) => carried.get(col) === commit.sha);
    if (first === undefined) assert.ok(!row.up.includes(row.lane), `${at}: a new tip sits on no line`);
    else assert.equal(row.lane, first, `${at}: the dot sits on the first line heading for it`);
    const next = new Map<number, string>();
    for (const col of row.up) {
      if (col !== row.lane && row.down.some((e) => e.from === col)) {
        assert.notEqual(carried.get(col), commit.sha, `${at}: column ${col} passes by its own commit`);
        assert.deepEqual(row.down.filter((e) => e.from === col), [{ from: col, to: col }], `${at}: a pass-through goes straight down`);
        next.set(col, carried.get(col) as string);
      } else {
        assert.equal(carried.get(col), commit.sha, `${at}: column ${col} ends at the wrong dot`);
      }
    }
    for (const e of row.down) assert.ok(e.from === row.lane || next.has(e.from), `${at}: edge from ${e.from} starts nowhere`);
    const own = row.down.filter((e) => e.from === row.lane);
    assert.equal(own.length, commit.parents.length, `${at}: one line per parent`);
    own.forEach((e, k) => {
      const there = next.get(e.to);
      assert.ok(there === undefined || there === commit.parents[k], `${at}: parent ${k} joins a line heading elsewhere`);
      next.set(e.to, commit.parents[k]);
    });
    carried = next;
  });
}

test("layoutLanes: linear history stays in lane 0", () => {
  const commits = [c("c", "b"), c("b", "a"), c("a")];
  const rows = layoutLanes(commits);
  assertDrawable(commits, rows);
  assert.deepEqual(rows, [
    { lane: 0, up: [], down: [{ from: 0, to: 0 }] },
    { lane: 0, up: [0], down: [{ from: 0, to: 0 }] },
    { lane: 0, up: [0], down: [] },
  ]);
});

test("layoutLanes: a branch merged back opens a lane and meets the base line at the fork point", () => {
  // git's topo order: the merge, the merged branch, then the base's own commit, then the fork point.
  const commits = [c("m", "b1", "f1"), c("f1", "a"), c("b1", "a"), c("a", "root"), c("root")];
  const rows = layoutLanes(commits);
  assertDrawable(commits, rows);
  assert.deepEqual(rows, [
    { lane: 0, up: [], down: [{ from: 0, to: 0 }, { from: 0, to: 1 }] },
    { lane: 1, up: [0, 1], down: [{ from: 0, to: 0 }, { from: 1, to: 1 }] },
    // The base's line stays in lane 0; the branch's line keeps lane 1 down to the fork point.
    { lane: 0, up: [0, 1], down: [{ from: 1, to: 1 }, { from: 0, to: 0 }] },
    { lane: 0, up: [0, 1], down: [{ from: 0, to: 0 }] },
    { lane: 0, up: [0], down: [] },
  ]);
});

test("layoutLanes: two tips on one parent join leftwards at once", () => {
  const commits = [c("x", "p"), c("y", "p"), c("p")];
  const rows = layoutLanes(commits);
  assertDrawable(commits, rows);
  assert.deepEqual(rows, [
    { lane: 0, up: [], down: [{ from: 0, to: 0 }] },
    { lane: 1, up: [0], down: [{ from: 0, to: 0 }, { from: 1, to: 0 }] },
    { lane: 0, up: [0], down: [] },
  ]);
});

test("layoutLanes: a merge whose parent is past the window still draws its line down", () => {
  const commits = [c("m", "a", "outside"), c("a", "root")];
  const rows = layoutLanes(commits);
  assertDrawable(commits, rows);
  assert.deepEqual(rows, [
    { lane: 0, up: [], down: [{ from: 0, to: 0 }, { from: 0, to: 1 }] },
    { lane: 0, up: [0, 1], down: [{ from: 1, to: 1 }, { from: 0, to: 0 }] },
  ]);
});

test("layoutLanes: a merge parent joins the line already heading for it", () => {
  const commits = [c("x", "p"), c("m", "a", "p"), c("p", "a"), c("a")];
  const rows = layoutLanes(commits);
  assertDrawable(commits, rows);
  assert.deepEqual(rows, [
    { lane: 0, up: [], down: [{ from: 0, to: 0 }] },
    { lane: 1, up: [0], down: [{ from: 0, to: 0 }, { from: 1, to: 1 }, { from: 1, to: 0 }] },
    // p's first parent is already on its way in lane 1, to its right: both lines meet at a's dot.
    { lane: 0, up: [0, 1], down: [{ from: 1, to: 1 }, { from: 0, to: 0 }] },
    { lane: 0, up: [0, 1], down: [] },
  ]);
});

test("layoutLanes: freed lanes are reused and trailing ones trimmed", () => {
  // Two branches merged in turn and a tip of its own, all off the same base commits.
  const commits = [c("m2", "m1", "p2"), c("p2", "m1"), c("tip", "m1"), c("m1", "a", "p1"), c("p1", "a"), c("a")];
  const rows = layoutLanes(commits);
  assertDrawable(commits, rows);
  assert.deepEqual(
    rows.map((r) => r.lane),
    [0, 1, 1, 0, 1, 0],
  );
  assert.deepEqual(rows.at(-1), { lane: 0, up: [0], down: [] });
  assert.ok(rows.every((r) => Math.max(r.lane, ...r.up, ...r.down.map((e) => e.to)) <= 1), "two lanes are enough");
});

// ------------------------------------------------------------------ on a repository

function setup() {
  const repo = createTempRepo({ "README.md": "# demo\n" });
  const originDir = mkdtempSync(join(tmpdir(), "vibeboard-origin-"));
  const project = { id: "prj_1", slug: "demo", name: "Demo", root: repo.root, baseBranch: "main", t3ProjectId: null } as Project;
  const ctx = createTestCtx({ projects: { get: () => project } } as never);
  const commit = (path: string, content: string, message: string) => {
    repo.write(path, content);
    repo.git("add", "-A");
    repo.git("commit", "-q", "-m", message);
    return repo.git("rev-parse", "HEAD");
  };
  return {
    repo,
    project,
    ctx,
    originDir,
    commit,
    cleanup: () => {
      ctx.cleanup();
      repo.cleanup();
      rmSync(originDir, { recursive: true, force: true });
    },
  };
}

function page(patch: Partial<Page> = {}): Page {
  return { id: "pg_1", projectId: "prj_1", kind: "explore", slug: "main", title: "main", branch: "main", base: true, basePageId: null, pr: null, issue: null, taskIds: [], checkout: null, ...patch } as Page;
}

const bySubject = (rows: GitGraphRow[], subject: string): GitGraphRow => {
  const row = rows.find((r) => r.subject === subject);
  assert.ok(row, `no row "${subject}"`);
  return row;
};

async function rejects(promise: Promise<unknown>, status: number, code: string): Promise<void> {
  await assert.rejects(promise, (error: { status?: number; code?: string }) => {
    assert.equal(error.status, status);
    assert.equal(error.code, code);
    return true;
  });
}

test("the graph shows working files, local and pushed commits, the upstream, refs and lanes", async () => {
  const s = setup();
  try {
    const root = s.repo.git("rev-parse", "HEAD");
    execFileSync("git", ["init", "-q", "--bare", join(s.originDir, "o.git")]);
    s.repo.git("remote", "add", "origin", join(s.originDir, "o.git"));
    s.repo.git("push", "-q", "-u", "origin", "main");
    s.repo.git("remote", "set-head", "origin", "main");
    s.repo.git("checkout", "-q", "-b", "feature");
    const feature = s.commit("feature.txt", "feature\n", "feature work");
    s.repo.git("checkout", "-q", "main");
    const mainWork = s.commit("main.txt", "main\n", "main work");
    s.repo.git("merge", "-q", "--no-ff", "-m", "Merge feature", "feature");
    s.repo.git("tag", "-a", "v1", "-m", "release 1", mainWork);
    s.repo.git("push", "-q", "origin", "main");
    // origin moves on without us, and we commit without pushing: 1 ahead, 1 behind.
    const remoteOnly = s.repo.git("commit-tree", "HEAD^{tree}", "-p", "HEAD", "-m", "remote only");
    s.repo.git("push", "-q", "origin", `${remoteOnly}:refs/heads/main`);
    s.repo.git("fetch", "-q", "origin");
    const local = s.commit("local.txt", "local\n", "local only");
    // A run's ref is vibeboard's own: no decoration, and no sign of a push.
    s.repo.git("update-ref", "refs/vibeboard/runs/1", "HEAD");
    s.repo.write("README.md", "# edited\n");
    s.repo.write("staged.txt", "staged\n");
    s.repo.git("add", "staged.txt");
    s.repo.write("untracked.txt", "new\n");

    const graph = await pageGitGraph(s.ctx, s.project, page());
    assert.equal(graph.checkout, realpathSync(s.repo.root));
    assert.equal(graph.branch, "main");
    assert.equal(graph.head, local);
    assert.equal(graph.upstream, "origin/main");
    assert.deepEqual([graph.ahead, graph.behind], [1, 1]);
    assert.equal(graph.base, "main");
    assert.deepEqual(graph.working?.map((f) => `${f.where} ${f.kind} ${f.path}`).sort(), ["staged added staged.txt", "unstaged modified README.md", "untracked untracked untracked.txt"]);
    assert.equal(graph.hasMore, false);
    assert.deepEqual(graph.rows.map((r) => r.subject).sort(), ["Merge feature", "feature work", "initial", "local only", "main work", "remote only"]);

    const top = bySubject(graph.rows, "local only");
    assert.equal(top.state, "local");
    assert.deepEqual(top.refs, [{ name: "HEAD", kind: "head" }, { name: "main", kind: "base" }]);
    const upstream = bySubject(graph.rows, "remote only");
    assert.equal(upstream.sha, remoteOnly);
    assert.equal(upstream.state, "pushed");
    // origin/HEAD and refs/vibeboard/* are not decorations.
    assert.deepEqual(upstream.refs, [{ name: "origin/main", kind: "remote" }]);
    assert.deepEqual(bySubject(graph.rows, "main work").refs, [{ name: "v1", kind: "tag" }]);
    assert.deepEqual(bySubject(graph.rows, "feature work").refs, [{ name: "feature", kind: "branch" }]);
    const mergeRow = bySubject(graph.rows, "Merge feature");
    assert.deepEqual(mergeRow.parents, [mainWork, feature]);
    assert.equal(mergeRow.down.filter((e) => e.from === mergeRow.lane).length, 2);
    assert.ok(graph.rows.filter((r) => r.sha !== local).every((r) => r.state === "pushed"));
    assert.ok(graph.rows.every((r) => r.refs.every((ref) => !ref.name.includes("vibeboard") && ref.name !== "origin/HEAD")));
    assert.deepEqual(bySubject(graph.rows, "initial").parents, []);
    assert.equal(bySubject(graph.rows, "initial").sha, root);
    assertDrawable(graph.rows, graph.rows);

    const two = await pageGitGraph(s.ctx, s.project, page(), 2);
    assert.equal(two.rows.length, 2);
    assert.equal(two.hasMore, true);
    // Cut off, the lines of commits further down still leave the last row.
    assert.ok(two.rows[1].down.length > 0);
    assert.equal((await pageGitGraph(s.ctx, s.project, page(), 0)).rows.length, 1);
    assert.equal((await pageGitGraph(s.ctx, s.project, page(), 6)).hasMore, false);
    assert.equal((await pageGitGraph(s.ctx, s.project, page(), Number.NaN)).rows.length, 6);

    // A page read from its branch: no checkout, no working tree, no HEAD; the base's history only up to the fork
    // point (feature is merged into main, so that is feature itself).
    const byRef = await pageGitGraph(s.ctx, s.project, page({ kind: "work", base: false, branch: "feature", slug: "task-1" }));
    assert.equal(byRef.checkout, null);
    assert.equal(byRef.working, null);
    assert.equal(byRef.head, feature);
    assert.equal(byRef.branch, "feature");
    assert.equal(byRef.upstream, null);
    assert.deepEqual(byRef.rows.map((r) => r.subject), ["feature work", "initial"]);
    assert.ok(byRef.rows.every((r) => r.refs.every((ref) => ref.kind !== "head")));
    assert.equal(bySubject(byRef.rows, "feature work").state, "pushed");
  } finally {
    s.cleanup();
  }
});

test("a commit's detail lists its files against its first parent, and its diff reads one of them", async () => {
  const s = setup();
  try {
    const root = s.repo.git("rev-parse", "HEAD");
    s.repo.git("checkout", "-q", "-b", "feature");
    const feature = s.commit("src/feature.txt", "feature\n", "feature work");
    s.repo.git("checkout", "-q", "main");
    s.commit("main.txt", "main\n", "main work");
    s.repo.git("merge", "-q", "--no-ff", "-m", "Merge feature\n\nBrings the feature in.", "feature");
    const merge = s.repo.git("rev-parse", "HEAD");
    s.repo.git("mv", "README.md", "READ.md");
    s.repo.git("commit", "-q", "-m", "rename");
    const renamed = s.repo.git("rev-parse", "HEAD");

    const detail = await pageCommit(s.ctx, s.project, page(), merge.slice(0, 10));
    assert.equal(detail.sha, merge);
    assert.equal(detail.subject, "Merge feature");
    assert.equal(detail.body, "Brings the feature in.");
    assert.equal(detail.author, "vibeboard test");
    assert.equal(detail.parents.length, 2);
    // No remote at all: nothing is pushed.
    assert.equal(detail.state, "local");
    assert.deepEqual(detail.files, [{ path: "src/feature.txt", kind: "added", where: "committed" }]);
    assert.deepEqual((await pageCommit(s.ctx, s.project, page(), root)).files, [{ path: "README.md", kind: "added", where: "committed" }]);
    assert.deepEqual((await pageCommit(s.ctx, s.project, page(), renamed)).files, [{ path: "READ.md", kind: "renamed", where: "committed" }]);

    const diff = await pageCommitDiff(s.ctx, s.project, page(), feature, "src/feature.txt");
    assert.equal(diff.binary, false);
    assert.match(diff.diff, /\+feature/);
    assert.match((await pageCommitDiff(s.ctx, s.project, page(), root, "README.md")).diff, /\+# demo/);
    // A rename is diffed from its old path: no lines, not the whole file added again.
    const rename = await pageCommitDiff(s.ctx, s.project, page(), renamed, "READ.md");
    assert.match(rename.diff, /^rename from README\.md$/m);
    assert.doesNotMatch(rename.diff, /^\+# demo/m);

    // A huge text file in history: git is stopped once the diff is past the cap.
    const big = s.commit("dump.sql", `${"x".repeat(99)}\n`.repeat(20_000), "dump");
    const cut = await pageCommitDiff(s.ctx, s.project, page(), big, "dump.sql");
    assert.match(cut.diff, /\n… diff truncated \(over \d+ KB\)\n$/);
    assert.ok(cut.diff.length < 1_600_000);

    // Hex-looking ref names are not commit ids.
    s.repo.git("tag", "2024", root);
    s.repo.git("branch", "cafe", root);
    for (const bad of ["zzzz", "abc", "-n1", "HEAD", "0000000", "2024", "cafe", s.repo.git("rev-parse", "HEAD^{tree}")]) {
      await rejects(pageCommit(s.ctx, s.project, page(), bad), 404, "not_found");
      await rejects(pageCommitDiff(s.ctx, s.project, page(), bad, "README.md"), 404, "not_found");
    }
    await rejects(pageCommit(s.ctx, s.project, page(), ""), 400, "invalid_sha");
    await rejects(pageCommitDiff(s.ctx, s.project, page(), feature, "../x"), 400, "invalid_path");
  } finally {
    s.cleanup();
  }
});

test("the graph starts at HEAD, counts PR heads as pushed, and a detached page worktree tracks its branch", async () => {
  const s = setup();
  const pageDir = mkdtempSync(join(tmpdir(), "vibeboard-page-"));
  const remoteDir = mkdtempSync(join(tmpdir(), "vibeboard-page-"));
  try {
    execFileSync("git", ["init", "-q", "--bare", join(s.originDir, "o.git")]);
    s.repo.git("remote", "add", "origin", join(s.originDir, "o.git"));
    s.repo.git("push", "-q", "-u", "origin", "main");
    s.repo.git("checkout", "-q", "-b", "feature");
    s.commit("feature.txt", "1\n", "feature pushed");
    s.repo.git("push", "-q", "-u", "origin", "feature");
    const local = s.commit("feature.txt", "2\n", "feature local");
    // main moves on (pushed) while the page works on feature.
    s.repo.git("checkout", "-q", "main");
    s.commit("main.txt", "1\n", "main newer 1");
    s.commit("main.txt", "2\n", "main newer 2");
    s.repo.git("push", "-q", "origin", "main");
    s.repo.git("checkout", "-q", "feature");

    // The base page on feature: HEAD first, main's newer commits left out, the fork point shown.
    const graph = await pageGitGraph(s.ctx, s.project, page());
    assert.deepEqual(
      graph.rows.map((r) => `${r.state} ${r.subject}`),
      ["local feature local", "pushed feature pushed", "pushed initial"],
    );
    assert.equal(graph.rows[0].sha, local);

    // A fork's PR: its head only in refs/vibeboard/pr/<n> (fetched from pull/<n>/head), so it is on GitHub.
    const pr = s.repo.git("commit-tree", "HEAD^{tree}", "-p", "HEAD", "-m", "PR commit from a fork");
    s.repo.git("update-ref", "refs/vibeboard/pr/7", pr);
    const prPage = page({ kind: "work", base: false, branch: "fork-branch", slug: "pr-7", pr: { number: 7 } as Page["pr"] });
    const prGraph = await pageGitGraph(s.ctx, s.project, prPage);
    assert.equal(bySubject(prGraph.rows, "PR commit from a fork").state, "pushed");
    assert.equal((await pageCommit(s.ctx, s.project, prPage, pr)).state, "pushed");

    // A page worktree is detached: it tracks its branch's upstream, else origin's branch of that name.
    s.repo.git("worktree", "add", "-q", "--detach", pageDir, "feature");
    const detached = await pageGitGraph(s.ctx, s.project, page({ base: false, slug: "feature", title: "feature", branch: "feature", checkout: pageDir }));
    assert.equal(detached.branch, "feature");
    assert.equal(detached.upstream, "origin/feature");
    assert.deepEqual([detached.ahead, detached.behind], [1, 0]);
    s.repo.git("push", "-q", "origin", "main~1:refs/heads/staging");
    s.repo.git("fetch", "-q", "origin");
    s.repo.git("worktree", "add", "-q", "--detach", remoteDir, "origin/staging");
    const remoteOnly = await pageGitGraph(s.ctx, s.project, page({ base: false, slug: "staging", title: "staging", branch: "staging", checkout: remoteDir }));
    assert.equal(remoteOnly.upstream, "origin/staging");
    assert.deepEqual([remoteOnly.ahead, remoteOnly.behind], [0, 0]);
  } finally {
    s.cleanup();
    rmSync(pageDir, { recursive: true, force: true });
    rmSync(remoteDir, { recursive: true, force: true });
  }
});

test("the graph of a checkout with no upstream, a detached HEAD and an unborn branch", async () => {
  const s = setup();
  try {
    const first = s.repo.git("rev-parse", "HEAD");
    const second = s.commit("a.txt", "a\n", "second");

    const plain = await pageGitGraph(s.ctx, s.project, page());
    assert.deepEqual([plain.branch, plain.head, plain.upstream, plain.ahead, plain.behind], ["main", second, null, 0, 0]);
    assert.deepEqual(plain.rows.map((r) => r.sha), [second, first]);

    s.repo.git("checkout", "-q", "--detach", "HEAD~1");
    const detached = await pageGitGraph(s.ctx, s.project, page());
    assert.deepEqual([detached.branch, detached.head, detached.upstream], [null, first, null]);
    assert.deepEqual(detached.rows.map((r) => r.sha), [first]);

    // No commit yet: the base branch's history.
    s.repo.git("checkout", "-q", "--orphan", "fresh");
    const unborn = await pageGitGraph(s.ctx, s.project, page());
    assert.deepEqual([unborn.branch, unborn.head, unborn.upstream], ["fresh", null, null]);
    assert.deepEqual(unborn.rows.map((r) => r.sha), [second, first]);
  } finally {
    s.cleanup();
  }
});

test("a sha-256 repository's commits open by their 64-digit ids", async () => {
  const root = mkdtempSync(join(tmpdir(), "vibeboard-sha256-"));
  const ctx = createTestCtx();
  try {
    const env = { ...process.env, GIT_AUTHOR_NAME: "vibeboard test", GIT_AUTHOR_EMAIL: "test@vibeboard.local", GIT_COMMITTER_NAME: "vibeboard test", GIT_COMMITTER_EMAIL: "test@vibeboard.local" };
    const git = (...args: string[]) => execFileSync("git", args, { cwd: root, encoding: "utf8", env }).trim();
    git("init", "-q", "-b", "main", "--object-format=sha256");
    writeFileSync(join(root, "a.txt"), "a\n");
    git("add", "-A");
    git("commit", "-q", "-m", "initial");
    const project = { id: "prj_1", slug: "demo", name: "Demo", root, baseBranch: "main", t3ProjectId: null } as Project;
    const graph = await pageGitGraph(ctx, project, page());
    assert.equal(graph.rows[0].sha.length, 64);
    assert.equal((await pageCommit(ctx, project, page(), graph.rows[0].sha)).sha, graph.rows[0].sha);
    assert.match((await pageCommitDiff(ctx, project, page(), graph.rows[0].sha, "a.txt")).diff, /^\+a$/m);
  } finally {
    ctx.cleanup();
    rmSync(root, { recursive: true, force: true });
  }
});

test("the graph routes are owner-only and read limit and sha from the query", async () => {
  const s = setup();
  const ctx = createTestCtx({ projects: { get: () => s.project }, pages: { get: () => page() } } as never);
  try {
    const router = new FakeRouter();
    registerPageGitRoutes(ctx, router);
    const call = (path: string, query: Record<string, string>) =>
      router.route("GET", `/api/p/:project/pages/:page/git/${path}`).handler({ params: { project: "demo", page: "pg_1" }, query: new URLSearchParams(query), viewer: OWNER_VIEWER, project: () => s.project } as unknown as RequestCtx);
    for (const path of ["graph", "commit", "commit/diff"]) assert.equal(router.route("GET", `/api/p/:project/pages/:page/git/${path}`).access, "owner");

    for (let i = 0; i < 3; i++) s.commit(`f${i}.txt`, `${i}\n`, `commit ${i}`);
    assert.equal(((await call("graph", {})) as GitGraph).rows.length, 4);
    assert.equal(((await call("graph", { limit: "abc" })) as GitGraph).rows.length, 4);
    assert.equal(((await call("graph", { limit: "0" })) as GitGraph).rows.length, 1);
    assert.equal(((await call("graph", { limit: "2" })) as GitGraph).hasMore, true);
    await rejects(Promise.resolve().then(() => call("commit", {})), 400, "invalid_sha");
    await rejects(Promise.resolve().then(() => call("commit/diff", { path: "README.md" })), 400, "invalid_sha");
    const head = s.repo.git("rev-parse", "HEAD");
    assert.equal(((await call("commit", { sha: head })) as GitCommitDetail).subject, "commit 2");
  } finally {
    ctx.cleanup();
    s.cleanup();
  }
});
