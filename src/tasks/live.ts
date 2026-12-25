// Watching a thread's change live: which checkout holds the thread's code right now, so the board can show the
// commented page from that checkout's dev server while the agent edits it.
import { existsSync } from "node:fs";
import { HttpError } from "../core/context.ts";
import type { Task } from "../shared/types.ts";
import { stationName } from "../shared/stations.ts";

/**
 * The checkout the thread's code is in now, and how to name it. Throws 409 when the thread has no code anywhere a
 * dev server could run it: parked (its station runs another thread), waiting for a station, discarded or not set up.
 */
export function liveCheckout(task: Task, projectRoot: string): { checkout: string; label: string } {
  if (task.state === "discarded") throw new HttpError(409, "This thread was discarded.", "live_unavailable");
  if (task.mode === "root" || task.state === "applied") return { checkout: projectRoot, label: "the main checkout" };
  const desk = task.station?.desk ?? null;
  if (desk?.state === "parked") throw new HttpError(409, `This thread is parked: ${stationName(desk.n)} runs another thread. Send it a message to bring it back.`, "live_unavailable");
  if (desk?.state === "waiting") throw new HttpError(409, "This thread is waiting for a free station.", "live_unavailable");
  if (!task.worktreePath || !existsSync(task.worktreePath)) throw new HttpError(409, "This thread's checkout is not ready yet.", "live_unavailable");
  return { checkout: task.worktreePath, label: desk ? stationName(desk.n) : "its worktree" };
}
