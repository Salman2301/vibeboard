// "Your comments" (guests): each comment's progress, Pending → Approved → Being worked on →
// Try ready → Applied in abc123, with the tries' screenshots. No code, logs, paths or thread internals.
import { useMemo } from "react";
import type { Board, Comment, Task } from "../../../src/shared/types";
import { Link, paths } from "../router";
import { Page } from "../shell/Page";
import { useBoard, useComments, useTasks, useViewer } from "../state";
import { Avatar, Badge, EmptyState, ErrorState, Icon, RelativeTime, Skeleton, cx, shortSha, type Tone } from "../ui";
import { screenOn } from "../board/devices";
import { tryKey, tryShotsOf } from "../task/Tries";
import "./pages.css";

const STEPS = ["Pending", "Approved", "Being worked on", "Try ready", "Applied"] as const;

interface Progress {
  step: number;
  label: string;
  tone: Tone;
  note: string | null;
  stopped?: boolean;
}

function progressOf(c: Comment, task: Task | null): Progress {
  if (c.approval === "rejected") return { step: 0, label: "Not approved", tone: "neutral", note: "The owner didn't send this one on.", stopped: true };
  if (c.approval === "pending") return { step: 0, label: "Pending approval", tone: "pending", note: "The owner reviews guest comments before anything reaches the agent." };
  if (task?.state === "applied" || (c.status === "resolved" && task?.appliedCommit))
    return { step: 4, label: task?.appliedCommit ? `Applied in ${shortSha(task.appliedCommit)}` : "Applied", tone: "done", note: task?.appliedIteration ? `Try ${task.appliedIteration} is now on ${task.targetBranch}.` : null };
  if (c.status === "resolved") return { step: 4, label: "Resolved", tone: "done", note: null };
  if (!task) return { step: 1, label: "Approved", tone: "fresh", note: "Waiting to be sent to the agent." };
  switch (task.state) {
    case "waiting-t3":
    case "sending":
      return { step: 1, label: "Approved", tone: "fresh", note: "Sent to the agent shortly." };
    case "preparing":
    case "working":
    case "needs-you":
    case "capturing":
      return { step: 2, label: "Being worked on", tone: "agent", note: task.state === "capturing" ? "Capturing the new screens…" : null };
    case "review":
    case "applying":
    case "push-failed":
      return { step: 3, label: `Try ${task.iterations.at(-1)?.n ?? 1} ready`, tone: "try", note: "The owner is reviewing it." };
    case "pr-open":
      return { step: 3, label: "In a pull request", tone: "agent", note: "Waiting for the merge." };
    case "no-changes":
      return { step: 2, label: "Being worked on", tone: "agent", note: "The agent didn't change anything yet." };
    case "discarded":
      return { step: 2, label: "Not pursued yet", tone: "neutral", note: "That attempt was dropped; the comment stays open.", stopped: true };
    case "failed":
      return { step: 2, label: "Hit a problem", tone: "error", note: "The owner has been told.", stopped: true };
    default:
      return { step: 2, label: "Being worked on", tone: "agent", note: null };
  }
}

export function GuestMinePage(props: { project: string }) {
  const { project } = props;
  const viewer = useViewer();
  const guest = viewer?.role === "guest";
  const comments = useComments(project);
  const tasks = useTasks(project);
  const board = useBoard(project).data;
  const mine = useMemo(
    () => (comments.data ?? []).filter((c) => c.number > 0 && (guest ? c.author.guestId === viewer?.guestId : c.author.kind === "guest")),
    [comments.data, guest, viewer?.guestId],
  );
  return (
    <Page project={project} title={guest ? "Your comments" : "Guest comments"} width="default">
      <div className="mine__intro">
        <h2 className="mine__h">{guest ? "Your comments" : "Guest comments"}</h2>
        <p className="muted">
          {guest
            ? "Follow what happens to what you wrote. The owner approves comments before they reach the agent."
            : "What your guests see on their “Your comments” page: progress and the tries' screenshots, never code, logs or paths."}
        </p>
      </div>
      {comments.status === "error" && !comments.data ? (
        <ErrorState title="Couldn't load the comments" error={comments.error} onRetry={comments.reload} />
      ) : comments.loading ? (
        <div className="mine__list">
          {[0, 1].map((i) => (
            <Skeleton key={i} height={220} radius={16} />
          ))}
        </div>
      ) : mine.length === 0 ? (
        <EmptyState
          size="page"
          icon="comment"
          title={guest ? "No comments yet" : "No guest comments"}
          actions={
            <Link to={paths.board(project)} className="btn btn--primary btn--md">
              <Icon name="board" size={16} className="btn__icon" />
              <span className="btn__label">Open the board</span>
            </Link>
          }
        >
          {guest ? "Open the board, press C, and click a screenshot to pin a comment." : "Comments from guest links show up here."}
        </EmptyState>
      ) : (
        <ul className="mine__list">
          {mine.map((c) => (
            <MineCard key={c.id} c={c} task={(tasks.data ?? []).find((t) => t.id === c.taskIds.at(-1)) ?? null} board={board ?? null} project={project} showAuthor={!guest} />
          ))}
        </ul>
      )}
    </Page>
  );
}

function MineCard({ c, task, board, project, showAuthor }: { c: Comment; task: Task | null; board: Board | null; project: string; showAuthor: boolean }) {
  const p = progressOf(c, task);
  const screen = board?.screens.find((s) => s.id === c.screenId || s.aliases.includes(c.screenId ?? "")) ?? null;
  const tries = task ? tryShotsOf(board, task) : {};
  const latestN = task?.iterations.at(-1)?.n ?? null;
  // The comment's device: its try shot and its before (a pin on mobile compares mobile shots).
  const device = c.device ?? "";
  const tryShot = latestN && c.screenId ? (tries[latestN]?.[tryKey(screen?.id ?? c.screenId, device)] ?? tries[latestN]?.[screen?.id ?? c.screenId] ?? Object.values(tries[latestN] ?? {})[0]) : null;
  const current = screen ? (screenOn(screen, tryShot?.device ?? device)?.current ?? null) : null;
  const before = current && current.taskId !== task?.id ? current : null;
  const replies = c.replies.filter((r) => r.approval === "approved" && r.author.kind !== "system");
  return (
    <li className="mine">
      <header className="mine__head">
        <span className="mine__pin" aria-hidden="true">
          {c.number}
        </span>
        <div className="mine__id">
          <p className="mine__text">{c.text}</p>
          <span className="mine__meta">
            {showAuthor && <>{c.author.name} · </>}
            {screen ? screen.title : c.screenId ? "a screen that was renamed or removed" : "a board note"} · <RelativeTime date={c.createdAt} />
          </span>
        </div>
        <Badge tone={p.tone} size="md" className="mine__status">
          {p.label}
        </Badge>
      </header>

      <ol className={cx("stepper", p.stopped && "is-stopped")} aria-label="Progress">
        {STEPS.map((s, i) => (
          <li key={s} className={cx("stepper__step", i < p.step && "is-done", i === p.step && "is-current")} aria-current={i === p.step ? "step" : undefined}>
            <span className="stepper__dot" aria-hidden="true">
              {i < p.step || (i === p.step && p.step === 4) ? <Icon name="check" size={11} stroke={3} /> : null}
            </span>
            <span className="stepper__label">{i === 4 && p.step === 4 ? p.label : i === 3 && p.step === 3 ? p.label : s}</span>
          </li>
        ))}
      </ol>
      {p.note && <p className="mine__note">{p.note}</p>}

      {(tryShot || before) && (
        <div className="mine__shots">
          {before && (
            <figure className="mine__shot">
              <figcaption>Before</figcaption>
              <img src={before.url} alt={`${screen?.title ?? "Screen"}, before`} loading="lazy" style={{ aspectRatio: `${before.width} / ${before.height}` }} />
            </figure>
          )}
          {tryShot && (
            <figure className="mine__shot mine__shot--try">
              <figcaption>Try {latestN}</figcaption>
              <img src={tryShot.url} alt={`${screen?.title ?? "Screen"}, try ${latestN}`} loading="lazy" style={{ aspectRatio: `${tryShot.width} / ${tryShot.height}` }} />
            </figure>
          )}
          {task && task.iterations.length > 1 && <span className="mine__more muted">{task.iterations.length} tries so far</span>}
        </div>
      )}

      {replies.length > 0 && (
        <ul className="mine__replies">
          {replies.slice(-3).map((r) => (
            <li key={r.id} className="mine__reply">
              <Avatar author={r.author} size={20} />
              <span>
                <strong>{r.author.kind === "agent" ? "Agent" : r.author.name}</strong> {r.text}
              </span>
            </li>
          ))}
        </ul>
      )}
      <footer className="mine__foot">
        <Link to={paths.board(project, { comment: c.number, screen: c.screenId })} className="btn btn--ghost btn--sm">
          <Icon name="board" size={14} className="btn__icon" />
          <span className="btn__label">Show on the board</span>
        </Link>
        {c.replies.some((r) => r.approval === "pending") && <Badge tone="pending">Your reply waits for approval</Badge>}
      </footer>
    </li>
  );
}

