// The result of a thread, in place: the asked screen's before (the commented shot, with its marks) next to the latest
// try, and what to do with it. Shown in the side panel's thread detail once a try exists.
//   <ResultStrip task={task} slug={slug} onReview={() => setQuery({ review: n })} onAnotherTry={() => focusComposer()} />
import { useMemo, useState } from "react";
import type { Comment, Task } from "../../../src/shared/types";
import { api } from "../api";
import { findCode, openCode } from "../code/store";
import { parseSource } from "../code/source";
import { setQuery } from "../router";
import { action, useBoard, useComments } from "../state";
import { Button, ConfirmDialog, IconButton, Skeleton, cx } from "../ui";
import { ApplyDialog } from "./ApplyDialog";
import { CompareDialog, ShotMarks, type CompareSide } from "./CompareDialog";
import { askedScreens, screenOfKey, tryShotsOf, useBefore } from "./Tries";
import "./task.css";

const ACTIVE = ["review", "no-changes", "needs-you", "working", "capturing"];

/** Where the commented component's code is: its source site, or its name to look up. */
function codeOf(comment: Comment | null): { path: string; line: number | null; name: string | null } | { find: string } | null {
  const t = comment?.target;
  if (!t) return null;
  const name = t.about?.name ?? t.component[0] ?? null;
  const site = parseSource(t.about?.source ?? t.source);
  if (site) return { path: site.path, line: site.line, name };
  return name ? { find: name } : null;
}

export function ResultStrip({ task, slug, onReview, onAnotherTry }: { task: Task; slug: string; onReview?: () => void; onAnotherTry?: () => void }) {
  const board = useBoard(slug).data ?? null;
  const comments = useComments(slug).data;
  const it = task.iterations.at(-1) ?? null;
  const shots = useMemo(() => (it ? (tryShotsOf(board, task)[it.n] ?? {}) : {}), [board, task, it]);
  const keys = Object.keys(shots);
  const asked = askedScreens(task, comments);
  const screenOf = (k: string) => screenOfKey(k, shots[k].device ?? "");
  const key = keys.find((k) => asked.has(screenOf(k))) ?? keys[0] ?? null;
  const after = key ? shots[key] : null;
  const screenId = key ? screenOf(key) : ([...asked][0] ?? null);
  const device = after?.device ?? "";
  const comment = (comments ?? []).find((c) => task.commentIds.includes(c.id) && c.screenId === screenId) ?? null;
  const before = useBefore(slug, board, task, screenId ?? "", device);
  const [compare, setCompare] = useState(false);
  const [apply, setApply] = useState(false);
  const [discard, setDiscard] = useState(false);
  const [discarding, setDiscarding] = useState(false);
  if (!it) return null;

  const canAct = ACTIVE.includes(task.state);
  const afterSide: CompareSide | null = after ? { id: after.id, url: after.url, width: after.width, height: after.height, label: `Try ${it.n}`, tone: "try" } : null;
  const code = codeOf(comment);
  const others = keys.filter((k) => k !== key).length;
  const title = (screenId && board?.screens.find((s) => s.id === screenId)?.title) || "No screen captured";

  return (
    <section className="result" aria-label={`Try ${it.n}`}>
      <div className="result__head">
        <span className="result__title" title={title}>
          {title}
        </span>
        <span className="result__meta">
          Try {it.n}
          {task.iterations.length > 1 ? ` of ${task.iterations.length}` : ""}
          {others > 0 ? ` · ${others} more screen${others === 1 ? "" : "s"}` : ""}
        </span>
      </div>
      {after && (
        <button type="button" className={cx("result__shots", after.width > after.height && "is-wide")} onClick={() => setCompare(true)} disabled={!before.side} aria-label={`Compare ${title}: before and Try ${it.n}`}>
          <figure className="result__fig">
            <div className="result__img" style={{ aspectRatio: `${(before.side ?? after).width} / ${(before.side ?? after).height}` }}>
              {before.loading ? (
                <Skeleton width="100%" height="100%" radius={0} />
              ) : before.side ? (
                <>
                  <img src={before.side.url} alt={`${title}, before`} loading="lazy" />
                  <ShotMarks side={before.side} />
                </>
              ) : (
                <span className="result__none">{before.isNew ? "New screen" : "No earlier shot"}</span>
              )}
            </div>
            <figcaption>{before.side?.label ?? "Before"}</figcaption>
          </figure>
          <figure className="result__fig result__fig--after">
            <div className="result__img" style={{ aspectRatio: `${after.width} / ${after.height}` }}>
              <img src={after.url} alt={`${title}, Try ${it.n}`} loading="lazy" />
            </div>
            <figcaption>Try {it.n}</figcaption>
          </figure>
        </button>
      )}
      {it.summary && <p className="result__summary">{it.summary}</p>}
      <div className="result__actions">
        {task.state === "review" && (
          <Button size="sm" variant="primary" icon="git-merge" onClick={() => setApply(true)} title={`Lands Try ${it.n} on ${task.targetBranch}`}>
            Apply
          </Button>
        )}
        {canAct && onAnotherTry && (
          <Button size="sm" icon="refresh" onClick={onAnotherTry}>
            Another try
          </Button>
        )}
        {onReview && (
          <Button size="sm" variant="ghost" icon="maximize" onClick={onReview}>
            Review
          </Button>
        )}
        <span className="result__spacer" />
        {afterSide && before.side && <IconButton icon="split-view" size="sm" label="Compare" onClick={() => setCompare(true)} />}
        {code && <IconButton icon="code" size="sm" label="Code" onClick={() => ("find" in code ? findCode(code.find) : openCode({ path: code.path, line: code.line, name: code.name, locate: true }))} />}
        {screenId && <IconButton icon="eye" size="sm" label="Design" onClick={() => setQuery({ panel: "design", screen: screenId, task: null }, { replace: false })} />}
        {canAct && <IconButton icon="trash" size="sm" label="Discard" onClick={() => setDiscard(true)} />}
      </div>
      <CompareDialog open={compare} onClose={() => setCompare(false)} project={slug} title={`${title}: before vs Try ${it.n}`} a={before.side} b={afterSide} />
      {apply && <ApplyDialog open onClose={() => setApply(false)} task={task} slug={slug} iteration={it.n} initialMode="merge" />}
      <ConfirmDialog
        open={discard}
        onClose={() => setDiscard(false)}
        danger
        busy={discarding}
        title={`Discard thread #${task.number}?`}
        confirmLabel="Discard"
        onConfirm={async () => {
          setDiscarding(true);
          await action(() => api.discardTask(task.id), { success: `Discarded #${task.number}` });
          setDiscarding(false);
          setDiscard(false);
        }}
      >
        <p>The thread stops and its worktree is removed. Its comments stay open, and every try is kept as a ref.</p>
      </ConfirmDialog>
    </section>
  );
}
