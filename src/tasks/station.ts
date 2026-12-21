// The station: one live line per thread (decision 4 of docs/plans/core-flow-redesign.md). computeStation() is pure
// (the task row's state, its T3 thread, the runner's runs and queue, the warm slot, the local stack) so every phase
// and its sentence can be tested; TaskCore.station() gathers the inputs.
import type { TaskStation } from "../shared/station.ts";
import { stationName, type TaskDesk } from "../shared/stations.ts";
import type { Run, TableQueueEntry, TaskKind, TaskState, ThreadInfo } from "../shared/types.ts";

export interface StationInput {
  state: TaskState;
  /** The task's kind: a design thread that is done says "Designed". Absent: any. */
  kind?: TaskKind;
  error: string | null;
  updatedAt: string;
  thread: ThreadInfo | null;
  /** The task's runs that are queued or under way. */
  runs: Run[];
  /** The runner's queue, in the order the scheduler serves it. */
  queue: TableQueueEntry[];
  table: { id: string; name: string } | null;
  warm: { slot: number; ready: boolean; step: string | null } | null;
  localEnv: TaskStation["localEnv"];
  /** Tries recorded so far. */
  tries: number;
  /** The station the thread works in, is parked from or waits for; absent or null: none. */
  desk?: TaskDesk | null;
}

const ms = (iso: string | null | undefined): number | null => {
  const t = iso ? Date.parse(iso) : NaN;
  return Number.isFinite(t) ? t : null;
};

const firstLine = (text: string | null | undefined): string => (text ?? "").split("\n").find((l) => l.trim())?.trim().slice(0, 200) ?? "";
const lower = (text: string): string => (text ? text[0].toLowerCase() + text.slice(1) : text);

/** The queue position (1 = next) of a queued run among the queued runs of its platform. */
export function queuePosition(queue: readonly TableQueueEntry[], run: Run): number {
  const same = queue.filter((q) => q.platform === run.platform);
  const at = same.findIndex((q) => q.runId === run.id);
  return at < 0 ? 1 : at + 1;
}

export function computeStation(input: StationInput): TaskStation | null {
  const { state, thread, warm } = input;
  if (state === "applied" || state === "discarded") return null;
  const desk = input.desk ?? null;
  const base = { table: input.table, queuePosition: null as number | null, warm, localEnv: input.localEnv, action: null as TaskStation["action"], ...(desk ? { desk } : {}) };
  const station = (phase: TaskStation["phase"], text: string, since: number | null, extra: Partial<TaskStation> = {}): TaskStation => ({ phase, text, since, ...base, ...extra });
  const updated = ms(input.updatedAt);

  let out: TaskStation;
  switch (state) {
    case "sending":
      if (desk?.state === "waiting") out = station("queued", "Waiting for a station", updated);
      else if (desk?.step) out = station("preparing", `${stationName(desk.n)} · ${lower(desk.step)}`, updated);
      else out = station("starting", "Sending to T3", updated);
      break;
    case "waiting-t3":
      out = station("starting", "Waiting for T3", updated);
      break;
    case "preparing":
      out = desk?.step ? station("preparing", `${stationName(desk.n)} · ${lower(desk.step)}`, updated) : warm && !warm.ready ? station("preparing", `Setting up warm checkout ${warm.slot}${warm.step ? ` · ${lower(warm.step)}` : ""}`, updated) : station("starting", "T3 is preparing the thread", updated);
      break;
    case "working": {
      const activity = firstLine(thread?.activity);
      out = station("working", activity ? `Working · ${activity}` : "Working", ms(thread?.startedAt) ?? updated);
      break;
    }
    case "needs-you": {
      const what = firstLine(thread?.pendingRequest?.summary);
      out = station("working", what ? `Waiting for you · ${what}` : "Waiting for you", updated);
      break;
    }
    case "capturing":
      out = capturing(input, station);
      break;
    case "review":
      out = station("idle", input.tries > 1 ? `Try ${input.tries} is ready` : "Ready to review", updated);
      break;
    case "no-changes":
      out = station("idle", "No changes", updated);
      break;
    case "answered":
      out = station("idle", input.kind === "design" ? "Designed" : "Answered", updated);
      break;
    case "applying":
      out = station("idle", "Applying", updated);
      break;
    case "push-failed":
      out = station("failed", firstLine(input.error) || "Push failed", updated);
      break;
    case "pr-open":
      out = station("idle", "Pull request open", updated);
      break;
    case "failed":
      out = station("failed", firstLine(input.error) || "Failed", updated);
      break;
    default:
      return null;
  }
  // Parked while it waits for its owner: say so, since its code is not in a folder right now.
  if (desk?.state === "parked" && out.phase === "idle") out.text = `${out.text} · parked`;
  // Parked with a message on its way: it goes on when its station is free again.
  if (desk?.state === "waiting" && desk.n > 0 && state !== "sending") out = station("queued", `Waiting for ${stationName(desk.n).toLowerCase()}`, updated);
  const waits = out.phase === "starting" || out.phase === "queued" || out.phase === "preparing" || out.phase === "capturing";
  if (input.localEnv === "down" && (waits || out.phase === "working")) {
    out.action = "start-local-env";
    if (waits) out.text = "The local stack is down";
  }
  return out;
}

function capturing(input: StationInput, station: (phase: TaskStation["phase"], text: string, since: number | null, extra?: Partial<TaskStation>) => TaskStation): TaskStation {
  const updated = ms(input.updatedAt);
  const runs = input.runs;
  const running = runs.find((r) => r.status === "running");
  if (running) {
    const { flowIndex, flowCount } = running.progress;
    const text = flowCount > 0 ? `Capturing · ${Math.min(flowIndex + 1, flowCount)} of ${flowCount}` : "Capturing";
    return station("capturing", text, ms(running.startedAt) ?? updated, { table: input.table });
  }
  const preparing = runs.find((r) => r.status === "leasing" || r.status === "preparing");
  if (preparing) {
    const step = preparing.progress.step;
    const where = input.table?.name ?? "the table";
    return station("preparing", `Setting up ${where}${step ? ` · ${lower(step)}` : ""}`, ms(preparing.startedAt) ?? updated);
  }
  const queued = runs.filter((r) => r.status === "queued").sort((a, b) => queuePosition(input.queue, a) - queuePosition(input.queue, b))[0];
  if (queued) {
    const position = queuePosition(input.queue, queued);
    return station("queued", `Queued #${position} for a ${queued.platform} table`, ms(queued.queuedAt) ?? updated, { queuePosition: position });
  }
  return station("capturing", "Capturing", updated);
}
