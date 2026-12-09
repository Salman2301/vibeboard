// Thread calls that are new in Part E (the rest of the task API stays in client.ts).
//   import { threadsApi } from "../api/threads";
//   await threadsApi.captureRest(slug, 4, 2);   // capture the rest of the app into Try 2 of thread #4
import type { Task } from "../../../src/shared/types";
import { enc, request } from "./client";

const p = (project: string): string => `/api/p/${enc(project)}`;

export const threadsApi = {
  /** Check other screens: an unscoped capture of the changed apps' flows, merged into the same try. */
  captureRest: (project: string, n: number, tryN: number) => request<Task>("POST", `${p(project)}/tasks/${n}/tries/${tryN}/capture-rest`),
};
