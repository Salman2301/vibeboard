// Board domain helpers: comment / pin state, task lookups, mentions, screen lookups.
// Pure functions over the shared types (no React).
import type { Board, BoardScreen, Comment, Id, Shot, Task, TaskState } from "../../../src/shared/types.ts";

/** Task states where the agent (or vibeboard for it) is busy. */
/** The thread number of a work page address like `work/task-12`, or null for any other page. */
export function taskOfWorkSlug(page: { kind: string; slug: string }): number | null {
  const m = page.kind === "work" ? /^task-(\d+)$/.exec(page.slug) : null;
  return m ? Number(m[1]) : null;
}

export const LIVE_TASK_STATES: readonly TaskState[] = ["waiting-t3", "sending", "preparing", "working", "needs-you", "capturing", "review", "applying"];
export const BUSY_TASK_STATES: readonly TaskState[] = ["sending", "preparing", "working", "capturing", "applying"];

export type PinState = "default" | "working" | "needs" | "try" | "error" | "offline" | "resolved" | "pending" | "rejected";

export const PIN_STATE_LABEL: Record<PinState, string> = {
  default: "Open",
  working: "T3 is working",
  needs: "Needs you",
  try: "Try ready",
  error: "Error",
  offline: "Not sent yet",
  resolved: "Resolved",
  pending: "Waiting for approval",
  rejected: "Rejected",
};

/** The task a comment follows now (the newest one that we know about). */
export function latestTask(c: Comment, tasks: Record<Id, Task>): Task | null {
  for (let i = c.taskIds.length - 1; i >= 0; i--) {
    const t = tasks[c.taskIds[i]];
    if (t) return t;
  }
  return null;
}

export function pinState(c: Comment, task: Task | null): PinState {
  if (c.approval === "pending") return "pending";
  if (c.approval === "rejected") return "rejected";
  if (c.status === "resolved") return "resolved";
  if (!task) return "default";
  switch (task.state) {
    case "sending":
    case "preparing":
    case "working":
    case "capturing":
    case "applying":
      return "working";
    case "needs-you":
      return "needs";
    case "review":
      return "try";
    case "failed":
    case "push-failed":
      return "error";
    case "waiting-t3":
      return "offline";
    default:
      return "default";
  }
}

/** Comments sidebar filters. */
export type CommentFilterId = "open" | "working" | "review" | "resolved" | "approve" | "orphaned";

export function isOrphan(c: Comment, screenIds: Set<string>): boolean {
  return c.screenId !== null && !screenIds.has(c.screenId);
}

export function hasPendingApproval(c: Comment): boolean {
  return c.approval === "pending" || c.replies.some((r) => r.approval === "pending");
}

export function matchesFilter(f: CommentFilterId, c: Comment, task: Task | null, screenIds: Set<string>): boolean {
  switch (f) {
    case "open":
      return c.status === "open" && c.approval !== "rejected" && !isOrphan(c, screenIds);
    case "working":
      return c.status === "open" && !!task && (BUSY_TASK_STATES.includes(task.state) || task.state === "needs-you" || task.state === "waiting-t3");
    case "review":
      return c.status === "open" && task?.state === "review";
    case "resolved":
      return c.status === "resolved";
    case "approve":
      return hasPendingApproval(c);
    case "orphaned":
      return isOrphan(c, screenIds);
  }
}

// ---------------------------------------------------------------- screens

/** Screen lookup by id or alias. */
export function screenIndex(board: Board | null): Map<string, BoardScreen> {
  const m = new Map<string, BoardScreen>();
  if (!board) return m;
  for (const s of board.screens) {
    m.set(s.id, s);
    for (const a of s.aliases) if (!m.has(a)) m.set(a, s);
  }
  return m;
}

/** The live task (still working or waiting for review) of a screen's open comments, if any. */
export function liveTaskForScreen(screenId: string, comments: Comment[], tasks: Record<Id, Task>): Task | null {
  let best: Task | null = null;
  for (const c of comments) {
    if (c.screenId !== screenId || c.status !== "open") continue;
    for (const id of c.taskIds) {
      const t = tasks[id];
      if (t && LIVE_TASK_STATES.includes(t.state) && (!best || t.number > best.number)) best = t;
    }
  }
  return best;
}

/**
 * The live task a pin goes to by default: the task whose try took the pinned shot ("continue" on its screenshot
 * carries on in that task), else the live task of the screen's open comments.
 */
export function liveTaskForPin(screenId: string, shot: Pick<Shot, "taskId"> | null | undefined, comments: Comment[], tasks: Record<Id, Task>): Task | null {
  const own = shot?.taskId ? tasks[shot.taskId] : undefined;
  if (own && LIVE_TASK_STATES.includes(own.state)) return own;
  return liveTaskForScreen(screenId, comments, tasks);
}

export function shotGitLabel(s: Pick<Shot, "git">): string {
  if (s.git.dirty && !s.git.committedAs) return "uncommitted";
  return (s.git.committedAs ?? s.git.head ?? "").slice(0, 7) || "unknown";
}

// ---------------------------------------------------------------- mentions

export type MentionToken =
  | { kind: "text"; text: string }
  /** device: as written after a second @ ("@home@mobile v2"), null for the screen as such. */
  | { kind: "screen"; raw: string; id: string; device: string | null; version: number | null }
  | { kind: "task"; raw: string; number: number }
  | { kind: "code"; text: string };

const MENTION_RE = /@task#(\d+)|@([a-z0-9][a-z0-9-]*)(?:@([a-z][a-z0-9-]*))?(?:\s+v(\d+)\b)?|`([^`\n]+)`/gi;

/** Split text into plain runs, @screen[@device] [vN], @task#n mentions and `code`. */
export function tokenize(text: string): MentionToken[] {
  const out: MentionToken[] = [];
  let last = 0;
  for (const m of text.matchAll(MENTION_RE)) {
    const i = m.index ?? 0;
    // A mention must not follow a word character (emails, pnpm@8, paths) nor be a scoped package (@scope/pkg).
    if (m[0].startsWith("@") && ((i > 0 && /[\w./-]/.test(text[i - 1])) || text[i + m[0].length] === "/")) continue;
    if (i > last) out.push({ kind: "text", text: text.slice(last, i) });
    if (m[1]) out.push({ kind: "task", raw: m[0], number: Number(m[1]) });
    else if (m[2]) out.push({ kind: "screen", raw: m[0], id: m[2].toLowerCase(), device: m[3] ? m[3].toLowerCase() : null, version: m[4] ? Number(m[4]) : null });
    else out.push({ kind: "code", text: m[5] });
    last = i + m[0].length;
  }
  if (last < text.length) out.push({ kind: "text", text: text.slice(last) });
  return out;
}

// ---------------------------------------------------------------- misc

export function clamp(v: number, lo: number, hi: number): number {
  return Math.max(lo, Math.min(hi, v));
}

export function truncate(s: string, n: number): string {
  return s.length > n ? `${s.slice(0, n - 1).trimEnd()}…` : s;
}

/** Last time this browser saw a comment's replies (for the unread dot). */
const SEEN_KEY = "vibeboard:seen";
let seenCache: Record<string, string> | null = null;
function seenMap(): Record<string, string> {
  if (seenCache) return seenCache;
  try {
    seenCache = JSON.parse(localStorage.getItem(SEEN_KEY) ?? "{}") as Record<string, string>;
  } catch {
    seenCache = {};
  }
  return seenCache;
}

export function isUnread(c: Comment): boolean {
  const agentReplies = c.replies.filter((r) => r.author.kind === "agent");
  if (!agentReplies.length) return false;
  const seen = seenMap()[c.id];
  // First visit: everything older than a day counts as read.
  const newest = agentReplies[agentReplies.length - 1].createdAt;
  if (!seen) return Date.now() - new Date(newest).getTime() < 6 * 3600_000;
  return newest > seen;
}

export function markSeen(c: Comment): void {
  const m = seenMap();
  const newest = c.replies.length ? c.replies[c.replies.length - 1].createdAt : c.createdAt;
  if (m[c.id] === newest) return;
  m[c.id] = newest;
  try {
    localStorage.setItem(SEEN_KEY, JSON.stringify(m));
  } catch {
    /* private mode */
  }
}

export function readLocal<T>(key: string, fallback: T): T {
  try {
    const v = localStorage.getItem(key);
    return v === null ? fallback : (JSON.parse(v) as T);
  } catch {
    return fallback;
  }
}

export function writeLocal(key: string, value: unknown): void {
  try {
    localStorage.setItem(key, JSON.stringify(value));
  } catch {
    /* private mode */
  }
}
