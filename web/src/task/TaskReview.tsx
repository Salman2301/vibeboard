// The thread page's body (/p/:project/threads/:n): banners, then either the conversation as the main column with
// one status line for the tries (no tries yet), or the tries as the main column with the conversation in a
// resizable right column. Phones get Tries and Conversation as tabs; guests see the tries only. TaskPage renders
// the one-row header (ThreadHeader) in its top bar.
import { useMemo, useState, type CSSProperties, type ReactNode } from "react";
import type { Comment, Task } from "../../../src/shared/types";
import { Link, paths } from "../router";
import { useBoard, useComments, useViewer } from "../state";
import { ResizeHandle, Tabs, TaskStateChip, cx, useIsPhone, usePanelWidth } from "../ui";
import { ApplyDialog } from "./ApplyDialog";
import { Conversation } from "./Conversation";
import { plainText } from "./RichText";
import { StationLine } from "./Station";
import { TaskBanners, ThreadActions, ThreadDetails } from "./ThreadPanel";
import { Tries } from "./Tries";
import { TurnEndCapture } from "./TurnEndCapture";
import "./task.css";

export const TASK_KIND_META: Record<Task["kind"], { label: string; icon: "comment" | "sparkle" | "compass" | "plus" | "wand" | "warning" | "settings" | "pen" | "code" }> = {
  comment: { label: "Comment", icon: "comment" },
  ask: { label: "Change", icon: "sparkle" },
  question: { label: "Question", icon: "comment" },
  explore: { label: "Explore", icon: "compass" },
  "new-flow": { label: "New flow", icon: "plus" },
  "split-flow": { label: "Split flow", icon: "wand" },
  "merge-roles": { label: "Merge roles", icon: "wand" },
  "fix-flow": { label: "Fix flow", icon: "wand" },
  regression: { label: "Regression", icon: "warning" },
  init: { label: "Project setup", icon: "settings" },
  seed: { label: "Seed sign-ins", icon: "sparkle" },
  design: { label: "Design", icon: "pen" },
  build: { label: "Build", icon: "code" },
};

/** The thread page's line while there are no tries: what is happening, or why there will be none. */
function noTriesText(task: Task): string {
  if (task.state === "capturing") return "Capturing the first try";
  if (task.kind === "design") return "A design thread: its frames are on the design canvas";
  if (task.state === "answered" || task.kind === "question") return "A question: no tries";
  if (task.kind === "build") return "No tries yet · the built screens are captured when the turn ends";
  return "No tries yet · captured when the turn ends";
}

/** The comments a thread answers, oldest first. */
function useThreadComments(task: Task, slug: string): Comment[] {
  const all = useComments(slug).data;
  return useMemo(() => (all ?? []).filter((c) => task.commentIds.includes(c.id)).sort((a, b) => a.number - b.number), [all, task.commentIds]);
}

/**
 * The thread page's header controls, for the top bar's actions slot, in one row: state, station line, Stop, Open
 * in T3, ⋯ (model, access), then Details (branch, lands on, forked at, worktree, the comments it answers).
 * `extra` sits before Details (the local stack chip).
 */
export function ThreadHeader({ task, slug, extra }: { task: Task; slug: string; extra?: ReactNode }) {
  const owner = useViewer()?.role === "owner";
  const comments = useThreadComments(task, slug);
  const k = TASK_KIND_META[task.kind];
  return (
    <span className="thread-head">
      <TaskStateChip state={task.state} tryNumber={task.iterations.at(-1)?.n ?? null} kind={task.kind} />
      <StationLine task={task} className="thread-head__station" />
      {owner && <ThreadActions task={task} />}
      {extra}
      <ThreadDetails task={task}>
        <p className="thread-details__kind">
          {k.label} thread, started {new Date(task.createdAt).toLocaleString()}
        </p>
        {comments.length > 0 && (
          <ul className="thread-details__comments" aria-label="Comments it answers">
            {comments.map((c) => (
              <li key={c.id}>
                <Link to={paths.board(slug, { comment: c.number, screen: c.screenId })} className="thread-details__comment" title={c.text}>
                  <span className="thread-details__comment-n">#{c.number}</span>
                  <span className="thread-details__comment-text">{plainText(c.text)}</span>
                </Link>
              </li>
            ))}
          </ul>
        )}
      </ThreadDetails>
    </span>
  );
}

/** The thread page's body. */
export function TaskReview({ task, slug }: { task: Task; slug: string }) {
  const owner = useViewer()?.role === "owner";
  const phone = useIsPhone();
  const board = useBoard(slug).data ?? null;
  const [width] = usePanelWidth("task-side");
  const [tab, setTab] = useState<"tries" | "conversation">(task.iterations.length || !owner ? "tries" : "conversation");
  const [progressOpen, setProgressOpen] = useState(false);
  const hasTries = task.iterations.length > 0;
  const lastError = owner && task.state !== "failed" ? task.thread?.lastError : null;

  const banners = owner && (
    <div className="thread-page__banners">
      <TaskBanners task={task} slug={slug} onApplyProgress={() => setProgressOpen(true)} />
      {lastError && (
        <p className="thread-page__error" title={lastError}>
          {lastError}
        </p>
      )}
    </div>
  );
  const status = (
    <div className="thread-page__status">
      <span>{noTriesText(task)}</span>
      {(task.kind === "design" || task.kind === "build") && (
        <Link to={paths.design(slug)} className="thread-page__status-link">
          Open the canvas
        </Link>
      )}
      <TurnEndCapture task={task} slug={slug} board={board} />
    </div>
  );

  let body;
  if (!owner) body = <Tries task={task} slug={slug} readOnly />;
  else if (phone)
    body = (
      <>
        <Tabs
          label="Thread"
          idPrefix={`task-${task.id}`}
          value={tab}
          onChange={setTab}
          fill
          items={[
            { id: "tries", label: "Tries", icon: "layers", count: task.iterations.length || null, countTone: "try" },
            { id: "conversation", label: "Conversation", icon: "comment" },
          ]}
        />
        <div role="tabpanel" id={`task-${task.id}-${tab}`} aria-labelledby={`task-${task.id}-tab-${tab}`} className="thread-page__panel">
          {tab === "tries" ? hasTries ? <Tries task={task} slug={slug} compact /> : status : <Conversation task={task} className="thread-page__convo" />}
        </div>
      </>
    );
  else if (!hasTries)
    body = (
      <div className="thread-page__solo">
        {status}
        <Conversation task={task} className="thread-page__convo" />
      </div>
    );
  else
    body = (
      <div className="thread-page__grid" style={{ "--task-side-w": `${width}px` } as CSSProperties}>
        <div className="thread-page__main">
          <Tries task={task} slug={slug} />
        </div>
        <aside className="thread-page__side" aria-label="Conversation">
          <ResizeHandle target="task-side" side="left" />
          <Conversation task={task} className="thread-page__convo" />
        </aside>
      </div>
    );

  return (
    <div className={cx("thread-page", phone && "thread-page--phone")}>
      {banners}
      {body}
      {progressOpen && task.apply && <ApplyDialog open onClose={() => setProgressOpen(false)} task={task} slug={slug} iteration={task.apply.iteration} initialMode={task.apply.mode} />}
    </div>
  );
}
