// The init task (project setup, DESIGN-pages §4 and §8.10): read-only, in the main checkout (root mode),
// so its turn end captures nothing. With a setup proposal from the agent it goes to review and the setup to
// "proposed"; without one to no-changes, and the setup back to "new". So does a failed or discarded init.
import type { TaskCore } from "./core.ts";
import { errorText } from "./core.ts";
import type { TaskRow } from "./store.ts";

export const NO_PROPOSAL = "No setup proposal submitted";

export function initTurnEnded(core: TaskCore, row: TaskRow): void {
  const setup = core.services.setup;
  let proposed = false;
  try {
    const current = setup?.get(row.projectId);
    proposed = current?.proposal?.taskId === row.id;
    if (setup && current && proposed && current.state !== "proposed" && current.state !== "ready") setup.save(row.projectId, { state: "proposed", initTaskId: row.id });
  } catch (error) {
    core.ctx.log.warn("tasks: could not read the setup at the init task's turn end", { taskId: row.id, error: errorText(error) });
  }
  if (!proposed) {
    core.update(row.id, { state: "no-changes", error: NO_PROPOSAL });
    resetSetup(core, row);
    return;
  }
  core.update(row.id, { state: "review", error: null });
  const project = core.project(row);
  try {
    core.services.notify.notify({ projectId: row.projectId, kind: "needs-you", title: `Setup of ${project.name} is ready to review`, body: row.title, link: `/p/${project.slug}/setup` });
  } catch (error) {
    core.ctx.log.warn("tasks: notification failed", { taskId: row.id, error: errorText(error) });
  }
}

/** A failed or discarded init task: the setup it was running goes back to "new" (a confirmed one stays). */
export function initEnded(core: TaskCore, row: TaskRow): void {
  if (row.kind === "init") resetSetup(core, row);
}

function resetSetup(core: TaskCore, row: TaskRow): void {
  const setup = core.services.setup;
  if (!setup) return;
  try {
    const current = setup.get(row.projectId);
    if (current.initTaskId === row.id && (current.state === "initializing" || current.state === "proposed")) setup.save(row.projectId, { state: "new" });
  } catch (error) {
    core.ctx.log.warn("tasks: could not reset the setup of an init task", { taskId: row.id, error: errorText(error) });
  }
}
