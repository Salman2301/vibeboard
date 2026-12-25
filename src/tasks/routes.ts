// HTTP routes for tasks and prompts (web/src/api/client.ts). Everything is owner-only except
// reading tasks, which guests get sanitized and limited to tasks on their own comments.
import { HttpError } from "../core/context.ts";
import type { LaunchArgs, RequestCtx, Router, SendTarget } from "../core/context.ts";
import type { Author, ModelSelection, PromptName, RoleMerge, RuntimeMode, Task, TaskKind, TaskState } from "../shared/types.ts";
import { DESIGN_PLATFORMS, MAX_NOTES } from "../shared/design.ts";
import type { PromptsServiceImpl } from "./prompts-service.ts";
import { isPromptName } from "./prompts-service.ts";
import type { TasksServiceImpl } from "./service.ts";
import { parseContext } from "./context.ts";
import { liveCheckout } from "./live.ts";
import { addMemory, listMemory, memoryFile, memorySecrets, removeMemory, updateMemory } from "./memory.ts";

const STATES: readonly TaskState[] = ["waiting-t3", "sending", "preparing", "working", "needs-you", "capturing", "review", "no-changes", "applying", "push-failed", "pr-open", "applied", "discarded", "failed", "answered"];
const JOB_KINDS: readonly Exclude<TaskKind, "comment">[] = ["ask", "question", "explore", "new-flow", "split-flow", "merge-roles", "fix-flow", "regression", "init", "design", "build"];
const RUNTIME_MODES: readonly RuntimeMode[] = ["approval-required", "auto-accept-edits", "auto", "full-access"];

type Body = Record<string, unknown>;

async function jsonBody(rc: RequestCtx): Promise<Body> {
  const body = await rc.body<unknown>();
  if (body == null) return {};
  if (typeof body !== "object" || Array.isArray(body)) throw new HttpError(400, "Expected a JSON object", "invalid_body");
  return body as Body;
}

function owner(rc: RequestCtx): Author {
  return { kind: "owner", name: rc.viewer.name || "Owner" };
}

function states(rc: RequestCtx): TaskState[] | undefined {
  const raw = rc.query.get("state");
  if (!raw) return undefined;
  const list = raw.split(",").map((s) => s.trim()).filter(Boolean);
  const bad = list.find((s) => !(STATES as readonly string[]).includes(s));
  if (bad) throw new HttpError(400, `Unknown task state "${bad}"`, "invalid_query");
  return list as TaskState[];
}

function str(value: unknown, name: string, required = false): string | undefined {
  if (value === undefined || value === null || value === "") {
    if (required) throw new HttpError(400, `${name} is required`, "invalid_body");
    return undefined;
  }
  if (typeof value !== "string") throw new HttpError(400, `${name} must be a string`, "invalid_body");
  return value;
}

function int(value: unknown, name: string): number {
  const n = typeof value === "string" && value.trim() !== "" ? Number(value) : value;
  if (typeof n !== "number" || !Number.isInteger(n) || n < 1) throw new HttpError(400, `${name} must be a try number`, "invalid_body");
  return n;
}

function model(value: unknown): ModelSelection | null | undefined {
  if (value === undefined) return undefined;
  if (value === null) return null;
  const m = value as ModelSelection;
  if (typeof m !== "object" || typeof m.instanceId !== "string" || typeof m.model !== "string") throw new HttpError(400, "model must be {instanceId, model, options?}", "invalid_body");
  return { instanceId: m.instanceId, model: m.model, ...(Array.isArray(m.options) ? { options: m.options } : {}) };
}

function runtimeMode(value: unknown): RuntimeMode | null | undefined {
  if (value === undefined) return undefined;
  if (value === null) return null;
  if (!(RUNTIME_MODES as readonly unknown[]).includes(value)) throw new HttpError(400, `runtimeMode must be one of ${RUNTIME_MODES.join(", ")}`, "invalid_body");
  return value as RuntimeMode;
}

function target(value: unknown): SendTarget {
  const t = (value ?? { kind: "new" }) as Body;
  if (typeof t !== "object") throw new HttpError(400, "target must be an object", "invalid_body");
  if (t.kind === "new") return { kind: "new", model: model(t.model), runtimeMode: runtimeMode(t.runtimeMode) };
  if (t.kind === "task") return { kind: "task", taskId: str(t.taskId, "target.taskId", true) as string };
  if (t.kind === "thread") return { kind: "thread", threadId: str(t.threadId, "target.threadId", true) as string };
  throw new HttpError(400, "target.kind must be new, task or thread", "invalid_body");
}

function ids(value: unknown, name: string): string[] | undefined {
  if (value === undefined || value === null) return undefined;
  if (!Array.isArray(value) || value.some((v) => typeof v !== "string" || !v)) throw new HttpError(400, `${name} must be a list of ids`, "invalid_body");
  return value as string[];
}

function budget(value: unknown): number | undefined {
  if (value === undefined || value === null) return undefined;
  if (typeof value !== "number" || !Number.isInteger(value) || value < 1) throw new HttpError(400, "budget must be a number of new screens", "invalid_body");
  return value;
}

/** merge-roles: {into, members: [{screenId, role}], reason?} as sent (the launcher checks the screens and roles). */
function roleMerge(value: unknown): RoleMerge | undefined {
  if (value === undefined || value === null) return undefined;
  const m = value as RoleMerge;
  const member = (x: unknown) => typeof x === "object" && x !== null && typeof (x as Body).screenId === "string" && typeof (x as Body).role === "string";
  if (typeof m !== "object" || Array.isArray(m) || typeof m.into !== "string" || !Array.isArray(m.members) || !m.members.every(member) || (m.reason !== undefined && typeof m.reason !== "string")) {
    throw new HttpError(400, "merge must be {into, members: [{screenId, role}], reason?}", "invalid_body");
  }
  return { into: m.into, members: m.members.map((x) => ({ screenId: x.screenId, role: x.role })), reason: m.reason ?? "" };
}

/**
 * design and build threads: {frameIds?, platform?, device?, scope?, notes?} as sent (the launcher checks that the
 * frames exist, the device fits the platform and what each kind requires).
 */
function designArgs(value: unknown): LaunchArgs["design"] {
  if (value === undefined || value === null) return undefined;
  if (typeof value !== "object" || Array.isArray(value)) throw new HttpError(400, "design must be {frameIds?, platform?, device?, scope?, notes?}", "invalid_body");
  const d = value as Body;
  const out: NonNullable<LaunchArgs["design"]> = {};
  const frameIds = ids(d.frameIds, "design.frameIds");
  if (frameIds) out.frameIds = frameIds;
  if (d.platform !== undefined && d.platform !== null) {
    if (!(DESIGN_PLATFORMS as readonly unknown[]).includes(d.platform)) throw new HttpError(400, `design.platform must be one of ${DESIGN_PLATFORMS.join(", ")}`, "invalid_body");
    out.platform = d.platform as NonNullable<LaunchArgs["design"]>["platform"];
  }
  if (d.device === null) out.device = null;
  else if (d.device !== undefined) out.device = str(d.device, "design.device") ?? null;
  if (d.scope !== undefined && d.scope !== null) {
    if (d.scope !== "ui" && d.scope !== "full") throw new HttpError(400, "design.scope must be ui or full", "invalid_body");
    out.scope = d.scope;
  }
  const notes = str(d.notes, "design.notes");
  if (notes !== undefined) {
    if (notes.length > MAX_NOTES) throw new HttpError(400, `design.notes is longer than ${MAX_NOTES} characters`, "invalid_body");
    out.notes = notes;
  }
  return out;
}

function promptName(rc: RequestCtx): PromptName {
  const name = rc.params.name;
  if (!isPromptName(name)) throw new HttpError(404, `Unknown prompt "${name}"`, "unknown_prompt");
  return name;
}

export function registerTaskRoutes(router: Router, tasks: TasksServiceImpl, prompts: PromptsServiceImpl): void {
  const P = "/api/p/:project";
  const T = "/api/tasks/:id";

  /** The task as this viewer may see it; 404 when hidden. */
  const visible = (rc: RequestCtx, task: Task): Task => {
    const shown = tasks.forViewer(task, rc.viewer);
    if (!shown) throw new HttpError(404, "Unknown task", "unknown_task");
    return shown;
  };
  const listFor = (rc: RequestCtx, list: Task[]): Task[] => list.map((t) => tasks.forViewer(t, rc.viewer)).filter((t): t is Task => t !== null);

  router.post(`${P}/comments/:id/send`, async (rc) => {
    const project = rc.project();
    const comment = tasks.core.services.comments.get(rc.params.id);
    if (comment.projectId !== project.id) throw new HttpError(404, "Unknown comment", "unknown_comment");
    const body = await jsonBody(rc);
    return tasks.sendComment(comment.id, target(body.target), owner(rc));
  });

  router.post(`${P}/tasks`, async (rc) => {
    const project = rc.project();
    const body = await jsonBody(rc);
    const kind = body.kind as Exclude<TaskKind, "comment">;
    if (!JOB_KINDS.includes(kind)) throw new HttpError(400, `kind must be one of ${JOB_KINDS.join(", ")}`, "invalid_body");
    const attachmentIds = body.attachmentIds ?? [];
    if (!Array.isArray(attachmentIds) || attachmentIds.some((id) => typeof id !== "string")) throw new HttpError(400, "attachmentIds must be a list of ids", "invalid_body");
    // Project setup goes through the setup, which follows its init task.
    const setup = tasks.core.services.setup;
    if (kind === "init" && setup) return setup.initialize(project.id, { model: model(body.model) }, owner(rc));
    return tasks.launch(
      project.id,
      kind,
      {
        text: str(body.text, "text"),
        flowId: str(body.flowId, "flowId"),
        shotId: str(body.shotId, "shotId"),
        model: model(body.model),
        runtimeMode: runtimeMode(body.runtimeMode),
        context: parseContext(body.context),
        attachmentIds: attachmentIds as string[],
        pageId: str(body.pageId, "pageId"),
        budget: budget(body.budget),
        roles: ids(body.roles, "roles"),
        frontierIds: ids(body.frontierIds, "frontierIds"),
        merge: roleMerge(body.merge),
        design: designArgs(body.design),
      },
      owner(rc),
    );
  });

  // Project memory (owner only): what agents are told was learned about the project.
  const memoryOf = (rc: RequestCtx) => {
    const project = rc.project();
    return { file: memoryFile(tasks.core.ctx.home, project.id), secrets: () => memorySecrets(tasks.core.ctx.home, project.id, tasks.core.vars.config(project.id)) };
  };
  router.get(`${P}/memory`, (rc) => listMemory(memoryOf(rc).file));
  router.post(`${P}/memory`, async (rc) => {
    const m = memoryOf(rc);
    const body = await jsonBody(rc);
    // `vibeboard memory add --task <id>`: an agent without MCP saving what it learned.
    const taskRef = str(body.taskId, "taskId");
    const task = taskRef ? tasks.get(taskRef) : null;
    if (task && task.projectId !== rc.project().id) throw new HttpError(400, `Task ${taskRef} belongs to another project.`, "invalid_body");
    const author: Author = task ? { kind: "agent", name: `Agent of task #${task.number}` } : owner(rc);
    return addMemory(m.file, { text: body.text, author, taskId: task?.id ?? null }, m.secrets());
  });
  router.patch(`${P}/memory/:id`, async (rc) => {
    const m = memoryOf(rc);
    const body = await jsonBody(rc);
    return updateMemory(m.file, rc.params.id, body.text, m.secrets());
  });
  router.delete(`${P}/memory/:id`, (rc) => {
    removeMemory(memoryOf(rc).file, rc.params.id);
    return { ok: true };
  });

  router.get(`${P}/tasks`, (rc) => listFor(rc, tasks.list(rc.project().id, { state: states(rc) })), { access: "viewer" });
  router.get("/api/tasks", (rc) => listFor(rc, tasks.list(null, { state: states(rc) })), { access: "viewer" });
  router.get(T, (rc) => visible(rc, tasks.get(rc.params.id)), { access: "viewer" });
  router.get(`${T}/messages`, (rc) => tasks.messages(rc.params.id));
  router.get(`${T}/apply-plan`, (rc) => tasks.planApply(rc.params.id, int(rc.query.get("iteration"), "iteration")));

  router.post(`${T}/apply`, async (rc) => {
    const body = await jsonBody(rc);
    const mode = body.mode ?? "merge";
    if (mode !== "merge" && mode !== "pr") throw new HttpError(400, "mode must be merge or pr", "invalid_body");
    const files = body.files === undefined || body.files === null ? undefined : body.files;
    if (files !== undefined && (!Array.isArray(files) || files.some((f) => typeof f !== "string"))) throw new HttpError(400, "files must be a list of paths", "invalid_body");
    return tasks.apply(
      { taskId: rc.params.id, iteration: int(body.iteration, "iteration"), mode, push: body.push === true, files: files as string[] | undefined, overrideRegressions: body.overrideRegressions === true, unsigned: body.unsigned === true },
      owner(rc),
    );
  });
  router.post(`${T}/apply/retry`, async (rc) => {
    const body = await jsonBody(rc);
    return tasks.retryApply(rc.params.id, owner(rc), { unsigned: body.unsigned === true, overrideRegressions: body.overrideRegressions === true });
  });
  router.post(`${T}/branch`, async (rc) => {
    const body = await jsonBody(rc);
    return tasks.tryBranch(rc.params.id, int(body.iteration, "iteration"));
  });
  router.post(`${T}/discard`, (rc) => tasks.discard(rc.params.id, owner(rc)));
  // Stations: park a thread that waits for you (its station goes to another one, its work is kept), or bring it back.
  router.post(`${T}/park`, (rc) => tasks.parkStation(rc.params.id));
  router.post(`${T}/resume`, (rc) => tasks.resumeStation(rc.params.id));
  router.post(`${T}/heal`, async (rc) => {
    const body = await jsonBody(rc);
    return tasks.heal(rc.params.id, { text: str(body.text, "text") ?? null }, owner(rc));
  });

  router.post(`${T}/say`, async (rc) => {
    const body = await jsonBody(rc);
    await tasks.say(rc.params.id, str(body.text, "text", true) as string, owner(rc));
    return { ok: true };
  });
  router.post(`${T}/model`, async (rc) => {
    const body = await jsonBody(rc);
    const m = model(body.model);
    if (!m) throw new HttpError(400, "model is required", "invalid_body");
    return tasks.setModel(rc.params.id, m);
  });
  router.post(`${T}/runtime-mode`, async (rc) => {
    const body = await jsonBody(rc);
    const mode = runtimeMode(body.runtimeMode);
    if (!mode) throw new HttpError(400, "runtimeMode is required", "invalid_body");
    return tasks.setRuntimeMode(rc.params.id, mode);
  });
  router.post(`${T}/interrupt`, async (rc) => {
    await tasks.interrupt(rc.params.id);
    return { ok: true };
  });
  router.post(`${T}/respond`, async (rc) => {
    const body = await jsonBody(rc);
    const decision = body.decision;
    if (decision !== undefined && decision !== "approve" && decision !== "deny") throw new HttpError(400, "decision must be approve or deny", "invalid_body");
    await tasks.respond(rc.params.id, { requestId: str(body.requestId, "requestId", true) as string, decision, text: str(body.text, "text") });
    return { ok: true };
  });
  router.post(`${T}/rebase`, async (rc) => {
    const body = await jsonBody(rc);
    if (typeof body.iteration !== "number" || !Number.isInteger(body.iteration) || body.iteration < 1) throw new HttpError(400, "iteration must be a try number", "invalid_body");
    await tasks.askRebase(rc.params.id, body.iteration);
    return { ok: true };
  });
  router.post(`${T}/retry-preparation`, async (rc) => {
    await tasks.retryPreparation(rc.params.id);
    return { ok: true };
  });
  router.post(`${T}/iterations/:n/seen`, (rc) => {
    tasks.markSeen(rc.params.id, int(rc.params.n, "n"));
    return { ok: true };
  });
  // "Check other screens": the rest of the app, captured into the same try (owner only, the router's default).
  router.post(`${P}/tasks/:number/tries/:try/capture-rest`, async (rc) => {
    const project = rc.project();
    const number = int(rc.params.number, "number");
    const row = tasks.core.store.tasks(project.id).find((t) => t.number === number);
    if (!row) throw new HttpError(404, `Unknown thread #${number}`, "unknown_task");
    await tasks.captureRest(row.id, int(rc.params.try, "try"));
    return tasks.get(row.id);
  });
  // The commented page, served live from the thread's checkout (owner only: the URL is a local port).
  router.get(`${T}/live`, async (rc) => {
    const task = tasks.get(rc.params.id);
    const services = tasks.core.services;
    const shotId = rc.query.get("shot");
    if (!shotId) throw new HttpError(400, "shot is required", "invalid_query");
    const shot = services.board.shot(shotId);
    if (shot.projectId !== task.projectId) throw new HttpError(404, "Unknown shot", "unknown_shot");
    if (!services.runner.liveUrl) throw new HttpError(422, "Live view is not available here.", "live_unsupported");
    const { checkout, label } = liveCheckout(task, services.projects.get(task.projectId).root);
    const { url } = await services.runner.liveUrl(task.projectId, { checkout, app: shot.app, path: shot.urlPath });
    return { url, from: label };
  });
  router.get(`${T}/diff`, (rc) => {
    const b = rc.query.get("b");
    return tasks.applier.diff(rc.params.id, int(rc.query.get("a"), "a"), !b || b === "fork" ? "fork" : int(b, "b"));
  });

  // Prompts

  const projectId = (ref: string | null | undefined): string | undefined => (ref ? tasks.core.services.projects.get(ref).id : undefined);

  router.get("/api/prompts", (rc) => prompts.list(projectId(rc.query.get("project"))));
  router.get("/api/prompts/:name", (rc) => prompts.get(promptName(rc), projectId(rc.query.get("project"))));
  router.put("/api/prompts/:name", async (rc) => {
    const body = await jsonBody(rc);
    const scope = body.scope ?? "machine";
    if (scope !== "machine" && scope !== "project") throw new HttpError(400, "scope must be machine or project", "invalid_body");
    const text = str(body.body, "body", true) as string;
    return prompts.set(promptName(rc), text, scope, projectId(str(body.project, "project")), { model: model(body.model), runtimeMode: runtimeMode(body.runtimeMode) });
  });
  router.delete("/api/prompts/:name", (rc) => {
    const scope = rc.query.get("scope") ?? "machine";
    if (scope !== "machine" && scope !== "project") throw new HttpError(400, "scope must be machine or project", "invalid_query");
    return prompts.reset(promptName(rc), scope, projectId(rc.query.get("project")));
  });
  router.post("/api/prompts/:name/preview", async (rc) => {
    const body = await jsonBody(rc);
    const id = projectId(str(body.project, "project", true));
    return { text: await prompts.preview(promptName(rc), id as string, { commentId: str(body.commentId, "commentId"), body: str(body.body, "body") }) };
  });
}
