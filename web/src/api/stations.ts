// Stations (owner only): the warm checkouts threads work in, with each one's chain (code, dependencies, dev servers,
// stack, devices), and the thread actions that move a thread out of its station and back.
//   import { stationsApi } from "../api/stations";
//   const view = await stationsApi.project(slug);
import type { StationsView } from "../../../src/shared/stations";
import type { Task } from "../../../src/shared/types";
import { enc, request } from "./client";

const p = (project: string): string => `/api/p/${enc(project)}/stations`;

export const stationsApi = {
  project: (project: string) => request<StationsView>("GET", p(project)),
  /** Every project's stations (the Stations page). */
  all: () => request<StationsView[]>("GET", "/api/stations"),
  /** Warm a free station on the latest base branch, in the background. */
  warm: (project: string) => request<StationsView>("POST", `${p(project)}/warm`),
  /** Start the local stack (and Docker first, when it is not running), in the background. */
  startStack: (project: string) => request<StationsView>("POST", `${p(project)}/stack/start`),
  /** Move a thread that waits for you out of its station; its work is kept. */
  park: (taskId: string) => request<Task>("POST", `/api/tasks/${enc(taskId)}/park`),
  /** Bring a parked thread back to its station. */
  resume: (taskId: string) => request<Task>("POST", `/api/tasks/${enc(taskId)}/resume`),
};
