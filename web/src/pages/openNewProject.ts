// What happens right after a project is added (Add project, or Home's demo): it joins the project list, its
// existing flows start capturing, and the page with the next step opens: the board when there are flows to
// capture, else the setup page (Get started), where T3 can explore the app and write the first flows.
import type { Project } from "../../../src/shared/types";
import { api } from "../api";
import { navigate, paths } from "../router";
import { getState, loadProjects, loadT3 } from "../state";

export async function openNewProject(p: Project, opts: { readRepo?: boolean } = {}): Promise<void> {
  // The board, the setup page and the rail need the new project in the list first.
  await loadProjects();
  // The read-only init thread starts now when T3 is there. Without T3 it waits for a Start on the setup page
  // instead of sitting in the outbox and going out whenever T3 shows up. The demo skips it (readRepo false):
  // a T3 thread reading the sample app would spend the user's tokens on nothing of theirs.
  if (opts.readRepo !== false) {
    const t3 = getState().t3 ?? (await loadT3());
    // Awaited (it only queues the thread): Get started then opens with "Read the repo" already running.
    if (t3?.connected) await api.initializeProject(p.slug).catch(() => {});
  }
  const runs = await api.explore(p.slug).catch(() => []);
  navigate(runs.length > 0 ? paths.board(p.slug) : paths.setup(p.slug, "start"));
}
