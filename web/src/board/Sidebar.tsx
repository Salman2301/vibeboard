// The Comments tab of the side panel (docked right on desktop, a sheet on phones); threads are in ThreadsPanel.tsx.
import { useMemo, useState } from "react";
import type { Comment } from "../../../src/shared/types";
import { useComments } from "../state";
import { StationLine, WorkingDot } from "../task/Station";
import { Avatar, Badge, EmptyState, ErrorState, Icon, IconButton, RelativeTime, SkeletonText, TextField, cx, plural, useEvent, useGrowing } from "../ui";
import { setFilter, useBoardUi } from "./boardStore";
import { CommentModeBar, ComposerPanel } from "./ComposerPanel";
import { useBoardCtx } from "./context";
import { BUSY_TASK_STATES, PIN_STATE_LABEL, isUnread, latestTask, matchesFilter, pinState, truncate, type CommentFilterId, type PinState } from "./model";
import { RichText } from "./RichText";
import { commentParts, scoped, textParts } from "./scoped";
import { thumbUrl } from "./shotImage";
import { Thread } from "./Thread";

const FILTERS: { id: CommentFilterId; label: string; owner?: boolean }[] = [
  { id: "open", label: "Open" },
  { id: "working", label: "Working" },
  { id: "review", label: "Review" },
  { id: "resolved", label: "Resolved" },
  { id: "approve", label: "To approve", owner: true },
  { id: "orphaned", label: "Orphaned" },
];

const EMPTY: Record<CommentFilterId, string> = {
  open: "No open comments. Press C and click a screen to add one.",
  working: "No thread is working right now.",
  review: "No tries are waiting for review.",
  resolved: "Nothing resolved yet.",
  approve: "No guest comments or replies are waiting for you.",
  orphaned: "Every comment is on a screen that still exists.",
};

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

/** A row of the list. It is drawn again only when its comment, its thread or a mention in it changes. */
const CommentItem = scoped(function CommentRow({ c, selected, onOpen }: { c: Comment; selected: boolean; onOpen: (c: Comment) => void }) {
  const ctx = useBoardCtx();
  const task = latestTask(c, ctx.tasks);
  const state = pinState(c, task);
  const last = c.replies[c.replies.length - 1];
  const unread = isUnread(c);
  const tryN = task?.state === "review" && task.iterations.length ? task.iterations[task.iterations.length - 1].n : null;
  return (
    <li>
      <button type="button" className={cx("c-item", `c-item--${state}`, selected && "is-selected", unread && "is-unread")} onClick={() => onOpen(c)} aria-current={selected || undefined}>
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
            <WorkingDot task={task} />
            <span className="board-keytag">#{task.number}</span>
            {BUSY_TASK_STATES.includes(task.state) && task.station ? (
              <StationLine task={task} compact className="c-item__task-title" />
            ) : (
              <span className="c-item__task-title">{ctx.owner && task.thread?.title ? task.thread.title : task.title}</span>
            )}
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
}, (ctx, { c }) => [...commentParts(ctx, c), ...textParts(ctx, c.text)]);

/**
 * The Comments tab. `composing` (desktop): comment mode lives here. A pin draft turns the tab into the composer; comment
 * mode before a draft puts the tool row above the list.
 */
export function CommentsPanel({ selected, onOpen, onDeselect, onClose, composing = false }: { selected: number | null; onOpen: (c: Comment) => void; onDeselect: () => void; onClose?: () => void; composing?: boolean }) {
  const ctx = useBoardCtx();
  const draft = useBoardUi((s) => (composing && s.draft?.kind === "pin" ? s.draft : null));
  const commenting = useBoardUi((s) => composing && s.mode === "comment");
  const res = useComments(ctx.slug);
  const filter = useBoardUi((s) => s.filter);
  const [q, setQ] = useState("");
  // A page lists its own comments: not those on screens it leaves out (they are not orphans), nor board notes on a work page.
  const all = useMemo(() => res.data?.filter((c) => (c.screenId ? !ctx.offPage.has(c.screenId) : ctx.page?.kind !== "work")) ?? null, [res.data, ctx.offPage, ctx.page]);
  const screenIds = useMemo(() => new Set(ctx.screens.keys()), [ctx.screens]);
  const counts = useMemo(() => {
    const out = {} as Record<CommentFilterId, number>;
    for (const f of FILTERS) out[f.id] = (all ?? []).filter((c) => matchesFilter(f.id, c, latestTask(c, ctx.tasks), screenIds)).length;
    return out;
  }, [all, ctx.tasks, screenIds]);

  const groups = useMemo(() => {
    const needle = q.trim().toLowerCase();
    const list = (all ?? []).filter((c) => matchesFilter(filter, c, latestTask(c, ctx.tasks), screenIds)).filter((c) => {
      if (!needle) return true;
      const s = c.screenId ? ctx.screens.get(c.screenId) : null;
      return (
        c.text.toLowerCase().includes(needle) ||
        c.author.name.toLowerCase().includes(needle) ||
        String(c.number) === needle.replace("#", "") ||
        (s?.title.toLowerCase().includes(needle) ?? false) ||
        c.replies.some((r) => r.text.toLowerCase().includes(needle))
      );
    });
    // Group by screen in board order; notes and orphans after.
    const order = new Map(ctx.board.screens.map((s, i) => [s.id, i]));
    const byKey = new Map<string, Comment[]>();
    for (const c of list) {
      const s = c.screenId ? ctx.screens.get(c.screenId) : null;
      const key = s ? s.id : c.screenId ? `orphan:${c.screenId}` : "notes";
      byKey.set(key, [...(byKey.get(key) ?? []), c]);
    }
    return [...byKey.entries()]
      .map(([key, items]) => {
        const s = ctx.screens.get(key);
        return { key, title: s ? s.title : key === "notes" ? "Board notes" : `${key.slice(7)} (screen gone)`, sub: s ? (ctx.apps.get(s.app)?.title ?? s.app) : null, thumb: s?.current ? thumbUrl(s.current, 32, 2) : null, wide: s?.current ? s.current.width > s.current.height : false, items, rank: s ? (order.get(s.id) ?? 0) : key === "notes" ? 1e6 : 2e6 };
      })
      .sort((a, b) => a.rank - b.rank);
  }, [all, filter, q, ctx.tasks, ctx.screens, ctx.board.screens, ctx.apps, screenIds]);

  const total = groups.reduce((n, g) => n + g.items.length, 0);
  // Long lists draw as you scroll.
  const { shown, more } = useGrowing(total, `${filter} ${q}`);
  const drawn = useMemo(() => {
    let left = shown;
    const out: typeof groups = [];
    for (const g of groups) {
      if (left <= 0) break;
      out.push(g.items.length > left ? { ...g, items: g.items.slice(0, left) } : g);
      left -= g.items.length;
    }
    return out;
  }, [groups, shown]);
  const openItem = useEvent(onOpen);
  const filters = FILTERS.filter((f) => (!f.owner || ctx.owner) && (f.id !== "orphaned" || counts.orphaned > 0));
  // The open thread shows here, in place of the list (the board flies to its pin).
  const detail = selected ? (res.data ?? []).find((c) => c.number === selected) : null;

  if (draft) return <ComposerPanel draft={draft} />;

  if (detail) {
    return (
      <div className="side-panel">
        <Thread comment={detail} onBack={onDeselect} backLabel="All comments" />
      </div>
    );
  }

  return (
    <div className="side-panel">
      {commenting && <CommentModeBar />}
      <div className="side-panel__head">
        <div>
          <div className="side-panel__title">Comments</div>
          <div className="side-panel__sub">
            {counts.open} open · {counts.working} with T3 · {counts.review} to review
          </div>
        </div>
        {onClose && <IconButton icon="x" label="Close comments" size="sm" onClick={onClose} />}
      </div>
      <div className="side-panel__filters" role="tablist" aria-label="Filter comments">
        {filters.map((f) => (
          <button key={f.id} type="button" role="tab" aria-selected={filter === f.id} className={cx("filter-chip", filter === f.id && "is-on", f.id === "approve" && counts.approve > 0 && "filter-chip--attention")} onClick={() => setFilter(f.id)}>
            {f.label}
            <span className="filter-chip__n">{counts[f.id]}</span>
          </button>
        ))}
      </div>
      <div className="side-panel__search">
        <TextField label="Search comments" hideLabel size="sm" icon="search" placeholder="Search text, author, screen, #n" value={q} onChange={(e) => setQ(e.target.value)} />
      </div>
      <div className="side-panel__list">
        {res.loading ? (
          <div className="side-panel__pad">
            <SkeletonText lines={4} />
            <SkeletonText lines={3} />
          </div>
        ) : res.status === "error" && !all ? (
          <ErrorState error={res.error} onRetry={res.reload} size="compact" />
        ) : total === 0 ? (
          <EmptyState icon={q ? "search" : "comment"} title={q ? "No matches" : "Nothing here"} size="compact">
            {q ? `No comment matches “${q}”.` : EMPTY[filter]}
          </EmptyState>
        ) : (
          <>
          {drawn.map((g) => (
            <section key={g.key} className="c-group" aria-label={g.title}>
              <h3 className="c-group__head">
                <span className={cx("c-group__thumb", g.wide && "is-wide")}>{g.thumb ? <img src={g.thumb} alt="" loading="lazy" decoding="async" /> : <Icon name={g.key === "notes" ? "comment" : "pin"} size={12} />}</span>
                <span className="c-group__title">{g.title}</span>
                {g.sub && <span className="c-group__sub">{g.sub}</span>}
              </h3>
              <ul className="c-group__list">
                {g.items.map((c) => (
                  <CommentItem key={c.id} c={c} selected={selected === c.number} onOpen={openItem} />
                ))}
              </ul>
            </section>
          ))}
          {more && <div key={shown} ref={more} className="side-panel__more" aria-hidden="true" />}
          </>
        )}
      </div>
    </div>
  );
}
