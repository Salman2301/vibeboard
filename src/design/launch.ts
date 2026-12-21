// The design canvas's two threads, as the HTTP routes and the MCP tools start them (docs/plans/design-canvas.md, "The
// threads"): Generate starts a `design` thread (the AI designer), Build a `build` thread that implements frames in the
// real code. This file checks the request and calls tasks.launch; the tasks module owns what the threads do.
import { HttpError } from "../core/context.ts";
import type { Ctx } from "../core/context.ts";
import { DESIGN_PLATFORMS, MAX_NOTES, designDevice, type DesignBuildScope, type DesignPlatform } from "../shared/design.ts";
import type { Author, Id, ModelSelection, RuntimeMode, Task } from "../shared/types.ts";
import type { DesignStore } from "./store.ts";

const RUNTIME_MODES: readonly RuntimeMode[] = ["approval-required", "auto-accept-edits", "auto", "full-access"];
/** The longest prompt Generate takes. */
export const MAX_PROMPT = 20_000;

const isObject = (v: unknown): v is Record<string, unknown> => !!v && typeof v === "object" && !Array.isArray(v);

function model(value: unknown): ModelSelection | null | undefined {
  if (value === undefined) return undefined;
  if (value === null) return null;
  const m = value as ModelSelection;
  if (!isObject(m) || typeof m.instanceId !== "string" || typeof m.model !== "string") throw new HttpError(400, "model must be {instanceId, model, options?}", "invalid_body");
  return { instanceId: m.instanceId, model: m.model, ...(Array.isArray(m.options) ? { options: m.options } : {}) };
}

function runtimeMode(value: unknown): RuntimeMode | null | undefined {
  if (value === undefined) return undefined;
  if (value === null) return null;
  if (!(RUNTIME_MODES as readonly unknown[]).includes(value)) throw new HttpError(400, `runtimeMode must be one of ${RUNTIME_MODES.join(", ")}`, "invalid_body");
  return value as RuntimeMode;
}

function idList(value: unknown, name: string): string[] | undefined {
  if (value === undefined || value === null) return undefined;
  if (!Array.isArray(value) || value.some((v) => typeof v !== "string" || !v) || value.length > 300) throw new HttpError(400, `${name} must be a list of ids`, "invalid_body");
  return [...new Set(value as string[])];
}

/** Frame ids that all exist in the project (404 names the first unknown one). */
function existingFrames(store: DesignStore, projectId: Id, ids: string[]): string[] {
  for (const id of ids) store.get(projectId, id);
  return ids;
}

/**
 * Generate: a `design` thread that draws frames for `prompt` (body: DesignGenerateBody). frameIds are frames to rework;
 * platform and device set what new frames are. Returns the task.
 */
export async function launchDesignThread(ctx: Ctx, store: DesignStore, projectId: Id, body: unknown, by: Author): Promise<Task> {
  if (!isObject(body)) throw new HttpError(400, "Expected a JSON object", "invalid_body");
  const prompt = typeof body.prompt === "string" ? body.prompt.trim() : "";
  if (!prompt) throw new HttpError(400, "Describe the screens to design.", "invalid_body");
  if (prompt.length > MAX_PROMPT) throw new HttpError(400, `The prompt is longer than ${MAX_PROMPT} characters`, "invalid_body");
  if (!(DESIGN_PLATFORMS as readonly unknown[]).includes(body.platform)) throw new HttpError(400, `platform must be one of ${DESIGN_PLATFORMS.join(", ")}`, "invalid_body");
  const platform = body.platform as DesignPlatform;
  let device: string | null = null;
  if (body.device !== undefined && body.device !== null) {
    const preset = typeof body.device === "string" ? designDevice(body.device) : null;
    if (!preset) throw new HttpError(400, "Unknown device", "invalid_body");
    device = preset.id;
  }
  const frameIds = existingFrames(store, projectId, idList(body.frameIds, "frameIds") ?? []);
  const tasks = ctx.services.tasks;
  if (!tasks) throw new HttpError(503, "Threads are not available in this daemon.", "tasks_unavailable");
  return tasks.launch(
    projectId,
    "design",
    {
      text: prompt,
      design: { frameIds, platform, device },
      model: model(body.model),
      // No runtime mode: a design thread runs in the main checkout, always approval-required (src/tasks/launch.ts).
      attachmentIds: idList(body.attachmentIds, "attachmentIds"),
    },
    by,
  );
}

/**
 * Build: a `build` thread that implements the frames (body: DesignBuildBody) in the real code, UI only or full stack.
 * Records the build on the frames (markBuilt) unless the tasks module did. Returns the task.
 */
export async function launchBuildThread(ctx: Ctx, store: DesignStore, projectId: Id, body: unknown, by: Author): Promise<Task> {
  if (!isObject(body)) throw new HttpError(400, "Expected a JSON object", "invalid_body");
  const frameIds = existingFrames(store, projectId, idList(body.frameIds, "frameIds") ?? []);
  if (!frameIds.length) throw new HttpError(400, "Pick the frames to build.", "invalid_body");
  if (body.scope !== "ui" && body.scope !== "full") throw new HttpError(400, "scope must be ui or full", "invalid_body");
  const scope = body.scope as DesignBuildScope;
  if (body.notes !== undefined && body.notes !== null && typeof body.notes !== "string") throw new HttpError(400, "notes must be text", "invalid_body");
  const notes = typeof body.notes === "string" ? body.notes.trim() : "";
  if (notes.length > MAX_NOTES) throw new HttpError(400, `The notes are longer than ${MAX_NOTES} characters`, "invalid_body");
  const tasks = ctx.services.tasks;
  if (!tasks) throw new HttpError(503, "Threads are not available in this daemon.", "tasks_unavailable");
  const task = await tasks.launch(
    projectId,
    "build",
    {
      text: notes,
      design: { frameIds, scope, notes },
      model: model(body.model),
      runtimeMode: runtimeMode(body.runtimeMode),
      attachmentIds: idList(body.attachmentIds, "attachmentIds"),
    },
    by,
  );
  const unmarked = frameIds.filter((id) => store.list(projectId).find((f) => f.id === id)?.build?.taskId !== task.id);
  if (unmarked.length && task?.id) store.markBuilt(projectId, unmarked, { taskId: task.id, taskNumber: task.number, scope, at: new Date().toISOString() });
  return task;
}
