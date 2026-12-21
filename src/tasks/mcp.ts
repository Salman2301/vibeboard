// MCP surface of tasks and prompts: tools, the task resource, and every template as an MCP prompt.
import { HttpError } from "../core/context.ts";
import type { McpCallCtx, McpRegistry, McpToolResult, PromptVars } from "../core/context.ts";
import { DESIGN_PLATFORMS, defaultDevice } from "../shared/design.ts";
import { deviceName } from "../shared/devices.ts";
import { parseVariant } from "../shared/variants.ts";
import type { Comment, Id, ModelSelection, Project, PromptName, RuntimeMode, Shot, Task, TaskState } from "../shared/types.ts";
import { PROMPT_NAMES } from "../shared/types.ts";
import { errorText, isFinal } from "./core.ts";
import { taskBranch } from "./naming.ts";
import { PROMPT_META } from "./prompt-meta.ts";
import type { PromptsServiceImpl } from "./prompts-service.ts";
import { isPromptName } from "./prompts-service.ts";
import type { TasksServiceImpl } from "./service.ts";
import type { TaskIdentity } from "./vars.ts";
import { addMemory, listMemory, MEMORY_MAX_CHARS, memoryFile, memorySecrets } from "./memory.ts";

export const TASK_RESOURCE = "vibeboard://p/{project}/tasks/{id}";
export const taskUri = (project: string, taskId: Id): string => `vibeboard://p/${project}/tasks/${taskId}`;

const APPLY_WAIT_MS = 15 * 60_000;

function json(data: Record<string, unknown>, text?: string): McpToolResult {
  return { content: [{ type: "text", text: text ?? JSON.stringify(data, null, 2) }], structuredContent: data };
}

async function tool(body: () => Promise<McpToolResult> | McpToolResult): Promise<McpToolResult> {
  try {
    return await body();
  } catch (error) {
    return { content: [{ type: "text", text: errorText(error) }], isError: true };
  }
}

const str = (v: unknown): string | undefined => (typeof v === "string" && v.trim() ? v.trim() : undefined);

function modelArg(v: unknown): ModelSelection | null | undefined {
  if (v === undefined) return undefined;
  if (v === null) return null;
  const m = v as ModelSelection;
  if (typeof m !== "object" || typeof m.instanceId !== "string" || typeof m.model !== "string") throw new Error("model must be {instanceId, model, options?}");
  return m;
}

const MODEL_SCHEMA = {
  type: "object",
  description: "T3 model selection; omit for the template's or T3's default",
  properties: { instanceId: { type: "string" }, model: { type: "string" }, options: { type: "array", items: { type: "object", properties: { id: { type: "string" }, value: { type: ["string", "boolean"] } } } } },
  required: ["instanceId", "model"],
};
const TASK_ID = { type: "string", description: "Task id or #number; defaults to the task whose worktree you are in" };

export function registerTaskMcp(mcp: McpRegistry, tasks: TasksServiceImpl, prompts: PromptsServiceImpl): void {
  const core = tasks.core;
  const services = core.services;

  const linkOf = (task: Task): string => `${core.ctx.origin}/p/${services.projects.get(task.projectId).slug}/tasks/${task.number}`;

  /** A shot's device as agents name it ("desktop", "mobile"); null for apps with one device. Its role is apart. */
  const deviceOf = (shot: Shot): string | null => {
    const { device } = parseVariant(shot.device);
    try {
      return deviceName(services.projects.config(shot.projectId).apps[shot.app], device);
    } catch {
      return device || null;
    }
  };

  /** A task as an agent reads it. */
  const view = (task: Task) => ({
    id: task.id,
    number: task.number,
    project: services.projects.get(task.projectId).slug,
    kind: task.kind,
    title: task.title,
    state: task.state,
    error: task.error,
    target: task.targetBranch,
    branch: task.branch,
    worktree: task.worktreePath,
    mode: task.mode,
    comments: task.commentIds,
    flow: task.flowId,
    thread: task.thread ? { id: task.thread.threadId, state: task.thread.state, model: task.thread.modelLabel, runtimeMode: task.thread.runtimeMode, pendingRequest: task.thread.pendingRequest, link: task.thread.link } : task.threadId,
    tries: task.iterations.map((it) => ({
      n: it.n,
      label: it.label,
      source: it.source,
      summary: it.summary,
      shots: it.shotIds.map((id) => {
        try {
          const shot = services.board.shot(id);
          const device = deviceOf(shot);
          const role = parseVariant(shot.device).role;
          return { screen: shot.screenId, ...(device ? { device } : {}), ...(role ? { role } : {}), ...(shot.access === "none" ? { noAccess: true } : {}), url: `${core.ctx.origin}${shot.url}` };
        } catch {
          return { shot: id };
        }
      }),
      regressions: it.regressions,
      missing: it.missing,
      behindBy: it.behindBy,
      ref: it.ref,
      at: it.createdAt,
    })),
    applied: task.appliedIteration ? { try: task.appliedIteration, commit: task.appliedCommit } : null,
    apply: task.apply ? { step: task.apply.step, mode: task.apply.mode, commit: task.apply.commit, error: task.apply.error } : null,
    pr: task.pr,
    link: linkOf(task),
  });

  const taskOf = (mc: McpCallCtx, args: Record<string, unknown>): Task => {
    const task = mc.task(args.task_id);
    if (!task) throw new Error("No task: pass task_id, or call this from a task's worktree.");
    return task;
  };

  const commentOf = (project: Project, ref: unknown): Comment => {
    const text = typeof ref === "number" ? String(ref) : str(ref);
    if (!text) throw new Error("comment is required (its id or #number)");
    if (/^#?\d+$/.test(text)) {
      const number = Number(text.replace("#", ""));
      const found = services.comments.list(project.id, { status: "all", approval: "all" }).find((c) => c.number === number);
      if (!found) throw new Error(`No comment #${number} in ${project.slug}`);
      return found;
    }
    const comment = services.comments.get(text);
    if (comment.projectId !== project.id) throw new Error(`Comment ${text} is not in ${project.slug}`);
    return comment;
  };

  /** Wait for an apply to land, open its PR or stop, reporting the journal step as progress. */
  const awaitApply = async (taskId: Id, mc: McpCallCtx): Promise<Task> => {
    const deadline = Date.now() + APPLY_WAIT_MS;
    const steps = ["planned", "verified", "landed", "pushed", "settled", "resolved"];
    let task = tasks.get(taskId);
    while (task.state === "applying" && Date.now() < deadline && !mc.signal.aborted) {
      const step = task.apply?.step ?? "planned";
      mc.progress(Math.max(0, steps.indexOf(step)), steps.length, `apply: ${step}`);
      await new Promise((r) => setTimeout(r, 2000));
      task = tasks.get(taskId);
    }
    return task;
  };

  const applyResult = (task: Task): McpToolResult => {
    const data = view(task);
    const done = task.state === "applied" || task.state === "pr-open";
    const lines = [
      task.state === "applied" ? `Applied try ${task.appliedIteration} of #${task.number} as ${task.appliedCommit?.slice(0, 7)} on ${task.targetBranch}.` : null,
      task.state === "pr-open" ? `Task #${task.number} is in a pull request${task.pr ? `: ${task.pr.url}` : ""}.` : null,
      task.state === "applying" ? `Task #${task.number} is still applying (step ${task.apply?.step}); read vibeboard://p/${data.project}/tasks/${task.id} for progress.` : null,
      !done && task.state !== "applying" ? `Apply stopped: ${task.error ?? task.apply?.error ?? task.state}` : null,
    ].filter(Boolean);
    return { ...json(data as unknown as Record<string, unknown>, lines.join("\n")), isError: !done && task.state !== "applying" };
  };

  mcp.tool({
    name: "send_to_t3",
    title: "Send a comment to T3",
    description: "Start T3 work on a board comment: a new thread forked from the exact state the comment was pinned on, or add it to a live task, or to an existing T3 thread of the project.",
    inputSchema: {
      type: "object",
      properties: {
        project: { type: "string" },
        comment: { type: ["string", "number"], description: "Comment id or #number" },
        target: { type: "string", enum: ["new", "task", "thread"], default: "new" },
        task_id: { type: "string", description: "For target task" },
        thread_id: { type: "string", description: "For target thread" },
        model: MODEL_SCHEMA,
        runtime_mode: { type: "string", enum: ["approval-required", "auto-accept-edits", "auto", "full-access"] },
      },
      required: ["comment"],
    },
    annotations: { openWorldHint: true },
    handler: (args, mc) =>
      tool(async () => {
        const project = mc.project();
        const comment = commentOf(project, args.comment);
        const kind = str(args.target) ?? "new";
        const target =
          kind === "task"
            ? { kind: "task" as const, taskId: (str(args.task_id) ?? mc.task()?.id ?? "") as string }
            : kind === "thread"
              ? { kind: "thread" as const, threadId: str(args.thread_id) ?? "" }
              : { kind: "new" as const, model: modelArg(args.model), runtimeMode: (str(args.runtime_mode) as RuntimeMode | undefined) ?? undefined };
        if (target.kind === "task" && !target.taskId) throw new Error("task_id is required for target task");
        if (target.kind === "thread" && !target.threadId) throw new Error("thread_id is required for target thread");
        const task = await tasks.sendComment(comment.id, target, mc.author);
        return json(view(task) as unknown as Record<string, unknown>, `Comment #${comment.number} is on task #${task.number} (${task.state}).`);
      }),
  });

  mcp.tool({
    name: "list_tasks",
    title: "List tasks",
    description: "Tasks of a project (or every project with all=true): state, tries, thread state.",
    inputSchema: { type: "object", properties: { project: { type: "string" }, all: { type: "boolean" }, state: { type: "array", items: { type: "string" } }, live: { type: "boolean", description: "Only tasks not applied, discarded or failed" } } },
    annotations: { readOnlyHint: true },
    handler: (args, mc) =>
      tool(() => {
        const projectId = args.all === true ? null : mc.project().id;
        const states = Array.isArray(args.state) ? (args.state.filter((s) => typeof s === "string") as TaskState[]) : undefined;
        let list = tasks.list(projectId, { state: states });
        if (args.live === true) list = list.filter((t) => !isFinal(t.state));
        return json({ tasks: list.map((t) => ({ id: t.id, number: t.number, project: services.projects.get(t.projectId).slug, kind: t.kind, title: t.title, state: t.state, tries: t.iterations.length, thread: t.thread?.state ?? null, link: linkOf(t) })) });
      }),
  });

  mcp.tool({
    name: "get_task",
    title: "Get a task",
    description: "One task with its tries (screenshots, regressions, missing screens), thread state, apply journal and PR.",
    inputSchema: { type: "object", properties: { task_id: TASK_ID, project: { type: "string" } } },
    annotations: { readOnlyHint: true },
    handler: (args, mc) => tool(() => json(view(taskOf(mc, args)) as unknown as Record<string, unknown>)),
  });

  mcp.tool({
    name: "submit_iteration",
    title: "Label a try",
    description:
      "Name the current state of your worktree as a try (label + summary). vibeboard captures automatically when your turn ends, so call this only to label a try; it uses your latest capture of the worktree's current state (call capture and wait_run first).",
    inputSchema: { type: "object", properties: { label: { type: "string", description: "A few words: what this try changes" }, summary: { type: "string", description: "What changed and how you checked it" }, task_id: TASK_ID }, required: ["label"] },
    annotations: { idempotentHint: true },
    handler: (args, mc) =>
      tool(async () => {
        const task = taskOf(mc, args);
        const it = await tasks.submitIteration({ taskId: task.id, label: str(args.label) ?? "", summary: typeof args.summary === "string" ? args.summary : "" });
        return json({ try: it.n, label: it.label, shots: it.shotIds.length, regressions: it.regressions, missing: it.missing }, `Try ${it.n} of #${task.number}: ${it.label}${it.missing.length ? ` (missing: ${it.missing.map((m) => `${m.screenId}${m.device ? ` on ${m.device}` : ""}`).join(", ")})` : ""}.`);
      }),
  });

  mcp.tool({
    name: "apply_try",
    title: "Apply a try",
    description:
      "Land try n of a task on its target branch: in-memory merge, verify when the result differs from the try, commit, fast-forward (never touches local edits), optional push, settle the thread and resolve the comments. Waits until it lands or stops.",
    inputSchema: {
      type: "object",
      properties: {
        task_id: TASK_ID,
        iteration: { type: "integer", minimum: 1, description: "The try number" },
        push: { type: "boolean", default: false, description: "Push the commit to origin/<target> (the user's confirmation)" },
        files: { type: "array", items: { type: "string" }, description: "Paths to apply (default: the plan's ticked files)" },
        override_regressions: { type: "boolean", default: false },
        unsigned: { type: "boolean", default: false, description: "Commit without a signature although git is set to sign. Only when the user asked for it after signing failed." },
      },
      required: ["iteration"],
    },
    annotations: { destructiveHint: true, openWorldHint: true },
    handler: (args, mc) =>
      tool(async () => {
        const task = taskOf(mc, args);
        await tasks.apply({ taskId: task.id, iteration: Number(args.iteration), mode: "merge", push: args.push === true, files: Array.isArray(args.files) ? (args.files as string[]) : undefined, overrideRegressions: args.override_regressions === true, unsigned: args.unsigned === true }, mc.author);
        return applyResult(await awaitApply(task.id, mc));
      }),
  });

  mcp.tool({
    name: "open_pull_request",
    title: "Open a pull request for a try",
    description: "Push try n (as one commit on the target) to vibeboard/task-<n>-try<k> and open a PR with a before/after screenshot table. Merging it resolves the comments and settles the thread.",
    inputSchema: { type: "object", properties: { task_id: TASK_ID, iteration: { type: "integer", minimum: 1 }, files: { type: "array", items: { type: "string" } }, override_regressions: { type: "boolean", default: false } }, required: ["iteration"] },
    annotations: { openWorldHint: true },
    handler: (args, mc) =>
      tool(async () => {
        const task = taskOf(mc, args);
        await tasks.apply({ taskId: task.id, iteration: Number(args.iteration), mode: "pr", push: true, files: Array.isArray(args.files) ? (args.files as string[]) : undefined, overrideRegressions: args.override_regressions === true }, mc.author);
        return applyResult(await awaitApply(task.id, mc));
      }),
  });

  mcp.tool({
    name: "create_try_branch",
    title: "Put a try on a branch",
    description: "Make a local branch (vibeboard/task-<n>-try<k>) holding try n as one commit on its target, and return its name. Nothing is pushed, no checkout changes, and an existing branch is never moved.",
    inputSchema: { type: "object", properties: { task_id: TASK_ID, iteration: { type: "integer", minimum: 1, description: "The try number" } }, required: ["iteration"] },
    annotations: { idempotentHint: true },
    handler: (args, mc) =>
      tool(async () => {
        const made = await tasks.tryBranch(taskOf(mc, args).id, Number(args.iteration));
        return json(made, `Try ${Number(args.iteration)} is on ${made.branch} (${made.sha.slice(0, 7)}).`);
      }),
  });

  mcp.tool({
    name: "discard_task",
    title: "Discard a task",
    description: "Stop the agent, keep its work in refs/vibeboard/tasks/<id>/final, remove the worktree (never forced), archive the thread. The comments stay open.",
    inputSchema: { type: "object", properties: { task_id: TASK_ID } },
    annotations: { destructiveHint: true },
    handler: (args, mc) =>
      tool(async () => {
        const task = await tasks.discard(taskOf(mc, args).id, mc.author);
        return json(view(task) as unknown as Record<string, unknown>, `Discarded task #${task.number}.${task.error ? ` ${task.error}` : ""}`);
      }),
  });

  // ---------------------------------------------------------------- prompts as tools

  const promptArg = (v: unknown): PromptName => {
    const name = str(v);
    if (!name || !isPromptName(name)) throw new Error(`name must be one of ${PROMPT_NAMES.join(", ")}`);
    return name;
  };
  const optionalProject = (mc: McpCallCtx, v: unknown): Id | undefined => {
    if (str(v)) return services.projects.get(str(v) as string).id;
    try {
      return mc.project().id;
    } catch {
      return undefined;
    }
  };

  mcp.tool({
    name: "list_prompts",
    title: "List prompt templates",
    description: "The templates vibeboard sends to T3 (comment, reply, ask, explore, new-flow, split-flow, merge-roles, fix-flow, regression, rebase, capture-failed, heal, init) with their source (default / machine / project).",
    inputSchema: { type: "object", properties: { project: { type: "string" } } },
    annotations: { readOnlyHint: true },
    handler: (args, mc) => tool(() => json({ prompts: prompts.list(optionalProject(mc, args.project)).map((p) => ({ name: p.name, title: p.title, description: p.description, source: p.source, model: p.model, runtimeMode: p.runtimeMode, updatedAt: p.updatedAt })) })),
  });

  mcp.tool({
    name: "get_prompt_template",
    title: "Get a prompt template",
    description: "A template's body and variables ({{var}}, {{#if x}}…{{/if}}, {{#each list}}…{{/each}}).",
    inputSchema: { type: "object", properties: { name: { type: "string", enum: [...PROMPT_NAMES] }, project: { type: "string" } }, required: ["name"] },
    annotations: { readOnlyHint: true },
    handler: (args, mc) => tool(() => json(prompts.get(promptArg(args.name), optionalProject(mc, args.project)) as unknown as Record<string, unknown>)),
  });

  mcp.tool({
    name: "set_prompt_template",
    title: "Set a prompt template",
    description: "Override a template machine-wide or for one project (<repo>/.vibeboard/prompts/<name>.md), optionally with a model and runtime mode. An empty body resets it to the default.",
    inputSchema: {
      type: "object",
      properties: {
        name: { type: "string", enum: [...PROMPT_NAMES] },
        body: { type: "string" },
        scope: { type: "string", enum: ["machine", "project"], default: "machine" },
        project: { type: "string" },
        model: { ...MODEL_SCHEMA, type: ["object", "null"] },
        runtime_mode: { type: ["string", "null"], enum: ["approval-required", "auto-accept-edits", "auto", "full-access", null] },
      },
      required: ["name", "body"],
    },
    annotations: { idempotentHint: true },
    handler: (args, mc) =>
      tool(() => {
        const name = promptArg(args.name);
        const scope = args.scope === "project" ? "project" : "machine";
        const projectId = scope === "project" ? mc.project(args.project).id : optionalProject(mc, args.project);
        const body = typeof args.body === "string" ? args.body : "";
        const template = body.trim()
          ? prompts.set(name, body, scope, projectId, { model: modelArg(args.model), runtimeMode: args.runtime_mode === undefined ? undefined : ((args.runtime_mode as RuntimeMode | null) ?? null) })
          : prompts.reset(name, scope, projectId);
        return json(template as unknown as Record<string, unknown>, `${template.title} template: ${template.source}.`);
      }),
  });

  // ---------------------------------------------------------------- project memory

  mcp.tool({
    name: "remember",
    title: "Remember for the project",
    description:
      "Save one thing learned about this project to its vibeboard memory, which every agent vibeboard starts on it reads: a setup step, an app quirk, a selector or wait that works, an assumption that turned out wrong. One or two sentences that would save the next task time. Not what you changed, not progress, never credentials. Saving the same note twice keeps one.",
    inputSchema: {
      type: "object",
      properties: {
        text: { type: "string", description: `The note, under ${MEMORY_MAX_CHARS} characters.` },
        project: { type: "string", description: "Project id or slug. Default: the project of the working directory." },
        task_id: TASK_ID,
      },
      required: ["text"],
    },
    annotations: { readOnlyHint: false, destructiveHint: false, idempotentHint: true, openWorldHint: false },
    handler: (args, mc) =>
      tool(() => {
        const task = mc.task(args.task_id);
        const project = task ? services.projects.get(task.projectId) : mc.project(args.project);
        const file = memoryFile(core.ctx.home, project.id);
        const { note, duplicate } = addMemory(file, { text: args.text, author: mc.author, taskId: task?.id ?? null }, memorySecrets(core.ctx.home, project.id, core.vars.config(project.id)));
        const count = listMemory(file).length;
        return json({ note, duplicate, notes: count }, duplicate ? `Already in ${project.name}'s memory (${note.id}).` : `Saved to ${project.name}'s memory (${note.id}, ${count} note${count === 1 ? "" : "s"}).`);
      }),
  });

  mcp.tool({
    name: "project_memory",
    title: "Read the project memory",
    description: "What the owner and earlier agents learned about this project (vibeboard gives it to every task it starts). Read it before working on a project from outside a vibeboard task.",
    inputSchema: { type: "object", properties: { project: { type: "string", description: "Project id or slug. Default: the project of the working directory." } } },
    annotations: { readOnlyHint: true, idempotentHint: true },
    handler: (args, mc) =>
      tool(() => {
        const project = mc.project(args.project);
        const notes = listMemory(memoryFile(core.ctx.home, project.id));
        const text = notes.length ? notes.map((n) => `- ${n.text} (${n.source === "owner" ? "owner" : `agent ${n.by}`}, ${n.id})`).join("\n") : `${project.name} has no memory notes yet.`;
        return json({ notes }, text);
      }),
  });

  // ---------------------------------------------------------------- the task resource

  mcp.resource({
    uri: TASK_RESOURCE,
    name: "task",
    title: "Task",
    description: "One vibeboard task as JSON: state, tries with screenshots, regressions, thread state, apply journal, PR.",
    mimeType: "application/json",
    async list() {
      return tasks
        .list(null)
        .filter((t) => !isFinal(t.state))
        .map((t) => ({ uri: taskUri(services.projects.get(t.projectId).slug, t.id), name: `#${t.number} ${t.title}`, mimeType: "application/json", description: t.state }));
    },
    async read(uri, params) {
      const project = services.projects.get(params.project);
      const ref = params.id;
      const task = /^#?\d+$/.test(ref) ? tasks.list(project.id).find((t) => t.number === Number(ref.replace("#", ""))) : tasks.get(ref);
      if (!task || task.projectId !== project.id) throw new HttpError(404, `No task ${ref} in ${project.slug}`, "unknown_task");
      return [{ uri, mimeType: "application/json", text: JSON.stringify(view(task), null, 2) }];
    },
  });

  // ---------------------------------------------------------------- templates as MCP prompts

  const identity = async (project: Project, comment: Comment | null): Promise<TaskIdentity> => {
    const live = comment ? tasks.list(project.id, { commentId: comment.id }).find((t) => !isFinal(t.state)) : null;
    if (live) return { id: live.id, number: live.number, branch: live.branch, targetBranch: live.targetBranch };
    const next = core.store.peekNextNumber(project.id);
    const shot = core.vars.shot(comment?.shotId);
    return { id: "(assigned when sent)", number: next, branch: taskBranch(comment?.screenId ?? "task", next), targetBranch: shot?.git.branch ?? project.baseBranch };
  };

  const varsFor = async (name: PromptName, args: Record<string, string>): Promise<PromptVars> => {
    const project = services.projects.get(args.project);
    const comment = args.comment ? commentOf(project, args.comment) : null;
    const task = await identity(project, comment);
    const text = args.text ?? "";
    switch (name) {
      case "comment":
        if (!comment) throw new Error("comment is required");
        return core.vars.commentVars(project, task, comment);
      case "reply":
        if (!comment) throw new Error("comment is required");
        return core.vars.replyVars(project, task, comment, { author: { kind: "owner", name: "Owner" }, text });
      case "explore":
        return core.vars.exploreVars(project, task, text, { budget: Number(args.budget) || null });
      case "init":
        return core.vars.initVars(project, task);
      case "seed":
        return core.vars.seedVars(project, task, text);
      case "new-flow":
        return core.vars.newFlowVars(project, task, text, args.app ?? null);
      case "split-flow": {
        const flow = core.vars.flows(project.id).find((f) => f.id === args.flow || f.path === args.flow);
        if (!flow) throw new Error("flow is required (a flow id / path)");
        return core.vars.splitFlowVars(project, task, flow, text);
      }
      case "merge-roles": {
        // The board's Merge as role variants suggestions: the one merging into `into`, else the first.
        const merges = services.board.roleMerges(project.id);
        const merge = merges.find((m) => m.into === args.into) ?? (args.into ? undefined : merges[0]);
        if (!merge) throw new Error(args.into ? `no suggested merge into "${args.into}"` : "the board suggests no screens to merge as role variants");
        return core.vars.mergeRolesVars(project, task, merge, text);
      }
      case "fix-flow": {
        const flow = core.vars.flows(project.id).find((f) => f.id === args.flow || f.path === args.flow);
        if (!flow) throw new Error("flow is required (a flow id / path)");
        return core.vars.fixFlowVars(project, task, flow, text);
      }
      case "regression": {
        const shot = core.vars.shot(args.shot);
        if (!shot) throw new Error("shot is required (the unexpected shot id)");
        return core.vars.regressionVars(project, task, shot, text);
      }
      case "design": {
        const frameIds = (args.frames ?? "").split(",").map((id) => id.trim()).filter(Boolean);
        const platform = DESIGN_PLATFORMS.find((p) => p === args.platform);
        if (args.platform && !platform) throw new Error(`platform must be one of ${DESIGN_PLATFORMS.join(", ")}`);
        return core.vars.designVars(project, task, { request: text, author: "Owner", design: { frameIds, ...(platform ? { platform, device: defaultDevice(platform).id } : {}) }, context: { blocks: [], screenIds: [], flowIds: [], images: [] } });
      }
      case "build": {
        const frameIds = (args.frames ?? "").split(",").map((id) => id.trim()).filter(Boolean);
        if (!frameIds.length) throw new Error("frames is required (frame ids, comma-separated)");
        const scope = args.scope === "full" ? "full" : "ui";
        return core.vars.buildVars(project, task, { author: "Owner", design: { frameIds, scope, notes: text }, context: { blocks: [], screenIds: [], flowIds: [], images: [] } });
      }
      default:
        return core.vars.previewVars(name, project.id, comment?.id ?? null, task.number);
    }
  };

  const ARGS: Record<PromptName, { name: string; description: string; required?: boolean }[]> = {
    comment: [{ name: "comment", description: "Comment id or #number", required: true }],
    reply: [
      { name: "comment", description: "Comment id or #number", required: true },
      { name: "text", description: "The reply", required: true },
    ],
    ask: [{ name: "text", description: "The request" }],
    question: [{ name: "text", description: "The question" }],
    design: [
      { name: "text", description: "What to design", required: true },
      { name: "platform", description: "web, ios or android (default: web)" },
      { name: "frames", description: "Frame ids to rework, comma-separated" },
    ],
    build: [
      { name: "frames", description: "Frame ids, comma-separated", required: true },
      { name: "scope", description: "ui (screens only, the default) or full (screens, API, database)" },
      { name: "text", description: "Notes for the builder" },
    ],
    explore: [
      { name: "text", description: "Optional focus" },
      { name: "budget", description: "New screens it may capture (default: the setup's budget)" },
    ],
    "new-flow": [
      { name: "text", description: "The screen or journey in one sentence", required: true },
      { name: "app", description: "App id" },
    ],
    "split-flow": [
      { name: "flow", description: "The journey flow's id (repo-relative path)", required: true },
      { name: "text", description: "Optional note" },
    ],
    "merge-roles": [
      { name: "into", description: "The merged screen id of one of the board's suggestions (default: the first)" },
      { name: "text", description: "Optional note" },
    ],
    "fix-flow": [
      { name: "flow", description: "Flow id (repo-relative path)", required: true },
      { name: "text", description: "Optional note" },
    ],
    regression: [
      { name: "shot", description: "The unexpected shot id", required: true },
      { name: "text", description: "Optional note" },
    ],
    rebase: [{ name: "comment", description: "A comment of the task (optional)" }],
    "capture-failed": [{ name: "comment", description: "A comment of the task (optional)" }],
    heal: [{ name: "comment", description: "A comment of the task (optional)" }],
    init: [],
    seed: [{ name: "text", description: "Optional note" }],
  };

  for (const name of PROMPT_NAMES) {
    mcp.prompt({
      name,
      title: `vibeboard: ${PROMPT_META[name].title}`,
      description: PROMPT_META[name].description,
      arguments: [{ name: "project", description: "Project id or slug", required: true }, ...ARGS[name]],
      async get(args) {
        const vars = await varsFor(name, args);
        const project = services.projects.get(args.project);
        return { description: PROMPT_META[name].description, messages: [{ role: "user", content: { type: "text", text: prompts.render(name, vars, project.id) } }] };
      },
    });
  }
}
