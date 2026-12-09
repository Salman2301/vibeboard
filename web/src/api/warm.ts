// The warm-up (owner only): a worktree on the latest base branch and a device held at each app's warm screens.
//   import { warmApi } from "../api/warm";
//   const status = await warmApi.status(slug);
import type { WarmStatus } from "../../../src/shared/station";
import { enc, request } from "./client";

const p = (project: string): string => `/api/p/${enc(project)}/warm`;

export const warmApi = {
  status: (project: string) => request<WarmStatus>("GET", p(project)),
  /** Starts a warm-up in the background and answers with the status as it is now. */
  prepare: (project: string) => request<WarmStatus>("POST", `${p(project)}/prepare`),
  /** An app's warm picks, in order (one device each): a screen and the role to open it as; empty goes back to the default. */
  setScreens: (project: string, app: string, screens: { screenId: string; role: string | null }[]) => request<WarmStatus>("PUT", `${p(project)}/screens`, { app, screens }),
};
