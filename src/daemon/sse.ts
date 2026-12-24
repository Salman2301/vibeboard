// GET /api/events: the live event stream (Server-Sent Events). Each viewer only receives events of
// projects it may see; guests get sanitized copies without paths, logs, pids or thread internals.
import type { ReplayBus } from "../core/bus.ts";
import type { RequestCtx } from "../core/context.ts";
import type { Author, Comment, GitState, Iteration, Run, VibeBoardEvent, Task, Viewer } from "../shared/types.ts";
import { commentForViewer } from "../comments/visibility.ts";
import { scrubPaths } from "../runner/redact.ts";
import { viewerMaySee } from "./router.ts";

export const HEARTBEAT_MS = 15_000;
/** A client this far behind is dropped; it reconnects with Last-Event-ID and catches up or refetches. */
const MAX_BUFFERED_BYTES = 8 * 1024 * 1024;

export type TaskForViewer = (task: Task, viewer: Viewer) => Task | null;

/** The event as `viewer` may see it, or null when it is not for them. */
export function eventForViewer(viewer: Viewer, event: VibeBoardEvent, taskForViewer?: TaskForViewer): VibeBoardEvent | null {
  if (viewer.role === "owner") return event;
  switch (event.type) {
    case "hello":
    case "projects.changed":
      return event;
    case "board.changed":
    // No content: the client refetches the list (the same for every viewer).
    case "board.items.changed":
    case "comment.removed":
    case "task.removed":
    case "pages.changed":
    case "frontier.changed":
    // Frame ids and versions only: the client refetches what it may see.
    case "design.changed":
      return viewerMaySee(viewer, event.projectId) ? event : null;
    case "comment.updated": {
      if (!viewerMaySee(viewer, event.projectId)) return null;
      const comment = commentForGuest(viewer, event.comment);
      return comment ? { ...event, comment } : { type: "comment.removed", projectId: event.projectId, commentId: event.comment.id };
    }
    case "task.updated": {
      if (!viewerMaySee(viewer, event.projectId)) return null;
      // Fail closed when no task projection is provided: never send unfiltered private tasks to guests.
      const task = taskForViewer ? taskForViewer(event.task, viewer) : null;
      return task ? { ...event, task } : null;
    }
    case "run.updated":
      return viewerMaySee(viewer, event.projectId) ? { ...event, run: runForGuest(event.run) } : null;
    // Thread transcripts, devices, git internals, T3, the owner's inbox, sharing, settings, project setup and clones.
    case "task.message":
    case "git.changed":
    case "tables.updated":
    case "t3.status":
    case "t3.catalog":
    case "notification":
    case "share.status":
    case "settings.changed":
    case "setup.changed":
    case "clone.progress":
      return null;
    default:
      return null;
  }
}

/**
 * Guests see approved comments and replies, plus their own pending ones; never rejected ones. The same projection as
 * REST (comments/visibility.ts): authors without internals, element targets without the code behind them.
 */
export function commentForGuest(viewer: Viewer, comment: Comment): Comment | null {
  return commentForViewer(comment, viewer);
}

function authorForGuest(author: Author): Author {
  const { threadId: _threadId, ...rest } = author;
  return rest;
}

export function taskForGuest(task: Task): Task {
  return {
    ...task,
    threadId: null,
    thread: null,
    forkRef: null,
    forkSha: null,
    branch: null,
    worktreePath: null,
    setupAt: null,
    error: task.error ? "The task hit an error." : null,
    model: null,
    iterations: task.iterations.map(iterationForGuest),
    apply: null,
    pr: task.pr ? { ...task.pr, url: "", checks: null } : null,
    tableId: null,
  };
}

function iterationForGuest(it: Iteration): Iteration {
  const reasons = (list: { screenId: string; reason: string }[]) => list.map((r) => ({ ...r, reason: firstLine(r.reason) }));
  return { ...it, ref: "", sha: "", tree: "", summary: "", runIds: [], model: null, regressions: reasons(it.regressions), missing: reasons(it.missing) };
}

export function runForGuest(run: Run): Run {
  return {
    ...run,
    tableId: null,
    checkout: "",
    git: run.git ? gitForGuest(run.git) : null,
    taskId: null,
    threadId: null,
    requestedBy: authorForGuest(run.requestedBy),
    retryReasons: run.retryReasons.map(cleanGuestLine),
    error: run.error ? cleanGuestLine(run.error) : null,
    progress: { ...run.progress, step: run.progress.step ? cleanGuestLine(run.progress.step) : null },
    failure: run.failure ? { ...run.failure, step: cleanGuestLine(run.failure.step), imageUrl: null } : null,
    logTail: [],
  };
}

/** Field by field: a new GitState field (dirtySubmodules: repo paths) stays out until it is listed. */
function gitForGuest(git: GitState): GitState {
  return { checkout: "", head: git.head, branch: git.branch, tree: git.tree, dirty: git.dirty, quality: git.quality, inputs: {}, anchor: null, at: git.at };
}

function cleanGuestLine(text: string): string {
  return firstLine(scrubPaths(text));
}

/** First line of a message with absolute paths reduced to their file name. */
export function firstLine(text: string): string {
  const line = text.split("\n", 1)[0] ?? "";
  return line.replace(/(?:[A-Za-z]:)?(?:[\\/][^\\/\s:'"`()]+){2,}/g, (path) => path.split(/[\\/]/).pop() ?? "").slice(0, 300);
}

// ------------------------------------------------------------------ the stream

export interface EventStreamDeps {
  bus: ReplayBus;
  /** Re-resolves the viewer (every heartbeat): a revoked guest link or session ends the stream. */
  stillValid(): boolean;
  /** Projects a task event for a guest viewer (returns null when hidden). */
  taskForViewer?: TaskForViewer;
  /** Called with a close function so the daemon can end every stream on shutdown. */
  track(close: () => void): () => void;
  heartbeatMs?: number;
}

export function serveEvents(rc: RequestCtx, deps: EventStreamDeps): void {
  const { req, res, viewer } = rc;
  // Last-Event-ID (the browser's own retry) or ?since=<seq> (the web app's reconnect after a backoff).
  const lastEventId = parseLastEventId(req.headers["last-event-id"] ?? rc.query.get("since") ?? rc.query.get("lastEventId"));

  res.writeHead(200, {
    "content-type": "text/event-stream; charset=utf-8",
    "cache-control": "no-cache, no-transform",
    connection: "keep-alive",
    "x-accel-buffering": "no",
  });
  req.socket.setNoDelay(true);
  req.socket.setKeepAlive(true);

  let closed = false;
  let unsubscribe = () => {};
  let untrack = () => {};
  let heartbeat: ReturnType<typeof setInterval> | undefined;
  const close = () => {
    if (closed) return;
    closed = true;
    clearInterval(heartbeat);
    unsubscribe();
    untrack();
    if (!res.writableEnded) res.end();
  };
  const write = (chunk: string) => {
    if (closed) return;
    res.write(chunk);
    if (res.writableLength > MAX_BUFFERED_BYTES) close();
  };
  const send = (event: VibeBoardEvent, seq: number | null) => {
    const visible = eventForViewer(viewer, event, deps.taskForViewer);
    if (visible) write(formatEvent(visible, seq));
  };

  write("retry: 3000\n\n");
  const backlog = lastEventId === null ? null : deps.bus.since(lastEventId);
  // Fresh start or a gap: the hello carries the current seq (the client refetches). Resume: the
  // replayed events carry their own ids. All of this is synchronous, so no live event can interleave.
  const resumed = backlog?.complete === true;
  send({ type: "hello", viewer, seq: deps.bus.lastSeq }, resumed ? null : deps.bus.lastSeq);
  if (resumed) for (const { event, seq } of backlog!.events) send(event, seq);
  if (closed) return;

  unsubscribe = deps.bus.subscribe((event, seq) => send(event, seq));
  untrack = deps.track(close);
  heartbeat = setInterval(() => {
    if (!deps.stillValid()) close();
    else write(`: ping\n\n`);
  }, deps.heartbeatMs ?? HEARTBEAT_MS);
  heartbeat.unref();
  req.on("close", close);
  res.on("error", close);
}

export function formatEvent(event: VibeBoardEvent, seq: number | null): string {
  const id = seq === null ? "" : `id: ${seq}\n`;
  return `${id}data: ${JSON.stringify(event)}\n\n`;
}

function parseLastEventId(value: string | string[] | null | undefined): number | null {
  const raw = Array.isArray(value) ? value[0] : value;
  if (!raw || !/^\d+$/.test(raw.trim())) return null;
  const n = Number(raw.trim());
  return Number.isSafeInteger(n) ? n : null;
}
