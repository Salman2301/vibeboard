// Following runs from the terminal: poll until they finish, print progress as it changes,
// then the screenshots each run produced (absolute URLs on the daemon).
import { sleep } from "../core/util.ts";
import type { Board, Run, ScreenDetail, Shot, ShotRef } from "../shared/types.ts";
import { ACTIVE_RUN_STATUSES } from "../shared/types.ts";
import type { Io } from "./args.ts";
import { FAIL, OK, WARN } from "./command.ts";
import type { DaemonClient } from "./daemon.ts";
import { enc } from "./project.ts";

const POLL_MS = 1_000;

export const isActive = (run: Run): boolean => ACTIVE_RUN_STATUSES.includes(run.status);

export interface RunShot {
  id: string;
  screenId: string | null;
  /** The capture device, for shots of an app's other devices (absent: the primary). */
  device?: string;
  url: string | null;
}

export interface FollowedRun {
  run: Run;
  shots: RunShot[];
}

function describeProgress(run: Run): string {
  const p = run.progress;
  if (run.status !== "running") return run.status;
  const parts: string[] = [];
  if (p.flowId) parts.push(`flow ${p.flowIndex + 1}/${p.flowCount} ${p.flowId}`);
  if (p.step) parts.push(`step ${p.stepIndex + 1}${p.stepCount ? `/${p.stepCount}` : ""} ${p.step}`);
  return parts.length ? parts.join(" · ") : "running";
}

/**
 * Polls every run until none is active. Ctrl-C cancels the runs still going, so an agent's
 * aborted capture does not keep a table busy.
 */
export async function followRuns(io: Io, client: DaemonClient, runs: Run[], opts: { quiet?: boolean; timeoutMs?: number } = {}): Promise<{ runs: Run[]; timedOut: boolean }> {
  const latest = new Map(runs.map((r) => [r.id, r]));
  const said = new Map<string, string>();
  const deadline = opts.timeoutMs ? Date.now() + opts.timeoutMs : Infinity;
  let interrupted = false;
  const onSigint = () => {
    interrupted = true;
  };
  process.once("SIGINT", onSigint);
  try {
    while (true) {
      for (const run of latest.values()) {
        const line = describeProgress(run);
        if (!opts.quiet && said.get(run.id) !== line) io.err(`  [${run.app}] ${line}`);
        said.set(run.id, line);
      }
      const active = [...latest.values()].filter(isActive);
      if (!active.length) return { runs: [...latest.values()], timedOut: false };
      if (interrupted || Date.now() > deadline) {
        if (interrupted) {
          io.err("Cancelling the runs…");
          await Promise.all(active.map((r) => client.post<Run>(`/api/runs/${enc(r.id)}/cancel`).then((c) => latest.set(c.id, c), () => {})));
        }
        return { runs: [...latest.values()], timedOut: !interrupted };
      }
      await sleep(POLL_MS);
      await Promise.all(
        active.map(async (r) => {
          const next = await client.get<Run>(`/api/runs/${enc(r.id)}`).catch(() => null);
          if (next) latest.set(next.id, next);
        }),
      );
    }
  } finally {
    process.off("SIGINT", onSigint);
  }
}

/** Shot ids → screen and image URL, from the board (current and candidate shots) and the screens of the run's flows. */
export async function shotsOf(client: DaemonClient, projectSlug: string, runs: Run[]): Promise<Map<string, RunShot>> {
  const wanted = new Set(runs.flatMap((r) => r.shotIds));
  const found = new Map<string, RunShot>();
  if (!wanted.size) return found;
  const base = `/api/p/${enc(projectSlug)}`;
  const note = (ref: ShotRef) => {
    if (wanted.has(ref.id)) found.set(ref.id, { id: ref.id, screenId: ref.screenId, ...(ref.device ? { device: ref.device } : {}), url: `${client.origin}${ref.url}` });
  };
  const board = await client.get<Board>(`${base}/board`).catch(() => null);
  if (!board) return found;
  for (const screen of board.screens) {
    for (const view of [screen, ...Object.values(screen.devices ?? {})]) {
      if (view.current) note(view.current);
      for (const candidate of view.candidates) note(candidate);
    }
  }
  if (found.size === wanted.size) return found;
  // Shots that are neither current nor a candidate (confirmations, tainted runs): look in the versions of the run's screens.
  const flowIds = new Set(runs.flatMap((r) => r.flowIds));
  const screenIds = new Set(board.sections.flatMap((s) => s.lanes.filter((l) => flowIds.has(l.flow.id)).flatMap((l) => l.screenIds)));
  for (const screenId of screenIds) {
    if (found.size === wanted.size) break;
    const screen = await client.get<ScreenDetail>(`${base}/screens/${enc(screenId)}`).catch(() => null);
    for (const shot of [...(screen?.versions ?? []), ...Object.values(screen?.devices ?? {}).flatMap((d) => d.versions)]) note(shot);
  }
  // The rest matched the board's current image (no new version): each one by its id.
  for (const id of [...wanted].filter((id) => !found.has(id))) {
    const shot = await client.get<Shot>(`${base}/shots/${enc(id)}`).catch(() => null);
    if (shot) note(shot);
  }
  return found;
}

export async function collectShots(client: DaemonClient, projectSlug: string, runs: Run[]): Promise<FollowedRun[]> {
  const shots = await shotsOf(client, projectSlug, runs);
  return runs.map((run) => ({ run, shots: run.shotIds.map((id) => shots.get(id) ?? { id, screenId: null, url: null }) }));
}

export function printRunResults(io: Io, client: DaemonClient, results: FollowedRun[]): void {
  for (const { run, shots } of results) {
    const mark = run.status === "passed" ? OK : run.status === "cancelled" ? WARN : FAIL;
    const versions = run.newVersions ? ` (${run.newVersions} new version${run.newVersions === 1 ? "" : "s"})` : "";
    const tainted = run.tainted ? " · files changed during the run, so these shots are kept for viewing only" : "";
    io.out(`${mark} ${run.app}: ${run.status}, ${shots.length} screenshot${shots.length === 1 ? "" : "s"}${versions}${tainted}  [run ${run.id}]`);
    if (run.failure) io.out(`    failed in ${run.failure.flowId} at step ${run.failure.stepIndex + 1}: ${run.failure.step}`);
    if (run.error && !run.failure) io.out(`    ${run.error}`);
    if (run.status === "failed") io.out(`    log: ${client.origin}/api/runs/${enc(run.id)}/log`);
    const label = (s: RunShot) => `${s.screenId ?? s.id}${s.device ? ` (${s.device})` : ""}`;
    const width = Math.max(0, ...shots.map((s) => label(s).length));
    for (const shot of shots) io.out(`    ${label(shot).padEnd(width)}  ${shot.url ?? "(not on the board)"}`);
  }
}
