// Launching the page-aware jobs on a throwaway repo: explore forks from the base branch under a budget,
// a PR task forks from the PR's ref, init reads the main checkout; and how their turns and ends go.
import assert from "node:assert/strict";
import { mkdtempSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { test } from "node:test";
import type { PagesService, Services, SetupService } from "../../../src/core/context.ts";
import { HttpError } from "../../../src/core/context.ts";
import type { Author, Comment, FrontierItem, Page, Project, ProjectSetup, Shot } from "../../../src/shared/types.ts";
import { TaskCore } from "../../../src/tasks/core.ts";
import { NO_PROPOSAL } from "../../../src/tasks/init.ts";
import { PromptsServiceImpl } from "../../../src/tasks/prompts-service.ts";
import { TasksServiceImpl } from "../../../src/tasks/service.ts";
import { TaskStore } from "../../../src/tasks/store.ts";
import { createTempRepo, createTestCtx } from "../../helpers/ctx.ts";

const owner: Author = { kind: "owner", name: "Owner" };

function harness(opts: { taskMode?: "worktree" | "root"; productionData?: boolean } = {}) {
  const repo = createTempRepo({ "README.md": "# demo\n", "e2e/home.spec.ts": "// home\n" });
  const mainSha = repo.git("rev-parse", "HEAD");
  // The owner is on a feature branch with uncommitted work: explore must not start from it.
  repo.git("checkout", "-q", "-b", "feature");
  repo.write("README.md", "# feature\n");
  repo.git("commit", "-qam", "feature work");
  repo.write("e2e/home.spec.ts", "// dirty\n");
  const featureSha = repo.git("rev-parse", "HEAD");
  repo.git("update-ref", "refs/vibeboard/pr/7", featureSha);

  const project: Project = { id: "prj_1", slug: "demo", name: "Demo", root: repo.root, t3ProjectId: null, icon: null, color: "#000", baseBranch: "main", configError: null, createdAt: "x", updatedAt: "x", archivedAt: null };
  const base = { id: "pg_main", kind: "explore", slug: "main", base: true, branch: "main", title: "main", budget: 20, url: null } as Page;
  const staging = { id: "pg_staging", kind: "explore", slug: "staging", base: false, branch: "staging", title: "Staging", budget: 20, url: null } as Page;
  const work = { id: "pg_pr7", kind: "work", slug: "pr-7", base: false } as Page;
  const frontier: FrontierItem[] = [
    { id: "fr_1", pageId: "pg_main", app: "web", role: "admin", route: "/admin/billing", title: "Billing", reason: "Money", priority: 70, state: "open", taskId: null } as FrontierItem,
    { id: "fr_2", pageId: "pg_main", app: "web", role: "public", route: "/pricing", title: "Pricing", reason: null, priority: 40, state: "dismissed", taskId: null } as FrontierItem,
  ];
  const attached: string[] = [];
  const setupSaves: Partial<ProjectSetup>[] = [];
  let setupState: Partial<ProjectSetup> = { budget: 25, productionData: opts.productionData ?? false, roles: [{ id: "public" }, { id: "admin" }] as ProjectSetup["roles"], environments: [], state: "initializing", initTaskId: null, proposal: null };
  const pages = {
    basePage: () => base,
    get: (_p: string, ref: unknown) => {
      const hit = [base, staging, work].find((p) => p.id === ref);
      if (!hit) throw new HttpError(404, "Unknown page", "unknown_page");
      return hit;
    },
    frontier: (_p: string, _page: string, o?: { state?: string[] }) => frontier.filter((i) => !o?.state || o.state.includes(i.state)),
    updateFrontier: (_p: string, id: string, patch: Partial<FrontierItem>) => Object.assign(frontier.find((i) => i.id === id) as FrontierItem, patch),
    attachTask: (_p: string, pageId: string, taskId: string) => {
      attached.push(`${pageId}:${taskId}`);
      return work;
    },
  } as unknown as PagesService;
  const setup = {
    get: () => ({ projectId: project.id, ...setupState }) as ProjectSetup,
    save: (_p: string, patch: Partial<ProjectSetup>) => {
      setupSaves.push(patch);
      setupState = { ...setupState, ...patch };
      return setupState as ProjectSetup;
    },
  } as unknown as SetupService;
  const baseShot = { id: "sht_base", screenId: "home", pageId: null, git: { head: mainSha, tree: repo.git("rev-parse", `${mainSha}^{tree}`), dirty: false, branch: "main" } } as unknown as Shot;
  const stagingShot = { id: "sht_staging", screenId: "home", pageId: "pg_staging", imageHash: "abc", git: { head: featureSha, tree: repo.git("rev-parse", `${featureSha}^{tree}`), dirty: false, branch: "staging" } } as unknown as Shot;
  const comment = { id: "cmt_1", projectId: project.id, number: 1, screenId: "home", shotId: "sht_staging", x: 10, y: 10, text: "Bigger title", approval: "approved", status: "open", annotations: [], attachments: [], replies: [], target: null, author: owner } as unknown as Comment;
  const ctx = createTestCtx({
    projects: { get: () => project, config: () => null } as unknown as Services["projects"],
    settings: {
      get: () => ({ t3: { taskMode: opts.taskMode ?? "worktree", defaultModel: null, runtimeMode: null, captureOnTurnEnd: true, autoHeal: false, maxHealAttempts: 0 }, git: { cleanupGraceHours: 1000 }, diff: { minChangedPercent: 1 } }),
    } as unknown as Services["settings"],
    git: {
      state: async () => ({ quality: "fast", head: featureSha, branch: "feature", dirty: true, tree: "t" }),
      // The fork of a dirty checkout: a vibeboard ref on the head is enough here.
      snapshot: async (_checkout: string, ref: string) => {
        repo.git("update-ref", ref, featureSha);
        return { sha: featureSha, tree: repo.git("rev-parse", `${featureSha}^{tree}`) };
      },
      worktrees: async () => [],
      changedBetween: async () => [],
    } as unknown as Services["git"],
    runner: { releaseFor: () => undefined, stopDevServers: async () => undefined, refreshFlows: async () => [], runs: () => [] } as unknown as Services["runner"],
    board: {
      board: async () => ({ screens: [{ id: "home", versions: 2 }, { id: "settings", versions: 0 }] }),
      flows: () => [],
      shot: (id: string) => (id === "sht_staging" ? stagingShot : baseShot),
      screen: async () => ({ current: baseShot }),
      imagePath: () => "/nowhere.png",
    } as unknown as Services["board"],
    comments: { get: () => comment, reply: () => undefined, renderAnnotated: async () => null, attachmentPath: () => "/nowhere" } as unknown as Services["comments"],
    t3: { status: () => ({ connected: false }) } as unknown as Services["t3"],
    notify: { notify: () => undefined } as unknown as Services["notify"],
    pages,
    setup,
  });
  ctx.db.prepare("INSERT INTO projects (id, slug, name, root, color, created_at, updated_at) VALUES (?, 'demo', 'Demo', ?, '#000', 'x', 'x')").run(project.id, repo.root);
  ctx.db.prepare("INSERT INTO comments (id, project_id, number, x, y, text, author, approval, status, created_at, updated_at) VALUES ('cmt_1', ?, 1, 10, 10, 'Bigger title', '{}', 'approved', 'open', 'x', 'x')").run(project.id);
  const store = new TaskStore(ctx.db);
  const core = new TaskCore(ctx, store);
  core.prompts = new PromptsServiceImpl(ctx, store, async () => ({}));
  const tasks = new TasksServiceImpl(core);
  return {
    ctx,
    repo,
    core,
    tasks,
    project,
    mainSha,
    featureSha,
    frontier,
    attached,
    setupSaves,
    setSetup: (patch: Partial<ProjectSetup>) => (setupState = { ...setupState, ...patch }),
    cleanup() {
      ctx.cleanup();
      repo.cleanup();
    },
  };
}

test("explore forks from the base branch, lands there, and keeps its page, budget and frontier", async () => {
  const h = harness();
  try {
    const task = await h.tasks.launch(h.project.id, "explore", { frontierIds: ["fr_1", "fr_2"] }, owner);
    assert.equal(task.mode, "worktree");
    assert.equal(task.forkSha, h.mainSha, "pinned at refs/heads/main, not the feature branch or its dirty state");
    assert.equal(task.targetBranch, "main");
    assert.equal(task.pageId, "pg_main", "the base page by default");
    assert.equal(task.budget, 20, "the base page's budget by default");
    assert.equal(task.budgetUsed, 0);
    assert.equal(task.state, "waiting-t3");
    assert.equal(h.frontier[0].state, "queued");
    assert.equal(h.frontier[0].taskId, task.id);
    assert.equal(h.frontier[1].state, "dismissed", "dismissed items are not taken");
    assert.equal(h.repo.git("rev-parse", "HEAD"), h.featureSha, "the owner's checkout is untouched");
    assert.match(h.repo.git("status", "--porcelain"), /e2e\/home\.spec\.ts/);

    // Discarding hands the frontier items back.
    await h.tasks.discard(task.id, owner);
    assert.equal(h.frontier[0].state, "open");
    assert.equal(h.frontier[0].taskId, null);
  } finally {
    h.cleanup();
  }
});

test("explore refuses other pages, odd budgets and unknown roles or items", async () => {
  const h = harness();
  try {
    await assert.rejects(h.tasks.launch(h.project.id, "explore", { pageId: "pg_staging" }, owner), (e: HttpError) => e.status === 400 && e.code === "not_base_page");
    await assert.rejects(h.tasks.launch(h.project.id, "explore", { budget: 0 }, owner), (e: HttpError) => e.code === "invalid_budget");
    await assert.rejects(h.tasks.launch(h.project.id, "explore", { budget: 501 }, owner), (e: HttpError) => e.code === "invalid_budget");
    await assert.rejects(h.tasks.launch(h.project.id, "explore", { roles: ["owner"] }, owner), (e: HttpError) => e.code === "unknown_role");
    await assert.rejects(h.tasks.launch(h.project.id, "explore", { frontierIds: ["fr_nope"] }, owner), (e: HttpError) => e.status === 404);
    assert.equal(h.tasks.list(h.project.id).length, 0, "nothing was created");
    const ok = await h.tasks.launch(h.project.id, "explore", { pageId: "pg_main", budget: 5, roles: ["admin"] }, owner);
    assert.equal(ok.budget, 5);
  } finally {
    h.cleanup();
  }
});

test("explore counts only the new screens of its proposed lanes against the budget", async () => {
  const h = harness();
  try {
    const task = await h.tasks.launch(h.project.id, "explore", {}, owner);
    const flows = [{ id: "e2e/admin.spec.ts", proposedBy: task.id, screenIds: ["home", "admin-billing", "admin-users"] }];
    (h.ctx.services.board as unknown as { flows: () => unknown[] }).flows = () => flows;
    h.core.store.updateTask(task.id, { state: "capturing" });
    await h.tasks.turnEnded(task.id);
    assert.equal(h.tasks.get(task.id).budgetUsed, 2, "home was on the board at launch");
  } finally {
    h.cleanup();
  }
});

test("the turn-end capture skips flows the task's checkout does not have", async () => {
  const h = harness();
  try {
    const task = await h.tasks.launch(h.project.id, "explore", {}, owner);
    // e2e/home.spec.ts is in the fork; e2e/later.spec.ts reached the board after the task forked.
    const flows = [
      { id: "e2e/home.spec.ts", path: "e2e/home.spec.ts", app: "web", proposedBy: task.id, screenIds: ["home"], watch: [], quarantined: false },
      { id: "e2e/later.spec.ts", path: "e2e/later.spec.ts", app: "web", proposedBy: task.id, screenIds: ["later"], watch: [], quarantined: false },
    ];
    (h.ctx.services.board as unknown as { flows: () => unknown[] }).flows = () => flows;
    const asked: string[][] = [];
    Object.assign(h.ctx.services.runner, { capture: async (req: { flowIds: string[] }) => (asked.push(req.flowIds), []) });
    const worktree = join(mkdtempSync(join(tmpdir(), "vibeboard-fork-")), "wt");
    h.repo.git("worktree", "add", "-q", "--detach", worktree, h.mainSha);
    h.core.store.updateTask(task.id, { state: "working", worktreePath: worktree });
    await h.tasks.turnEnded(task.id);
    assert.deepEqual(asked, [["e2e/home.spec.ts"]]);
  } finally {
    h.cleanup();
  }
});

test("the turn-end capture leaves out another thread's proposed flows when it widens to a changed app", async () => {
  const h = harness();
  try {
    const task = await h.tasks.launch(h.project.id, "explore", {}, owner);
    const flows = [
      { id: "e2e/home.spec.ts", path: "e2e/home.spec.ts", app: "web", proposedBy: null, screenIds: ["home"], watch: ["README.md"], quarantined: false },
      { id: "e2e/other.spec.ts", path: "e2e/home.spec.ts", app: "web", proposedBy: "tsk_other", screenIds: ["other"], watch: ["README.md"], quarantined: false },
    ];
    (h.ctx.services.board as unknown as { flows: () => unknown[] }).flows = () => flows;
    const asked: string[][] = [];
    Object.assign(h.ctx.services.runner, { capture: async (req: { flowIds: string[] }) => (asked.push(req.flowIds), []) });
    const worktree = join(mkdtempSync(join(tmpdir(), "vibeboard-fork-")), "wt");
    h.repo.git("worktree", "add", "-q", "--detach", worktree, h.mainSha);
    writeFileSync(join(worktree, "README.md"), "# changed\n");
    h.repo.git("-C", worktree, "commit", "-qam", "readme");
    Object.assign(h.ctx.services.git, { changedBetween: async () => ["README.md"] });
    h.core.store.updateTask(task.id, { state: "working", worktreePath: worktree });
    await h.tasks.turnEnded(task.id);
    assert.deepEqual(asked, [["e2e/home.spec.ts"]]);
  } finally {
    h.cleanup();
  }
});

test("after a daemon restart, a task left capturing cancels the leftover runs and captures again", async () => {
  const h = harness();
  try {
    const task = await h.tasks.launch(h.project.id, "explore", {}, owner);
    const flows = [{ id: "e2e/home.spec.ts", path: "e2e/home.spec.ts", app: "web", proposedBy: task.id, screenIds: ["home"], watch: [], quarantined: false }];
    (h.ctx.services.board as unknown as { flows: () => unknown[] }).flows = () => flows;
    const asked: string[][] = [];
    const cancelled: string[] = [];
    const leftover = [
      { id: "run_left", taskId: task.id, trigger: "turn-end", status: "queued" },
      { id: "run_agent", taskId: task.id, trigger: "task", status: "queued" },
    ];
    Object.assign(h.ctx.services.runner, {
      capture: async (req: { flowIds: string[] }) => (asked.push(req.flowIds), []),
      runs: (_p: string, f: { taskId?: string; active?: boolean }) => leftover.filter((r) => r.taskId === f.taskId),
      cancel: (id: string) => cancelled.push(id),
      threadTurnEnded: () => undefined,
    });
    const worktree = join(mkdtempSync(join(tmpdir(), "vibeboard-fork-")), "wt");
    h.repo.git("worktree", "add", "-q", "--detach", worktree, h.mainSha);
    h.core.store.updateTask(task.id, { state: "capturing", worktreePath: worktree });

    // The turn end itself does nothing while vibeboard drives the task…
    await h.tasks.turnEnded(task.id);
    assert.deepEqual(asked, []);
    // …but the restart resumes it.
    h.tasks.turns.resumeCaptures();
    await h.core.serial(task.id, async () => undefined); // queued behind the resumed capture
    assert.deepEqual(cancelled, ["run_left"], "only the turn-end capture's runs");
    assert.deepEqual(asked, [["e2e/home.spec.ts"]]);
    assert.notEqual(h.tasks.get(task.id).state, "capturing");
  } finally {
    h.cleanup();
  }
});

test("a PR task forks from the PR ref in its own worktree and refuses PR mode at Apply", async () => {
  const h = harness({ taskMode: "root" });
  try {
    const task = await h.tasks.launch(h.project.id, "ask", { text: "Fix the header", pageId: "pg_pr7", baseRef: "refs/vibeboard/pr/7", targetBranch: "pr-head" }, owner);
    assert.equal(task.mode, "worktree", "a baseRef forces a worktree");
    assert.equal(task.forkSha, h.featureSha);
    assert.equal(task.targetBranch, "pr-head");
    assert.equal(task.pageId, "pg_pr7");
    assert.deepEqual(h.attached, [`pg_pr7:${task.id}`]);
    await assert.rejects(h.tasks.launch(h.project.id, "ask", { text: "x", baseRef: "refs/vibeboard/pr/404" }, owner), (e: HttpError) => e.code === "unknown_ref");
    await assert.rejects(h.tasks.launch(h.project.id, "ask", { text: "x", baseRef: "refs/vibeboard/pr/7", targetBranch: "bad name" }, owner), (e: HttpError) => e.code === "invalid_target");
    await assert.rejects(h.tasks.apply({ taskId: task.id, iteration: 1, mode: "pr", push: true }, owner), (e: HttpError) => e.code === "pr_task");
  } finally {
    h.cleanup();
  }
});

test("an ask with worktree: true gets its own worktree in root task mode (local env's Set up with AI)", async () => {
  const h = harness({ taskMode: "root" });
  try {
    const plain = await h.tasks.launch(h.project.id, "ask", { text: "Fix the header" }, owner);
    assert.equal(plain.mode, "root");
    const task = await h.tasks.launch(h.project.id, "ask", { text: "Set up a local environment", worktree: true }, owner);
    assert.equal(task.mode, "worktree");
    assert.ok(task.branch);
  } finally {
    h.cleanup();
  }
});

test("init runs read-only in the main checkout, one at a time", async () => {
  const h = harness();
  try {
    const task = await h.tasks.launch(h.project.id, "init", {}, owner);
    assert.equal(task.kind, "init");
    assert.equal(task.mode, "root");
    assert.equal(task.branch, null);
    assert.equal(task.worktreePath, h.repo.root);
    assert.equal(task.title, "Set up Demo");
    await assert.rejects(h.tasks.launch(h.project.id, "init", {}, owner), (e: HttpError) => e.code === "init_running");
  } finally {
    h.cleanup();
  }
});

test("init turn end: a proposal goes to review, none to no-changes with the setup back at new", async () => {
  const h = harness();
  try {
    const task = await h.tasks.launch(h.project.id, "init", {}, owner);
    h.setSetup({ initTaskId: task.id, state: "initializing" });
    h.core.store.updateTask(task.id, { state: "working" });
    await h.tasks.turnEnded(task.id);
    assert.equal(h.tasks.get(task.id).state, "no-changes");
    assert.equal(h.tasks.get(task.id).error, NO_PROPOSAL);
    assert.deepEqual(h.setupSaves.at(-1), { state: "new" });

    h.setSetup({ state: "proposed", proposal: { taskId: task.id } as ProjectSetup["proposal"] });
    h.core.store.updateTask(task.id, { state: "working" });
    await h.tasks.turnEnded(task.id);
    assert.equal(h.tasks.get(task.id).state, "review");
    assert.equal(h.tasks.get(task.id).error, null);

    // Discarded while proposed: the setup goes back to new.
    await h.tasks.discard(task.id, owner);
    assert.equal(h.setupSaves.at(-1)?.state, "new");
  } finally {
    h.cleanup();
  }
});

test("finish closes a task without a try", async () => {
  const h = harness();
  try {
    const task = await h.tasks.launch(h.project.id, "init", {}, owner);
    const done = await h.tasks.finish(task.id, "applied", "Setup confirmed.", owner);
    assert.equal(done.state, "applied");
    assert.equal((await h.tasks.finish(task.id, "applied", "again", owner)).state, "applied", "idempotent");
    await assert.rejects(h.tasks.finish(task.id, "discarded", "no", owner), (e: HttpError) => e.code === "task_closed");
  } finally {
    h.cleanup();
  }
});

test("a held (stashed) task's turn end captures nothing", async () => {
  const h = harness();
  try {
    const task = await h.tasks.launch(h.project.id, "ask", { text: "Make it blue" }, owner);
    h.core.store.updateTask(task.id, { state: "working" });
    h.core.store.kvSet(`task-held:${task.id}`, true);
    await h.tasks.turnEnded(task.id);
    assert.equal(h.tasks.get(task.id).state, "working");
    assert.equal(h.tasks.get(task.id).error, null);
    // Not held, the same turn end settles it (no worktree yet: nothing to capture).
    h.core.store.kvDelete(`task-held:${task.id}`);
    await h.tasks.turnEnded(task.id);
    assert.equal(h.tasks.get(task.id).state, "no-changes");
  } finally {
    h.cleanup();
  }
});

test("a comment on another environment's shot forks from the base page's pick of that screen", async () => {
  const h = harness();
  try {
    const task = await h.tasks.sendComment("cmt_1", { kind: "new" }, owner);
    assert.equal(task.forkSha, h.mainSha, "the staging shot's own commit is not where the work starts");
    assert.equal(task.targetBranch, "main");
  } finally {
    h.cleanup();
  }
});

test("guests never see a task's page or budget", async () => {
  const h = harness();
  try {
    const task = await h.tasks.launch(h.project.id, "explore", {}, owner);
    const guest = { role: "comment", projectIds: "all", guestId: "g1", name: "Guest" } as const;
    (h.ctx.services.comments as unknown as { get: () => Comment }).get = () => ({ author: { kind: "guest", guestId: "g1", name: "Guest" } }) as unknown as Comment;
    h.core.store.addComment(task.id, "cmt_1");
    const seen = h.tasks.forViewer(h.tasks.get(task.id), guest as never);
    assert.ok(seen);
    assert.equal(seen.pageId, null);
    assert.equal(seen.budget, null);
    assert.equal(seen.budgetUsed, 0);
  } finally {
    h.cleanup();
  }
});

test("Apply of a PR task creates the PR's branch from its ref by compare-and-swap, never touching the owner's checkout", async () => {
  const h = harness();
  try {
    for (const [k, v] of [["user.name", "vibeboard test"], ["user.email", "test@vibeboard.local"], ["commit.gpgsign", "false"]]) h.repo.git("config", k, v);
    const task = await h.tasks.launch(h.project.id, "ask", { text: "Fix the header", baseRef: "refs/vibeboard/pr/7", targetBranch: "pr-head" }, owner);
    // The agent's try: one change on top of the PR head, made in a throwaway worktree.
    const wt = join(mkdtempSync(join(tmpdir(), "vibeboard-try-")), "wt");
    h.repo.git("worktree", "add", "-q", "--detach", wt, h.featureSha);
    writeFileSync(join(wt, "README.md"), "# fixed header\n");
    h.repo.git("-C", wt, "commit", "-qam", "try 1");
    const trySha = h.repo.git("-C", wt, "rev-parse", "HEAD");
    h.repo.git("worktree", "remove", "--force", wt);
    h.core.store.insertIteration({ n: 1, taskId: task.id, ref: `refs/vibeboard/tasks/${task.id}/1`, sha: trySha, tree: h.repo.git("rev-parse", `${trySha}^{tree}`), label: "Try 1", summary: "", source: "agent", shotIds: [], runIds: [], regressions: [], missing: [], model: null, behindBy: 0, createdAt: new Date().toISOString(), seenAt: null });
    h.core.store.updateTask(task.id, { state: "review" });

    const plan = await h.tasks.planApply(task.id, 1);
    assert.equal(plan.targetSha, h.featureSha, "no local pr-head yet: Apply lands on top of the PR ref");
    await h.tasks.apply({ taskId: task.id, iteration: 1, mode: "merge", push: false }, owner);
    await h.core.serial(task.id, async () => undefined);
    const done = h.tasks.get(task.id);
    assert.equal(done.state, "applied", done.error ?? "");
    const landed = h.repo.git("rev-parse", "refs/heads/pr-head");
    assert.equal(landed, done.appliedCommit);
    assert.equal(h.repo.git("rev-parse", `${landed}^`), h.featureSha);
    assert.equal(h.repo.git("show", `${landed}:README.md`), "# fixed header");
    assert.equal(h.repo.git("rev-parse", "HEAD"), h.featureSha, "the owner's branch did not move");
    assert.match(h.repo.git("status", "--porcelain"), /e2e\/home\.spec\.ts/, "nor their uncommitted work");
  } finally {
    h.tasks.applier.stopTimers();
    h.cleanup();
  }
});

test("a try that adds a file the owner has untracked in the landing checkout asks to commit it first, before Apply", async () => {
  const h = harness();
  try {
    for (const [k, v] of [["user.name", "vibeboard test"], ["user.email", "test@vibeboard.local"], ["commit.gpgsign", "false"]]) h.repo.git("config", k, v);
    h.repo.git("checkout", "-q", "main");
    const wt = join(mkdtempSync(join(tmpdir(), "vibeboard-try-")), "wt");
    h.repo.git("worktree", "add", "-q", "--detach", wt, h.mainSha);
    writeFileSync(join(wt, "vibeboard.config.json"), '{ "apps": { "web": {} } }\n');
    h.repo.git("-C", wt, "add", "-A");
    h.repo.git("-C", wt, "commit", "-qm", "try 1");
    const trySha = h.repo.git("-C", wt, "rev-parse", "HEAD");
    h.repo.git("worktree", "remove", "--force", wt);
    // Add project wrote it on main and nobody committed it; the thread's checkout never had it.
    writeFileSync(join(h.repo.root, "vibeboard.config.json"), '{ "apps": {} }\n');
    (h.ctx.services.git as { changedBetween: (root: string, a: string, b: string) => Promise<string[]> }).changedBetween = async (root, a, b) =>
      h.repo.git("-C", root, "diff", "--name-only", a, b).split("\n").filter(Boolean);
    (h.ctx.services.git as unknown as { worktrees: () => Promise<{ path: string; branch: string }[]> }).worktrees = async () => [{ path: h.repo.root, branch: "refs/heads/main" }];

    const task = await h.tasks.launch(h.project.id, "ask", { text: "Explore", targetBranch: "main" }, owner);
    h.core.store.updateTask(task.id, { forkSha: h.mainSha, state: "review" });
    h.core.store.insertIteration({ n: 1, taskId: task.id, ref: `refs/vibeboard/tasks/${task.id}/1`, sha: trySha, tree: h.repo.git("rev-parse", `${trySha}^{tree}`), label: "Try 1", summary: "", source: "agent", shotIds: [], runIds: [], regressions: [], missing: [], model: null, behindBy: 0, createdAt: new Date().toISOString(), seenAt: null });

    const plan = await h.tasks.planApply(task.id, 1);
    assert.deepEqual(plan.wipConflicts, ["vibeboard.config.json"]);
    assert.ok(plan.conflicts.includes("vibeboard.config.json"));
  } finally {
    h.tasks.applier.stopTimers();
    h.cleanup();
  }
});

test("a try that changed a file the owner never committed asks to commit it first, not to rebase", async () => {
  const h = harness();
  try {
    for (const [k, v] of [["user.name", "vibeboard test"], ["user.email", "test@vibeboard.local"], ["commit.gpgsign", "false"]]) h.repo.git("config", k, v);
    // The fork of a dirty main: Add project wrote vibeboard.config.json and nobody committed it.
    const wt = join(mkdtempSync(join(tmpdir(), "vibeboard-try-")), "wt");
    h.repo.git("worktree", "add", "-q", "--detach", wt, h.mainSha);
    writeFileSync(join(wt, "vibeboard.config.json"), '{ "apps": {} }\n');
    h.repo.git("-C", wt, "add", "-A");
    h.repo.git("-C", wt, "commit", "-qm", "vibeboard fork of main");
    const forkSha = h.repo.git("-C", wt, "rev-parse", "HEAD");
    // The agent's try adds a localEnv section to it.
    writeFileSync(join(wt, "vibeboard.config.json"), '{ "apps": {}, "localEnv": {} }\n');
    h.repo.git("-C", wt, "commit", "-qam", "try 1");
    const trySha = h.repo.git("-C", wt, "rev-parse", "HEAD");
    h.repo.git("worktree", "remove", "--force", wt);
    (h.ctx.services.git as { changedBetween: (root: string, a: string, b: string) => Promise<string[]> }).changedBetween = async (root, a, b) =>
      h.repo.git("-C", root, "diff", "--name-only", a, b).split("\n").filter(Boolean);

    const task = await h.tasks.launch(h.project.id, "ask", { text: "Set up a local environment", targetBranch: "main" }, owner);
    h.core.store.updateTask(task.id, { forkSha, state: "review" });
    h.core.store.insertIteration({ n: 1, taskId: task.id, ref: `refs/vibeboard/tasks/${task.id}/1`, sha: trySha, tree: h.repo.git("rev-parse", `${trySha}^{tree}`), label: "Try 1", summary: "", source: "agent", shotIds: [], runIds: [], regressions: [], missing: [], model: null, behindBy: 0, createdAt: new Date().toISOString(), seenAt: null });

    const plan = await h.tasks.planApply(task.id, 1);
    assert.deepEqual(plan.conflicts, ["vibeboard.config.json"]);
    assert.deepEqual(plan.wipConflicts, ["vibeboard.config.json"]);
    assert.equal(plan.hasOrigin, false, "a temp repo (like a cloned template) has no origin: nothing to push");
    await assert.rejects(h.tasks.apply({ taskId: task.id, iteration: 1, mode: "merge", push: false }, owner), /vibeboard\.config\.json has uncommitted changes in your checkout.*Commit it on main first/);

    // Once the owner commits the file on main, the same try applies cleanly.
    h.repo.git("checkout", "-q", "main");
    writeFileSync(join(h.repo.root, "vibeboard.config.json"), '{ "apps": {} }\n');
    h.repo.git("add", "vibeboard.config.json");
    h.repo.git("commit", "-qm", "Add vibeboard config");
    const after = await h.tasks.planApply(task.id, 1);
    assert.deepEqual(after.conflicts, []);
    assert.deepEqual(after.wipConflicts, []);
    const config = after.files.find((f) => f.path === "vibeboard.config.json");
    assert.ok(config && !config.flags.includes("user-wip") && config.selected, "only the agent's change is left in it, so it is ticked");
  } finally {
    h.tasks.applier.stopTimers();
    h.cleanup();
  }
});
