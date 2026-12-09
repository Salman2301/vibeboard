// MCP surface of pages for agents: the project's boards (explore and work pages), the scope of the
// calling task's work page, and the base page's frontier ("Not explored yet"). Agent-facing names say
// "board" (8.16).
import type { McpCallCtx, McpRegistry, McpToolResult } from "../core/context.ts";
import type { FrontierInput, FrontierItem, FrontierState, Page, Project, Task } from "../shared/types.ts";
import { parsePageRef } from "./ref.ts";
import type { PagesServiceImpl } from "./service.ts";

const FRONTIER_STATES: readonly FrontierState[] = ["open", "queued", "captured", "dismissed"];

function ok(summary: string, data: Record<string, unknown>): McpToolResult {
  return { content: [{ type: "text", text: `${summary}\n\n${JSON.stringify(data, null, 2)}` }], structuredContent: data };
}

function guarded(handler: (args: Record<string, unknown>, mc: McpCallCtx) => Promise<McpToolResult> | McpToolResult) {
  return async (args: Record<string, unknown>, mc: McpCallCtx): Promise<McpToolResult> => {
    try {
      return await handler(args ?? {}, mc);
    } catch (error) {
      return { isError: true, content: [{ type: "text", text: error instanceof Error ? error.message : String(error) }] };
    }
  };
}

const str = (v: unknown): string | undefined => (typeof v === "string" && v.trim() ? v.trim() : undefined);

const strList = (v: unknown, name: string): string[] | undefined => {
  if (v === undefined || v === null) return undefined;
  if (!Array.isArray(v) || v.some((x) => typeof x !== "string")) throw new Error(`${name} must be a list of ids`);
  return v as string[];
};

function pageView(page: Page, origin: string, project: Project) {
  return {
    id: page.id,
    kind: page.kind,
    slug: page.slug,
    title: page.title,
    base: page.base || undefined,
    branch: page.branch,
    production: page.production || undefined,
    status: page.status,
    issue: page.issue ? { number: page.issue.number, title: page.issue.title, state: page.issue.state, url: page.issue.url } : undefined,
    pr: page.pr ? { number: page.pr.number, state: page.pr.state, url: page.pr.url } : undefined,
    tasks: page.taskIds.length ? page.taskIds : undefined,
    scope: page.kind === "work" ? { screens: page.scope.screens, flows: page.scope.flows, reason: page.scope.reason, by: page.scope.by } : undefined,
    budget: page.kind === "explore" ? page.budget : undefined,
    stats: page.stats,
    link: `${origin}/p/${project.slug}/${page.base ? "board" : `${page.kind}/${page.slug}`}`,
  };
}

function itemView(i: FrontierItem) {
  return { id: i.id, app: i.app, role: i.role, route: i.route, title: i.title, reason: i.reason ?? undefined, priority: i.priority, source: i.source, state: i.state, screen: i.screenId ?? undefined, task: i.taskId ?? undefined };
}

const PROJECT = { type: "string", description: "Project slug or id. Default: the project of the current directory." };
const PAGE = { type: "string", description: "Page id, or <kind>:<slug> (explore:main, work:pr-2035). Default: the base explore page." };
const FRONTIER_ITEM = {
  type: "object",
  properties: {
    route: { type: "string", description: "The path, e.g. /settings/billing (ids become :id)." },
    app: { type: "string", description: "App id (board section); default the screen's app, or the only app." },
    role: { type: "string", description: 'Sign-in role id; "public" when signed out (default).' },
    title: { type: "string" },
    reason: { type: "string", description: "Why it is worth capturing, or why you did not." },
    priority: { type: "number", description: "0..100, higher first (default 50)." },
    screen: { type: "string", description: "The screen id it would be captured as, when you know it." },
    fromScreen: { type: "string", description: "The screen it was found on." },
  },
  required: ["route"],
};

export function registerPagesMcp(mcp: McpRegistry, pages: PagesServiceImpl): void {
  const origin = pages.ctx.origin;

  /** The calling task's work page: the page it was launched for, else the one it is attached to. */
  const workPageOf = (task: Task): Page => {
    const page = pages.forTask(task.id);
    if (!page) throw new Error(`Task #${task.number} has no work page: set_board_scope is for tasks working on an issue, a PR or a comment.`);
    return page;
  };

  /** The page a frontier tool works on: `page`, else the calling explore task's page, else the base page. */
  const frontierPage = (project: Project, args: Record<string, unknown>, task: Task | null): Page => {
    const ref = str(args.page);
    if (ref) return pages.get(project.id, parsePageRef(ref));
    if (task?.kind === "explore" && task.pageId && task.projectId === project.id) return pages.get(project.id, task.pageId);
    return pages.basePage(project.id);
  };
  mcp.tool({
    name: "list_boards",
    title: "List boards",
    description:
      "The project's boards: explore pages (one per environment branch; the base page is the main checkout's board) and work pages (one per issue, PR or task, showing only the screens in its scope), with status, scope and counts.",
    inputSchema: { type: "object", properties: { project: PROJECT, archived: { type: "boolean", description: "Include archived pages." } } },
    annotations: { readOnlyHint: true, idempotentHint: true },
    handler: guarded((args, mc) => {
      const project = mc.project(args.project);
      const list = pages.list(project.id, undefined, { archived: args.archived === true }).map((p) => pageView(p, origin, project));
      return ok(`${list.length} board(s) in ${project.name}.`, { boards: list });
    }),
  });

  mcp.tool({
    name: "set_board_scope",
    title: "Set your board's scope",
    description:
      "Set the screens and flows your task's work page shows (the page of the issue, PR or comment you work on): set replaces the lists you give, add and remove change them. Say why in reason. Use the screen and flow ids of board_overview.",
    inputSchema: {
      type: "object",
      properties: {
        screens: { type: "array", items: { type: "string" }, description: "Screen ids." },
        flows: { type: "array", items: { type: "string" }, description: "Flow ids (their lanes: every screen they take)." },
        reason: { type: "string", description: "One line: why these screens." },
        mode: { type: "string", enum: ["set", "add", "remove"], default: "set" },
        task_id: { type: "string", description: "Task id; defaults to the task whose worktree you are in." },
      },
      required: ["reason"],
    },
    annotations: { destructiveHint: false, idempotentHint: true },
    handler: guarded((args, mc) => {
      const task = mc.task(args.task_id);
      if (!task) throw new Error("No task: call this from a task's worktree, or pass task_id.");
      const page = workPageOf(task);
      const mode = str(args.mode) ?? "set";
      const updated = pages.setScope(
        page.projectId,
        page.id,
        { screens: strList(args.screens, "screens"), flows: strList(args.flows, "flows"), reason: str(args.reason) ?? null, mode: mode as "set" | "add" | "remove" },
        "agent",
      );
      const project = pages.ctx.services.projects.get(page.projectId);
      return ok(`${updated.title} now shows ${updated.stats.screens} screen(s).`, { board: pageView(updated, origin, project) });
    }),
  });

  mcp.tool({
    name: "report_frontier",
    title: "Report the frontier",
    description:
      "Report pages and routes you found but did not capture (over budget, or not worth it yet) so the owner can Continue exploring later. Items are deduplicated by app, role and route; routes that sign out or delete are skipped. The page is your explore task's page, else the base page.",
    inputSchema: { type: "object", properties: { items: { type: "array", items: FRONTIER_ITEM }, page: PAGE, project: PROJECT }, required: ["items"] },
    annotations: { destructiveHint: false, idempotentHint: true },
    handler: guarded((args, mc) => {
      const project = mc.project(args.project);
      const task = mc.task();
      if (!Array.isArray(args.items)) throw new Error("items must be a list of {route, app?, role?, title?, reason?, priority?, screen?}");
      const page = frontierPage(project, args, task);
      const items = pages.reportFrontier(project.id, page.id, args.items as FrontierInput[], "agent", task?.projectId === project.id ? task.id : null);
      const skipped = args.items.length - items.length;
      return ok(`${items.length} frontier item(s) on ${page.title}${skipped ? ` (${skipped} skipped: they sign out, delete or change state)` : ""}.`, { page: page.slug, items: items.map(itemView) });
    }),
  });

  mcp.tool({
    name: "list_frontier",
    title: "List the frontier",
    description: "What the explore page knows of but has not captured yet (open, queued for an explore task, dismissed, or captured since), highest priority first.",
    inputSchema: {
      type: "object",
      properties: { page: PAGE, project: PROJECT, state: { type: "array", items: { type: "string", enum: FRONTIER_STATES }, description: "Default: open and queued." } },
    },
    annotations: { readOnlyHint: true, idempotentHint: true },
    handler: guarded((args, mc) => {
      const project = mc.project(args.project);
      const page = frontierPage(project, args, mc.task());
      const wanted = strList(args.state, "state");
      const bad = wanted?.find((s) => !(FRONTIER_STATES as readonly string[]).includes(s));
      if (bad) throw new Error(`Unknown state "${bad}" (${FRONTIER_STATES.join(", ")})`);
      const items = pages.frontier(project.id, page.id, { state: (wanted as FrontierState[] | undefined) ?? ["open", "queued"] });
      return ok(`${items.length} frontier item(s) on ${page.title}.`, { page: page.slug, items: items.map(itemView) });
    }),
  });
}
