// Shared setup for the pages tests: a temp ctx with a project, two flows and four screens in the
// database, and small stubs for the projects, board, tasks, comments, runner and git services.
import { HttpError } from "../../../src/core/context.ts";
import type { BoardService, CaptureRequest, CommentsService, GitService, LaunchArgs, ProjectsService, RunnerService, SetupService, TasksService } from "../../../src/core/context.ts";
import type { Author, Board, BoardScreen, Comment, Flow, Id, Project, Run, SetupRole, Shot, Task, Viewer } from "../../../src/shared/types.ts";
import { PagesServiceImpl } from "../../../src/pages/service.ts";
import { createTestCtx, type TestCtx } from "../../helpers/ctx.ts";

export const T0 = "2026-10-01T00:00:00.000Z";
export const OWNER: Author = { kind: "owner", name: "Alex" };
export const OWNER_VIEWER: Viewer = { role: "owner", name: "Alex", guestId: null, projectIds: "all", canComment: true };
export const guestViewer = (guestId: string): Viewer => ({ role: "guest", name: guestId, guestId, projectIds: "all", canComment: true });

/** Screens of the fixture: id → [flow, route]. */
export const SCREENS: Record<string, [string, string]> = {
  login: ["flows/auth.spec.ts", "/login"],
  home: ["flows/auth.spec.ts", "/home"],
  settings: ["flows/settings.spec.ts", "/settings"],
  billing: ["flows/settings.spec.ts", "/settings/billing"],
};

export const FLOWS: Record<string, { screens: string[]; roles: string[] }> = {
  "flows/auth.spec.ts": { screens: ["login", "home"], roles: [] },
  "flows/settings.spec.ts": { screens: ["settings", "billing"], roles: ["admin"] },
};

export function makeShot(id: string, screenId: string, fields: Partial<Shot> = {}): Shot {
  return {
    id,
    screenId,
    version: 1,
    url: `/api/p/demo/images/${id}.png`,
    width: 100,
    height: 200,
    mapHash: null,
    device: "",
    capture: null,
    projectId: "p1",
    runId: "run-1",
    pageId: null,
    urlPath: `/${screenId}`,
    imageHash: `hash-${id}`,
    kind: "baseline",
    state: "current",
    git: { checkout: "/repo", head: "abc", branch: "main", tree: "tree", dirty: false, inputsKey: null, committedAs: null },
    app: "web",
    tainted: false,
    flaky: false,
    taskId: null,
    iteration: null,
    label: null,
    diffFromPrev: null,
    unexpected: false,
    intended: null,
    createdAt: T0,
    confirmedAt: T0,
    ...fields,
  };
}

export function insertShot(ctx: TestCtx, id: string, screenId: string, opts: { version?: number | null; kind?: string; state?: string; taskId?: string | null; iteration?: number | null; pageId?: string | null; hash?: string; createdAt?: string } = {}): void {
  ctx.db
    .prepare(
      `INSERT INTO shots (id, project_id, screen_id, app, version, run_id, image_hash, width, height, kind, state, checkout, tree, dirty, task_id, iteration, page_id, created_at, confirmed_at)
       VALUES (?, 'p1', ?, 'web', ?, 'run-1', ?, 100, 200, ?, ?, '/repo', 'tree', 0, ?, ?, ?, ?, ?)`,
    )
    .run(id, screenId, opts.version ?? null, opts.hash ?? `hash-${id}`, opts.kind ?? "baseline", opts.state ?? "current", opts.taskId ?? null, opts.iteration ?? null, opts.pageId ?? null, opts.createdAt ?? T0, opts.createdAt ?? T0);
}

export function makeTask(id: string, number: number, fields: Partial<Task> = {}): Task {
  return {
    id,
    projectId: "p1",
    kind: "comment",
    number,
    commentIds: [],
    flowId: null,
    title: `Task ${number}`,
    threadId: `thread-${id}`,
    thread: null,
    mode: "worktree",
    forkRef: null,
    forkSha: null,
    targetBranch: "main",
    branch: `vibeboard/task-${number}`,
    worktreePath: `/wt/${id}`,
    setupAt: null,
    state: "working",
    error: null,
    model: null,
    runtimeMode: null,
    iterations: [],
    appliedIteration: null,
    appliedCommit: null,
    apply: null,
    pr: null,
    context: [],
    pageId: null,
    budget: null,
    budgetUsed: 0,
    heal: null,
    tableId: null,
    createdAt: T0,
    updatedAt: T0,
    ...fields,
  };
}

export class StubTasks {
  tasks = new Map<Id, Task>();
  launched: { kind: string; args: LaunchArgs }[] = [];
  said: { taskId: Id; text: string }[] = [];
  /** Task ids a guest sees (as if they wrote one of its comments). */
  guestTasks = new Set<Id>();
  failLaunch = false;

  add(task: Task): Task {
    this.tasks.set(task.id, task);
    return task;
  }

  get(id: Id): Task {
    const task = this.tasks.get(id);
    if (!task) throw new HttpError(404, `Unknown task "${id}"`, "unknown_task");
    return task;
  }

  list(projectId: Id | null): Task[] {
    return [...this.tasks.values()].filter((t) => projectId === null || t.projectId === projectId);
  }

  async launch(projectId: Id, kind: Task["kind"], args: LaunchArgs): Promise<Task> {
    if (this.failLaunch) throw new HttpError(409, "No commits", "no_commits");
    this.launched.push({ kind, args });
    return this.add(makeTask(`t${this.tasks.size + 1}`, this.tasks.size + 1, { projectId, kind, pageId: args.pageId ?? null, title: args.text ?? "", context: args.context ?? [] }));
  }

  async say(taskId: Id, text: string): Promise<void> {
    this.said.push({ taskId, text });
  }

  forViewer(task: Task, viewer: Viewer): Task | null {
    return viewer.role === "owner" || this.guestTasks.has(task.id) ? task : null;
  }
}

const FLOW = (id: string): Flow => ({
  id,
  projectId: "p1",
  app: "web",
  path: id,
  name: id,
  watch: [],
  proposedBy: null,
  order: 0,
  quarantined: false,
  health: { lastRunId: "run-1", lastStatus: "failed", lastRunAt: T0, passRate: 1, flaky: false, failure: { step: "x", stepIndex: 0, stepCount: 1, imageUrl: "/img", since: null, message: "secret path /Users/x" }, consecutiveFailures: 1, needsSignIn: null },
  screenIds: FLOWS[id].screens,
  roles: FLOWS[id].roles,
  targetScreen: FLOWS[id].screens.at(-1) ?? null,
  duplicateOf: null,
  steps: [],
  deps: [],
  variantRoles: [],
  addedAt: T0,
  removedAt: null,
});

export interface Fixture {
  ctx: TestCtx;
  pages: PagesServiceImpl;
  tasks: StubTasks;
  project: Project;
  /** The base board's pick per screen (what board.board returns as `current`). */
  picks: Map<string, Shot>;
  /** The same on the screens' other devices (what board.board returns as `devices`). */
  devicePicks: Map<string, BoardScreen["devices"]>;
  boardCalls: { ref?: string; pageId?: Id }[];
  captures: CaptureRequest[];
  checkouts: Id[];
  gitCalls: string[][];
  activeRuns: Run[];
  comments: Map<Id, Partial<Comment>>;
  setupRoles: SetupRole[] | null;
  cleanup(): void;
}

export function setup(): Fixture {
  const ctx = createTestCtx();
  const project: Project = { id: "p1", slug: "demo", name: "Demo", root: "/repo", t3ProjectId: null, icon: null, color: "#000", baseBranch: "main", configError: null, createdAt: T0, updatedAt: T0, archivedAt: null };
  ctx.db.prepare("INSERT INTO projects (id, slug, name, root, color, base_branch, created_at, updated_at) VALUES ('p1', 'demo', 'Demo', '/repo', '#000', 'main', ?, ?)").run(T0, T0);
  for (const [id, f] of Object.entries(FLOWS)) {
    ctx.db.prepare("INSERT INTO flows (project_id, id, app, path, name, screen_ids, roles, added_at) VALUES ('p1', ?, 'web', ?, ?, ?, ?, ?)").run(id, id, id, JSON.stringify(f.screens), JSON.stringify(f.roles), T0);
  }
  for (const [id, [flow, route]] of Object.entries(SCREENS)) {
    ctx.db.prepare("INSERT INTO screens (project_id, id, title, app, flow_id, route, first_seen_at) VALUES ('p1', ?, ?, 'web', ?, ?, ?)").run(id, id, flow, route, T0);
  }
  const f: Fixture = {
    ctx,
    pages: null as unknown as PagesServiceImpl,
    tasks: new StubTasks(),
    project,
    picks: new Map(),
    devicePicks: new Map(),
    boardCalls: [],
    captures: [],
    checkouts: [],
    gitCalls: [],
    activeRuns: [],
    comments: new Map(),
    setupRoles: null,
    cleanup: () => ctx.cleanup(),
  };
  const projects = {
    get: (idOrSlug: string) => {
      if (idOrSlug !== "p1" && idOrSlug !== "demo") throw new HttpError(404, "Unknown project");
      return f.project;
    },
    list: () => [f.project],
    config: () => ({ apps: { web: { title: "Web" } } }),
  };
  const board = {
    async board(_projectId: Id, lens: { ref?: string; pageId?: Id } = {}): Promise<Board> {
      f.boardCalls.push(lens);
      const flows = Object.keys(FLOWS).map(FLOW);
      const screens: BoardScreen[] = Object.entries(SCREENS).map(([id, [flow, route]]) => ({
        id,
        projectId: "p1",
        title: id,
        app: "web",
        aliases: [],
        flowId: flow,
        order: 0,
        roles: null,
        primaryRole: null,
        route,
        position: null,
        firstSeenAt: T0,
        removedAt: null,
        current: f.picks.get(id) ?? null,
        versions: f.picks.has(id) ? 1 : 0,
        badges: [],
        staleBecause: ["src/app.ts"],
        openComments: 0,
        candidates: [],
        devices: f.devicePicks.get(id) ?? {},
      }));
      return {
        project: f.project,
        lens: lens.pageId ? { kind: "page", pageId: lens.pageId, branch: null, sha: null } : { kind: "working" },
        git: { checkout: "/repo", head: "abc", branch: "main", tree: "tree", dirty: false, quality: "ok", inputs: {}, anchor: null, at: T0 },
        sections: [{ app: { id: "web", title: "Web", platform: "web", runner: "playwright" }, lanes: flows.map((flow) => ({ flow, screenIds: flow.screenIds })) }],
        screens,
        edges: [
          { id: "e1", projectId: "p1", from: "login", to: "home", label: null, flowId: "flows/auth.spec.ts", crossLane: false },
          { id: "e2", projectId: "p1", from: "home", to: "settings", label: null, flowId: "flows/settings.spec.ts", crossLane: true },
          { id: "e3", projectId: "p1", from: "settings", to: "billing", label: null, flowId: "flows/settings.spec.ts", crossLane: false },
        ],
        notes: [],
      };
    },
    scopeFor: () => {
      throw new HttpError(501, "not built", "not_built");
    },
  };
  const comments = {
    get: (id: Id) => {
      const c = f.comments.get(id);
      if (!c) throw new HttpError(404, "Unknown comment");
      return c as Comment;
    },
    forViewer: (c: Comment) => c,
  };
  const runner = {
    runs: () => f.activeRuns,
    capture: async (req: CaptureRequest) => {
      f.captures.push(req);
      return [];
    },
    pageCheckout: async (_projectId: Id, pageId: Id) => {
      f.checkouts.push(pageId);
      return `${ctx.home}/projects/p1/pages/${pageId}`;
    },
    stopDevServers: async () => undefined,
  };
  const git = {
    exec: async (_cwd: string, args: string[]) => {
      f.gitCalls.push(args);
      return "";
    },
  };
  const setupService = {
    get: () => {
      if (!f.setupRoles) throw new HttpError(501, "not built", "not_built");
      return { roles: f.setupRoles, budget: 20 };
    },
  };
  ctx.services.projects = projects as unknown as ProjectsService;
  ctx.services.board = board as unknown as BoardService;
  ctx.services.tasks = f.tasks as unknown as TasksService;
  ctx.services.comments = comments as unknown as CommentsService;
  ctx.services.runner = runner as unknown as RunnerService;
  ctx.services.git = git as unknown as GitService;
  ctx.services.setup = setupService as unknown as SetupService;
  f.pages = new PagesServiceImpl(ctx);
  ctx.services.pages = f.pages;
  return f;
}

/** Set a task's state (as the tasks module would) and let the pages service follow it. */
export function update(f: Fixture, id: Id, fields: Partial<Task>): Task {
  const task = { ...f.tasks.get(id), ...fields, updatedAt: fields.updatedAt ?? new Date().toISOString() };
  f.tasks.add(task);
  f.pages.onTaskUpdated(task);
  return task;
}
