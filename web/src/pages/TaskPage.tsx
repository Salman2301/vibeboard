// /p/:project/threads/:n (and its alias /p/:project/tasks/:n): one thread as a page.
// A thread with a work page opens there instead, in the side panel (replace, so Back skips this URL), for the owner
// on a desktop. Others get the page: the one-row header in the top bar, then TaskReview. Esc goes back.
import { useEffect } from "react";
import { Page } from "../shell/Page";
import { back, navigate, paths, useBoardQuery } from "../router";
import { usePages, useTaskByNumber, useViewer } from "../state";
import { ErrorState, Skeleton, hasOpenLayer, isEditableTarget, useIsPhone } from "../ui";
import { TaskReview, ThreadHeader } from "../task";
import { CodeViewer } from "../code/CodeViewer";
import { EnvChip } from "../setup/EnvChip";

export function TaskPage(props: { project: string; number: number }) {
  const { project, number } = props;
  const res = useTaskByNumber(project, number);
  const pages = usePages(project).data;
  const owner = useViewer()?.role === "owner";
  const phone = useIsPhone();
  const q = useBoardQuery();
  const task = res.data;
  const page = task?.pageId ? (pages?.find((p) => p.id === task.pageId) ?? null) : null;
  const redirect = owner && !phone && page?.kind === "work" ? paths.page(project, page, { panel: "tasks", task: number }) : null;
  // Back goes to the thread's own page (the board's threads when it has none).
  const home = page ? paths.page(project, page, { panel: "tasks", task: number }) : paths.board(project, { panel: "tasks", task: number });

  useEffect(() => {
    if (redirect) navigate(redirect, { replace: true });
  }, [redirect]);

  useEffect(() => {
    const onKey = (e: KeyboardEvent) => {
      if (e.key !== "Escape" || e.defaultPrevented || hasOpenLayer() || isEditableTarget(e.target)) return;
      e.preventDefault();
      back(home);
    };
    window.addEventListener("keydown", onKey);
    return () => window.removeEventListener("keydown", onKey);
  }, [home]);

  return (
    <Page
      project={project}
      title={
        <span className="thread-title" title={task?.title}>
          <span className="thread-title__n">#{number}</span> {task?.title ?? ""}
        </span>
      }
      docTitle={task ? `#${number} ${task.title}` : `Thread #${number}`}
      crumbs={[{ label: page?.title ?? pages?.find((p) => p.base)?.title ?? "Board", to: home }]}
      actions={task && !redirect ? <ThreadHeader task={task} slug={project} extra={<EnvChip project={project} compact />} /> : undefined}
      className="thread-bar"
      width="full"
      bodyClassName="thread-page-body"
    >
      {task && !redirect ? (
        <>
          <TaskReview task={task} slug={project} />
          {owner && (page ?? pages?.find((p) => p.base)) && (q.code || q.codefind) && <CodeViewer slug={project} page={(page ?? pages?.find((p) => p.base))!} path={q.code} line={q.line} find={q.codefind} task={q.codetask} />}
        </>
      ) : res.status === "error" ? (
        <ErrorState size="page" title={`Couldn't open thread #${number}`} error={res.error} onRetry={res.reload} />
      ) : (
        <div className="thread-page" aria-busy="true">
          <Skeleton height={36} radius={8} />
          <Skeleton height={420} radius={12} />
        </div>
      )}
    </Page>
  );
}
