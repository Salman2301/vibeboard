// Pure helpers behind T3Service's commands: deterministic ids, payload mapping and result reading.
// No I/O here, so the service only does wiring.
import { createHash } from "node:crypto";
import { HttpError } from "../core/context.ts";
import type { PrDetail, ThreadMessage } from "../shared/types.ts";
import { T3Error } from "./errors.ts";
import type {
  WireGitActionEvent,
  WireLaunchEditorInput,
  WirePullRequestChecks,
  WirePullRequestSummary,
  WireRepositoryIdentity,
  WireServerConfig,
  WireThreadProjection,
  WireTranscript,
  WireTurnItem,
  WireWorkspaceStrategy,
} from "./wire.ts";

/** Image types T3 hands to providers as images (others go as files). */
export const IMAGE_MIME_TYPES: readonly string[] = ["image/gif", "image/jpeg", "image/png", "image/webp"];
export const MAX_IMAGE_BYTES = 10 * 1024 * 1024;
export const MAX_FILE_BYTES = 50 * 1024 * 1024;

/**
 * A UUID-shaped id derived from a stable key, so a retried launch or message reuses the same thread and
 * message ids (T3 replays a command whose id it already accepted instead of applying it twice).
 */
export function derivedId(namespace: string, key: string): string {
  const hex = createHash("sha256").update(`vibeboard:${namespace}:${key}`).digest("hex");
  // Version 8 (custom) / RFC 4122 variant, so nothing mistakes it for a random v4.
  const variant = ((parseInt(hex[16], 16) & 0x3) | 0x8).toString(16);
  return `${hex.slice(0, 8)}-${hex.slice(8, 12)}-8${hex.slice(13, 16)}-${variant}${hex.slice(17, 20)}-${hex.slice(20, 32)}`;
}

export type LaunchWorkspace = { type: "root" } | { type: "worktree"; baseRef: string; branch: string } | { type: "existing_worktree"; worktreePath: string; branch?: string };

export function workspaceStrategy(ws: LaunchWorkspace): WireWorkspaceStrategy {
  switch (ws.type) {
    case "root":
      return { type: "root" };
    case "worktree":
      // startFromOrigin defaults to an environment preference (often true): vibeboard forks from local commits.
      return { type: "worktree", baseRef: ws.baseRef, branch: ws.branch, startFromOrigin: false };
    case "existing_worktree":
      return ws.branch ? { type: "existing_worktree", worktreePath: ws.worktreePath, branch: ws.branch } : { type: "existing_worktree", worktreePath: ws.worktreePath };
  }
}

function itemText(item: WireTurnItem): string {
  if (typeof item.text === "string") return item.text;
  if (typeof item.markdown === "string") return item.markdown;
  if (typeof item.message === "string") return item.message;
  if (typeof item.failure?.message === "string") return item.failure.message;
  return "";
}

const ROLE_BY_ITEM: Record<string, ThreadMessage["role"]> = {
  user_message: "user",
  assistant_message: "assistant",
  proposed_plan: "assistant",
  error: "system",
  system_notice: "system",
};

/** The conversation as messages: user and assistant text, proposed plans, errors and notices; tool activity is left out. */
export function messagesFromTranscript(transcript: WireTranscript): ThreadMessage[] {
  const messages: ThreadMessage[] = [];
  const entries = [...transcript.items].sort((a, b) => a.position - b.position);
  for (const { item } of entries) {
    const role = ROLE_BY_ITEM[item.type];
    if (!role) continue;
    const text = itemText(item);
    if (!text.trim()) continue;
    messages.push({
      id: item.messageId ?? item.id,
      role,
      text,
      createdAt: item.startedAt ?? item.updatedAt,
      streaming: item.streaming === true || item.status === "in_progress" || item.status === "running",
    });
  }
  return messages;
}

/** Items that are the conversation, a plan, a request to the person or a failure: not tool activity. */
const NOT_TOOL_ITEMS = new Set(["user_message", "assistant_message", "proposed_plan", "error", "system_notice", "user_input_request", "approval_request", "reasoning", "thinking"]);
const TOOL_TITLE_FIELDS = ["title", "label", "summary", "detail", "description", "command", "name"] as const;

/**
 * What the agent does right now: the title of the thread's last tool item (one line, 80 characters at most), or
 * null when it has run none or the projection names none. A running item wins over a finished one that is newer.
 */
export function lastToolActivity(items: readonly WireTurnItem[]): string | null {
  const tools = items.filter((i) => !NOT_TOOL_ITEMS.has(i.type));
  const running = tools.filter((i) => i.status === "in_progress" || i.status === "running");
  const pool = running.length ? running : tools;
  const last = [...pool].sort((a, b) => (a.updatedAt < b.updatedAt ? -1 : a.updatedAt > b.updatedAt ? 1 : 0)).at(-1);
  if (!last) return null;
  for (const field of TOOL_TITLE_FIELDS) {
    const value = last[field];
    if (typeof value !== "string") continue;
    const line = value.split("\n").map((l) => l.trim()).find(Boolean);
    if (line) return line.length > 80 ? `${line.slice(0, 79)}…` : line;
  }
  return null;
}

function firstLine(text: string | undefined, max = 240): string | null {
  if (!text) return null;
  const line = text
    .split("\n")
    .map((l) => l.replace(/^#+\s*/, "").trim())
    .find(Boolean);
  if (!line) return null;
  return line.length > max ? `${line.slice(0, max - 1)}…` : line;
}

function requestItem(projection: WireThreadProjection, requestId: string): WireTurnItem | null {
  const items = projection.turnItems.filter((i) => i.requestId === requestId && (i.type === "user_input_request" || i.type === "approval_request"));
  return items[items.length - 1] ?? null;
}

/** The active proposed plan (the one T3 shows an Implement button for). */
export function activePlan(projection: WireThreadProjection): { id: string; markdown: string | null } | null {
  const plans = projection.plans.filter((p) => p.kind === "proposed_plan" && p.status === "active");
  const plan = plans[plans.length - 1];
  return plan ? { id: plan.id, markdown: typeof plan.markdown === "string" ? plan.markdown : null } : null;
}

/** One line saying what the agent waits on: the question(s), the approval prompt, or the plan's heading. */
export function pendingSummary(projection: WireThreadProjection, requestId: string, isPlan: boolean): string | null {
  if (isPlan) {
    const plan = activePlan(projection);
    const item = projection.turnItems.filter((i) => i.type === "proposed_plan").pop();
    return firstLine(plan?.markdown ?? item?.markdown ?? undefined);
  }
  const item = requestItem(projection, requestId);
  if (!item) return null;
  if (item.type === "user_input_request") return firstLine((item.questions ?? []).map((q) => q.question).join(" · "));
  return firstLine(item.prompt ?? (typeof item.requestKind === "string" ? `Approve ${item.requestKind.replace(/_/g, " ")}` : undefined));
}

/**
 * Answers for a question request: the same text for every question (T3 maps a text that equals an
 * option's label or value to that option, anything else to a custom answer). Null when it is not a question.
 */
export function questionAnswers(projection: WireThreadProjection, requestId: string, text: string): Record<string, string> | null {
  const item = requestItem(projection, requestId);
  if (!item || item.type !== "user_input_request") return null;
  const answers: Record<string, string> = {};
  for (const q of item.questions ?? []) answers[q.id] = text;
  return answers;
}

/** The run whose workspace preparation failed (prepared-run.retry repeats it). */
export function failedPreparationRun(projection: WireThreadProjection): string | null {
  const failed = projection.runs.filter((r) => r.status === "failed" && r.workspacePreparation !== undefined);
  return failed[failed.length - 1]?.id ?? null;
}

/** git.runStackedAction's events → the PR it created or found; throws when the action failed. */
export function pullRequestFromGitEvents(events: unknown[]): { url: string | null; number: number | null } {
  const typed = events as WireGitActionEvent[];
  const failed = typed.find((e) => e?.kind === "action_failed");
  if (failed && failed.kind === "action_failed") {
    throw new T3Error("t3_rejected", `T3 could not commit, push and open the PR${failed.phase ? ` (${failed.phase})` : ""}: ${failed.message}`);
  }
  const finished = typed.find((e) => e?.kind === "action_finished");
  if (!finished || finished.kind !== "action_finished") throw new T3Error("t3_failed", "T3 ended the git action without a result");
  const pr = finished.result.pr;
  return { url: typeof pr?.url === "string" ? pr.url : null, number: typeof pr?.number === "number" ? pr.number : null };
}

// ------------------------------------------------------------------ editors, refs and pull requests

const FILE_MANAGER = "file-manager";

/**
 * shell.openInEditor's input. The editor defaults to the first available one that is not the file manager
 * (the file manager when revealing); the line rides on the path as `path:line`, which the file manager ignores.
 */
export function editorLaunch(path: string, opts: { editor?: string; line?: number; reveal?: boolean }, config: Pick<WireServerConfig, "availableEditors" | "shellRevealInFileManager"> | null): WireLaunchEditorInput {
  const available = config?.availableEditors ?? [];
  if (opts.editor && available.length > 0 && !available.includes(opts.editor)) {
    throw new HttpError(400, `T3 cannot open files in "${opts.editor}" (available: ${available.join(", ")}).`, "unknown_editor");
  }
  if (opts.reveal) {
    if (!available.includes(FILE_MANAGER) || config?.shellRevealInFileManager !== true) {
      throw new T3Error("t3_rejected", "This T3 cannot reveal files in the file manager.");
    }
    return { cwd: path, editor: FILE_MANAGER, reveal: true };
  }
  const editor = opts.editor ?? available.find((e) => e !== FILE_MANAGER) ?? available[0];
  if (!editor) throw new T3Error("t3_rejected", "T3 found no editor to open files in.");
  const line = opts.line && Number.isInteger(opts.line) && opts.line > 0 && editor !== FILE_MANAGER ? `:${opts.line}` : "";
  return { cwd: `${path}${line}`, editor };
}

/** "owner/name" as PullRequestRef.repository wants it: T3's display name, else owner/name, else the key's path. */
export function repositoryName(identity: WireRepositoryIdentity | null | undefined): string | null {
  if (!identity) return null;
  if (identity.displayName) return identity.displayName;
  if (identity.owner && identity.name) return `${identity.owner}/${identity.name}`;
  const path = identity.canonicalKey.split("/").slice(1).join("/");
  return path.includes("/") ? path : null;
}

/** Checks in T3's status words → one state: any failure fails, else any pending is pending; none → null. */
export function checksStateOf(statuses: string[]): PrDetail["checks"]["state"] {
  if (statuses.length === 0) return null;
  if (statuses.some((s) => s === "failure" || s === "cancelled" || s === "action-required")) return "failing";
  if (statuses.some((s) => s === "pending")) return "pending";
  return "passing";
}

/** pullRequests.summary + pullRequests.checks → PrDetail. `canWrite`: vibeboard may run PR actions through T3. */
export function prDetailFromWire(summary: WirePullRequestSummary, checks: WirePullRequestChecks | null, canWrite: boolean): PrDetail {
  const items = (checks?.checks ?? []).map((c) => ({ name: c.name, status: c.status, url: c.url ?? null }));
  return {
    number: summary.number,
    url: summary.url,
    title: summary.title,
    state: summary.state,
    draft: summary.isDraft === true,
    headBranch: summary.headBranch || null,
    baseBranch: summary.baseBranch || null,
    checks: { state: summary.checksState ?? checksStateOf(items.map((i) => i.status)), items },
    reviewDecision: summary.reviewDecision ?? null,
    mergeable: summary.mergeability ?? null,
    additions: summary.additions ?? null,
    deletions: summary.deletions ?? null,
    changedFiles: summary.changedFiles ?? null,
    source: "t3",
    canMerge: canWrite && summary.state === "open",
  };
}
