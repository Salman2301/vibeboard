// Shared setup for the design module's tests: a temp ctx with one project, the real DesignStore, stubs for the
// projects, tasks and board services, a request context that captures what a handler writes, and frame builders.
import type { BoardService, McpCallCtx, ProjectsService, RequestCtx, TasksService } from "../../../src/core/context.ts";
import { DesignStore } from "../../../src/design/store.ts";
import type { DesignFrameInput } from "../../../src/shared/design.ts";
import type { LaunchArgs as CoreLaunchArgs } from "../../../src/core/context.ts";
import type { Author, DesignSystem, Project, Task, Viewer } from "../../../src/shared/types.ts";
import { createTestCtx, type TestCtx } from "../../helpers/ctx.ts";

export const OWNER_VIEWER: Viewer = { role: "owner", name: "Alex", guestId: null, projectIds: "all", canComment: true };
export const GUEST_VIEWER: Viewer = { role: "guest", name: "Gia", guestId: "g1", projectIds: ["p1"], canComment: false };
export const AGENT: Author = { kind: "agent", name: "Claude", threadId: "thread-1" };

export const PROJECT = { id: "p1", slug: "demo", name: "Demo", root: "/tmp/demo" } as unknown as Project;

export interface Launch {
  projectId: string;
  kind: string;
  args: CoreLaunchArgs;
  by: Author;
}

export interface Fixture {
  ctx: TestCtx;
  store: DesignStore;
  launches: Launch[];
  /** Fresh store on the same home: proves what is on disk. */
  reload(): DesignStore;
  cleanup(): void;
}

export function setup(opts: { designSystem?: DesignSystem } = {}): Fixture {
  const ctx = createTestCtx();
  const launches: Launch[] = [];
  let n = 0;
  ctx.services.projects = {
    get(idOrSlug: string) {
      if (idOrSlug !== "p1" && idOrSlug !== "demo") throw new Error(`Unknown project ${idOrSlug}`);
      return PROJECT;
    },
    list: () => [PROJECT],
  } as unknown as ProjectsService;
  ctx.services.tasks = {
    async launch(projectId: string, kind: string, args: CoreLaunchArgs, by: Author) {
      launches.push({ projectId, kind, args, by });
      n += 1;
      return { id: `task-${n}`, number: n, kind, title: `${kind} ${n}`, state: "working", projectId } as unknown as Task;
    },
    get(id: string) {
      if (!id.startsWith("task-")) throw new Error("Unknown task");
      return { id, projectId: "p1" } as unknown as Task;
    },
  } as unknown as TasksService;
  ctx.services.board = { designSystem: opts.designSystem ? async () => opts.designSystem : undefined } as unknown as BoardService;
  const store = new DesignStore(ctx);
  ctx.services.design = store;
  return { ctx, store, launches, reload: () => new DesignStore(ctx), cleanup: () => ctx.cleanup() };
}

/** A frame input with a simple root and `children` boxes. */
export function frameInput(name: string, extra: Partial<DesignFrameInput> = {}): Record<string, unknown> {
  return {
    name,
    platform: "ios",
    device: "iphone-16-pro",
    x: 0,
    y: 0,
    root: { type: "box", tag: "div", name: "Frame", style: { backgroundColor: "#fff" }, children: [{ id: "n_title000001", type: "text", tag: "h1", name: "Title", style: { fontSize: "24px" }, text: name }] },
    ...extra,
  };
}

export interface Captured {
  status: number;
  headers: Record<string, unknown>;
  body: string;
}

export function requestCtx(opts: { viewer?: Viewer; params?: Record<string, string>; query?: Record<string, string>; body?: unknown; raw?: Buffer; headers?: Record<string, string> } = {}): { rc: RequestCtx; out: Captured } {
  const out: Captured = { status: 0, headers: {}, body: "" };
  const res = {
    writeHead(status: number, headers: Record<string, unknown>) {
      out.status = status;
      out.headers = headers;
      return res;
    },
    end(chunk?: string | Buffer) {
      if (chunk !== undefined) out.body += typeof chunk === "string" ? chunk : chunk.toString("latin1");
    },
  };
  const rc: RequestCtx = {
    req: { headers: opts.headers ?? {}, method: "GET" } as unknown as RequestCtx["req"],
    res: res as unknown as RequestCtx["res"],
    url: new URL("http://127.0.0.1/"),
    params: { project: "demo", ...opts.params },
    query: new URLSearchParams(opts.query ?? {}),
    viewer: opts.viewer ?? OWNER_VIEWER,
    body: async <T>() => opts.body as T,
    raw: async () => opts.raw ?? Buffer.alloc(0),
    project: () => PROJECT,
  };
  return { rc, out };
}

export function mcpCall(author: Author = AGENT, task: Task | null = null): McpCallCtx {
  return {
    cwd: null,
    clientName: "test",
    project: () => PROJECT,
    task: (arg?: unknown) => (typeof arg === "string" ? ({ id: arg, projectId: "p1" } as unknown as Task) : task),
    progress() {},
    log() {},
    signal: new AbortController().signal,
    author,
  };
}

