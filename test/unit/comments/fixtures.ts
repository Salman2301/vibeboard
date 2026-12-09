// Shared setup for the comments tests: a temp ctx with a project, screens and shots in
// the database, and small stubs for the board, tasks, notify and settings services.
import { mkdirSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { HttpError } from "../../../src/core/context.ts";
import type { BoardService, McpCallCtx, McpRegistry, McpResourceDef, McpToolDef, NotifyService, RequestCtx, Router, Handler, Access, SettingsService, TasksService } from "../../../src/core/context.ts";
import type { AppNotification, Author, Id, Project, Reply, Settings, Task, TaskState, Viewer } from "../../../src/shared/types.ts";
import { CommentsServiceImpl } from "../../../src/comments/service.ts";
import { createTestCtx, type TestCtx } from "../../helpers/ctx.ts";

const T0 = "2026-10-01T00:00:00.000Z";

export const OWNER_VIEWER: Viewer = { role: "owner", name: "Alex", guestId: null, projectIds: "all", canComment: true };
export const guestViewer = (guestId: string, name = guestId): Viewer => ({ role: "guest", name, guestId, projectIds: "all", canComment: true });
export const OWNER: Author = { kind: "owner", name: "Alex" };
export const AGENT: Author = { kind: "agent", name: "Claude", threadId: "thread-1" };
export const guest = (guestId: string, name = guestId): Author => ({ kind: "guest", name, guestId });

export function insertProject(ctx: TestCtx, id: string, slug = id): void {
  ctx.db.prepare("INSERT INTO projects (id, slug, name, root, color, created_at, updated_at) VALUES (?, ?, ?, ?, '#000', ?, ?)").run(id, slug, `Project ${id}`, `/tmp/${id}`, T0, T0);
}

export function insertScreen(ctx: TestCtx, projectId: string, id: string, opts: { aliases?: string[]; versions?: number; title?: string; removed?: boolean } = {}): void {
  ctx.db
    .prepare("INSERT INTO screens (project_id, id, title, app, aliases, flow_id, version_seq, first_seen_at, removed_at) VALUES (?, ?, ?, 'mobile', ?, 'flows/a.yaml', ?, ?, ?)")
    .run(projectId, id, opts.title ?? id, JSON.stringify(opts.aliases ?? []), opts.versions ?? 1, T0, opts.removed ? T0 : null);
}

export function insertShot(ctx: TestCtx, projectId: string, screenId: string, opts: { id: string; version?: number | null; state?: string; hash?: string; createdAt?: string }): void {
  ctx.db
    .prepare(
      `INSERT INTO shots (id, project_id, screen_id, app, version, run_id, image_hash, width, height, kind, state, checkout, tree, dirty, created_at, confirmed_at)
       VALUES (?, ?, ?, 'mobile', ?, 'run-1', ?, 100, 200, 'baseline', ?, '/tmp/x', 'tree', 0, ?, ?)`,
    )
    .run(opts.id, projectId, screenId, opts.version ?? null, opts.hash ?? `hash-${opts.id}`, opts.state ?? "current", opts.createdAt ?? T0, opts.createdAt ?? T0);
}

export function insertTask(ctx: TestCtx, projectId: string, id: string, number: number, commentIds: string[] = []): void {
  ctx.db
    .prepare(
      `INSERT INTO tasks (id, project_id, number, kind, title, mode, target_branch, state, launch_key, created_at, updated_at)
       VALUES (?, ?, ?, 'comment', 'task', 'worktree', 'main', 'working', ?, ?, ?)`,
    )
    .run(id, projectId, number, `key-${id}`, T0, T0);
  for (const commentId of commentIds) ctx.db.prepare("INSERT INTO task_comments (task_id, comment_id, added_at) VALUES (?, ?, ?)").run(id, commentId, T0);
}

export class StubTasks {
  live = new Map<Id, { id: Id; projectId: Id; state: TaskState }[]>();
  forwarded: { commentId: Id; reply: Reply }[] = [];
  sent: { commentId: Id; target: unknown; by: Author }[] = [];
  forwardDelays: number[] = [];
  failForward = false;

  setTask(commentId: Id, projectId: Id, state: TaskState): void {
    this.live.set(commentId, [{ id: `task-${commentId}`, projectId, state }]);
  }

  list(projectId: Id | null, filter: { commentId?: Id } = {}): Task[] {
    const tasks = filter.commentId ? (this.live.get(filter.commentId) ?? []) : [...this.live.values()].flat();
    return tasks.filter((t) => projectId === null || t.projectId === projectId) as unknown as Task[];
  }

  async forwardReply(commentId: Id, reply: Reply): Promise<void> {
    const delay = this.forwardDelays.shift() ?? 0;
    await new Promise((r) => setTimeout(r, delay));
    if (this.failForward) throw new Error("T3 is down");
    this.forwarded.push({ commentId, reply });
  }

  async sendComment(commentId: Id, target: unknown, by: Author): Promise<Task> {
    this.sent.push({ commentId, target, by });
    return {} as Task;
  }
}

export interface Fixture {
  ctx: TestCtx;
  service: CommentsServiceImpl;
  tasks: StubTasks;
  notifications: Omit<AppNotification, "id" | "createdAt" | "readAt">[];
  settings: { autoSendApproved: boolean };
  projectId: string;
  imagesDir: string;
  /** Board.screen() calls resolve after this many ms (to interleave async creates). */
  boardDelay: { ms: number };
  cleanup(): void;
}

export function setup(): Fixture {
  const tasks = new StubTasks();
  const notifications: Fixture["notifications"] = [];
  const settings = { autoSendApproved: false };
  const boardDelay = { ms: 0 };
  const ctx = createTestCtx();
  const imagesDir = join(ctx.home, "images");
  mkdirSync(imagesDir, { recursive: true });
  const board = {
    async screen(projectId: Id, screenId: string) {
      await new Promise((r) => setTimeout(r, boardDelay.ms));
      const row = ctx.db.prepare("SELECT id FROM screens WHERE project_id = ? AND id = ?").get(projectId, screenId) as { id: string } | undefined;
      if (!row) throw new HttpError(404, "Unknown screen");
      const shot = ctx.db.prepare("SELECT id FROM shots WHERE project_id = ? AND screen_id = ? AND state = 'current' ORDER BY created_at DESC LIMIT 1").get(projectId, screenId) as
        | { id: string }
        | undefined;
      return { id: row.id, current: shot ? { id: shot.id } : null };
    },
    shot(shotId: Id) {
      const row = ctx.db.prepare("SELECT id, image_hash FROM shots WHERE id = ?").get(shotId) as { id: string; image_hash: string } | undefined;
      if (!row) throw new HttpError(404, "Unknown shot");
      return { id: row.id, imageHash: row.image_hash };
    },
    imagePath(_projectId: Id, hash: string) {
      return join(imagesDir, `${hash}.png`);
    },
    mapPath(_projectId: Id, hash: string) {
      return join(ctx.home, "maps", `${hash}.json`);
    },
  };
  const notify = { notify: (n: Fixture["notifications"][number]) => (notifications.push(n), n as AppNotification) };
  const settingsService = { get: () => ({ share: { autoSendApproved: settings.autoSendApproved } }) as unknown as Settings };
  ctx.services.board = board as unknown as BoardService;
  ctx.services.tasks = tasks as unknown as TasksService;
  ctx.services.notify = notify as unknown as NotifyService;
  ctx.services.settings = settingsService as unknown as SettingsService;
  const service = new CommentsServiceImpl(ctx);
  ctx.services.comments = service;
  insertProject(ctx, "p1", "demo");
  insertScreen(ctx, "p1", "home", { title: "Home", versions: 2, aliases: ["start"] });
  insertScreen(ctx, "p1", "profile", { title: "Profile" });
  insertShot(ctx, "p1", "home", { id: "shot-home-1", version: 1, state: "superseded", createdAt: "2026-10-01T00:00:00.000Z" });
  insertShot(ctx, "p1", "home", { id: "shot-home-2", version: 2, state: "current", createdAt: "2026-10-02T00:00:00.000Z" });
  return { ctx, service, tasks, notifications, settings, projectId: "p1", imagesDir, boardDelay, cleanup: () => ctx.cleanup() };
}

export function writeShotImage(fixture: Fixture, hash: string, png: Buffer): void {
  writeFileSync(join(fixture.imagesDir, `${hash}.png`), png);
}

// ---------------------------------------------------------------- fake router and MCP registry

interface Route {
  method: string;
  path: string;
  handler: Handler;
  access: Access;
}

export class FakeRouter implements Router {
  routes: Route[] = [];
  #add(method: string, path: string, handler: Handler, opts?: { access?: Access }) {
    this.routes.push({ method, path, handler, access: opts?.access ?? "owner" });
  }
  get(path: string, handler: Handler, opts?: { access?: Access }) {
    this.#add("GET", path, handler, opts);
  }
  post(path: string, handler: Handler, opts?: { access?: Access }) {
    this.#add("POST", path, handler, opts);
  }
  put(path: string, handler: Handler, opts?: { access?: Access }) {
    this.#add("PUT", path, handler, opts);
  }
  patch(path: string, handler: Handler, opts?: { access?: Access }) {
    this.#add("PATCH", path, handler, opts);
  }
  delete(path: string, handler: Handler, opts?: { access?: Access }) {
    this.#add("DELETE", path, handler, opts);
  }
  route(method: string, path: string): Route {
    const route = this.routes.find((r) => r.method === method && r.path === path);
    if (!route) throw new Error(`no route ${method} ${path}`);
    return route;
  }
}

export function requestCtx(
  fixture: Fixture,
  opts: { viewer: Viewer; params?: Record<string, string>; query?: Record<string, string>; body?: unknown; raw?: Buffer; headers?: Record<string, string> },
): RequestCtx {
  const project = (): Project => {
    const row = fixture.ctx.db.prepare("SELECT * FROM projects WHERE id = ? OR slug = ?").get(opts.params?.project ?? "p1", opts.params?.project ?? "p1") as Record<string, string> | undefined;
    if (!row) throw new HttpError(404, "Unknown project");
    return { id: row.id, slug: row.slug, name: row.name, root: row.root } as unknown as Project;
  };
  return {
    req: { headers: opts.headers ?? {}, method: "GET" } as unknown as RequestCtx["req"],
    res: {} as RequestCtx["res"],
    url: new URL("http://127.0.0.1/"),
    params: { project: "p1", ...opts.params },
    query: new URLSearchParams(opts.query ?? {}),
    viewer: opts.viewer,
    body: async <T>() => opts.body as T,
    raw: async () => opts.raw ?? Buffer.alloc(0),
    project,
  };
}

export class FakeMcp implements McpRegistry {
  tools = new Map<string, McpToolDef>();
  resources: McpResourceDef[] = [];
  updated: string[] = [];
  tool(def: McpToolDef) {
    this.tools.set(def.name, def);
  }
  resource(def: McpResourceDef) {
    this.resources.push(def);
  }
  prompt() {}
  resourceUpdated(uri: string) {
    this.updated.push(uri);
  }
  listChanged() {}
}

export function mcpCall(fixture: Fixture, author: Author = AGENT): McpCallCtx {
  return {
    cwd: null,
    clientName: "test",
    project: (arg?: unknown) => {
      const key = typeof arg === "string" ? arg : fixture.projectId;
      const row = fixture.ctx.db.prepare("SELECT id, slug, name FROM projects WHERE id = ? OR slug = ?").get(key, key) as Record<string, string> | undefined;
      if (!row) throw new Error(`Unknown project ${key}`);
      return { id: row.id, slug: row.slug, name: row.name } as unknown as Project;
    },
    task: () => null,
    progress() {},
    log() {},
    signal: new AbortController().signal,
    author,
  };
}

export async function rejectsWith(promiseOrFn: Promise<unknown> | (() => unknown), status: number): Promise<HttpError> {
  try {
    await (typeof promiseOrFn === "function" ? promiseOrFn() : promiseOrFn);
  } catch (error) {
    if (!(error instanceof HttpError)) throw error;
    if (error.status !== status) throw new Error(`expected HTTP ${status}, got ${error.status}: ${error.message}`);
    return error;
  }
  throw new Error(`expected HTTP ${status}, but it succeeded`);
}
