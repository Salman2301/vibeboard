// MCP tools and the comment resource. Agents only ever see approved text unless they
// explicitly ask for pending or rejected comments (owner tooling).
import { HttpError } from "../core/context.ts";
import type { McpCallCtx, McpRegistry, McpToolResult } from "../core/context.ts";
import type { Approval, Comment, ElementTarget, Id } from "../shared/types.ts";
import type { Mention } from "./mentions.ts";
import { OWNER, type CommentsServiceImpl } from "./service.ts";
import type { ScreenIndex } from "./store.ts";
import { ANNOTATION_KINDS, APPROVALS } from "./validate.ts";

export const COMMENT_RESOURCE = "vibeboard://p/{project}/comments/{id}";

export function commentUri(project: string, commentId: Id): string {
  return `vibeboard://p/${project}/comments/${commentId}`;
}

const round = (n: number): number => Math.round(n * 10) / 10;

interface ViewContext {
  screens: ScreenIndex;
  mentions(text: string): Mention[];
  /** A pin's device by name; null for notes and apps with one device. */
  device(comment: Comment): string | null;
}

function viewContext(service: CommentsServiceImpl, projectId: Id): ViewContext {
  const screens = service.screens(projectId);
  return { screens, mentions: (text) => service.mentions(projectId, text, screens), device: (comment) => service.deviceName(projectId, comment, screens) };
}

function mentionView(mention: Mention, screens: ScreenIndex) {
  if (mention.kind === "task") return { task: mention.number, text: mention.raw };
  return { screen: mention.screenId, title: screens.resolve(mention.screenId)?.title ?? mention.screenId, ...(mention.device ? { device: mention.device } : {}), version: mention.version, text: mention.raw };
}

/** The element a pin is on, as an agent reads it: what it is, how to select it, which code renders it. */
function targetView(target: ElementTarget) {
  const label = target.name ?? target.text;
  return {
    what: `${target.role ?? target.tag}${label ? ` "${label}"` : ""}`,
    selector: target.selector,
    components: target.component,
    source: target.source,
    styles: target.styles,
  };
}

/** A comment as an agent reads it: where it is in words, who said what, approved replies only. */
export function agentView(comment: Comment, view: ViewContext, opts: { includeUnapprovedReplies?: boolean } = {}) {
  const screen = comment.screenId ? view.screens.resolve(comment.screenId) : null;
  const replies = comment.replies.filter((r) => opts.includeUnapprovedReplies || r.approval === "approved");
  const device = view.device(comment);
  return {
    id: comment.id,
    number: comment.number,
    on: comment.screenId ? `${screen?.title ?? comment.screenId} (${comment.screenId})${device ? ` on ${device}` : ""}` : "board note",
    screen: comment.screenId,
    ...(device ? { device } : {}),
    shotId: comment.shotId,
    position: comment.screenId ? `${round(comment.x)}% across, ${round(comment.y)}% down the screenshot` : `board ${round(comment.x)},${round(comment.y)}`,
    element: comment.target ? targetView(comment.target) : null,
    // The React component the comment is about (picked from the element's chain): change it where it is written.
    component: comment.target?.about ? { name: comment.target.about.name, source: comment.target.about.source, chain: comment.target.about.chain, instances: comment.target.about.instanceCount, wholeComponent: comment.target.about.scope === "type" } : null,
    author: comment.author.name,
    authorKind: comment.author.kind,
    approval: comment.approval,
    status: comment.status,
    text: comment.text,
    mentions: view.mentions(comment.text).map((m) => mentionView(m, view.screens)),
    annotations: comment.annotations.map((a) => ({ kind: a.kind, color: a.color, points: a.points })),
    attachments: comment.attachments.map((a) => ({ id: a.id, name: a.name, mime: a.mime, width: a.width, height: a.height, url: a.url })),
    replies: replies.map((r) => ({
      id: r.id,
      author: r.author.name,
      authorKind: r.author.kind,
      text: r.text,
      at: r.createdAt,
      ...(r.approval === "approved" ? {} : { approval: r.approval }),
    })),
    taskIds: comment.taskIds,
    createdAt: comment.createdAt,
    updatedAt: comment.updatedAt,
    resolvedAt: comment.resolvedAt,
    resolvedBy: comment.resolvedBy?.name ?? null,
  };
}

function result(summary: string, structured: Record<string, unknown>): McpToolResult {
  return { content: [{ type: "text", text: `${summary}\n\n${JSON.stringify(structured, null, 2)}` }], structuredContent: structured };
}

function guarded(handler: (args: Record<string, unknown>, mc: McpCallCtx) => Promise<McpToolResult>) {
  return async (args: Record<string, unknown>, mc: McpCallCtx): Promise<McpToolResult> => {
    try {
      return await handler(args ?? {}, mc);
    } catch (error) {
      return { isError: true, content: [{ type: "text", text: error instanceof Error ? error.message : String(error) }] };
    }
  };
}

function stringArg(args: Record<string, unknown>, name: string, required: true): string;
function stringArg(args: Record<string, unknown>, name: string, required?: false): string | undefined;
function stringArg(args: Record<string, unknown>, name: string, required = false): string | undefined {
  const value = args[name];
  if (value === undefined || value === null || value === "") {
    if (required) throw new HttpError(400, `${name} is required`);
    return undefined;
  }
  if (typeof value !== "string") throw new HttpError(400, `${name} must be a string`);
  return value;
}

function enumArg<T extends string>(args: Record<string, unknown>, name: string, allowed: readonly T[], fallback: T): T {
  const value = args[name];
  if (value === undefined || value === null) return fallback;
  if (typeof value !== "string" || !(allowed as readonly string[]).includes(value)) throw new HttpError(400, `${name} must be one of ${allowed.join(", ")}`);
  return value as T;
}

function numberArg(args: Record<string, unknown>, name: string, fallback: number): number {
  const value = args[name];
  if (value === undefined || value === null) return fallback;
  if (typeof value !== "number" || !Number.isFinite(value)) throw new HttpError(400, `${name} must be a number`);
  return value;
}

/** A comment by id ("cmt_…") or by number ("#12" / 12, in the caller's project). */
function findComment(service: CommentsServiceImpl, args: Record<string, unknown>, mc: McpCallCtx): Comment {
  const ref = args.id;
  if (typeof ref === "number" || (typeof ref === "string" && /^#?\d+$/.test(ref.trim()))) {
    return service.byNumber(mc.project(args.project).id, Number(String(ref).trim().replace(/^#/, "")));
  }
  if (typeof ref !== "string" || !ref) throw new HttpError(400, "id is required (a comment id, or its number like #12)");
  const comment = service.get(ref);
  if (args.project !== undefined && args.project !== null && mc.project(args.project).id !== comment.projectId) {
    throw new HttpError(404, `Comment ${ref} is not in that project`);
  }
  return comment;
}

const projectProp = { type: "string", description: "Project id or slug. Default: the project of your working directory." };
const commentRefProp = { type: "string", description: 'The comment: its id ("cmt_…") or its number ("#12").' };
const commentOutput = { type: "object", properties: { comment: { type: "object" } }, required: ["comment"] };

export function registerCommentMcp(mcp: McpRegistry, service: CommentsServiceImpl): void {
  mcp.tool({
    name: "list_comments",
    title: "List comments",
    description:
      "Comments people left on the board: pins on a screenshot (x/y in percent of it) and notes on the board, with their replies. " +
      "By default only open, approved comments. Pending and rejected comments (guest text the owner has not approved) are only returned when you ask for that approval explicitly.",
    inputSchema: {
      type: "object",
      properties: {
        project: projectProp,
        status: { type: "string", enum: ["open", "resolved", "all"], default: "open" },
        approval: { type: "string", enum: [...APPROVALS, "all"], default: "approved" },
        screen: { type: "string", description: "Only comments pinned on this screen id." },
      },
      additionalProperties: false,
    },
    outputSchema: { type: "object", properties: { count: { type: "number" }, comments: { type: "array", items: { type: "object" } } }, required: ["count", "comments"] },
    annotations: { readOnlyHint: true, idempotentHint: true, openWorldHint: false },
    handler: guarded(async (args, mc) => {
      const project = mc.project(args.project);
      const status = enumArg(args, "status", ["open", "resolved", "all"] as const, "open");
      const approval = enumArg<Approval | "all">(args, "approval", [...APPROVALS, "all"], "approved");
      const comments = service
        .list(project.id, { status, approval, screenId: stringArg(args, "screen") })
        .sort((a, b) => b.updatedAt.localeCompare(a.updatedAt));
      const view = viewContext(service, project.id);
      const shaped = comments.map((c) => agentView(c, view, { includeUnapprovedReplies: approval !== "approved" }));
      return result(`${shaped.length} ${status === "all" ? "" : `${status} `}comment${shaped.length === 1 ? "" : "s"} in ${project.name}.`, { count: shaped.length, comments: shaped });
    }),
  });

  mcp.tool({
    name: "add_comment",
    title: "Add a comment",
    description:
      "Add a comment as yourself: a pin on a screen (x/y in percent of its current screenshot on `device`, default the centre of the app's first device's) or, without a screen, a note on the board (x/y in board px). " +
      "Optionally draw annotations on the screenshot: boxes and arrows (two [x, y] percent points) or pen paths. Mention screens as @screen-id or @screen-id v2, a screen on a device as @screen-id@mobile (v2), tasks as @task#3.",
    inputSchema: {
      type: "object",
      properties: {
        project: projectProp,
        text: { type: "string" },
        screen: { type: "string", description: "Screen id to pin on. Omit for a board note." },
        device: {
          type: "string",
          description: "Pin on the screen's shot on this device (desktop, tablet, mobile or a custom one), or on a role variant of it (\"desktop@member\": the screen as member; get_screen lists its variants). Default: the app's first device.",
        },
        x: { type: "number", description: "Pin: percent across the screenshot (0-100). Note: board px." },
        y: { type: "number", description: "Pin: percent down the screenshot (0-100). Note: board px." },
        annotations: {
          type: "array",
          items: {
            type: "object",
            properties: {
              kind: { type: "string", enum: [...ANNOTATION_KINDS] },
              points: { type: "array", items: { type: "array", items: { type: "number" }, minItems: 2, maxItems: 2 } },
              color: { type: "string", description: 'CSS hex colour, e.g. "#ff2d55".' },
            },
            required: ["kind", "points"],
          },
        },
      },
      required: ["text"],
      additionalProperties: false,
    },
    outputSchema: commentOutput,
    annotations: { readOnlyHint: false, destructiveHint: false, idempotentHint: false, openWorldHint: false },
    handler: guarded(async (args, mc) => {
      const project = mc.project(args.project);
      const screenId = stringArg(args, "screen") ?? null;
      const input = {
        screenId,
        x: numberArg(args, "x", screenId ? 50 : 200),
        y: numberArg(args, "y", screenId ? 50 : 60),
        text: stringArg(args, "text", true),
        annotations: args.annotations as Comment["annotations"] | undefined,
      };
      const device = screenId ? service.storedDevice(project.id, screenId, stringArg(args, "device")) : "";
      const comment = service.create(project.id, await service.withCurrentShot(project.id, input, device), mc.author);
      return result(`Added comment #${comment.number}.`, { comment: agentView(comment, viewContext(service, project.id)) });
    }),
  });

  mcp.tool({
    name: "get_comment",
    title: "Get a comment",
    description:
      "One comment by id (\"cmt_…\") or number (\"#12\"), for the full context of a request: what it says and where it is pinned (screen, element, position), " +
      "its approved replies, the tasks it was sent to, the screenshot with the pin and marks drawn on it, and the files attached to it.",
    inputSchema: { type: "object", properties: { project: projectProp, id: commentRefProp }, required: ["id"], additionalProperties: false },
    outputSchema: commentOutput,
    annotations: { readOnlyHint: true, idempotentHint: true, openWorldHint: false },
    handler: guarded(async (args, mc) => {
      const comment = findComment(service, args, mc);
      if (comment.approval !== "approved") throw new HttpError(403, `Comment #${comment.number} is waiting for the owner's approval`);
      const project = service.project(comment.projectId);
      const screenshot = await service.renderAnnotated(comment.id).catch(() => null);
      const files = comment.attachments.map((a) => ({ id: a.id, name: a.name, path: service.attachmentPath(comment.projectId, a.id) }));
      return result(`Comment #${comment.number}${screenshot ? `; screenshot with its pin: ${screenshot}` : ""}.`, {
        comment: agentView(comment, viewContext(service, comment.projectId)),
        uri: commentUri(project?.slug ?? comment.projectId, comment.id),
        screenshot,
        files,
      });
    }),
  });

  mcp.tool({
    name: "reply_to_comment",
    title: "Reply to a comment",
    description:
      "Reply on a comment's thread as yourself, e.g. \"Starting: …\" when you begin and \"Ending: …\" with what changed and how you checked it. " +
      "Mention screens as @screen-id or @screen-id v2 (on a device: @screen-id@mobile v2) so the board links them.",
    inputSchema: { type: "object", properties: { project: projectProp, id: commentRefProp, text: { type: "string" } }, required: ["id", "text"], additionalProperties: false },
    outputSchema: commentOutput,
    annotations: { readOnlyHint: false, destructiveHint: false, idempotentHint: false, openWorldHint: false },
    handler: guarded(async (args, mc) => {
      const comment = findComment(service, args, mc);
      service.reply(comment.id, stringArg(args, "text", true), mc.author);
      return result(`Replied on #${comment.number}.`, { comment: agentView(service.get(comment.id), viewContext(service, comment.projectId)) });
    }),
  });

  mcp.tool({
    name: "resolve_comment",
    title: "Resolve or reopen a comment",
    description:
      "Resolve (or reopen, resolved: false) a comment, optionally posting a closing note first. " +
      "Never resolve a comment on your own after doing the work: reply with what you did and let the person who asked resolve it. Only call this when the user explicitly asks you to.",
    inputSchema: {
      type: "object",
      properties: { project: projectProp, id: commentRefProp, resolved: { type: "boolean", default: true }, note: { type: "string" } },
      required: ["id"],
      additionalProperties: false,
    },
    outputSchema: commentOutput,
    annotations: { readOnlyHint: false, destructiveHint: false, idempotentHint: true, openWorldHint: false },
    handler: guarded(async (args, mc) => {
      const comment = findComment(service, args, mc);
      const resolved = args.resolved === undefined ? true : args.resolved;
      if (typeof resolved !== "boolean") throw new HttpError(400, "resolved must be true or false");
      const updated = service.resolve(comment.id, resolved, mc.author, stringArg(args, "note"));
      return result(`#${updated.number} is ${updated.status}.`, { comment: agentView(updated, viewContext(service, updated.projectId)) });
    }),
  });

  mcp.tool({
    name: "approve_comment",
    title: "Approve or reject guest text",
    description:
      "Owner action: approve, reject or set back to pending a guest's comment, or one guest reply on it (reply_id). Approved text can reach T3 agents. " +
      "Only call this when the user explicitly asks you to.",
    inputSchema: {
      type: "object",
      properties: {
        project: projectProp,
        id: commentRefProp,
        approval: { type: "string", enum: [...APPROVALS], default: "approved" },
        reply_id: { type: "string", description: "Approve this reply of the comment instead of the comment itself." },
      },
      required: ["id"],
      additionalProperties: false,
    },
    outputSchema: commentOutput,
    annotations: { readOnlyHint: false, destructiveHint: false, idempotentHint: true, openWorldHint: false },
    handler: guarded(async (args, mc) => {
      const comment = findComment(service, args, mc);
      const approval = enumArg(args, "approval", APPROVALS, "approved");
      const replyId = stringArg(args, "reply_id");
      const updated = replyId ? service.approveReply(comment.id, replyId, approval) : service.approveAs(comment.id, approval, OWNER);
      const what = replyId ? `Reply ${replyId} on #${updated.number}` : `#${updated.number}`;
      return result(`${what} is ${approval}.`, { comment: agentView(updated, viewContext(service, updated.projectId), { includeUnapprovedReplies: true }) });
    }),
  });

  mcp.resource({
    uri: COMMENT_RESOURCE,
    name: "comment",
    title: "Comment",
    description: "One comment with its approved replies, as JSON. {id} is the comment id or its number.",
    mimeType: "application/json",
    async list() {
      const items: { uri: string; name: string; mimeType: string; description?: string }[] = [];
      for (const projectId of service.projectIds()) {
        const project = service.project(projectId);
        if (!project) continue;
        for (const c of service.list(projectId, { status: "open", approval: "approved" })) {
          items.push({ uri: commentUri(project.slug, c.id), name: `${project.name} #${c.number}`, mimeType: "application/json", description: c.text.slice(0, 120) });
          if (items.length >= 200) return items;
        }
      }
      return items;
    },
    async read(uri, params) {
      const project = service.project(params.project ?? "");
      if (!project) throw new HttpError(404, `Unknown project ${params.project}`);
      const ref = params.id ?? "";
      const comment = /^#?\d+$/.test(ref) ? service.byNumber(project.id, Number(ref.replace(/^#/, ""))) : service.get(ref);
      if (comment.projectId !== project.id) throw new HttpError(404, "Unknown comment");
      if (comment.approval !== "approved") throw new HttpError(403, `Comment #${comment.number} is waiting for the owner's approval`);
      return [{ uri, mimeType: "application/json", text: JSON.stringify(agentView(comment, viewContext(service, project.id))) }];
    },
  });
}

/** Both spellings of a comment's resource uri (by project id and by slug), for update notifications. */
export function commentUris(service: CommentsServiceImpl, projectId: Id, commentId: Id): string[] {
  const project = service.project(projectId);
  const keys = new Set([projectId, project?.slug ?? projectId]);
  return [...keys].map((key) => commentUri(key, commentId));
}
