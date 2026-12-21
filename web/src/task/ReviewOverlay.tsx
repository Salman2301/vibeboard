// Review on the board: the tries of one thread over the whole canvas (?review=n). The board stays mounted under
// it, so closing (Esc, Back, the back button) returns to the same place and zoom.
//   {query.review != null && <ReviewOverlay project={slug} n={query.review} onClose={() => back(…)} />}
import { useRef } from "react";
import { useTaskByNumber } from "../state";
import { ErrorState, Icon, Kbd, SkeletonText, TaskStateChip, useFocusTrap, useLayer } from "../ui";
import { ApplyStatus } from "./ApplyButton";
import { StationLine } from "./Station";
import { Tries } from "./Tries";
import "./task.css";

export function ReviewOverlay({ project, n, onClose }: { project: string; n: number; onClose: () => void }) {
  const res = useTaskByNumber(project, n);
  const task = res.data;
  const ref = useRef<HTMLElement>(null);
  useLayer(true, { onEscape: onClose });
  useFocusTrap(ref, true, { autoFocus: true, restore: true });
  return (
    <section ref={ref} className="review-overlay" role="dialog" aria-modal="false" aria-label={`Review thread #${n}`}>
      <header className="review-overlay__head">
        <button type="button" className="review-overlay__back" onClick={onClose} data-autofocus>
          <Icon name="chevron-left" size={14} />
          Board
        </button>
        <h2 className="review-overlay__title" title={task?.title}>
          <span className="review-overlay__n">Thread #{n}</span>
          {task && <span className="review-overlay__name">{task.title}</span>}
        </h2>
        {task && <TaskStateChip state={task.state} tryNumber={task.iterations.at(-1)?.n ?? null} kind={task.kind} />}
        {task && <StationLine task={task} compact className="review-overlay__station" />}
        <span className="review-overlay__hint">
          <Kbd keys="esc" /> to close
        </span>
      </header>
      <div className="review-overlay__body">
        {task ? (
          <>
            <ApplyStatus task={task} slug={project} />
            <Tries task={task} slug={project} />
          </>
        ) : res.status === "error" ? (
          <ErrorState title={`Couldn't open thread #${n}`} error={res.error} onRetry={res.reload} size="compact" />
        ) : (
          <SkeletonText lines={6} />
        )}
      </div>
    </section>
  );
}
