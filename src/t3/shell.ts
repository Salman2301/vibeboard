// The live mirror of T3's shell (projects + threads) fed by the HTTP snapshot and subscribeShell, the
// ThreadInfo summary of each thread, and turn-end detection.
import type { ModelSelection, ThreadInfo, ThreadState } from "../shared/types.ts";
import { normalizeSelection } from "./catalog.ts";
import { TERMINAL_RUN_STATUSES, type WireProjectShell, type WireShellSnapshot, type WireShellStreamItem, type WireThreadShell } from "./wire.ts";

export interface SummarizeContext {
  label(sel: ModelSelection | null): string | null;
  link(threadId: string): string | null;
  /** Extra detail fetched for the current pending request (question text, plan heading). */
  pendingSummary?(threadId: string, requestId: string): string | null;
  /** The title of the thread's last tool item while it works ("editing src/x.tsx"), fetched from the transcript projection. */
  activity?(threadId: string): string | null;
}

const IN_FLIGHT_STATUSES = ["preparing", "starting", "running", "waiting"];

/** The flow board's rule: an explicit override wins, else settledAt newer than any unsettle. */
export function isSettled(t: Pick<WireThreadShell, "settledOverride" | "settledAt" | "unsettledAt">): boolean {
  if (t.settledOverride === "settled") return true;
  if (t.settledOverride === "active") return false;
  return !!t.settledAt && (!t.unsettledAt || t.settledAt > t.unsettledAt);
}

/** needs > working > error > stopped > done > idle. */
export function threadState(t: WireThreadShell): ThreadState {
  if (t.pendingRuntimeRequest || t.hasActionableProposedPlan) return "needs";
  if (t.activeRunId || IN_FLIGHT_STATUSES.includes(t.status)) return "working";
  if (t.status === "failed") return "error";
  if (t.status === "interrupted" || t.status === "cancelled" || t.status === "rolled_back") return "stopped";
  if (t.latestRunCompletedAt || t.status === "completed") return "done";
  return "idle";
}

/** The plan as a pending request, so it can be answered like an approval (respond(threadId, "plan", …)). */
export const PLAN_REQUEST_ID = "plan";

function pullRequestUrl(t: WireThreadShell): string | null {
  const links = (t.pullRequests ?? []).filter((p) => p.source !== "stack-dismissed");
  const latest = links.sort((a, b) => (a.linkedAt < b.linkedAt ? 1 : -1))[0];
  return latest?.url ?? t.linkedPullRequest?.url ?? t.branchPullRequest?.url ?? null;
}

export function summarize(t: WireThreadShell, ctx: SummarizeContext, archived = false): ThreadInfo {
  const model = normalizeSelection(t.modelSelection);
  const state = threadState(t);
  let pendingRequest: ThreadInfo["pendingRequest"] = null;
  if (t.pendingRuntimeRequest) {
    const r = t.pendingRuntimeRequest;
    pendingRequest = { id: r.id, kind: r.kind, createdAt: r.createdAt, summary: ctx.pendingSummary?.(t.id, r.id) ?? null };
  } else if (t.hasActionableProposedPlan) {
    pendingRequest = { id: PLAN_REQUEST_ID, kind: "plan", createdAt: t.latestRunCompletedAt ?? t.updatedAt, summary: ctx.pendingSummary?.(t.id, PLAN_REQUEST_ID) ?? null };
  }
  return {
    threadId: t.id,
    title: t.title || null,
    state,
    settled: isSettled(t),
    archived: archived || !!t.archivedAt,
    model,
    modelLabel: ctx.label(model),
    runtimeMode: t.runtimeMode ?? null,
    branch: t.branch ?? null,
    worktreePath: t.worktreePath ?? null,
    activeRunId: t.activeRunId ?? null,
    lastError: state === "error" ? (t.lastError ?? "The run failed.") : (t.lastError ?? null),
    latestMessage: t.latestVisibleMessage ? { role: t.latestVisibleMessage.role, text: t.latestVisibleMessage.text, updatedAt: t.latestVisibleMessage.updatedAt, id: t.latestVisibleMessage.id } : null,
    activity: state === "working" ? (ctx.activity?.(t.id) ?? null) : null,
    pendingRequest,
    hasProposedPlan: t.hasActionableProposedPlan === true,
    interactionMode: t.interactionMode ?? null,
    pullRequestUrl: pullRequestUrl(t),
    link: ctx.link(t.id),
    startedAt: t.activityRunStartedAt ?? t.latestRunStartedAt ?? null,
    doneAt: t.latestRunCompletedAt ?? null,
  };
}

export interface RunEnd {
  threadId: string;
  runId: string;
  /** A terminal run status, or null when the shell does not say (the caller looks the run up). */
  status: string | null;
}

/** Did a run end between two shells of the same thread? */
export function endedRun(prev: WireThreadShell | null, next: WireThreadShell): RunEnd | null {
  const terminal = TERMINAL_RUN_STATUSES.includes(next.status);
  if (prev?.activeRunId && prev.activeRunId !== next.activeRunId) {
    const known = terminal && (next.latestRunId === prev.activeRunId || !next.activeRunId);
    return { threadId: next.id, runId: prev.activeRunId, status: known ? next.status : null };
  }
  const completedChanged = !!next.latestRunCompletedAt && next.latestRunCompletedAt !== (prev?.latestRunCompletedAt ?? null);
  if (!next.activeRunId && next.latestRunId && completedChanged && terminal) return { threadId: next.id, runId: next.latestRunId, status: next.status };
  return null;
}

interface Entry {
  shell: WireThreadShell;
  info: ThreadInfo;
  archived: boolean;
}

export interface ShellEvents {
  thread(info: ThreadInfo, previous: ThreadInfo | null): void;
  runEnded(end: RunEnd): void;
}

const MAX_REMEMBERED_RUNS = 5_000;

export class ShellState {
  sequence = -1;
  /** An authoritative snapshot has been applied. */
  loaded = false;
  readonly projects = new Map<string, WireProjectShell>();
  private readonly threads = new Map<string, Entry>();
  private readonly endedRuns = new Set<string>();
  private readonly ctx: SummarizeContext;
  private readonly events: ShellEvents;

  constructor(ctx: SummarizeContext, events: ShellEvents) {
    this.ctx = ctx;
    this.events = events;
  }

  thread(threadId: string): ThreadInfo | null {
    return this.threads.get(threadId)?.info ?? null;
  }

  shell(threadId: string): WireThreadShell | null {
    return this.threads.get(threadId)?.shell ?? null;
  }

  /** Most recently updated first. */
  allThreads(): ThreadInfo[] {
    return recentFirst([...this.threads.values()]);
  }

  threadsOfProject(t3ProjectId: string): ThreadInfo[] {
    return recentFirst([...this.threads.values()].filter((e) => e.shell.projectId === t3ProjectId));
  }

  /** Replace everything with an authoritative snapshot (HTTP, or a stream snapshot frame without enrichment roots). */
  applySnapshot(snapshot: WireShellSnapshot): void {
    const firstLoad = !this.loaded;
    this.projects.clear();
    for (const p of snapshot.projects) this.projects.set(p.id, p);
    const seen = new Set<string>();
    for (const t of snapshot.threads) {
      seen.add(t.id);
      this.upsert(t, false, firstLoad);
    }
    for (const t of snapshot.archivedThreads ?? []) {
      seen.add(t.id);
      this.upsert(t, true, firstLoad);
    }
    for (const id of [...this.threads.keys()]) if (!seen.has(id)) this.threads.delete(id);
    this.sequence = snapshot.snapshotSequence;
    this.loaded = true;
  }

  /** One subscribeShell item. Items at or below the current sequence are duplicates and ignored. */
  applyItem(item: WireShellStreamItem): void {
    if (item.kind === "synchronized") return;
    if (item.kind === "snapshot") {
      if (item.resolvedRepositoryIdentityRoots !== undefined) {
        // A projects-only enrichment frame: merge, never drop threads.
        for (const p of item.snapshot.projects) this.projects.set(p.id, p);
        return;
      }
      this.applySnapshot(item.snapshot);
      return;
    }
    if (item.sequence <= this.sequence) return;
    this.sequence = item.sequence;
    switch (item.kind) {
      case "project.updated":
        this.projects.set(item.project.id, item.project);
        return;
      case "project.removed":
        this.projects.delete(item.projectId);
        return;
      case "thread.updated":
        this.upsert(item.thread, item.location === "archive", false);
        return;
      case "thread.removed":
        this.threads.delete(item.threadId);
        return;
    }
  }

  /** Recompute every summary (the catalog or environment changed) and report the ones that differ. */
  refresh(threadId?: string): void {
    const ids = threadId ? [threadId] : [...this.threads.keys()];
    for (const id of ids) {
      const entry = this.threads.get(id);
      if (!entry) continue;
      const info = summarize(entry.shell, this.ctx, entry.archived);
      if (sameInfo(info, entry.info)) continue;
      const previous = entry.info;
      entry.info = info;
      this.events.thread(info, previous);
    }
  }

  /** Mark a run as reported, so a later shell update cannot report it again. */
  claimRun(runId: string): boolean {
    if (this.endedRuns.has(runId)) return false;
    this.endedRuns.add(runId);
    if (this.endedRuns.size > MAX_REMEMBERED_RUNS) this.endedRuns.delete(this.endedRuns.values().next().value as string);
    return true;
  }

  private upsert(shell: WireThreadShell, archived: boolean, initial: boolean): void {
    if (shell.deletedAt) {
      this.threads.delete(shell.id);
      return;
    }
    const entry = this.threads.get(shell.id) ?? null;
    const info = summarize(shell, this.ctx, archived);
    this.threads.set(shell.id, { shell, info, archived });
    if (!entry || !sameInfo(info, entry.info)) this.events.thread(info, entry?.info ?? null);
    // History in the first snapshot is not news; afterwards, a thread we never saw may still have just finished.
    if (initial) {
      if (shell.latestRunId && !shell.activeRunId) this.claimRun(shell.latestRunId);
      return;
    }
    const end = endedRun(entry?.shell ?? null, shell);
    if (end && this.claimRun(end.runId)) this.events.runEnded(end);
  }
}

function recentFirst(entries: Entry[]): ThreadInfo[] {
  return entries.sort((a, b) => (a.shell.updatedAt < b.shell.updatedAt ? 1 : a.shell.updatedAt > b.shell.updatedAt ? -1 : 0)).map((e) => e.info);
}

function sameInfo(a: ThreadInfo, b: ThreadInfo): boolean {
  return JSON.stringify(a) === JSON.stringify(b);
}
