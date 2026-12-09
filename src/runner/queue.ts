// Queue policy, kept pure so it is easy to test: task captures > manual > automatic,
// FIFO within a priority, and automatic runs of one app coalesce to the newest.
import type { Id, RunPriority, RunTrigger } from "../shared/types.ts";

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
