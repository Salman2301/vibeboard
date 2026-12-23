// What is going on right now: the rail logo's ring and the activity popover (click the logo or press ⌘J).
// It lists the threads that work, each with its station line, and the captures that run, each a link.
// useBusy() is also what puts a "● " in front of the tab title.
import { useEffect, useMemo } from "react";
import type { Page, ProjectSummary, Run, Task, TaskState } from "../../../src/shared/types";
import { Link, paths } from "../router";
import { loadTasks, useActiveRuns, useAppStore, useProjects } from "../state";
import { EmptyState, LogoMark, Monogram, PathLoader, Popover, Tooltip, cx, taskStateMeta } from "../ui";
import { setActivityOpen, useShell } from "./shellStore";

/** The states that count as "the thread works": the same ones the daemon counts in a project's tasksWorking. */
const WORKING: ReadonlySet<TaskState> = new Set<TaskState>(["waiting-t3", "sending", "preparing", "working", "needs-you", "capturing", "applying"]);

/** Whether any thread works or any capture runs, in any project. */
export function useBusy(): boolean {
  const { data: projects } = useProjects();
  const runs = useActiveRuns();
  return runs.length > 0 || !!projects?.some((p) => p.tasksWorking > 0);
}

/** The line a working thread shows: the station's text (E4), else the state's label. */
export function threadLine(task: Task): string {
  return task.station?.text || taskStateMeta(task.state, task.kind).label;
}

function threadLink(project: ProjectSummary, task: Task, pages: Page[] | undefined): string {
  const page = task.pageId ? pages?.find((p) => p.id === task.pageId) : undefined;
  const query = { task: task.number, panel: "tasks" } as const;
  return page ? paths.page(project.slug, page, query) : paths.board(project.slug, query);
}

function runLine(run: Run): string {
  const p = run.progress;
  if (run.status === "queued") return "Waiting for a free table";
  if (run.status !== "running") return `${run.status[0].toUpperCase()}${run.status.slice(1)}…`;
  return p.stepCount ? `${p.step ?? "Running"} · step ${p.stepIndex} of ${p.stepCount}` : (p.step ?? "Starting");
}

function Row({ to, project, title, line, onOpen }: { to: string; project: ProjectSummary | undefined; title: string; line: string; onOpen: () => void }) {
  return (
    <Link to={to} className="activity__row" onClick={onOpen}>
      <Monogram name={project?.name ?? "?"} color={project?.color ?? "#888"} size={22} />
      <span className="activity__text">
        <span className="activity__title">{title}</span>
        <span className="activity__line">{line}</span>
      </span>
      <span className="activity__pulse" aria-hidden="true" />
    </Link>
  );
}

function ActivityList({ close }: { close: () => void }) {
  const { data: projects } = useProjects();
  const runs = useActiveRuns();
  const tasks = useAppStore((s) => s.tasks);
  const pages = useAppStore((s) => s.pages);
  const byId = useMemo(() => new Map((projects ?? []).map((p) => [p.id, p])), [projects]);
  const working = useMemo(() => Object.values(tasks).filter((t) => WORKING.has(t.state)).sort((a, b) => b.number - a.number), [tasks]);
  // Threads of a project that works but whose threads are not loaded yet.
  const missing = (projects ?? []).filter((p) => p.tasksWorking > 0 && !working.some((t) => t.projectId === p.id));
  useEffect(() => {
    for (const p of missing) void loadTasks(p.slug);
  }, [missing.map((p) => p.slug).join(",")]);
  const empty = working.length === 0 && runs.length === 0;
  return (
    <div className="activity">
      {empty ? (
        <EmptyState size="compact" title="Nothing is working">
          Threads and captures show up here while they run.
        </EmptyState>
      ) : (
        <>
          {working.map((t) => {
            const project = byId.get(t.projectId);
            return project ? <Row key={t.id} to={threadLink(project, t, pages[project.slug])} project={project} title={`#${t.number} ${t.title}`} line={threadLine(t)} onOpen={close} /> : null;
          })}
          {runs.map((r) => {
            const project = byId.get(r.projectId);
            return <Row key={r.id} to={project ? paths.projectRuns(project.slug) : paths.runs()} project={project} title={`Capture · ${project?.apps.find((a) => a.id === r.app)?.title ?? r.app}`} line={runLine(r)} onOpen={close} />;
          })}
        </>
      )}
      <div className="activity__foot">
        <Link to={paths.home()} onClick={close}>
          All projects
        </Link>
        <Link to={paths.runs()} onClick={close}>
          All runs
        </Link>
      </div>
    </div>
  );
}

/** The rail's logo: a ring while anything works, and the button that opens the activity popover. */
export function ActivityLogo({ homeActive }: { homeActive: boolean }) {
  const open = useShell((s) => s.activity);
  const busy = useBusy();
  return (
    <Popover
      title="Activity"
      showTitle
      placement="right-start"
      width={340}
      open={open}
      onOpenChange={setActivityOpen}
      trigger={(p) => (
        <Tooltip label={busy ? "Activity: something is working" : "Activity"} placement="right">
          <button {...p} type="button" className={cx("rail__logo", homeActive && "is-active")} aria-label={busy ? "Activity, something is working" : "Activity"}>
            <LogoMark size={28} />
            {busy && <PathLoader shape="tile" className="rail__loader" />}
          </button>
        </Tooltip>
      )}
    >
      {(close) => <ActivityList close={close} />}
    </Popover>
  );
}
