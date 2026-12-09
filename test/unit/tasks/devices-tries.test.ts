// Tries per device: a try takes each screen on each device from the newest capture of the worktree's tree that
// has it, so capturing one device again keeps the other devices' shots.
import assert from "node:assert/strict";
import { test } from "node:test";
import type { Services } from "../../../src/core/context.ts";
import type { Author, Project, Run, Shot } from "../../../src/shared/types.ts";
import { TaskCore } from "../../../src/tasks/core.ts";
import { PromptsServiceImpl } from "../../../src/tasks/prompts-service.ts";
import { TasksServiceImpl } from "../../../src/tasks/service.ts";
import { TaskStore } from "../../../src/tasks/store.ts";
import { createTempRepo, createTestCtx } from "../../helpers/ctx.ts";

const owner: Author = { kind: "owner", name: "Owner" };

function harness(runs: Run[], shots: Shot[]) {
  const repo = createTempRepo({ "README.md": "# demo\n" });
  const head = repo.git("rev-parse", "HEAD");
  const tree = repo.git("rev-parse", "HEAD^{tree}");
  const project: Project = { id: "prj_1", slug: "demo", name: "Demo", root: repo.root, t3ProjectId: null, icon: null, color: "#000", baseBranch: "main", configError: null, createdAt: "x", updatedAt: "x", archivedAt: null };
  const byId = new Map(shots.map((s) => [s.id, s]));
  const ctx = createTestCtx({
    projects: { get: () => project, config: () => null } as unknown as Services["projects"],
    settings: {
      get: () => ({ t3: { taskMode: "root", defaultModel: null, runtimeMode: null, captureOnTurnEnd: true, autoHeal: false, maxHealAttempts: 0 }, git: { cleanupGraceHours: 1000 }, diff: { minChangedPercent: 1 } }),
    } as unknown as Services["settings"],
    git: {
      state: async () => ({ quality: "fast", head, branch: "main", dirty: false, tree }),
      snapshot: async () => ({ sha: head, tree }),
      worktrees: async () => [],
      changedBetween: async () => [],
    } as unknown as Services["git"],
    runner: { releaseFor: () => undefined, stopDevServers: async () => undefined, refreshFlows: async () => [], runs: () => runs } as unknown as Services["runner"],
    board: {
      board: async () => ({ screens: [] }),
      flows: () => [],
      shot: (id: string) => {
        const shot = byId.get(id);
        if (!shot) throw new Error("no shot");
        return shot;
      },
      shots: () => [],
      screen: async () => ({ current: null, devices: {} }),
      assignIteration: () => undefined,
      unassignIteration: () => undefined,
      imagePath: () => "/nowhere.png",
    } as unknown as Services["board"],
    comments: { reply: () => undefined, renderAnnotated: async () => null, attachmentPath: () => "/nowhere" } as unknown as Services["comments"],
    t3: { status: () => ({ connected: false }) } as unknown as Services["t3"],
    notify: { notify: () => undefined } as unknown as Services["notify"],
  });
  ctx.db.prepare("INSERT INTO projects (id, slug, name, root, color, created_at, updated_at) VALUES (?, 'demo', 'Demo', ?, '#000', 'x', 'x')").run(project.id, repo.root);
  const store = new TaskStore(ctx.db);
  const core = new TaskCore(ctx, store);
  core.prompts = new PromptsServiceImpl(ctx, store, async () => ({}));
  const tasks = new TasksServiceImpl(core);
  return {
    tasks,
    core,
    project,
    root: repo.root,
    tree,
    cleanup() {
      ctx.cleanup();
      repo.cleanup();
    },
  };
}

const shot = (id: string, device: string): Shot => ({ id, screenId: "home", device, app: "web", kind: "iteration", version: null, git: { tree: "t" } }) as unknown as Shot;

function run(id: string, finishedAt: string, shotIds: string[], checkout: string, tree: string): Run {
  return { id, app: "web", status: "passed", tainted: false, checkout, git: { tree }, shotIds, finishedAt, flowIds: [], failure: null, error: null } as unknown as Run;
}

test("a capture of one device keeps the other devices' shots from the earlier capture of the same tree", async () => {
  const shots = [shot("old-desktop", ""), shot("old-mobile", "mobile"), shot("new-desktop", "")];
  const runs: Run[] = [];
  const h = harness(runs, shots);
  try {
    runs.push(run("run-all", "2026-10-01T00:00:00.000Z", ["old-desktop", "old-mobile"], h.root, h.tree), run("run-desktop", "2026-10-01T00:01:00.000Z", ["new-desktop"], h.root, h.tree));
    const task = await h.tasks.launch(h.project.id, "ask", { text: "Make it blue" }, owner);
    const it = await h.tasks.submitIteration({ taskId: task.id, label: "blue", summary: "" });
    assert.deepEqual(it.shotIds, ["new-desktop", "old-mobile"], "desktop from the newer run, mobile kept from the older");
    assert.deepEqual(it.runIds, ["run-desktop", "run-all"]);
  } finally {
    h.cleanup();
  }
});

test("without devices a try is the newest capture of each app, as before", async () => {
  const shots = [shot("old", ""), shot("new", "")];
  const runs: Run[] = [];
  const h = harness(runs, shots);
  try {
    runs.push(run("run-1", "2026-10-01T00:00:00.000Z", ["old"], h.root, h.tree), run("run-2", "2026-10-01T00:01:00.000Z", ["new"], h.root, h.tree));
    const task = await h.tasks.launch(h.project.id, "ask", { text: "Make it blue" }, owner);
    const it = await h.tasks.submitIteration({ taskId: task.id, label: "blue", summary: "" });
    assert.deepEqual(it.shotIds, ["new"]);
    assert.deepEqual(it.runIds, ["run-2"]);
    assert.deepEqual(it.missing, []);
  } finally {
    h.cleanup();
  }
});
