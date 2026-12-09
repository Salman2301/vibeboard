// A task working on a pull request (Work on this in T3 on a PR page) forks from the PR's head, and its
// Apply lands on the PR's branch and pushes it, which updates the PR. So it never opens a PR of its own
// (the server answers 409 pr_task); the task UI hides "Open PR" for it.
import type { PullRequestInfo, Task } from "../../../src/shared/types";
import { usePages } from "../state";

/** The pull request the task works on (its work page's PR), else null. */
export function useTaskPr(task: Task, slug: string): PullRequestInfo | null {
  const pages = usePages(task.pageId ? slug : null).data;
  if (!task.pageId || task.mode !== "worktree") return null;
  const page = pages?.find((p) => p.id === task.pageId);
  return page?.kind === "work" ? page.pr : null;
}
