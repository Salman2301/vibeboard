// A TasksServiceImpl on a throwaway repo with the other services stubbed: enough to launch threads, end their turns
// and read their station. Tests tune `h.runner`, `h.flows`, `h.settings` and `h.t3` after the fact.
import { mkdtempSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import type { Services } from "../../src/core/context.ts";
import type { VibeBoardConfig } from "../../src/shared/config.ts";
import type { Author, Comment, Project } from "../../src/shared/types.ts";
import { TaskCore } from "../../src/tasks/core.ts";
import { PromptsServiceImpl } from "../../src/tasks/prompts-service.ts";
import { TasksServiceImpl } from "../../src/tasks/service.ts";
import { TaskStore } from "../../src/tasks/store.ts";
import { createTempRepo, createTestCtx } from "./ctx.ts";

export const owner: Author = { kind: "owner", name: "Owner" };

export const WEB_CONFIG = { version: 1, apps: { web: { title: "Web", platform: "web", runner: "playwright", flowsDir: "e2e", inputs: ["src"] } } } as unknown as VibeBoardConfig;

export function taskHarness(opts: { captureScope?: "screen" | "app"; connected?: boolean } = {}) {
  const repo = createTempRepo({ "README.md": "# demo\n", "src/app.ts": "// app\n", "e2e/home.spec.ts": "// home\n", "e2e/other.spec.ts": "// other\n" });
  const head = repo.git("rev-parse", "HEAD");
  const project: Project = { id: "prj_1", slug: "demo", name: "Demo", root: repo.root, t3ProjectId: null, icon: null, color: "#000", baseBranch: "main", configError: null, createdAt: "x", updatedAt: "x", archivedAt: null };
  const settings = { t3: { taskMode: "worktree", defaultModel: null, runtimeMode: null, captureOnTurnEnd: true, autoHeal: false, maxHealAttempts: 0, captureScope: opts.captureScope ?? "screen" }, git: { cleanupGraceHours: 1000 }, diff: { minChangedPercent: 1 } };
  const flows: unknown[] = [
    { id: "e2e/home.spec.ts", path: "e2e/home.spec.ts", app: "web", name: "Home", screenIds: ["home"], watch: [], quarantined: false, proposedBy: null },
    { id: "e2e/other.spec.ts", path: "e2e/other.spec.ts", app: "web", name: "Other", screenIds: ["other"], watch: [], quarantined: false, proposedBy: null },
  ];
  const requests: Record<string, unknown>[] = [];
  const launches: Record<string, unknown>[] = [];
  const runner = {
    releaseFor: () => undefined,
    stopDevServers: async () => undefined,
    refreshFlows: async () => [],
    runs: () => [] as unknown[],
    tables: () => ({ tables: [], queue: [], devServers: [] }),
    warmStatus: () => ({ slots: [] }),
    prewarm: async () => undefined,
    capture: async (req: Record<string, unknown>) => (requests.push(req), []),
    threadTurnEnded: () => undefined,
  };
  const t3 = {
    status: () => ({ connected: opts.connected ?? false }),
    launchThread: async (input: Record<string, unknown>) => (launches.push(input), { threadId: "th_1" }),
    thread: () => null as unknown,
    setAutoSettle: async () => undefined,
    modelLabel: () => null,
  };
  const comment = { id: "cmt_1", projectId: project.id, number: 1, screenId: "home", shotId: null, device: "", x: 10, y: 10, text: "Bigger title", approval: "approved", status: "open", annotations: [], attachments: [], replies: [], target: null, author: owner } as unknown as Comment;
  const ctx = createTestCtx({
    projects: { get: () => project, config: () => WEB_CONFIG } as unknown as Services["projects"],
    settings: { get: () => settings } as unknown as Services["settings"],
    git: {
      // The checkout always differs from the fork: a turn that changed code.
      state: async () => ({ quality: "fast", head, branch: "main", dirty: false, tree: "changed-tree" }),
      snapshot: async () => ({ sha: head, tree: "changed-tree" }),
      worktrees: async () => [],
      changedBetween: async () => ["src/app.ts"],
      locate: async (path: string) => ({ mainRoot: repo.root, checkout: path }),
    } as unknown as Services["git"],
    runner: runner as unknown as Services["runner"],
    board: { board: async () => ({ screens: [] }), flows: () => flows, shot: () => null, screen: async () => ({}), imagePath: () => "/nowhere.png" } as unknown as Services["board"],
    comments: { get: () => comment, reply: () => undefined, renderAnnotated: async () => null, attachmentPath: () => "/nowhere" } as unknown as Services["comments"],
    t3: t3 as unknown as Services["t3"],
    notify: { notify: () => undefined } as unknown as Services["notify"],
  });
  ctx.db.prepare("INSERT INTO projects (id, slug, name, root, color, created_at, updated_at) VALUES (?, 'demo', 'Demo', ?, '#000', 'x', 'x')").run(project.id, repo.root);
  ctx.db.prepare("INSERT INTO comments (id, project_id, number, x, y, text, author, approval, status, created_at, updated_at) VALUES ('cmt_1', ?, 1, 10, 10, 'Bigger title', '{}', 'approved', 'open', 'x', 'x')").run(project.id);
  const store = new TaskStore(ctx.db);
  const core = new TaskCore(ctx, store);
  core.prompts = new PromptsServiceImpl(ctx, store, async () => ({}));
  const tasks = new TasksServiceImpl(core);
  /** A detached worktree of the repo, the checkout a thread works in. */
  const worktree = (): string => {
    const path = join(mkdtempSync(join(tmpdir(), "vibeboard-wt-")), "wt");
    repo.git("worktree", "add", "-q", "--detach", path, head);
    return path;
  };
  return {
    ctx,
    repo,
    core,
    tasks,
    project,
    head,
    runner,
    t3,
    settings,
    requests,
    launches,
    worktree,
    cleanup() {
      core.stopStations();
      ctx.cleanup();
      repo.cleanup();
    },
  };
}
