// The question kind (bottom bar): the project's root, read-only, no capture, ends answered; and LaunchArgs.checkoutPath,
// which runs a thread in a checkout that exists and is never read from HTTP.
import assert from "node:assert/strict";
import { realpathSync } from "node:fs";
import { test } from "node:test";
import type { RequestCtx, Router } from "../../../src/core/context.ts";
import { HttpError } from "../../../src/core/context.ts";
import { registerTaskRoutes } from "../../../src/tasks/routes.ts";
import { owner, taskHarness } from "../../helpers/task-harness.ts";

test("a question runs in the project root, read-only, with the question prompt", async () => {
  const h = taskHarness();
  try {
    const task = await h.tasks.launch(h.project.id, "question", { text: "Why are there two empty states?" }, owner);
    assert.equal(task.kind, "question");
    assert.equal(task.mode, "root");
    assert.equal(task.branch, null, "no worktree branch");
    assert.equal(task.worktreePath, h.project.root);
    assert.equal(task.runtimeMode, "approval-required");
    assert.equal(task.title, "Why are there two empty states?");
    await assert.rejects(h.tasks.launch(h.project.id, "question", { text: "  " }, owner), (e: HttpError) => e.code === "text_required");
  } finally {
    h.cleanup();
  }
});

test("a question's launch prompt says answer, do not edit files", async () => {
  const h = taskHarness({ connected: true });
  try {
    await h.tasks.launch(h.project.id, "question", { text: "Where is the header built?" }, owner);
    assert.equal(h.launches.length, 1);
    const launch = h.launches[0] as { prompt: string; workspace: { type: string }; runtimeMode: string };
    assert.match(launch.prompt, /do not edit files/i);
    assert.match(launch.prompt, /Where is the header built\?/);
    assert.equal(launch.workspace.type, "root");
    assert.equal(launch.runtimeMode, "approval-required");
  } finally {
    h.cleanup();
  }
});

test("a question's turn end captures nothing and settles to answered, even with captures on", async () => {
  const h = taskHarness();
  try {
    const task = await h.tasks.launch(h.project.id, "question", { text: "Why?" }, owner);
    h.core.store.updateTask(task.id, { state: "working" });
    await h.tasks.turnEnded(task.id);
    assert.equal(h.tasks.get(task.id).state, "answered");
    assert.deepEqual(h.requests, [], "no capture was asked for");
    assert.equal(h.tasks.get(task.id).iterations.length, 0);
    assert.equal(h.tasks.get(task.id).station?.text, "Answered");
  } finally {
    h.cleanup();
  }
});

test("checkoutPath runs the thread in that checkout: no new worktree, T3 gets an existing worktree", async () => {
  const h = taskHarness({ connected: true });
  try {
    const path = h.worktree();
    const task = await h.tasks.launch(h.project.id, "ask", { text: "Fix the merge", checkoutPath: path }, owner);
    assert.equal(task.mode, "worktree");
    assert.ok(task.worktreePath && task.worktreePath.endsWith("/wt"), "the thread works in the checkout it was given");
    const launch = h.launches[0] as { workspace: { type: string; worktreePath?: string } };
    assert.equal(launch.workspace.type, "existing_worktree");
    assert.equal(realpathSync(launch.workspace.worktreePath as string), realpathSync(path));
    // The main checkout is a checkout too: the thread runs in the root.
    const root = await h.tasks.launch(h.project.id, "ask", { text: "Fix it here", checkoutPath: h.project.root }, owner);
    assert.equal(root.mode, "root");
    assert.equal((h.launches[1] as { workspace: { type: string } }).workspace.type, "root");
  } finally {
    h.cleanup();
  }
});

test("a checkout that is not the project's is refused", async () => {
  const h = taskHarness();
  try {
    Object.assign(h.ctx.services.git, { locate: async () => null });
    await assert.rejects(h.tasks.launch(h.project.id, "ask", { text: "x", checkoutPath: "/tmp" }, owner), (e: HttpError) => e.status === 400 && e.code === "invalid_checkout");
    assert.equal(h.tasks.list(h.project.id).length, 0, "no thread was created");
  } finally {
    h.cleanup();
  }
});

test("HTTP accepts the question kind and never reads checkoutPath", async () => {
  const h = taskHarness();
  try {
    const routes = new Map<string, (rc: RequestCtx) => unknown>();
    const router = new Proxy({}, { get: (_t, verb: string) => (path: string, handler: (rc: RequestCtx) => unknown) => routes.set(`${verb.toUpperCase()} ${path}`, handler) }) as unknown as Router;
    registerTaskRoutes(router, h.tasks, h.core.prompts);
    const post = routes.get("POST /api/p/:project/tasks") as (rc: RequestCtx) => Promise<{ id: string; kind: string; worktreePath: string | null }>;
    const rc = (body: unknown) => ({ project: () => h.project, body: async () => body, viewer: { role: "owner", name: "Owner" }, params: {}, query: new URLSearchParams() }) as unknown as RequestCtx;
    const question = await post(rc({ kind: "question", text: "What is this?" }));
    assert.equal(question.kind, "question");
    const ask = await post(rc({ kind: "ask", text: "Change it", checkoutPath: "/tmp/elsewhere" }));
    assert.notEqual(ask.worktreePath, "/tmp/elsewhere");
    assert.equal(h.tasks.launcher.jobArgs(ask.id).checkoutPath ?? null, null);
  } finally {
    h.cleanup();
  }
});
