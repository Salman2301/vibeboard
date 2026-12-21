// Apply from end to end on a real repo: a signing program that does not answer stops it with a reason and a way on, a
// try can be put on a branch, a comment on another thread's screenshot lands where that thread lands, and files no app
// shows do not start a check.
import assert from "node:assert/strict";
import { test } from "node:test";
import type { Services } from "../../../src/core/context.ts";
import { applyQuestion, applyStopOf, explainApplyStop } from "../../../src/shared/applyFlow.ts";
import type { ApplyFile, ApplyPlan, Shot } from "../../../src/shared/types.ts";
import { isolateGit } from "../../helpers/git.ts";
import { owner, taskHarness } from "../../helpers/task-harness.ts";

isolateGit();

type Harness = ReturnType<typeof taskHarness>;

/** A thread in review whose Try 1 changes src/app.ts. */
async function reviewed(h: Harness, files: Record<string, string> = { "src/app.ts": "// app\nexport const title = 1;\n" }) {
  h.repo.git("config", "user.name", "Test Owner");
  h.repo.git("config", "user.email", "owner@example.com");
  const task = await h.tasks.sendComment("cmt_1", { kind: "new" }, owner);
  const blobs = Object.entries(files).map(([path, text]) => {
    h.repo.write(path, text);
    h.repo.git("add", path);
    return path;
  });
  const tree = h.repo.git("write-tree");
  h.repo.git("reset", "-q", "--hard");
  assert.ok(blobs.length);
  const sha = h.repo.git("commit-tree", tree, "-p", h.head, "-m", "try 1");
  h.core.store.insertIteration({ n: 1, taskId: task.id, ref: `refs/vibeboard/tasks/${task.id}/1`, sha, tree, label: "Try 1", summary: "", source: "agent", shotIds: [], runIds: [], regressions: [], missing: [], model: null, behindBy: 0, createdAt: "2026-12-22T00:00:00.000Z", seenAt: null });
  h.core.store.updateTask(task.id, { state: "review", forkSha: h.head });
  return task;
}

const settled = (h: Harness, id: string) => h.core.serial(id, async () => undefined);

function finish(h: Harness): void {
  h.tasks.applier.stopTimers();
  h.cleanup();
}

test("an apply git cannot sign stops with a reason, changes nothing, and lands unsigned only when asked", async () => {
  const h = taskHarness();
  try {
    const task = await reviewed(h);
    h.repo.git("config", "commit.gpgsign", "true");
    h.repo.git("config", "gpg.format", "openpgp");
    h.repo.git("config", "gpg.program", "/usr/bin/false");
    await h.tasks.apply({ taskId: task.id, iteration: 1, mode: "merge", push: false }, owner);
    await settled(h, task.id);
    const stopped = h.tasks.get(task.id);
    assert.equal(stopped.state, "review");
    assert.equal(applyStopOf(stopped)?.kind, "sign", stopped.error ?? "no error");
    assert.equal(h.repo.git("rev-parse", "main"), h.head, "main did not move");

    await h.tasks.retryApply(task.id, owner);
    await settled(h, task.id);
    assert.equal(applyStopOf(h.tasks.get(task.id))?.kind, "sign", "trying again still signs");

    await h.tasks.retryApply(task.id, owner, { unsigned: true });
    await settled(h, task.id);
    const done = h.tasks.get(task.id);
    assert.equal(done.state, "applied", done.error ?? "");
    assert.equal(applyStopOf(done), null);
    assert.match(h.repo.git("show", "main:src/app.ts"), /title = 1/);
  } finally {
    finish(h);
  }
});

test("a try is put on a branch once, and a branch that holds something else is never moved", async () => {
  const h = taskHarness();
  try {
    const task = await reviewed(h);
    const made = await h.tasks.tryBranch(task.id, 1);
    assert.equal(made.branch, `vibeboard/task-${task.number}-try1`);
    assert.equal(h.repo.git("rev-parse", `${made.branch}^`), h.head, "one commit on the target");
    assert.match(h.repo.git("show", `${made.branch}:src/app.ts`), /title = 1/);
    assert.deepEqual(await h.tasks.tryBranch(task.id, 1), made, "asked again: the same branch");
    h.repo.git("update-ref", `refs/heads/${made.branch}`, h.head);
    assert.equal((await h.tasks.tryBranch(task.id, 1)).branch, `${made.branch}-2`);
    assert.equal(h.repo.git("rev-parse", made.branch), h.head);
    assert.equal(h.tasks.get(task.id).state, "review");
  } finally {
    finish(h);
  }
});

test("a comment on a thread's screenshot lands where that thread lands, also for threads made before that", async () => {
  const h = taskHarness();
  try {
    const parent = await h.tasks.sendComment("cmt_1", { kind: "new" }, owner);
    assert.ok(parent.branch);
    assert.equal(h.core.landingBranch(h.project.id, parent.branch), "main");
    assert.equal(h.core.landingBranch(h.project.id, "feature"), "feature", "a branch of the owner's own stays the target");

    h.core.store.updateTask(parent.id, { state: "review" });
    const shot = { id: "sht_1", git: { branch: parent.branch, head: h.head, tree: h.repo.git("rev-parse", "HEAD^{tree}"), dirty: false } } as unknown as Shot;
    (h.ctx.services.board as unknown as { shot: () => Shot }).shot = () => shot;
    (h.ctx.services.comments as unknown as { get: () => unknown }).get = () => ({ id: "cmt_2", projectId: h.project.id, number: 2, screenId: "home", shotId: "sht_1", device: "", text: "More", approval: "approved", status: "open", annotations: [], attachments: [], replies: [], target: null, author: owner });
    h.ctx.db.prepare("INSERT INTO comments (id, project_id, number, x, y, text, author, approval, status, created_at, updated_at) VALUES ('cmt_2', ?, 2, 10, 10, 'More', '{}', 'approved', 'open', 'x', 'x')").run(h.project.id);
    const child = await h.tasks.sendComment("cmt_2", { kind: "new" }, owner);
    assert.notEqual(child.id, parent.id);
    assert.equal(child.targetBranch, "main");

    h.core.store.updateTask(child.id, { state: "review", targetBranch: parent.branch });
    h.tasks.applier.retarget();
    assert.equal(h.tasks.get(child.id).targetBranch, "main");
  } finally {
    finish(h);
  }
});

test("a merged result that differs from the try only in files no app shows is not checked again", async () => {
  const h = taskHarness();
  try {
    const task = await reviewed(h);
    h.repo.write("NOTES.md", "main moved\n");
    h.repo.git("add", "NOTES.md");
    h.repo.git("commit", "-q", "-m", "notes");
    (h.ctx.services.git as unknown as Services["git"]).changedBetween = async () => ["NOTES.md"];
    await h.tasks.apply({ taskId: task.id, iteration: 1, mode: "merge", push: false }, owner);
    await settled(h, task.id);
    assert.equal(h.tasks.get(task.id).state, "applied", h.tasks.get(task.id).error ?? "");
    assert.equal(h.requests.filter((r) => r.trigger === "verify").length, 0);
  } finally {
    finish(h);
  }
});

test("the check before landing leaves out flows only another thread's worktree has", async () => {
  const h = taskHarness();
  try {
    const task = await reviewed(h);
    h.repo.write("src/other.ts", "// main moved\n");
    h.repo.git("add", "src/other.ts");
    h.repo.git("commit", "-q", "-m", "other");
    (h.ctx.services.git as unknown as Services["git"]).changedBetween = async () => ["src/other.ts"];
    const board = h.ctx.services.board as unknown as { flows: () => { id: string; proposedBy: string | null }[] };
    const flows = board.flows().map((f) => (f.id === "e2e/other.spec.ts" ? { ...f, proposedBy: "tsk_another" } : f));
    board.flows = () => flows;
    await h.tasks.apply({ taskId: task.id, iteration: 1, mode: "merge", push: false }, owner);
    await settled(h, task.id);
    assert.equal(h.tasks.get(task.id).state, "applied", h.tasks.get(task.id).error ?? "");
    assert.deepEqual(h.requests.filter((r) => r.trigger === "verify").map((r) => r.flowIds), [["e2e/home.spec.ts"]]);
  } finally {
    finish(h);
  }
});

const file = (path: string, over: Partial<ApplyFile> = {}): ApplyFile => ({ path, kind: "modified", additions: 1, deletions: 0, flags: [], selected: true, ...over });
const plan = (over: Partial<ApplyPlan> = {}): ApplyPlan => ({ taskId: "t", iteration: 1, target: "main", targetSha: "a", base: "a", baseKind: "fork", conflicts: [], wipConflicts: [], files: [file("src/app.ts")], needsVerify: false, unpushed: [], hasOrigin: true, landingCheckout: null, regressions: [], ...over });

test("one tap applies unless the owner has something to decide", () => {
  assert.equal(applyQuestion(plan(), false), null);
  assert.equal(applyQuestion(plan({ files: [file("src/app.ts"), file("vibeboard.config.json", { flags: ["user-wip"], selected: false })] }), false), null, "their own uncommitted file stays theirs");
  assert.equal(applyQuestion(plan({ files: [file("src/app.ts"), file("hero.png", { flags: ["large"], selected: false })] }), false), "left-out");
  assert.equal(applyQuestion(plan({ files: [file("x", { flags: ["user-wip"], selected: false })] }), false), "nothing");
  assert.equal(applyQuestion(plan({ conflicts: ["src/app.ts"] }), false), "conflicts");
  assert.equal(applyQuestion(plan({ regressions: [{ screenId: "home", reason: "broke" }] }), false), "regressions");
  const unpushed = [{ sha: "b", short: "b", subject: "s", author: "a", date: "", refs: [] }] as unknown as ApplyPlan["unpushed"];
  assert.equal(applyQuestion(plan({ unpushed }), false), null);
  assert.equal(applyQuestion(plan({ unpushed }), true), "unpushed");
});

test("every way an apply stops has words of its own", () => {
  const kind = (error: string) => explainApplyStop(error, "main").kind;
  assert.equal(kind("Could not create the commit: error: 1Password: Could not connect to socket. Is the agent running?"), "sign");
  assert.match(explainApplyStop("Could not sign the commit: 1Password: Could not connect to socket. Is the agent running?", "main").text, /^1Password isn't answering/);
  assert.equal(kind("Conflicts with main in src/app.ts."), "conflicts");
  assert.equal(kind("Your uncommitted changes in a.ts overlap this change. Commit or move them, then retry — or open a PR instead."), "overlap");
  assert.equal(kind("main moved since you opened Apply: re-open Apply to plan again."), "moved");
  assert.equal(kind("Verify found regressions after merging with main: home (12% different from try 1). Apply anyway to override."), "regressions");
  assert.equal(kind("Set git config user.name and user.email first: the commit needs an author."), "identity");
  assert.equal(kind("Cannot reach origin: Could not resolve host"), "remote");
  assert.equal(kind("Could not create the commit: disk full"), "other");
});
