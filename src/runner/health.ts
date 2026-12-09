// Flow health from a flow's recent results (newest first): pass rate over the last 10,
// flakiness, consecutive failures and the current failure with the commit it began at.
import type { FlowHealth, ISODate, RunStatus } from "../shared/types.ts";

export interface FlowFailure {
  step: string;
  stepIndex: number;
  stepCount: number | null;
  imageUrl: string | null;
  message: string;
}

export interface FlowResult {
  runId: string;
  /** skipped: the run yielded before reaching this flow. */
  status: "passed" | "failed" | "cancelled" | "skipped";
  /** Passed only after a device-recovery retry. */
  retried: boolean;
  inputsKey: string | null;
  head: string | null;
  at: ISODate;
  failure: FlowFailure | null;
  /** The capture device it ran on, as stored ("" or absent: the app's primary device, or an app without devices). */
  device?: string;
}

const WINDOW = 10;

/**
 * A flow's health over its devices: each device's results count on their own (a flow can pass on desktop
 * and fail on mobile), then the worst wins: the lowest pass rate, the longest failure streak, the newest
 * current failure (its step names the device), flaky on any. `devices` limits it to the app's devices.
 */
export function healthOf(results: readonly FlowResult[], devices?: readonly string[]): FlowHealth {
  const byDevice = new Map<string, FlowResult[]>();
  for (const r of results) {
    const device = r.device ?? "";
    if (devices && !devices.includes(device)) continue;
    byDevice.set(device, [...(byDevice.get(device) ?? []), r]);
  }
  if (byDevice.size <= 1) return computeHealth([...byDevice.values()][0] ?? []);
  const each = [...byDevice.values()].map(computeHealth);
  const newest = (a: string | null, b: string | null) => (a ?? "") >= (b ?? "");
  const latest = each.reduce((a, b) => (newest(a.lastRunAt, b.lastRunAt) ? a : b));
  const failing = each.filter((h) => h.failure).sort((a, b) => (newest(a.lastRunAt, b.lastRunAt) ? -1 : 1));
  const rates = each.map((h) => h.passRate).filter((r): r is number => r !== null);
  return {
    lastRunId: latest.lastRunId,
    // Failing while any device's own latest result failed, whether or not it was in the newest run.
    lastStatus: each.some((h) => h.lastStatus === "failed") ? "failed" : latest.lastStatus,
    lastRunAt: latest.lastRunAt,
    passRate: rates.length ? Math.min(...rates) : null,
    flaky: each.some((h) => h.flaky),
    failure: failing[0]?.failure ?? null,
    consecutiveFailures: Math.max(...each.map((h) => h.consecutiveFailures)),
    needsSignIn: null,
  };
}

export function computeHealth(results: readonly FlowResult[]): FlowHealth {
  const ran = results.filter((r) => r.status !== "skipped");
  const latest = ran[0] ?? null;
  const finished = ran.filter((r) => r.status === "passed" || r.status === "failed").slice(0, WINDOW);
  const passes = finished.filter((r) => r.status === "passed").length;
  let consecutiveFailures = 0;
  while (consecutiveFailures < finished.length && finished[consecutiveFailures].status === "failed") consecutiveFailures++;
  const current = finished[0]?.status === "failed" ? finished[0] : null;
  const streakStart = consecutiveFailures > 0 ? finished[consecutiveFailures - 1] : null;
  return {
    lastRunId: latest?.runId ?? null,
    lastStatus: (latest?.status as RunStatus | undefined) ?? null,
    lastRunAt: latest?.at ?? null,
    passRate: finished.length ? passes / finished.length : null,
    flaky: isFlaky(finished),
    failure:
      current && current.failure
        ? { ...current.failure, since: streakStart?.head ?? current.head ?? null }
        : current
          ? { step: "unknown step", stepIndex: 0, stepCount: null, imageUrl: null, message: "The flow failed.", since: streakStart?.head ?? null }
          : null,
    consecutiveFailures,
    needsSignIn: null,
  };
}

/** Passed only on retry, or failed and then passed with the app's inputs unchanged. */
function isFlaky(finished: readonly FlowResult[]): boolean {
  if (finished.some((r) => r.status === "passed" && r.retried)) return true;
  for (let i = 0; i + 1 < finished.length; i++) {
    const newer = finished[i];
    const older = finished[i + 1];
    if (newer.status === "passed" && older.status === "failed" && newer.inputsKey && newer.inputsKey === older.inputsKey) return true;
  }
  return false;
}
