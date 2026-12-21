// Pure helpers for TurnEndCapture: which runs make up the latest turn-end capture, and one line per run.
import { ACTIVE_RUN_STATUSES, type Run } from "../../../src/shared/types.ts";

const count = (n: number, one: string) => `${n} ${n === 1 ? one : `${one}s`}`;

/** The runs of the latest turn-end capture: they are queued together, so within a few seconds of the newest one. */
export function turnEndRuns(runs: Run[]): Run[] {
  const turnEnd = runs.filter((r) => r.trigger === "turn-end");
  if (!turnEnd.length) return [];
  const newest = Math.max(...turnEnd.map((r) => Date.parse(r.queuedAt)));
  return turnEnd.filter((r) => newest - Date.parse(r.queuedAt) < 5_000).sort((a, b) => a.app.localeCompare(b.app));
}

/** "flow 2 of 12 · auth.spec.ts · sign in", "12 flows, waiting for its turn", the first line of a failure. */
export function runLine(r: Run): string {
  const p = r.progress;
  if (r.status === "queued") return `${count(r.flowIds.length, "flow")}, waiting for its turn`;
  if (r.status === "failed" || r.status === "cancelled") return r.error?.split("\n")[0] || r.status;
  if (!ACTIVE_RUN_STATUSES.includes(r.status)) return count(r.shotIds.length, "screenshot");
  if (!p.flowId) return p.step ?? "preparing";
  const file = p.flowId.split("/").pop() ?? p.flowId;
  return [`flow ${p.flowIndex} of ${p.flowCount}`, file, p.step].filter(Boolean).join(" · ");
}

/** How many distinct apps the runs capture: one app can have several runs (one per station or flow group). */
export function appCount(runs: Run[]): number {
  return new Set(runs.map((r) => r.app)).size;
}
