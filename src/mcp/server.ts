// The vibeboard MCP server: JSON-RPC 2.0 over Streamable HTTP at /mcp (POST requests, GET for
// server notifications, DELETE to end a session), the registry every module fills with
// tools, resources and prompts, and the per-call context tools receive (project, task,
// author, progress, logging, cancellation).
import { randomUUID } from "node:crypto";
import type { IncomingMessage, ServerResponse } from "node:http";
import { HttpError } from "../core/context.ts";
import type { Ctx, McpCallCtx, McpContent, McpPromptDef, McpRegistry, McpResourceDef, McpToolDef, McpToolResult } from "../core/context.ts";
import type { Author, Project, Task, VibeBoardEvent, Viewer } from "../shared/types.ts";
import { VERSION } from "../cli/paths.ts";
import {
  CWD_HEADER,
  ErrorCode,
  RpcError,
  SUPPORTED_PROTOCOL_VERSIONS,
  compileUriTemplate,
  hasStructuredOutput,
  idKey,
  isJsonRpcMessage,
  isLogLevel,
  isNotification,
  isRequest,
  isUriTemplate,
  levelAllows,
  negotiateProtocolVersion,
  notification,
  paginate,
  rpcError,
  rpcResult,
  sseEvent,
  validateArgs,
} from "./protocol.ts";
import type { JsonRpcId, JsonRpcMessage, LogLevel, UriTemplate } from "./protocol.ts";

const SESSION_HEADER = "mcp-session-id";
const VERSION_HEADER = "mcp-protocol-version";

export const NOT_A_PROJECT = "This directory is not a vibeboard project: run `vibeboard init` here, or pass project";

const MAX_BODY_BYTES = 50 * 1024 * 1024;
const HEARTBEAT_MS = 25_000;
const SSE_AFTER_MS = 15_000;
const SESSION_IDLE_MS = 24 * 60 * 60_000;
/** Server notifications kept for a session until it opens its GET stream. */
const QUEUE_CAP = 50;
const TOOL_NAME = /^[a-zA-Z0-9_-]{1,64}$/;

const INSTRUCTIONS =
  "vibeboard is a board of every screen of the app, captured by its e2e flows (Maestro, Playwright) and tied to git; " +
  "comments pinned on screenshots become T3 tasks. Check UI changes only with the `capture` tool (it runs the flows " +
  "from your checkout and returns the screenshots): never take screenshots by hand or drive simulators yourself. " +
  "Read the board with board_overview and get_screen, read a comment in full (thread, pinned element, annotated screenshot) with get_comment and its id, answer it with reply_to_comment, and label a try with submit_iteration. " +
  "Each project has a memory of what was learned on it (project_memory); save what the next task should know with remember.";

export interface McpServerOptions {
  /** Items per tools/list, resources/list and prompts/list page. */
  pageSize?: number;
}

export interface McpServer {
  registry: McpRegistry;
  handle(req: IncomingMessage, res: ServerResponse, viewer: Viewer): Promise<void>;
  /** Ends every session and stops timers (daemon shutdown). */
  close(): void;
}

interface Session {
  id: string;
  protocolVersion: string;
  clientName: string | null;
  initialized: boolean;
  logLevel: LogLevel;
  cwd: string | null;
  /** Canonical uri -> the uri as the client subscribed to it. */
  subscriptions: Map<string, string>;
  streams: ServerResponse[];
  queue: JsonRpcMessage[];
  inFlight: Map<string, AbortController>;
  lastSeen: number;
  /** Its last tools/list was filtered for a directory vibeboard does not manage. */
  listedUnmanaged: boolean;
}

/** Where a request's own notifications (progress, log messages) go. */
interface Channel {
  notify(message: JsonRpcMessage): void;
}

interface Call {
  session: Session;
  id: JsonRpcId;
  params: Record<string, unknown>;
  channel: Channel;
  signal: AbortSignal;
  cwd: string | null;
}

interface ResourceEntry {
  def: McpResourceDef;
  template: UriTemplate | null;
}

const isObject = (value: unknown): value is Record<string, unknown> => !!value && typeof value === "object" && !Array.isArray(value);
const errorMessage = (err: unknown): string => (err instanceof Error ? err.message : String(err));

function safe<T>(fn: () => T): T | null {
  try {
    return fn() ?? null;
  } catch {
    return null;
  }
}

export function createMcpServer(ctx: Ctx, options: McpServerOptions = {}): McpServer {
  const pageSize = options.pageSize ?? 100;
  const tools = new Map<string, McpToolDef>();
  const resources = new Map<string, ResourceEntry>();
  const prompts = new Map<string, McpPromptDef>();
  const sessions = new Map<string, Session>();
  const pendingListChanged = new Set<"tools" | "resources" | "prompts">();
  const pendingUpdates = new Map<Session, Set<string>>();
  let listChangedTimer: NodeJS.Timeout | null = null;
  let updatesTimer: NodeJS.Timeout | null = null;

  // ---------------------------------------------------------------- delivery

  function write(res: ServerResponse, text: string): void {
    if (!res.writableEnded && !res.destroyed) res.write(text);
  }

  function sendJson(res: ServerResponse, status: number, body: unknown, session?: Session): void {
    if (res.headersSent) return void res.end();
    res.writeHead(status, { "content-type": "application/json", ...(session ? { [SESSION_HEADER]: session.id } : {}) });
    res.end(JSON.stringify(body));
  }

  function startSse(res: ServerResponse, session: Session): NodeJS.Timeout {
    res.writeHead(200, {
      "content-type": "text/event-stream",
      "cache-control": "no-cache, no-transform",
      connection: "keep-alive",
      "x-accel-buffering": "no",
      [SESSION_HEADER]: session.id,
    });
    res.flushHeaders();
    const heartbeat = setInterval(() => write(res, ": keep-alive\n\n"), HEARTBEAT_MS);
    heartbeat.unref();
    return heartbeat;
  }

  /** A server notification not tied to a request: the session's newest GET stream, else queued. */
  function deliver(session: Session, message: JsonRpcMessage): void {
    const live = session.streams.filter((s) => !s.writableEnded && !s.destroyed);
    const stream = live[live.length - 1];
    if (stream) return write(stream, sseEvent(message));
    session.queue.push(message);
    if (session.queue.length > QUEUE_CAP) session.queue.shift();
  }

  const streamChannel = (session: Session): Channel => ({ notify: (message) => deliver(session, message) });

  function scheduleListChanged(kind: "tools" | "resources" | "prompts"): void {
    if (!sessions.size) return;
    pendingListChanged.add(kind);
    listChangedTimer ??= setTimeout(() => {
      listChangedTimer = null;
      for (const k of pendingListChanged) for (const s of sessions.values()) if (s.initialized) deliver(s, notification(`notifications/${k}/list_changed`));
      pendingListChanged.clear();
    }, 20);
  }

  // ---------------------------------------------------------------- resource subscriptions

  /** vibeboard://p/<slug>/… and vibeboard://p/<id>/… name the same resource. */
  function canonicalUri(uri: string): string {
    const m = /^vibeboard:\/\/p\/([^/]+)(.*)$/.exec(uri);
    if (!m) return uri;
    const project = safe(() => ctx.services.projects.get(decodeURIComponent(m[1])));
    return project ? `vibeboard://p/${project.id}${m[2]}` : uri;
  }

  function resourceUpdated(uri: string): void {
    const subscribed = [...sessions.values()].filter((s) => s.subscriptions.size);
    if (!subscribed.length) return;
    const canonical = canonicalUri(uri);
    for (const session of subscribed) {
      const original = session.subscriptions.get(canonical);
      if (!original) continue;
      let set = pendingUpdates.get(session);
      if (!set) pendingUpdates.set(session, (set = new Set()));
      set.add(original);
    }
    // Coalesce bursts (a module and the bus bridge may both report one change).
    updatesTimer ??= setTimeout(() => {
      updatesTimer = null;
      for (const [session, uris] of pendingUpdates) for (const u of uris) deliver(session, notification("notifications/resources/updated", { uri: u }));
      pendingUpdates.clear();
    }, 20);
  }

  function urisForEvent(event: VibeBoardEvent): string[] {
    switch (event.type) {
      case "projects.changed":
        return ["vibeboard://projects"];
      case "board.changed":
      case "git.changed":
        return [`vibeboard://p/${event.projectId}/board`];
      case "comment.updated":
        return [`vibeboard://p/${event.projectId}/comments/${event.comment.id}`, `vibeboard://p/${event.projectId}/board`];
      case "comment.removed":
        return [`vibeboard://p/${event.projectId}/comments/${event.commentId}`, `vibeboard://p/${event.projectId}/board`];
      case "task.updated":
        return [`vibeboard://p/${event.projectId}/tasks/${event.task.id}`];
      case "task.removed":
      case "task.message":
        return [`vibeboard://p/${event.projectId}/tasks/${event.taskId}`];
      case "run.updated":
        return [`vibeboard://runs/${event.run.id}/log`];
      case "tables.updated":
        return ["vibeboard://tables"];
      default:
        return [];
    }
  }

  const unsubscribeBus = ctx.bus.subscribe((event) => {
    for (const uri of urisForEvent(event)) resourceUpdated(uri);
    // A directory may have just become a project: re-list tools for sessions that saw the short list.
    if (event.type === "projects.changed")
      for (const s of sessions.values()) if (s.listedUnmanaged) deliver(s, notification("notifications/tools/list_changed"));
  });

  // ---------------------------------------------------------------- registry

  const registry: McpRegistry = {
    tool(def) {
      if (!TOOL_NAME.test(def.name)) ctx.log.warn(`mcp: tool name "${def.name}" is not [a-zA-Z0-9_-]{1,64}; some clients will reject it`);
      if (tools.has(def.name)) ctx.log.warn(`mcp: tool "${def.name}" registered twice; the last one wins`);
      tools.set(def.name, def);
      scheduleListChanged("tools");
    },
    resource(def) {
      resources.set(def.uri, { def, template: isUriTemplate(def.uri) ? compileUriTemplate(def.uri) : null });
      scheduleListChanged("resources");
    },
    prompt(def) {
      prompts.set(def.name, def);
      scheduleListChanged("prompts");
    },
    resourceUpdated,
    listChanged(kind) {
      for (const s of sessions.values()) if (s.initialized) deliver(s, notification(`notifications/${kind}/list_changed`));
    },
  };

  // ---------------------------------------------------------------- project / task context

  function projectForCwd(cwd: string | null): Project | null {
    return cwd ? safe(() => ctx.services.projects.byPath(cwd)) : null;
  }

  function taskForCwd(cwd: string | null): Task | null {
    return cwd ? safe(() => ctx.services.tasks.byCheckout(cwd)) : null;
  }

  /** Known cwd that is neither a project nor a task worktree. */
  function isUnmanaged(cwd: string | null): boolean {
    if (!cwd || !ctx.services.projects) return false;
    return !projectForCwd(cwd) && !taskForCwd(cwd);
  }

  function instructionsFor(cwd: string | null): string {
    const task = taskForCwd(cwd);
    if (task) return `${INSTRUCTIONS}\n\nThis checkout is the worktree of vibeboard task #${task.number} (task_id ${task.id}): ${task.title}. Tools default to its project and task.`;
    const project = projectForCwd(cwd);
    if (project) return `${INSTRUCTIONS}\n\nThis directory is the vibeboard project "${project.name}" (${project.slug}); tools default to it.`;
    if (cwd)
      return `${INSTRUCTIONS}\n\nThis directory is not a vibeboard project: run \`vibeboard init\` here to add it, or pass \`project\` to tools (list_projects shows them). Only the tools that need no project are listed here.`;
    return `${INSTRUCTIONS}\n\nPass \`project\` (id or slug) to project tools; list_projects shows them.`;
  }

  function modelLabel(task: Task): string | null {
    if (task.thread?.modelLabel) return task.thread.modelLabel;
    const thread = task.threadId ? safe(() => ctx.services.t3.thread(task.threadId as string)) : null;
    if (thread?.modelLabel) return thread.modelLabel;
    return task.model ? safe(() => ctx.services.t3.modelLabel(task.model)) : null;
  }

  function authorFor(task: Task | null): Author {
    if (!task) return { kind: "agent", name: "MCP" };
    const author: Author = { kind: "agent", name: modelLabel(task) ?? "Agent" };
    if (task.threadId) author.threadId = task.threadId;
    return author;
  }

  function callContext(call: Call, args: Record<string, unknown>): McpCallCtx {
    const cwd = call.cwd ?? (typeof args.cwd === "string" && args.cwd ? args.cwd : null);
    const meta = isObject(call.params._meta) ? call.params._meta : {};
    const progressToken = typeof meta.progressToken === "string" || typeof meta.progressToken === "number" ? meta.progressToken : undefined;
    let lastProgress = -Infinity;
    let cwdTask: Task | null | undefined;
    let author: Author | undefined;
    const ownTask = () => (cwdTask === undefined ? (cwdTask = taskForCwd(cwd)) : cwdTask);

    const mc: McpCallCtx = {
      cwd,
      clientName: call.session.clientName,
      project(arg) {
        const ref = arg ?? args.project;
        if (typeof ref === "string" && ref.trim()) return ctx.services.projects.get(ref.trim());
        if (ref !== undefined && ref !== null && ref !== "") throw new Error("project must be a project id or slug");
        const fromCwd = projectForCwd(cwd);
        if (fromCwd) return fromCwd;
        const task = ownTask() ?? (typeof args.task_id === "string" ? ctx.services.tasks.get(args.task_id) : null);
        if (task) return ctx.services.projects.get(task.projectId);
        throw new Error(NOT_A_PROJECT);
      },
      task(arg) {
        const ref = arg ?? args.task_id ?? args.taskId ?? args.task;
        if (typeof ref === "number" || (typeof ref === "string" && /^#?\d+$/.test(ref.trim()))) {
          const number = Number(String(ref).replace("#", ""));
          const project = mc.project();
          const task = ctx.services.tasks.list(project.id).find((t) => t.number === number);
          if (!task) throw new Error(`No task #${number} in ${project.slug}`);
          return task;
        }
        if (typeof ref === "string" && ref.trim()) return ctx.services.tasks.get(ref.trim());
        return ownTask();
      },
      progress(progress, total, message) {
        if (progressToken === undefined || call.signal.aborted) return;
        // Progress must increase with every notification, even when a caller repeats a value.
        const value = progress > lastProgress ? progress : Math.round((lastProgress + 0.001) * 1000) / 1000;
        lastProgress = value;
        const params: Record<string, unknown> = { progressToken, progress: value };
        if (total !== undefined) params.total = total;
        if (message) params.message = message;
        call.channel.notify(notification("notifications/progress", params));
      },
      log(level, message) {
        if (call.signal.aborted || !levelAllows(call.session.logLevel, level)) return;
        call.channel.notify(notification("notifications/message", { level, logger: "vibeboard", data: message }));
      },
      signal: call.signal,
      get author() {
        return (author ??= authorFor(ownTask()));
      },
    };
    return mc;
  }

  // ---------------------------------------------------------------- shaping for older protocol versions

  function downgradeContent(content: McpContent): McpContent {
    if (content.type !== "resource_link") return content;
    return { type: "text", text: `${content.name}: ${content.uri}` };
  }

  function describeTool(def: McpToolDef, version: string): Record<string, unknown> {
    const out: Record<string, unknown> = { name: def.name, description: def.description, inputSchema: def.inputSchema };
    if (def.annotations) out.annotations = def.annotations;
    if (hasStructuredOutput(version)) {
      if (def.title) out.title = def.title;
      if (def.outputSchema) out.outputSchema = def.outputSchema;
    }
    return out;
  }

  function firstJsonObject(content: McpContent[]): Record<string, unknown> | undefined {
    const text = content.find((c) => c.type === "text");
    if (!text || text.type !== "text") return undefined;
    const parsed = safe(() => JSON.parse(text.text) as unknown);
    return isObject(parsed) ? parsed : undefined;
  }

  function shapeToolResult(def: McpToolDef, result: McpToolResult, version: string): McpToolResult {
    if (!result || !Array.isArray(result.content)) return toolError(`Tool ${def.name} returned an invalid result`);
    const out: McpToolResult = { content: result.content };
    if (result.isError) out.isError = true;
    let structured = result.structuredContent;
    if (def.outputSchema && !result.isError && !structured) structured = firstJsonObject(result.content);
    if (structured && !out.content.length) out.content = [{ type: "text", text: JSON.stringify(structured, null, 2) }];
    if (hasStructuredOutput(version)) {
      if (structured) out.structuredContent = structured;
    } else {
      out.content = out.content.map(downgradeContent);
    }
    return out;
  }

  const toolError = (text: string): McpToolResult => ({ content: [{ type: "text", text }], isError: true });

  // ---------------------------------------------------------------- resources

  function findResource(uri: string): { entry: ResourceEntry; params: Record<string, string> } | null {
    const fixed = resources.get(uri);
    if (fixed && !fixed.template) return { entry: fixed, params: {} };
    const templates = [...resources.values()].filter((e) => e.template).sort((a, b) => b.template!.specificity - a.template!.specificity);
    for (const entry of templates) {
      const params = entry.template!.match(uri);
      if (params) return { entry, params };
    }
    return null;
  }

  function describeResource(def: { uri: string; name: string; title?: string; description?: string; mimeType: string }, version: string) {
    const out: Record<string, unknown> = { uri: def.uri, name: def.name, mimeType: def.mimeType };
    if (def.description) out.description = def.description;
    if (def.title && hasStructuredOutput(version)) out.title = def.title;
    return out;
  }

  // ---------------------------------------------------------------- completion

  function screenIds(project: Project): string[] {
    const flows = safe(() => ctx.services.board.flows(project.id)) ?? [];
    return [...new Set(flows.filter((f) => !f.removedAt).flatMap((f) => f.screenIds))];
  }

  function completeArgument(name: string, value: string, context: Record<string, unknown>, cwd: string | null): string[] {
    const prefix = value.toLowerCase();
    const starts = (items: string[]) => items.filter((v) => v.toLowerCase().startsWith(prefix)).sort();
    if (/^project(_?id)?$/i.test(name)) return starts((safe(() => ctx.services.projects.list()) ?? []).map((p) => p.slug));
    if (/^screen(_?id)?$/i.test(name)) {
      const ref = typeof context.project === "string" ? context.project : null;
      const project = ref ? safe(() => ctx.services.projects.get(ref)) : (projectForCwd(cwd) ?? safe(() => ctx.services.projects.get(taskForCwd(cwd)?.projectId ?? "")));
      return project ? starts(screenIds(project)) : [];
    }
    return [];
  }

  // ---------------------------------------------------------------- methods

  const methods: Record<string, (call: Call) => unknown> = {
    ping: () => ({}),

    "tools/list": (call) => {
      const unmanaged = isUnmanaged(call.cwd);
      call.session.listedUnmanaged = unmanaged;
      const visible = [...tools.values()].filter((t) => !unmanaged || !isObject((t.inputSchema.properties as Record<string, unknown> | undefined)?.project));
      const { page, nextCursor } = paginate(visible, call.params.cursor, pageSize);
      return { tools: page.map((t) => describeTool(t, call.session.protocolVersion)), ...(nextCursor ? { nextCursor } : {}) };
    },

    "tools/call": async (call) => {
      const name = call.params.name;
      if (typeof name !== "string") throw new RpcError(ErrorCode.invalidParams, "tools/call needs a tool name");
      const def = tools.get(name);
      if (!def) throw new RpcError(ErrorCode.invalidParams, `Unknown tool: ${name}`);
      const args = call.params.arguments ?? {};
      if (!isObject(args)) throw new RpcError(ErrorCode.invalidParams, "tools/call arguments must be an object");
      const problems = validateArgs(def.inputSchema, args);
      if (problems.length) return toolError(`Invalid arguments for ${name}: ${problems.join("; ")}`);
      try {
        const result = await def.handler(args, callContext(call, args));
        return shapeToolResult(def, result, call.session.protocolVersion);
      } catch (err) {
        if (call.signal.aborted) throw err;
        if (!(err instanceof HttpError)) ctx.log.warn(`mcp tool ${name} failed`, err);
        return toolError(errorMessage(err));
      }
    },

    "resources/list": async (call) => {
      const version = call.session.protocolVersion;
      const entries = [...resources.values()];
      const fixed = entries.filter((e) => !e.template).map((e) => describeResource(e.def, version));
      const listed = await Promise.all(
        entries
          .filter((e) => e.template && e.def.list)
          .map((e) =>
            e.def.list!().catch((err: unknown) => {
              ctx.log.warn(`mcp: listing ${e.def.uri} failed`, err);
              return [];
            }),
          ),
      );
      const all = [...fixed, ...listed.flat().map((r) => describeResource(r, version))];
      const { page, nextCursor } = paginate(all, call.params.cursor, pageSize);
      return { resources: page, ...(nextCursor ? { nextCursor } : {}) };
    },

    "resources/templates/list": (call) => {
      const version = call.session.protocolVersion;
      const templates = [...resources.values()]
        .filter((e) => e.template)
        .map(({ def }) => {
          const out: Record<string, unknown> = { uriTemplate: def.uri, name: def.name, description: def.description, mimeType: def.mimeType };
          if (def.title && hasStructuredOutput(version)) out.title = def.title;
          return out;
        });
      const { page, nextCursor } = paginate(templates, call.params.cursor, pageSize);
      return { resourceTemplates: page, ...(nextCursor ? { nextCursor } : {}) };
    },

    "resources/read": async (call) => {
      const uri = call.params.uri;
      if (typeof uri !== "string" || !uri) throw new RpcError(ErrorCode.invalidParams, "resources/read needs a uri");
      const found = findResource(uri);
      if (!found) throw new RpcError(ErrorCode.resourceNotFound, `Resource not found: ${uri}`, { uri });
      try {
        return { contents: await found.entry.def.read(uri, found.params) };
      } catch (err) {
        if (err instanceof HttpError && err.status === 404) throw new RpcError(ErrorCode.resourceNotFound, err.message, { uri });
        if (err instanceof HttpError && err.status < 500) throw new RpcError(ErrorCode.invalidParams, err.message, { uri });
        throw err;
      }
    },

    "resources/subscribe": (call) => {
      const uri = call.params.uri;
      if (typeof uri !== "string" || !uri) throw new RpcError(ErrorCode.invalidParams, "resources/subscribe needs a uri");
      call.session.subscriptions.set(canonicalUri(uri), uri);
      return {};
    },

    "resources/unsubscribe": (call) => {
      const uri = call.params.uri;
      if (typeof uri !== "string" || !uri) throw new RpcError(ErrorCode.invalidParams, "resources/unsubscribe needs a uri");
      call.session.subscriptions.delete(canonicalUri(uri));
      return {};
    },

    "prompts/list": (call) => {
      const version = call.session.protocolVersion;
      const all = [...prompts.values()].map((p) => {
        const out: Record<string, unknown> = { name: p.name, description: p.description, arguments: p.arguments };
        if (p.title && hasStructuredOutput(version)) out.title = p.title;
        return out;
      });
      const { page, nextCursor } = paginate(all, call.params.cursor, pageSize);
      return { prompts: page, ...(nextCursor ? { nextCursor } : {}) };
    },

    "prompts/get": async (call) => {
      const name = call.params.name;
      const def = typeof name === "string" ? prompts.get(name) : undefined;
      if (!def) throw new RpcError(ErrorCode.invalidParams, `Unknown prompt: ${String(name)}`);
      const raw = isObject(call.params.arguments) ? call.params.arguments : {};
      const args: Record<string, string> = {};
      for (const [k, v] of Object.entries(raw)) if (v !== undefined && v !== null) args[k] = String(v);
      const missing = def.arguments.filter((a) => a.required && !args[a.name]).map((a) => a.name);
      if (missing.length) throw new RpcError(ErrorCode.invalidParams, `Missing required argument${missing.length > 1 ? "s" : ""}: ${missing.join(", ")}`);
      const result = await def.get(args);
      if (hasStructuredOutput(call.session.protocolVersion)) return result;
      return { ...result, messages: result.messages.map((m) => ({ ...m, content: downgradeContent(m.content) })) };
    },

    "logging/setLevel": (call) => {
      if (!isLogLevel(call.params.level)) throw new RpcError(ErrorCode.invalidParams, `Unknown log level: ${String(call.params.level)}`);
      call.session.logLevel = call.params.level;
      return {};
    },

    "completion/complete": (call) => {
      const argument = isObject(call.params.argument) ? call.params.argument : {};
      if (typeof argument.name !== "string") throw new RpcError(ErrorCode.invalidParams, "completion/complete needs argument.name");
      const context = isObject(call.params.context) && isObject(call.params.context.arguments) ? call.params.context.arguments : {};
      const values = completeArgument(argument.name, String(argument.value ?? ""), context, call.cwd);
      return { completion: { values: values.slice(0, 100), total: values.length, hasMore: values.length > 100 } };
    },
  };

  // ---------------------------------------------------------------- request execution

  function untilAborted<T>(promise: Promise<T>, signal: AbortSignal): Promise<T> {
    if (signal.aborted) return Promise.reject(signal.reason);
    promise.catch(() => {});
    return new Promise<T>((resolve, reject) => {
      const onAbort = () => reject(signal.reason);
      signal.addEventListener("abort", onAbort, { once: true });
      promise.then(
        (value) => {
          signal.removeEventListener("abort", onAbort);
          resolve(value);
        },
        (err: unknown) => {
          signal.removeEventListener("abort", onAbort);
          reject(err);
        },
      );
    });
  }

  /** Runs one request; null when it was cancelled (no response is owed). */
  async function runRequest(session: Session, message: JsonRpcMessage, channel: Channel, cwd: string | null): Promise<JsonRpcMessage | null> {
    const id = message.id as JsonRpcId;
    const key = idKey(id);
    const controller = new AbortController();
    session.inFlight.set(key, controller);
    const call: Call = { session, id, params: isObject(message.params) ? message.params : {}, channel, signal: controller.signal, cwd };
    try {
      const method = methods[message.method as string];
      if (!method) throw new RpcError(ErrorCode.methodNotFound, `Method not found: ${message.method}`);
      const result = await untilAborted(Promise.resolve().then(() => method(call)), controller.signal);
      return rpcResult(id, result);
    } catch (err) {
      if (controller.signal.aborted) return null;
      if (err instanceof RpcError) return rpcError(id, err.code, err.message, err.data);
      ctx.log.error(`mcp ${message.method} failed`, err);
      return rpcError(id, ErrorCode.internal, errorMessage(err));
    } finally {
      if (session.inFlight.get(key) === controller) session.inFlight.delete(key);
    }
  }

  function onNotification(session: Session, message: JsonRpcMessage): void {
    const params = isObject(message.params) ? message.params : {};
    if (message.method === "notifications/initialized") session.initialized = true;
    else if (message.method === "notifications/cancelled") {
      const requestId = params.requestId;
      if (typeof requestId === "string" || typeof requestId === "number") {
        session.inFlight.get(idKey(requestId))?.abort(new Error(typeof params.reason === "string" ? params.reason : "cancelled by the client"));
      }
    }
  }

  // ---------------------------------------------------------------- HTTP

  function header(req: IncomingMessage, name: string): string | null {
    const value = req.headers[name];
    return (Array.isArray(value) ? value[0] : value) || null;
  }

  function headerCwd(req: IncomingMessage): string | null {
    const raw = header(req, CWD_HEADER);
    if (!raw) return null;
    try {
      return decodeURIComponent(raw);
    } catch {
      return raw;
    }
  }

  function originAllowed(req: IncomingMessage): boolean {
    const origin = header(req, "origin");
    if (!origin || origin === ctx.origin) return true;
    try {
      return ["127.0.0.1", "localhost", "[::1]"].includes(new URL(origin).hostname);
    } catch {
      return false;
    }
  }

  async function readBody(req: IncomingMessage): Promise<Buffer | null> {
    const chunks: Buffer[] = [];
    let size = 0;
    for await (const chunk of req as AsyncIterable<Buffer>) {
      size += chunk.length;
      if (size > MAX_BODY_BYTES) return null;
      chunks.push(chunk);
    }
    return Buffer.concat(chunks);
  }

  /** The session named by the request's headers, or null after answering 400/404. */
  function sessionFor(req: IncomingMessage, res: ServerResponse): Session | null {
    const id = header(req, SESSION_HEADER);
    if (!id) {
      sendJson(res, 400, rpcError(null, ErrorCode.server, "Bad Request: no Mcp-Session-Id header; send initialize first"));
      return null;
    }
    const session = sessions.get(id);
    if (!session) {
      sendJson(res, 404, rpcError(null, ErrorCode.server, "Session not found: initialize a new session"));
      return null;
    }
    const version = header(req, VERSION_HEADER);
    if (version && !SUPPORTED_PROTOCOL_VERSIONS.includes(version)) {
      sendJson(res, 400, rpcError(null, ErrorCode.server, `Unsupported MCP-Protocol-Version: ${version}`));
      return null;
    }
    session.lastSeen = Date.now();
    session.cwd = headerCwd(req) ?? session.cwd;
    return session;
  }

  function initialize(req: IncomingMessage, res: ServerResponse, message: JsonRpcMessage): void {
    const params = isObject(message.params) ? message.params : {};
    const clientInfo = isObject(params.clientInfo) ? params.clientInfo : {};
    const session: Session = {
      id: randomUUID(),
      protocolVersion: negotiateProtocolVersion(params.protocolVersion),
      clientName: typeof clientInfo.name === "string" ? clientInfo.name : null,
      initialized: false,
      logLevel: "info",
      cwd: headerCwd(req),
      subscriptions: new Map(),
      streams: [],
      queue: [],
      inFlight: new Map(),
      lastSeen: Date.now(),
      listedUnmanaged: false,
    };
    sessions.set(session.id, session);
    const result = {
      protocolVersion: session.protocolVersion,
      capabilities: {
        tools: { listChanged: true },
        resources: { subscribe: true, listChanged: true },
        prompts: { listChanged: true },
        logging: {},
        completions: {},
      },
      serverInfo: { name: "vibeboard", title: "vibeboard", version: VERSION },
      instructions: instructionsFor(session.cwd),
    };
    sendJson(res, 200, rpcResult(message.id as JsonRpcId, result), session);
  }

  /**
   * One request: plain JSON, or an SSE stream as soon as it sends a notification of its own.
   * Slow requests switch to SSE too, so heartbeats keep fetch-based clients (whose headers
   * timeout is 300 s) from giving up on a long, silent tool call.
   */
  async function respond(req: IncomingMessage, res: ServerResponse, session: Session, message: JsonRpcMessage): Promise<void> {
    const acceptsSse = (header(req, "accept") ?? "").includes("text/event-stream");
    let heartbeat: NodeJS.Timeout | null = null;
    let finished = false;
    const slow = acceptsSse ? setTimeout(() => (heartbeat ??= startSse(res, session)), SSE_AFTER_MS) : null;
    const channel: Channel = {
      notify(note) {
        if (finished) return;
        if (!acceptsSse) return deliver(session, note);
        heartbeat ??= startSse(res, session);
        write(res, sseEvent(note));
      },
    };
    const response = await runRequest(session, message, channel, headerCwd(req) ?? session.cwd);
    finished = true;
    if (slow) clearTimeout(slow);
    if (heartbeat) {
      clearInterval(heartbeat);
      if (response) write(res, sseEvent(response));
      res.end();
    } else {
      sendJson(res, 200, response ?? rpcError(message.id as JsonRpcId, ErrorCode.cancelled, "Request cancelled"), session);
    }
  }

  async function handlePost(req: IncomingMessage, res: ServerResponse): Promise<void> {
    const raw = await readBody(req);
    if (!raw) return sendJson(res, 413, rpcError(null, ErrorCode.invalidRequest, "Request body too large"));
    let body: unknown;
    try {
      body = JSON.parse(raw.toString("utf8"));
    } catch {
      return sendJson(res, 400, rpcError(null, ErrorCode.parse, "Parse error: the body is not JSON"));
    }
    const batch = Array.isArray(body);
    const messages: unknown[] = Array.isArray(body) ? body : [body];
    if (!messages.length || !messages.every(isJsonRpcMessage)) return sendJson(res, 400, rpcError(null, ErrorCode.invalidRequest, "Invalid JSON-RPC 2.0 message"));
    const init = messages.find((m) => m.method === "initialize");
    if (init) {
      if (batch || !isRequest(init)) return sendJson(res, 400, rpcError(init.id ?? null, ErrorCode.invalidRequest, "initialize must be a single request, not batched"));
      return initialize(req, res, init);
    }
    const session = sessionFor(req, res);
    if (!session) return;
    for (const m of messages) if (isNotification(m)) onNotification(session, m);
    const requests = messages.filter(isRequest);
    if (!requests.length) {
      res.writeHead(202, { [SESSION_HEADER]: session.id });
      return void res.end();
    }
    if (!batch) return respond(req, res, session, requests[0]);
    const cwd = headerCwd(req) ?? session.cwd;
    const responses = await Promise.all(requests.map((m) => runRequest(session, m, streamChannel(session), cwd)));
    sendJson(res, 200, responses.filter((r) => r !== null), session);
  }

  function handleGet(req: IncomingMessage, res: ServerResponse): void {
    if (!(header(req, "accept") ?? "").includes("text/event-stream")) {
      res.writeHead(406, { "content-type": "application/json" });
      return void res.end(JSON.stringify(rpcError(null, ErrorCode.server, "GET /mcp needs Accept: text/event-stream")));
    }
    const session = sessionFor(req, res);
    if (!session) return;
    const heartbeat = startSse(res, session);
    write(res, ": connected\n\n");
    session.streams.push(res);
    for (const message of session.queue.splice(0)) write(res, sseEvent(message));
    res.on("close", () => {
      clearInterval(heartbeat);
      session.streams = session.streams.filter((s) => s !== res);
    });
  }

  function endSession(session: Session): void {
    sessions.delete(session.id);
    pendingUpdates.delete(session);
    for (const controller of session.inFlight.values()) controller.abort(new Error("session ended"));
    for (const stream of session.streams) stream.end();
    session.streams = [];
  }

  function handleDelete(req: IncomingMessage, res: ServerResponse): void {
    const session = sessionFor(req, res);
    if (!session) return;
    endSession(session);
    res.writeHead(200);
    res.end();
  }

  const sweep = setInterval(() => {
    const cutoff = Date.now() - SESSION_IDLE_MS;
    for (const s of sessions.values()) if (s.lastSeen < cutoff && !s.streams.length && !s.inFlight.size) endSession(s);
  }, 10 * 60_000);
  sweep.unref();

  async function handle(req: IncomingMessage, res: ServerResponse, viewer: Viewer): Promise<void> {
    try {
      if (viewer.role !== "owner") return sendJson(res, 403, rpcError(null, ErrorCode.server, "The vibeboard MCP server is for the owner only"));
      if (!originAllowed(req)) return sendJson(res, 403, rpcError(null, ErrorCode.server, "Forbidden origin"));
      if (req.method === "POST") return await handlePost(req, res);
      if (req.method === "GET") return handleGet(req, res);
      if (req.method === "DELETE") return handleDelete(req, res);
      res.writeHead(405, { allow: "GET, POST, DELETE" });
      res.end();
    } catch (err) {
      ctx.log.error("mcp request failed", err);
      if (!res.headersSent) sendJson(res, 500, rpcError(null, ErrorCode.internal, errorMessage(err)));
      else res.end();
    }
  }

  function close(): void {
    clearInterval(sweep);
    if (listChangedTimer) clearTimeout(listChangedTimer);
    if (updatesTimer) clearTimeout(updatesTimer);
    unsubscribeBus();
    for (const session of [...sessions.values()]) endSession(session);
  }

  return { registry, handle, close };
}
