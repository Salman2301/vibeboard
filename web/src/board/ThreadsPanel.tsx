// The Threads tab of the board's side panel: the list of threads (each with its working dot and station line), or
// one thread: a one-row header, the station line, the banners, the result strip once a try exists, and the
// conversation (or the comments and screens it touched).
//   <ThreadsPanel selected={n} onOpenTask={…} onOpenComment={…} onBack={…} onReview={(n) => setQuery({ review: n })} />
import { useRef, useState } from "react";
import { Conversation, LiveOverlay, ResultStrip, StationLine, TaskBanners, ThreadActions, WorkingDot, liveTarget } from "../task";
import type { Comment, Task } from "../../../src/shared/types";
import { navigate, paths, setQuery, useQueryParam } from "../router";
import { useComments, useTasks, useViewer } from "../state";
import { Avatar, Badge, Button, EmptyState, ErrorState, Icon, IconButton, RelativeTime, SkeletonText, Tabs, TaskStateChip, cx, plural } from "../ui";
import { useBoardCtx } from "./context";
import { BUSY_TASK_STATES, PIN_STATE_LABEL, isUnread, latestTask, pinState, truncate, type PinState } from "./model";
import { RichText } from "./RichText";
import { thumbUrl } from "./shotImage";
import { Thread } from "./Thread";

const STATE_TONE: Record<PinState, "neutral" | "agent" | "needs" | "try" | "error" | "stale" | "done" | "pending"> = {
  default: "neutral",
  working: "agent",
  needs: "needs",
  try: "try",
  error: "error",
  offline: "stale",
  resolved: "done",
  pending: "pending",
  rejected: "stale",
};

function CommentItem({ c, selected, onOpen }: { c: Comment; selected: boolean; onOpen: () => void }) {
  const ctx = useBoardCtx();
  const task = latestTask(c, ctx.tasks);
  const state = pinState(c, task);
  const last = c.replies[c.replies.length - 1];
  const unread = isUnread(c);
  const tryN = task?.state === "review" && task.iterations.length ? task.iterations[task.iterations.length - 1].n : null;
  return (
    <li>
      <button type="button" className={cx("c-item", `c-item--${state}`, selected && "is-selected", unread && "is-unread")} onClick={onOpen} aria-current={selected || undefined}>
        <span className="c-item__top">
          <span className={cx("c-item__n", `thread__num--${state}`)}>#{c.number || "…"}</span>
          <span className="c-item__author">{c.author.name}</span>
          <RelativeTime date={c.createdAt} className="c-item__time" />
          <span className="c-item__chip">
            {state !== "default" && (
              <Badge tone={STATE_TONE[state]} live={state === "working"} size="sm">
                {tryN ? `Try ${tryN} ready` : PIN_STATE_LABEL[state]}
              </Badge>
            )}
          </span>
        </span>
        <span className="c-item__text">
          <RichText text={c.text} clamp={3} />
        </span>
        {task && (
          <span className="c-item__task">
            <span className="board-keytag">#{task.number}</span>
            <span className="c-item__task-title">{ctx.owner && task.thread?.title ? task.thread.title : task.title}</span>
          </span>
        )}
        {last && (
          <span className="c-item__last">
            <Avatar author={last.author} size={16} titled={false} />
            <span className="c-item__last-text">
              <b>{last.author.name}:</b> {truncate(last.text.replace(/\s+/g, " "), 90)}
            </span>
            {c.replies.length > 1 && <span className="c-item__replies">{plural(c.replies.length, "reply", "replies")}</span>}
          </span>
        )}
        {unread && <span className="c-item__unread" aria-label="New agent reply" />}
      </button>
    </li>
  );
}


// Threads

const TASK_GROUPS: { id: string; title: string; match: (t: Task) => boolean }[] = [
  { id: "you", title: "Needs you", match: (t) => t.state === "needs-you" || t.state === "push-failed" || t.state === "failed" },
  { id: "review", title: "Ready for review", match: (t) => t.state === "review" },
  { id: "live", title: "With T3", match: (t) => BUSY_TASK_STATES.includes(t.state) || t.state === "waiting-t3" || t.state === "pr-open" },
  { id: "done", title: "Done", match: () => true },
];

export interface ThreadsPanelProps {
  onClose?: () => void;
  selected?: number | null;
  comment?: number | null;
  onOpenTask?: (n: number) => void;
  onOpenComment?: (c: Comment) => void;
  onBack?: () => void;
  /** Review: the tries over the whole canvas (?review=n). */
  onReview?: (n: number) => void;
}

/**
 * Threads: the list, or one thread (`selected`) with its result and conversation. A comment opened from it
 * (`comment`) shows here too, with a way back to the thread.
 */
export function ThreadsPanel({ onClose, selected = null, comment = null, onOpenTask, onOpenComment, onBack, onReview }: ThreadsPanelProps) {
  const ctx = useBoardCtx();
  const res = useTasks(ctx.slug);
  const comments = useComments(ctx.slug).data ?? [];
  const tasks = res.data ?? [];
  const open = selected !== null ? (tasks.find((t) => t.number === selected) ?? ctx.tasksByNumber.get(selected) ?? null) : null;
  if (open) {
    const thread = comment !== null ? comments.find((c) => c.number === comment) : null;
    if (thread && onOpenComment) {
      return (
        <div className="side-panel">
          <Thread comment={thread} onBack={() => onOpenTask?.(open.number)} backLabel={`Thread #${open.number}`} />
        </div>
      );
    }
    return <ThreadDetail key={open.id} task={open} comments={comments} onBack={onBack} onOpenComment={onOpenComment} onReview={onReview} />;
  }
  // A work page lists the threads that worked on it first.
  const own = new Set(ctx.page?.kind === "work" ? ctx.page.taskIds : []);
  const groups = [{ id: "page", title: "On this page", match: (t: Task) => own.has(t.id) }, ...TASK_GROUPS].map((g) => ({ ...g, items: [] as Task[] }));
  for (const t of [...tasks].sort((a, b) => b.updatedAt.localeCompare(a.updatedAt))) groups.find((g) => g.match(t))!.items.push(t);
  return (
    <div className="side-panel">
      <div className="side-panel__head">
        <div className="side-panel__title">Threads</div>
        {onClose && <IconButton icon="x" label="Close threads" size="sm" onClick={onClose} />}
      </div>
      <div className="side-panel__list">
        {res.loading ? (
          <div className="side-panel__pad">
            <SkeletonText lines={4} />
          </div>
        ) : res.status === "error" && !res.data ? (
          <ErrorState error={res.error} onRetry={res.reload} size="compact" />
        ) : tasks.length === 0 ? (
          <EmptyState icon="sparkle" title="No threads yet" size="compact">
            Send a comment to T3, or ask at the bottom of the board.
          </EmptyState>
        ) : (
          groups
            .filter((g) => g.items.length)
            .map((g) => (
              <section key={g.id} className="c-group" aria-label={g.title}>
                <h3 className="c-group__head c-group__head--plain">
                  <span className="c-group__title">{g.title}</span>
                </h3>
                <ul className="c-group__list">
                  {g.items.map((t) => (
                    <ThreadRow key={t.id} task={t} onOpen={() => (onOpenTask ? onOpenTask(t.number) : navigate(paths.thread(ctx.slug, t.number)))} />
                  ))}
                </ul>
              </section>
            ))
        )}
      </div>
    </div>
  );
}

/** A thread in the list: #n and title, then its state and its station line (or when it last moved). */
function ThreadRow({ task: t, onOpen }: { task: Task; onOpen: () => void }) {
  const tryN = t.iterations.at(-1)?.n ?? null;
  const healing = t.heal && (t.heal.nextAt || (t.heal.attempts > 0 && !["applied", "discarded"].includes(t.state)));
  return (
    <li>
      <button type="button" className="t-item" onClick={onOpen}>
        <span className="t-item__top">
          <WorkingDot task={t} />
          <span className="t-item__n">#{t.number}</span>
          <span className="t-item__title" title={t.title}>
            {t.title}
          </span>
        </span>
        <span className="t-item__meta">
          <TaskStateChip state={t.state} tryNumber={tryN} kind={t.kind} />
          {healing && t.heal && (
            <span className={cx("heal-chip", t.state === "failed" && !t.heal.nextAt && "heal-chip--off")} title={t.heal.reason ?? undefined}>
              <Icon name="wand" size={10} />
              {t.heal.nextAt ? "Healing…" : `Healed ${t.heal.attempts}×`}
            </span>
          )}
          <StationLine task={t} compact className="thread-row__station" />
          <RelativeTime date={t.updatedAt} className="t-item__time" />
        </span>
      </button>
    </li>
  );
}

/**
 * One thread in the side panel: a one-row header (back, #n and title, state, Stop, Open in T3, ⋯), the station
 * line, the banners, the result strip once a try exists, and the conversation or the comments and screens.
 */
function ThreadDetail({ task, comments, onBack, onOpenComment, onReview }: { task: Task; comments: Comment[]; onBack?: () => void; onOpenComment?: (c: Comment) => void; onReview?: (n: number) => void }) {
  const ctx = useBoardCtx();
  const owner = useViewer()?.role === "owner";
  const [tab, setTab] = useState<"conversation" | "board">(owner ? "conversation" : "board");
  const composer = useRef<HTMLTextAreaElement>(null);
  const last = task.iterations.at(-1) ?? null;
  const own = comments.filter((c) => task.commentIds.includes(c.id));
  const ids = new Set<string>();
  for (const c of own) if (c.screenId) ids.add(c.screenId);
  for (const s of ctx.board.screens) {
    if (s.candidates.some((x) => x.taskId === task.id) || (task.flowId && s.flowId === task.flowId)) ids.add(s.id);
  }
  for (const r of [...(last?.regressions ?? []), ...(last?.missing ?? [])]) ids.add(r.screenId);
  const screens = [...ids].map((id) => ctx.screens.get(id)).filter((s): s is NonNullable<typeof s> => !!s);
  const anotherTry = () => {
    setTab("conversation");
    requestAnimationFrame(() => composer.current?.focus());
  };
  const live = owner ? liveTarget(task, comments, ctx.board, (app) => ctx.apps.get(app)?.platform === "web" && ctx.apps.get(app)?.runner === "playwright") : null;
  const watching = useQueryParam("live") === String(task.number);
  return (
    <div className="side-panel thread-side">
      <div className="thread-side__head">
        {onBack && <IconButton icon="chevron-left" size="sm" label="All threads" onClick={onBack} />}
        <h2 className="thread-side__title" title={task.title}>
          <span className="thread-side__n">#{task.number}</span> {task.title}
        </h2>
        <TaskStateChip state={task.state} tryNumber={last?.n ?? null} kind={task.kind} />
        {owner && <ThreadActions task={task} />}
      </div>
      <StationLine task={task} className="thread-side__station" />
      {live && (
        <div className="thread-side__live">
          <Button size="sm" icon="play" onClick={() => setQuery({ live: task.number }, { replace: false })} title={`Open ${live.title} from this thread's dev server and see edits as they land`}>
            Watch live
          </Button>
        </div>
      )}
      {live && watching && <LiveOverlay task={task} slug={ctx.slug} board={ctx.board} target={live} onClose={() => setQuery({ live: null })} />}
      {owner && (
        <div className="thread-side__banners">
          <TaskBanners task={task} slug={ctx.slug} />
        </div>
      )}
      {last && <ResultStrip task={task} slug={ctx.slug} onReview={onReview ? () => onReview(task.number) : undefined} onAnotherTry={owner ? anotherTry : undefined} />}
      {owner && (
        <Tabs
          label="Thread"
          size="sm"
          fill
          value={tab}
          onChange={setTab}
          items={[
            { id: "conversation", label: "Conversation", icon: "comment" },
            { id: "board", label: "Comments & screens", icon: "pin", count: own.length + screens.length || null },
          ]}
          className="thread-side__tabs"
        />
      )}
      {tab === "conversation" ? (
        <Conversation task={task} className="thread-side__convo" composerRef={composer} />
      ) : (
        <div className="side-panel__list">
          {task.error && <div className="side-panel__pad thread-side__error">{task.error}</div>}
          <section className="c-group" aria-label="Comments">
            <h3 className="c-group__head c-group__head--plain">
              <span className="c-group__title">Comments</span>
            </h3>
            {own.length ? (
              <ul className="c-group__list">
                {own.map((c) => (
                  <CommentItem key={c.id} c={c} selected={false} onOpen={() => onOpenComment?.(c)} />
                ))}
              </ul>
            ) : (
              <p className="side-panel__pad thread-side__none">No comments: it was asked from the board.</p>
            )}
          </section>
          <section className="c-group" aria-label="Screens">
            <h3 className="c-group__head c-group__head--plain">
              <span className="c-group__title">Screens</span>
            </h3>
            {screens.length ? (
              <ul className="c-group__list">
                {screens.map((s) => (
                  <li key={s.id}>
                    <button type="button" className="thread-side__screen" onClick={() => ctx.flyToScreen(s.id, { pulse: true })} title="Show on the board">
                      <span className={cx("c-group__thumb", s.current && s.current.width > s.current.height && "is-wide")}>{s.current ? <img src={thumbUrl(s.current, 32, 2)} alt="" loading="lazy" decoding="async" /> : <Icon name="pin" size={12} />}</span>
                      <span className="c-group__title">{s.title}</span>
                      <span className="c-group__sub">{ctx.apps.get(s.app)?.title ?? s.app}</span>
                    </button>
                  </li>
                ))}
              </ul>
            ) : (
              <p className="side-panel__pad thread-side__none">No screens on this page yet.</p>
            )}
          </section>
        </div>
      )}
    </div>
  );
}
