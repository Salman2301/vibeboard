// Queue policy, kept pure so it is easy to test: task captures > manual > automatic,
// FIFO within a priority, and automatic runs of one app coalesce to the newest.
import type { Id, RunPriority, RunStatus, RunTrigger } from "../shared/types.ts";
import { ACTIVE_RUN_STATUSES } from "../shared/types.ts";

export const PRIORITY_RANK: Record<RunPriority, number> = { task: 0, manual: 1, auto: 2 };

const AUTO_TRIGGERS: readonly RunTrigger[] = ["commit", "uncommitted", "confirm"];

export function priorityFor(trigger: RunTrigger, taskId: Id | null | undefined, explicit?: RunPriority): RunPriority {
  if (explicit) return explicit;
  if (taskId) return "task";
  return AUTO_TRIGGERS.includes(trigger) ? "auto" : "manual";
}

/** a runs before b. */
export function outranks(a: RunPriority, b: RunPriority): boolean {
  return PRIORITY_RANK[a] < PRIORITY_RANK[b];
}

export interface QueueItem {
  id: Id;
  priority: RunPriority;
  queuedAt: string;
}

export function compareQueued(a: QueueItem, b: QueueItem): number {
  return PRIORITY_RANK[a.priority] - PRIORITY_RANK[b.priority] || a.queuedAt.localeCompare(b.queuedAt) || a.id.localeCompare(b.id);
}

export function sortQueue<T extends QueueItem>(items: readonly T[]): T[] {
  return [...items].sort(compareQueued);
}

export interface CoalesceCandidate extends QueueItem {
  projectId: Id;
  app: string;
  checkout: string;
  status: string;
  flowIds: string[];
}

/** Queued automatic runs a new automatic run for the same project, app and checkout replaces. */
export function coalescible<T extends CoalesceCandidate>(queued: readonly T[], incoming: { projectId: Id; app: string; checkout: string; priority: RunPriority }): T[] {
  if (incoming.priority !== "auto") return [];
  return queued.filter((r) => r.status === "queued" && r.priority === "auto" && r.projectId === incoming.projectId && r.app === incoming.app && r.checkout === incoming.checkout);
}

/** Union keeping order: the replaced runs' flows still need a capture. */
export function mergeFlowIds(...lists: string[][]): string[] {
  const out: string[] = [];
  for (const list of lists) for (const id of list) if (!out.includes(id)) out.push(id);
  return out;
}

export interface PendingRun extends CoalesceCandidate {
  trigger: RunTrigger;
}

/**
 * The flows of a commit recapture that no queued or running run of the same project, app and checkout covers
 * yet. Applying a try queues its own recapture (trigger "confirm") of the commit it lands; the git watcher then
 * sees the same commit and must not capture those flows a second time.
 */
export function uncoveredFlows(flowIds: readonly string[], pending: readonly PendingRun[], incoming: { projectId: Id; app: string; checkout: string }): string[] {
  // Any run not finished counts: one that left the queue a moment ago is leasing a table or starting its servers.
  const covered = new Set(pending.filter((r) => ACTIVE_RUN_STATUSES.includes(r.status as RunStatus) && r.projectId === incoming.projectId && r.app === incoming.app && r.checkout === incoming.checkout).flatMap((r) => r.flowIds));
  return flowIds.filter((id) => !covered.has(id));
}

/**
 * What a confirm recapture does to queued commit recaptures of the same project, app and checkout: a run whose
 * flows it all covers is cancelled (`cancel`), one with more keeps only the rest (`trim`, run id → flows left).
 */
export function supersededByConfirm<T extends PendingRun>(queued: readonly T[], incoming: { projectId: Id; app: string; checkout: string; flowIds: readonly string[] }): { cancel: T[]; trim: Map<Id, string[]> } {
  const mine = new Set(incoming.flowIds);
  const cancel: T[] = [];
  const trim = new Map<Id, string[]>();
  for (const r of queued) {
    if (r.status !== "queued" || r.trigger !== "commit" || r.projectId !== incoming.projectId || r.app !== incoming.app || r.checkout !== incoming.checkout) continue;
    const rest = r.flowIds.filter((id) => !mine.has(id));
    if (rest.length === 0) cancel.push(r);
    else if (rest.length < r.flowIds.length) trim.set(r.id, rest);
  }
  return { cancel, trim };
}
