// Context attached to a task from the board's task bar: sections (apps), flows, screens, tasks and
// comments, turned into text blocks for the `ask` prompt plus the screenshots to attach.
import { existsSync } from "node:fs";
import { HttpError } from "../core/context.ts";
import type { Ctx } from "../core/context.ts";
import type { AppConfig } from "../shared/config.ts";
import { deviceName } from "../shared/devices.ts";
import type { Id, Project, Shot, TaskContextRef } from "../shared/types.ts";
import type { Attachment3 } from "./core.ts";
import { deviceSuffix, firstLine, short, variantWhere } from "./naming.ts";
import { deviceOf, parseVariant } from "../shared/variants.ts";

const KINDS: readonly TaskContextRef["kind"][] = ["section", "flow", "screen", "task", "comment"];
export const MAX_CONTEXT = 40;
const MAX_IMAGES = 10;

export interface ContextBlock {
  kind: TaskContextRef["kind"];
  title: string;
  text: string;
}

export interface DescribedContext {
  blocks: ContextBlock[];
  /** Screens the context points at (attached screens, plus the screens of attached flows). */
  screenIds: string[];
  /** Flows the context points at (attached flows, plus the flows of attached screens). */
  flowIds: string[];
  images: Attachment3[];
}

/** Validate a request body's `context` list: known kinds, string ids, no duplicates, capped. */
export function parseContext(value: unknown): TaskContextRef[] {
  if (value === undefined || value === null) return [];
  if (!Array.isArray(value)) throw new HttpError(400, "context must be a list of {kind, id}", "invalid_body");
  const out: TaskContextRef[] = [];
  const seen = new Set<string>();
  for (const item of value) {
    const ref = item as { kind?: unknown; id?: unknown };
    if (!ref || typeof ref !== "object" || !KINDS.includes(ref.kind as TaskContextRef["kind"]) || typeof ref.id !== "string" || !ref.id) {
      throw new HttpError(400, `context items must be {kind: ${KINDS.join(" | ")}, id}`, "invalid_body");
    }
    const key = `${ref.kind}:${ref.id}`;
    if (seen.has(key)) continue;
    seen.add(key);
    out.push({ kind: ref.kind, id: ref.id } as TaskContextRef);
  }
  if (out.length > MAX_CONTEXT) throw new HttpError(400, `Attach at most ${MAX_CONTEXT} things to a task.`, "too_much_context");
  return out;
}

/** A short title for a context item (for task titles and notes). */
export function contextTitle(ctx: Ctx, projectId: Id, ref: TaskContextRef): string {
  try {
    switch (ref.kind) {
      case "section":
        return ctx.services.projects.config(projectId).apps[ref.id]?.title ?? ref.id;
      case "flow":
        return ctx.services.board.flows(projectId).find((f) => f.id === ref.id)?.name ?? ref.id;
      case "screen":
        return `@${ref.id}`;
      case "task":
        return `task #${ctx.services.tasks.get(ref.id).number}`;
      case "comment":
        return `comment #${ctx.services.comments.get(ref.id).number}`;
    }
  } catch {
    return ref.id;
  }
}

/** Refs that point at nothing in this project are refused, so the agent never gets a dangling pointer. */
export function checkContext(ctx: Ctx, project: Project, refs: TaskContextRef[]): void {
  const { board, comments, tasks } = ctx.services;
  const flows = board.flows(project.id);
  const apps = (() => {
    try {
      return ctx.services.projects.config(project.id).apps;
    } catch {
      return {};
    }
  })();
  for (const ref of refs) {
    let ok = false;
    try {
      switch (ref.kind) {
        case "section":
          ok = ref.id in apps;
          break;
        case "flow":
          ok = flows.some((f) => f.id === ref.id);
          break;
        case "screen":
          ok = flows.some((f) => f.screenIds.includes(ref.id)) || board.shots(project.id, { screenId: ref.id }).length > 0;
          break;
        case "task":
          ok = tasks.get(ref.id).projectId === project.id;
          break;
        case "comment":
          ok = comments.get(ref.id).projectId === project.id;
          break;
      }
    } catch {
      ok = false;
    }
    if (!ok) throw new HttpError(404, `Unknown ${ref.kind} "${ref.id}" in ${project.name}.`, "unknown_context");
  }
}

/** Text blocks and images for the attached context. Items that went away since are skipped. */
export async function describeContext(ctx: Ctx, project: Project, refs: TaskContextRef[]): Promise<DescribedContext> {
  const { board, comments, tasks } = ctx.services;
  const flows = board.flows(project.id).filter((f) => !f.removedAt);
  let apps: Record<string, { title: string; platform: string; runner: string; flowsDir: string; flowStore?: string; devices?: AppConfig["devices"] }> = {};
  try {
    apps = ctx.services.projects.config(project.id).apps as typeof apps;
  } catch {
    // No readable config: sections describe themselves by id.
  }
  const out: DescribedContext = { blocks: [], screenIds: [], flowIds: [], images: [] };
  const screenIds = new Set<string>();
  const flowIds = new Set<string>();
  const image = (path: string | null | undefined, name: string) => {
    if (!path || out.images.length >= MAX_IMAGES || out.images.some((i) => i.path === path) || !existsSync(path)) return;
    out.images.push({ path, name, mime: "image/png" });
  };
  const imageOf = (hash: string | null | undefined) => (hash ? board.imagePath(project.id, hash) : null);

  for (const ref of refs) {
    try {
      switch (ref.kind) {
        case "section": {
          const app = apps[ref.id];
          const own = flows.filter((f) => f.app === ref.id);
          const failing = own.filter((f) => f.health.lastStatus === "failed" && !f.health.needsSignIn);
          const lines = [
            `Section ${app?.title ?? ref.id} (app ${ref.id}${app ? `: ${app.platform}, ${app.runner} flows in ${app.flowStore ?? app.flowsDir}/` : ""})`,
            ...own.map((f) => `  - flow ${f.name} — ${f.path}${f.screenIds.length ? `; screens ${f.screenIds.map((s) => `@${s}`).join(" ")}` : ""}${f.health.lastStatus === "failed" ? " (failing)" : ""}`),
          ];
          if (failing.length) lines.push(`  ${failing.length} of ${own.length} flows fail now.`);
          out.blocks.push({ kind: "section", title: app?.title ?? ref.id, text: lines.join("\n") });
          for (const f of own) flowIds.add(f.id);
          break;
        }
        case "flow": {
          const flow = flows.find((f) => f.id === ref.id);
          if (!flow) break;
          const h = flow.health;
          const lines = [`Flow ${flow.name} — ${flow.path} (app ${flow.app})`];
          if (flow.screenIds.length) lines.push(`  Screens, in order: ${flow.screenIds.map((s) => `@${s}`).join(" → ")}`);
          if (h.needsSignIn) lines.push(`  Waits for a sign-in: ${h.needsSignIn.message}`);
          else if (h.lastStatus === "failed" && h.failure) {
            lines.push(`  Failing at step ${h.failure.stepIndex || "?"}: ${h.failure.step}`, `  Error: ${firstLine(h.failure.message, 400)}`);
            if (h.failure.since) lines.push(`  Failing since ${short(h.failure.since)}.`);
            const path = h.failure.imageUrl ? imageOf(/images\/([0-9a-zA-Z]+)\.png/.exec(h.failure.imageUrl)?.[1]) : null;
            image(path, `${slug(flow.name)}-failure.png`);
            if (path && existsSync(path)) lines.push(`  The screen at the failure is attached as ${slug(flow.name)}-failure.png.`);
          } else if (h.lastStatus) lines.push(`  Last run: ${h.lastStatus}.`);
          if (flow.quarantined) lines.push("  Quarantined (does not block).");
          out.blocks.push({ kind: "flow", title: flow.name, text: lines.join("\n") });
          flowIds.add(flow.id);
          for (const s of flow.screenIds) screenIds.add(s);
          break;
        }
        case "screen": {
          const screen = await board.screen(project.id, ref.id);
          const flow = flows.find((f) => f.id === screen.flowId);
          const lines = [`Screen ${screen.title} (@${screen.id}) · app ${screen.app}${flow ? ` · flow ${flow.name} (${flow.path})` : ""}`];
          if (screen.route) lines.push(`  Route: ${screen.route}`);
          // Each device the screen was captured on, the app's first one first (one device: as before devices).
          const shown: [string, Shot | null][] = [["", screen.current], ...Object.entries(screen.devices).map(([d, on]): [string, Shot | null] => [d, on.current])];
          for (const [device, current] of shown) {
            // A role variant ("@member", "tablet@member") says its device and the role it was captured as.
            const on = variantWhere(deviceName(apps[screen.app], deviceOf(device)), parseVariant(device).role);
            if (!current) {
              lines.push(`  Not captured${on} yet.`);
              continue;
            }
            lines.push(`  Current version${on}: v${current.version ?? "?"}, captured from ${current.git.branch ?? "a detached HEAD"} at ${short(current.git.committedAs ?? current.git.head)}${current.git.dirty ? " with uncommitted changes" : ""}.`);
            const path = imageOf(current.imageHash);
            const file = `${screen.id}${deviceSuffix(device)}.png`;
            image(path, file);
            if (path && existsSync(path) && out.images.some((i) => i.name === file)) lines.push(`  Screenshot${on} attached as ${file}; also at ${path}`);
          }
          if (screen.badges.length) lines.push(`  Badges: ${screen.badges.join(", ")}`);
          const open = comments.list(project.id, { status: "open", approval: "approved" }).filter((c) => c.screenId === screen.id);
          for (const c of open.slice(0, 5)) lines.push(`  Open comment #${c.number} by ${c.author.name}: ${firstLine(c.text, 200)}`);
          out.blocks.push({ kind: "screen", title: screen.title, text: lines.join("\n") });
          screenIds.add(screen.id);
          if (flow) flowIds.add(flow.id);
          break;
        }
        case "task": {
          const task = tasks.get(ref.id);
          const last = task.iterations.at(-1);
          const lines = [`Task #${task.number}: ${task.title} (${task.kind}, ${task.state})`];
          if (task.branch) lines.push(`  Branch ${task.branch}${task.worktreePath ? ` in ${task.worktreePath}` : ""}; lands on ${task.targetBranch}.`);
          if (last) {
            lines.push(`  Latest try: Try ${last.n} "${last.label}" (${last.ref}, ${short(last.sha)})`);
            if (last.summary) lines.push(`  Its summary: ${firstLine(last.summary, 600)}`);
            for (const id of last.shotIds.slice(0, 2)) {
              try {
                const shot = board.shot(id);
                image(imageOf(shot.imageHash), `task-${task.number}-${shot.screenId}${deviceSuffix(shot.device)}.png`);
              } catch {
                // The shot was pruned.
              }
            }
          }
          if (task.error) lines.push(`  Error: ${firstLine(task.error, 400)}`);
          else if (task.thread?.lastError) lines.push(`  T3 error: ${firstLine(task.thread.lastError, 400)}`);
          if (task.commentIds.length) lines.push(`  Answers ${task.commentIds.map((id) => contextTitle(ctx, project.id, { kind: "comment", id })).join(", ")}.`);
          out.blocks.push({ kind: "task", title: `#${task.number} ${task.title}`, text: lines.join("\n") });
          break;
        }
        case "comment": {
          const c = comments.get(ref.id);
          const variant = parseVariant(c.device ?? "");
          let device = variant.device || null;
          if (!variant.device && c.device !== null && c.shotId) {
            try {
              device = deviceName(apps[board.shot(c.shotId).app], "");
            } catch {
              // The shot was pruned: the pin's device goes unnamed.
            }
          }
          const where = `${device ? ` (${device})` : ""}${variant.role ? ` as ${variant.role}` : ""}`;
          const lines = [`Comment #${c.number} by ${c.author.name}${c.screenId ? ` on @${c.screenId}${where}` : " (a note on the board)"} (${c.status}): ${c.text}`];
          for (const r of c.replies.filter((r) => r.approval === "approved" && r.author.kind !== "system").slice(-4)) lines.push(`  - ${r.author.name}: ${firstLine(r.text, 300)}`);
          if (c.shotId) {
            try {
              const annotated = await comments.renderAnnotated(c.id);
              image(annotated, `comment-${c.number}.png`);
            } catch {
              try {
                image(imageOf(board.shot(c.shotId).imageHash), `comment-${c.number}.png`);
              } catch {
                // The shot was pruned.
              }
            }
          }
          out.blocks.push({ kind: "comment", title: `#${c.number}`, text: lines.join("\n") });
          if (c.screenId) screenIds.add(c.screenId);
          break;
        }
      }
    } catch (error) {
      ctx.log.warn("tasks: a context item could not be described", { ref, error: error instanceof Error ? error.message : String(error) });
    }
  }
  out.screenIds = [...screenIds];
  out.flowIds = [...flowIds];
  return out;
}

const slug = (s: string): string => s.toLowerCase().replace(/[^a-z0-9]+/g, "-").replace(/^-|-$/g, "") || "flow";
