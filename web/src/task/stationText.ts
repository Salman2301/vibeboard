// The station line of a thread as text (pure, so the unit tests can run it): the daemon's Task.station when it
// sent one, else a line derived from the task's state (an older daemon). Station.tsx renders it.
import type { StationPhase, TaskStation } from "../../../src/shared/station.ts";
import type { Task } from "../../../src/shared/types.ts";

/** Phases where something is going on: the working dot pulses and the line shows the elapsed time. */
export const BUSY_PHASES: readonly StationPhase[] = ["starting", "working", "queued", "preparing", "capturing"];

/** The line's elapsed part: "45s", "2m", "1h 5m". */
export function shortElapsed(ms: number): string {
  if (!Number.isFinite(ms) || ms < 0) return "0s";
  const s = Math.floor(ms / 1000);
  if (s < 60) return `${s}s`;
  const m = Math.floor(s / 60);
  if (m < 60) return `${m}m`;
  return `${Math.floor(m / 60)}h ${m % 60}m`;
}

/** The footer's elapsed part, with seconds: "45s", "3m 12s", "1h 5m". */
export function longElapsed(ms: number): string {
  if (!Number.isFinite(ms) || ms < 0) return "0s";
  const s = Math.floor(ms / 1000);
  if (s < 3600 && s >= 60) return `${Math.floor(s / 60)}m ${s % 60}s`;
  return shortElapsed(ms);
}

const firstLine = (text: string | null | undefined): string => (text ?? "").split("\n").map((l) => l.trim()).find(Boolean) ?? "";

const at = (iso: string | null | undefined): number | null => {
  const t = iso ? Date.parse(iso) : NaN;
  return Number.isFinite(t) ? t : null;
};

function derived(phase: StationPhase, text: string, since: number | null): TaskStation {
  return { phase, text, since, table: null, queuePosition: null, warm: null, localEnv: "off", action: null };
}

/**
 * The thread's station: Task.station when the daemon computes it (null = nothing to say), else one derived from
 * the state, so an older daemon still shows "Working" and "Capturing the try".
 */
export function stationOf(task: Task): TaskStation | null {
  if (task.station !== undefined) return task.station;
  const startedAt = at(task.thread?.startedAt) ?? at(task.updatedAt);
  switch (task.state) {
    case "waiting-t3":
      return derived("queued", "Waiting for T3", null);
    case "sending":
      return derived("starting", "Starting the thread", at(task.createdAt));
    case "preparing":
      return derived("preparing", "Preparing the worktree", at(task.createdAt));
    case "working": {
      const what = task.thread?.activity;
      return derived("working", what ? `Working · ${what}` : "Working", startedAt);
    }
    case "capturing":
      return derived("capturing", "Capturing the try", at(task.updatedAt));
    case "applying":
      return derived("preparing", `Applying try ${task.apply?.iteration ?? ""}`.trim(), at(task.apply?.createdAt));
    case "needs-you":
      return derived("idle", "Waiting on you", null);
    case "failed":
      return derived("failed", firstLine(task.error ?? task.thread?.lastError) || "Failed", null);
    default:
      return null;
  }
}

/** The one line: the station's text, with the elapsed time while it is busy ("Working · 2m"). */
export function stationLine(station: TaskStation | null, now: number): string {
  if (!station) return "";
  const text = station.text.trim();
  if (!BUSY_PHASES.includes(station.phase) || station.since == null) return text;
  return `${text} · ${shortElapsed(now - station.since)}`;
}

/** Whether the thread is doing something right now (the dot pulses). */
export function isBusy(task: Task): boolean {
  const st = stationOf(task);
  return !!st && BUSY_PHASES.includes(st.phase);
}

/** The conversation's footer while the agent works: "Working · 3m 12s · editing src/x.tsx"; null otherwise. */
export function activityLine(task: Task, now: number): string | null {
  if (task.thread?.state !== "working" && task.state !== "working") return null;
  const st = task.station;
  const since = st?.phase === "working" && st.since != null ? st.since : (at(task.thread?.startedAt) ?? null);
  const parts = ["Working"];
  if (since != null) parts.push(longElapsed(now - since));
  const what = task.thread?.activity;
  if (what) parts.push(what);
  return parts.join(" · ");
}
