// Finishing a stopped rebase or merge in the app (docs/plans/core-flow-redesign.md, decision 27) on real scratch repos:
// progress and the meaning of ours and theirs, continue refused while conflicted, one file settled by taking a side
// (delete conflicts too), skip, abort (confirm), tracking an upstream, and the Fix with AI prompt and launch.
import assert from "node:assert/strict";
import { test } from "node:test";
import { HttpError, type RequestCtx } from "../../../src/core/context.ts";
import { checkAccess } from "../../../src/daemon/router.ts";
import { registerGitFixRoutes } from "../../../src/pages/gitfix-routes.ts";
import { registerGitWorkRoutes } from "../../../src/pages/gitwork-routes.ts";
import type { Page } from "../../../src/shared/types.ts";
import { FakeRouter, OWNER_VIEWER, guestViewer } from "../comments/fixtures.ts";
import { capOutput, fix, fixPrompt, operate, resolveConflict, setUpstream } from "../../../src/pages/gitfix.ts";
import { pull, workingStatus } from "../../../src/pages/gitwork.ts";
import { edit, scratch } from "../../helpers/gitfix.ts";
import { rejects } from "../../helpers/git.ts";

/** A local commit and a remote one that change line 5 differently. */
function clash(s: ReturnType<typeof scratch>) {
  s.remote({ "src/app.ts": edit(5, "remote five") });
  s.write("src/app.ts", edit(5, "local five"));
  s.git("commit", "-q", "-am", "local five");
}

test("a rebase stopped on a conflict: progress, sides, continue refused, take a side, continue", async () => {
  const s = scratch();
  try {
    clash(s);
    const wc = await s.wc();
    const r = await pull(s.ctx, s.project, wc, { mode: "rebase", confirm: true });
    assert.equal(r.ok, false);
    assert.equal(r.pull, undefined, "a stopped rebase is not a failed pull");
    assert.equal(r.status.operation, "rebase");
    assert.deepEqual(r.status.operationProgress, { step: 1, total: 1, conflicted: 1, branch: "main", onto: "origin/main" });
    // In a rebase git's ours is the branch rebased onto.
    assert.deepEqual(r.status.conflictSides, { ours: "origin/main", theirs: "main" });

    await rejects(operate(s.ctx, s.project, wc, { action: "continue" }), 409, "conflicts_left");
    await rejects(operate(s.ctx, s.project, wc, { action: "abort" }), 400, "confirm_required");

    const taken = await resolveConflict(s.ctx, s.project, wc, { path: "src/app.ts", take: "theirs" });
    assert.equal(taken.ok, true, taken.output);
    assert.equal(s.read("src/app.ts").split("\n")[4], "local five");
    assert.equal(taken.status.operationProgress?.conflicted, 0);

    const done = await operate(s.ctx, s.project, wc, { action: "continue" });
    assert.equal(done.ok, true, done.output);
    assert.equal(done.status.operation, null);
    assert.equal(done.status.operationProgress, null);
    assert.equal(done.status.conflictSides, null);
    assert.equal(s.git("log", "-1", "--format=%s"), "local five");
    assert.equal(s.git("rev-list", "--merges", "--count", "HEAD"), "0");
  } finally {
    s.cleanup();
  }
});

test("abort puts the branch back (confirm); skip drops the stopped commit; a merge cannot be skipped", async () => {
  const s = scratch();
  try {
    clash(s);
    const wc = await s.wc();
    const mine = s.git("rev-parse", "HEAD");
    await pull(s.ctx, s.project, wc, { mode: "rebase", confirm: true });
    const aborted = await operate(s.ctx, s.project, wc, { action: "abort", confirm: true });
    assert.equal(aborted.ok, true, aborted.output);
    assert.equal(aborted.status.operation, null);
    assert.equal(s.git("rev-parse", "HEAD"), mine);
    await rejects(operate(s.ctx, s.project, wc, { action: "abort", confirm: true }), 409, "no_operation");

    await pull(s.ctx, s.project, wc, { mode: "rebase", confirm: true });
    const skipped = await operate(s.ctx, s.project, wc, { action: "skip" });
    assert.equal(skipped.ok, true, skipped.output);
    assert.equal(skipped.status.operation, null);
    assert.equal(s.git("rev-parse", "HEAD"), s.git("rev-parse", "origin/main"));

    s.write("src/app.ts", edit(9, "local nine"));
    s.git("commit", "-q", "-am", "local nine");
    s.remote({ "src/app.ts": edit(9, "remote nine") }, "remote nine");
    const merging = await pull(s.ctx, s.project, wc, { mode: "merge", confirm: true });
    assert.equal(merging.status.operation, "merge");
    assert.deepEqual(merging.status.conflictSides, { ours: "main", theirs: "origin/main" });
    assert.equal(merging.status.operationProgress?.onto, "origin/main");
    await rejects(operate(s.ctx, s.project, wc, { action: "skip" }), 409, "cannot_skip");
    await resolveConflict(s.ctx, s.project, wc, { path: "src/app.ts", take: "ours" });
    const merged = await operate(s.ctx, s.project, wc, { action: "continue" });
    assert.equal(merged.ok, true, merged.output);
    assert.equal(s.git("rev-list", "--merges", "--count", "HEAD"), "1");
    assert.equal(s.read("src/app.ts").split("\n")[8], "local nine");
  } finally {
    s.cleanup();
  }
});

test("delete conflicts: taking the side that deleted removes the file, the other keeps it", async () => {
  const s = scratch({ "README.md": "# demo\n", "a.txt": "a\n", "b.txt": "b\n" });
  try {
    s.remote({ "a.txt": null, "b.txt": null }, "remote deletes");
    s.write("a.txt", "a changed\n");
    s.write("b.txt", "b changed\n");
    s.git("commit", "-q", "-am", "local edits");
    const wc = await s.wc();
    const merging = await pull(s.ctx, s.project, wc, { mode: "merge", confirm: true });
    assert.deepEqual(merging.status.files.filter((f) => f.conflicted).map((f) => f.conflict), ["deleted by them", "deleted by them"]);
    // theirs deleted both: taking theirs removes a.txt; taking ours keeps b.txt as the branch has it.
    const a = await resolveConflict(s.ctx, s.project, wc, { path: "a.txt", take: "theirs" });
    assert.equal(a.ok, true, a.output);
    const b = await resolveConflict(s.ctx, s.project, wc, { path: "b.txt", take: "ours" });
    assert.equal(b.ok, true, b.output);
    assert.equal(b.status.files.some((f) => f.conflicted), false);
    assert.equal(s.read("b.txt"), "b changed\n");
    assert.throws(() => s.read("a.txt"));
    await rejects(resolveConflict(s.ctx, s.project, wc, { path: "README.md", take: "ours" }), 409, "not_conflicted");
    await rejects(resolveConflict(s.ctx, s.project, wc, { path: "a.txt", take: "both" as never }), 400, "invalid_body");
    await rejects(resolveConflict(s.ctx, s.project, wc, { path: "../x", take: "ours" }), 400);
  } finally {
    s.cleanup();
  }
});

test("a stash pop that clashes has sides too: ours is the branch, theirs the stash", async () => {
  const s = scratch();
  try {
    s.remote({ "src/app.ts": edit(5, "remote five") });
    s.write("src/app.ts", edit(5, "my five"));
    const r = await pull(s.ctx, s.project, await s.wc(), { mode: "stash" });
    assert.deepEqual(r.status.conflictSides, { ours: "main", theirs: "the stash" });
    assert.equal(r.status.operation, null);
    assert.equal(r.status.operationProgress, null);
  } finally {
    s.cleanup();
  }
});

test("track an upstream: only a remote branch that exists", async () => {
  const s = scratch();
  try {
    const wc = await s.wc();
    s.git("branch", "-q", "--unset-upstream");
    assert.equal((await workingStatus(s.ctx, s.project, wc)).upstream, null);
    await rejects(setUpstream(s.ctx, s.project, wc, { upstream: "origin/nope" }), 409, "no_such_branch");
    await rejects(setUpstream(s.ctx, s.project, wc, { upstream: "--bad" }), 400, "invalid_body");
    const r = await setUpstream(s.ctx, s.project, wc, { upstream: "origin/main" });
    assert.equal(r.ok, true, r.output);
    assert.equal(r.status.upstream, "origin/main");
  } finally {
    s.cleanup();
  }
});

test("Fix with AI: the prompt comes from fresh state, forbids the risky commands and caps git's output; the thread runs in the checkout", async () => {
  const s = scratch();
  try {
    clash(s);
    const wc = await s.wc();
    const failed = await pull(s.ctx, s.project, wc);
    const big = `${"noise line\n".repeat(2000)}fatal: Not possible to fast-forward, aborting.`;
    const prompt = await fixPrompt(s.root, failed.status, { action: "pull", output: big });
    assert.match(prompt.text, /diverged/);
    assert.match(prompt.text, /1 ahead, 1 behind/);
    assert.match(prompt.text, /Do not force-push/);
    assert.match(prompt.text, /git reset --hard/);
    assert.match(prompt.text, /stash/);
    assert.match(prompt.text, /Not possible to fast-forward/);
    assert.ok(Buffer.byteLength(prompt.text) < 10 * 1024, `prompt is ${Buffer.byteLength(prompt.text)} bytes`);
    assert.ok(Buffer.byteLength(capOutput(big)) <= 8 * 1024 + 64);

    const task = await fix(s.ctx, s.project, wc, { action: "pull", output: failed.output }, { kind: "owner", name: "Owner" });
    assert.equal(s.launches.length, 1);
    assert.equal(s.launches[0]?.kind, "ask");
    assert.equal(s.launches[0]?.args.checkoutPath, s.root);
    assert.equal((await workingStatus(s.ctx, s.project, wc)).fixThread?.number, task.number);
    // A second Fix on the same checkout talks to the thread already working on it.
    await fix(s.ctx, s.project, wc, { action: "other", output: "" }, { kind: "owner", name: "Owner" });
    assert.equal(s.launches.length, 1);
    assert.equal(s.said.length, 1);
    // Once it is settled the header stops saying so.
    s.tasks.get(task.id)!.state = "no-changes";
    assert.equal((await workingStatus(s.ctx, s.project, wc)).fixThread, null);
  } finally {
    s.cleanup();
  }
});

test("Fix with AI in a task's worktree sends the text to that thread; a page without a checkout is refused", async () => {
  const s = scratch();
  try {
    const wc = await s.wc();
    const live = { ...wc, kind: "task" as const, task: { id: "tsk_9", number: 9, state: "working" } as never };
    s.tasks.set("tsk_9", { id: "tsk_9", number: 9, state: "working" } as never);
    await fix(s.ctx, s.project, live as never, { action: "other", output: "x" }, { kind: "owner", name: "Owner" });
    assert.deepEqual(s.said.map((m) => m.id), ["tsk_9"]);
    assert.equal(s.launches.length, 0);
    await rejects(fix(s.ctx, s.project, { ...wc, kind: "page" } as never, { action: "other", output: "" }, { kind: "owner", name: "Owner" }), 409, "no_checkout");
    await rejects(fix(s.ctx, s.project, wc, { action: "nope" as never, output: "" }, { kind: "owner", name: "Owner" }), 400, "invalid_action");
  } finally {
    s.cleanup();
  }
});

test("the recovery routes are owner-only and parse their bodies; the pull route takes a mode", async () => {
  const s = scratch();
  try {
    const page = { id: "pg_base", projectId: "prj_1", kind: "explore", slug: "main", title: "main", branch: "main", base: true, basePageId: null, pr: null, issue: null, taskIds: [], checkout: null } as unknown as Page;
    (s.ctx.services as { pages?: unknown }).pages = { get: () => page };
    const router = new FakeRouter();
    registerGitFixRoutes(s.ctx, router);
    registerGitWorkRoutes(s.ctx, router);
    const ctxOf = (body: unknown, viewer = OWNER_VIEWER): RequestCtx =>
      ({
        req: { headers: {}, method: "POST" },
        res: {},
        url: new URL("http://127.0.0.1/"),
        params: { project: "demo", page: "pg_base" },
        query: new URLSearchParams(),
        viewer,
        body: async () => body,
        raw: async () => Buffer.alloc(0),
        project: () => s.project,
      }) as unknown as RequestCtx;
    const paths = ["operation", "resolve", "upstream", "fix", "pull"].map((p) => `/api/p/:project/pages/:page/git/${p}`);
    for (const path of paths) {
      const route = router.route("POST", path);
      assert.equal(route.access, "owner");
      assert.throws(() => checkAccess(route.access, ctxOf({}, guestViewer("g1"))), (error: HttpError) => error.status === 403 && error.code === "owner_only", path);
    }
    const call = (name: string, body: unknown) => Promise.resolve().then(() => router.route("POST", `/api/p/:project/pages/:page/git/${name}`).handler(ctxOf(body)));
    await rejects(call("operation", {}), 400, "invalid_body");
    await rejects(call("operation", { action: "continue" }), 409, "no_operation");
    await rejects(call("resolve", { path: "README.md" }), 400, "invalid_body");
    await rejects(call("resolve", { path: "README.md", take: "ours" }), 409, "not_conflicted");
    await rejects(call("upstream", { upstream: 3 }), 400, "invalid_body");
    await rejects(call("pull", { mode: "rebase" }), 400, "confirm_required");
    const pulled = (await call("pull", { mode: "stash" })) as { ok: boolean };
    assert.equal(pulled.ok, true);
    const task = (await call("fix", { action: "other", output: "x" })) as { number: number };
    assert.equal(task.number, 1);
    assert.equal(s.launches[0]?.args.checkoutPath, s.root);
  } finally {
    s.cleanup();
  }
});
