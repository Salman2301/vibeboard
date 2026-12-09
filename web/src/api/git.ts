// Git recovery calls that are new in Part E (the rest of the Git panel's API stays in client.ts).
//   import { gitApi } from "../api/git";
//   await gitApi.pull(slug, page.id, { mode: "stash" });
import type { FixAction, OperationAction, PullMode, ResolveTake } from "../../../src/shared/gitfix";
import type { CodeFile, GitActionResult, Task } from "../../../src/shared/types";
import { enc, pageParam, qs, request } from "./client";

type PageRef = Parameters<typeof pageParam>[0];
const pg = (project: string, page: PageRef): string => `/api/p/${enc(project)}/pages/${enc(pageParam(page))}/git`;

export const gitApi = {
  /** Pull in a mode: stash (stash, pull, reapply), merge and rebase (both need confirm). api.pageGitPull stays the plain fast-forward. */
  pull: (project: string, page: PageRef, input: { mode?: PullMode; confirm?: boolean } = {}) => request<GitActionResult>("POST", `${pg(project, page)}/pull`, input),
  /** Continue, skip or abort the merge, rebase, cherry-pick or revert stopped in the checkout (abort needs confirm). */
  operation: (project: string, page: PageRef, input: { action: OperationAction; confirm?: boolean }) => request<GitActionResult>("POST", `${pg(project, page)}/operation`, input),
  /** Settle one conflicted file by taking git's ours or theirs. */
  resolve: (project: string, page: PageRef, input: { path: string; take: ResolveTake }) => request<GitActionResult>("POST", `${pg(project, page)}/resolve`, input),
  /** Track a remote branch (origin/main) from the current branch. */
  upstream: (project: string, page: PageRef, upstream: string) => request<GitActionResult>("POST", `${pg(project, page)}/upstream`, { upstream }),
  /** Fix with AI: a thread in the page's own checkout (or the task's thread) is asked to fix the git problem. */
  fix: (project: string, page: PageRef, input: { action: FixAction; output: string }) => request<Task>("POST", `${pg(project, page)}/fix`, input),
  /** A file of a thread's own worktree, read-only. */
  taskCode: (taskId: string, path: string) => request<CodeFile>("GET", `/api/tasks/${enc(taskId)}/code${qs({ path })}`),
};
