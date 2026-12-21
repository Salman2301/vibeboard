// The tries of a thread: tabs "Try 1, Try 2…", a before/after grid of the screens a try captured (the asked
// screens first, the rest under "Also changed"), regressions and missing screens, the code diff, and A/B between two
// tries. The before of an asked screen is the commented shot, with the comment's marks.
import { useEffect, useMemo, useState } from "react";
import type { Board, Comment, Iteration, ScreenProblem, Shot, ShotRef, Task } from "../../../src/shared/types";
import { api, errorMessage } from "../api";
import { threadsApi } from "../api/threads";
import { openCode } from "../code/store";
import { deviceLabel, idOfStored, screenOn } from "../board/devices";
import { Link, paths } from "../router";
import { useBoard, useCatalog, useComments, useScreen, useSettings } from "../state";
import {
  Badge,
  Button,
  ConfirmDialog,
  EmptyState,
  ErrorState,
  Icon,
  ModelBadge,
  RelativeTime,
  Segmented,
  Select,
  Skeleton,
  Tabs,
  Tooltip,
  UnifiedDiff,
  cx,
  plural,
  useIsPhone,
} from "../ui";
import { action } from "../state";
import { ApplyDialog } from "./ApplyDialog";
import { CompareDialog, ShotMarks, type CompareSide } from "./CompareDialog";
import { TurnEndCapture } from "./TurnEndCapture";
import { useTaskPr } from "./prTask";

type View = "screens" | "code" | "ab";

/** A screen on a stored device as tryShotsOf keys it: the screen id for the app's primary device, `<id>@<device>` for the others. */
export const tryKey = (screenId: string, device: string | null | undefined): string => (device ? `${screenId}@${device}` : screenId);

/** The screen id of a tryShotsOf key whose shot is on `device`. */
export const screenOfKey = (key: string, device: string): string => (device ? key.slice(0, -(device.length + 1)) : key);

/**
 * Try shots of a task per try number → screen (tryKey: each device of a screen apart) → shot (from the board's
 * candidates and applied versions).
 */
export function tryShotsOf(board: Board | null, task: Task): Record<number, Record<string, ShotRef>> {
  const out: Record<number, Record<string, ShotRef>> = {};
  if (!board) return out;
  for (const s of board.screens) {
    for (const device of ["", ...Object.keys(s.devices ?? {})]) {
      const on = screenOn(s, device);
      if (!on) continue;
      const key = tryKey(s.id, device);
      for (const c of on.candidates) {
        if (c.taskId !== task.id) continue;
        (out[c.iteration] ??= {})[key] = c;
      }
      if (on.current?.taskId === task.id) {
        const n = on.current.iteration ?? task.appliedIteration;
        if (n && !out[n]?.[key]) (out[n] ??= {})[key] = on.current;
      }
    }
  }
  return out;
}

/** "Mobile" for a screen's shot on another device, or on the primary of an app with several; null otherwise. */
function deviceOf(board: Board | null, screenId: string, device: string | null | undefined): string | null {
  const screen = board?.screens.find((s) => s.id === screenId || s.aliases.includes(screenId));
  const app = board?.sections.find((section) => section.app.id === screen?.app)?.app;
  if (!device && !app?.devices?.length) return null;
  return deviceLabel(app ? idOfStored(app, device ?? "") : (device ?? null)) || null;
}

/** A screen's title with its device: "Home · Mobile". */
function titleOn(board: Board | null, screenId: string, device: string | null | undefined): string {
  const label = deviceOf(board, screenId, device);
  return `${titleOf(board, screenId)}${label ? ` · ${label}` : ""}`;
}

const FINAL = ["applying", "applied", "pr-open", "discarded", "push-failed"];

export function Tries({ task, slug, compact, readOnly }: { task: Task; slug: string; compact?: boolean; /** Guests: screenshots only (no code, no actions). */ readOnly?: boolean }) {
  const board = useBoard(slug).data;
  const catalog = useCatalog();
  const keepDays = useSettings().data?.git.keepTryRefsDays ?? 30;
  const phone = useIsPhone();
  // A task on a pull request lands on the PR's branch: no PR of its own.
  const pr = useTaskPr(task, slug);
  const tries = task.iterations;
  const latest = tries.at(-1)?.n ?? 0;
  const [sel, setSel] = useState<number>(() => task.appliedIteration ?? latest);
  const [view, setView] = useState<View>("screens");
  const [apply, setApply] = useState<"merge" | "pr" | null>(null);
  const [discard, setDiscard] = useState(false);
  const [discarding, setDiscarding] = useState(false);

  // Follow a new try when it arrives.
  const [seenLatest, setSeenLatest] = useState(latest);
  if (latest !== seenLatest) {
    setSeenLatest(latest);
    setSel(latest);
  }

  const shots = useMemo(() => tryShotsOf(board ?? null, task), [board, task]);
  const it = tries.find((t) => t.n === sel) ?? tries.at(-1);

  if (tries.length === 0)
    return (
      <EmptyState icon="layers" title="No tries yet" size="compact" className="tries tries--empty">
        {task.state === "working" || task.state === "preparing" || task.state === "sending" || task.state === "needs-you"
          ? "When the agent's turn ends with changes, vibeboard captures the affected screens from its worktree and shows them here as Try 1."
          : task.state === "capturing"
            ? "Capturing the first try from the agent's worktree…"
            : "This thread has no captured tries."}
        <TurnEndCapture task={task} slug={slug} board={board ?? null} />
      </EmptyState>
    );
  if (!it) return null;

  const canAct = !readOnly && !FINAL.includes(task.state);
  const screensOfTry = shots[it.n] ?? {};

  return (
    <section className={cx("tries", compact && "tries--compact")} aria-label="Tries">
      <TurnEndCapture task={task} slug={slug} board={board ?? null} />
      <div className="tries__tabs">
        <Tabs
          label="Tries"
          idPrefix={`try-${task.id}`}
          value={String(it.n)}
          onChange={(v) => setSel(Number(v))}
          size="sm"
          items={tries.map((t) => ({
            id: String(t.n),
            label: (
              <span className="tries__tab">
                Try {t.n}
                {task.appliedIteration === t.n && <Icon name="check" size={12} stroke={2.6} label="applied" />}
                {!t.seenAt && task.appliedIteration !== t.n && <span className="tries__new" aria-label="not seen yet" />}
                {t.regressions.length > 0 && <Icon name="warning" size={12} className="tries__warn" label={`${t.regressions.length} regressions`} />}
              </span>
            ),
          }))}
        />
      </div>

      <div className="try" role="tabpanel" id={`try-${task.id}-${it.n}`} aria-labelledby={`try-${task.id}-tab-${it.n}`}>
        <header className="try__head">
          <div className="try__id">
            <h3 className="try__label">
              {it.label}
              {task.appliedIteration === it.n && (
                <Badge tone="done" icon="check">
                  {task.state === "pr-open" ? "In PR" : "Applied"}
                </Badge>
              )}
            </h3>
            {it.summary && <p className="try__summary">{it.summary}</p>}
            <div className="try__meta">
              <Tooltip label={it.source === "agent" ? "The agent labelled this try with submit_iteration" : "vibeboard captured it when the agent's turn ended"}>
                <span className="try__source" tabIndex={0}>
                  <Icon name={it.source === "agent" ? "sparkle" : "clock"} size={13} />
                  {it.source === "agent" ? "From the agent" : "End of turn"}
                </span>
              </Tooltip>
              {!readOnly && <ModelBadge selection={it.model} catalog={catalog} />}
              <RelativeTime date={it.createdAt} className="try__time" />
              {it.behindBy > 0 && (
                <Tooltip label={`${task.targetBranch} gained ${plural(it.behindBy, "commit")} since the fork. Apply merges them; conflicts are checked first.`}>
                  <span tabIndex={0}>
                    <Badge tone="needs" icon="git-branch">
                      Behind {task.targetBranch} by {it.behindBy}
                    </Badge>
                  </span>
                </Tooltip>
              )}
              {!it.seenAt && !readOnly && <Badge tone="try" dot>Not seen</Badge>}
            </div>
          </div>
          {canAct && (
            <div className="try__actions">
              {!it.seenAt && (
                <Button size="sm" variant="ghost" icon="eye" onClick={() => void action(() => api.markIterationSeen(task.id, it.n))}>
                  Mark seen
                </Button>
              )}
              <CheckOtherScreens task={task} slug={slug} it={it} />
              <Button size="sm" variant="ghost" icon="trash" onClick={() => setDiscard(true)} className="try__discard">
                Discard
              </Button>
              {!pr && (
                <Button size="sm" icon="pull-request" onClick={() => setApply("pr")}>
                  Open PR
                </Button>
              )}
              <Button size="sm" variant="primary" icon="git-merge" onClick={() => setApply("merge")} title={pr ? `Lands Try ${it.n} on ${task.targetBranch}, PR #${pr.number}'s branch` : `Lands Try ${it.n} on ${task.targetBranch}`}>
                Apply locally
              </Button>
            </div>
          )}
        </header>

        {(it.regressions.length > 0 || it.missing.length > 0) && (
          <div className="try__issues">
            {it.regressions.map((r: ScreenProblem, i) => (
              <div key={`r-${tryKey(r.screenId, r.device)}-${i}`} className="try__issue try__issue--error">
                <Icon name="warning" size={14} />
                <span>
                  <strong>Regression on {titleOn(board, r.screenId, r.device)}</strong> · {r.reason}
                </span>
              </div>
            ))}
            {it.missing.map((m: ScreenProblem, i) => (
              <div key={`m-${tryKey(m.screenId, m.device)}-${i}`} className="try__issue">
                <Icon name="info" size={14} />
                <span>
                  <strong>Not captured: {titleOn(board, m.screenId, m.device)}</strong> · {m.reason}
                </span>
              </div>
            ))}
          </div>
        )}

        <Segmented<View>
          label="Show"
          size="sm"
          value={view}
          onChange={setView}
          className="try__views"
          items={[
            { id: "screens", label: `Screens${Object.keys(screensOfTry).length ? ` · ${Object.keys(screensOfTry).length}` : ""}`, icon: "image" },
            ...(readOnly ? [] : [{ id: "code" as const, label: "Code", icon: "code" as const }]),
            ...(tries.length > 1 ? [{ id: "ab" as const, label: phone ? "A/B" : "Compare tries", icon: "split-view" as const }] : []),
          ]}
        />

        {view === "screens" && <ScreensGrid task={task} slug={slug} board={board ?? null} it={it} shots={screensOfTry} />}
        {view === "code" && !readOnly && <CodeDiff task={task} it={it} />}
        {view === "ab" && <AB task={task} slug={slug} board={board ?? null} shots={shots} current={it.n} />}
      </div>

      {apply && <ApplyDialog open onClose={() => setApply(null)} task={task} slug={slug} iteration={it.n} initialMode={apply} />}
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
        <p>vibeboard stops the thread, snapshots the worktree, removes it (never forced) and archives the T3 thread.</p>
        <ul className="discard-keep">
          <li>
            <Icon name="check" size={13} /> The comments stay open, with <strong>Try again</strong> (pick another model).
          </li>
          <li>
            <Icon name="check" size={13} /> Every try is kept as a ref for {keepDays} days, so nothing is lost.
          </li>
          <li>
            <Icon name="check" size={13} /> Your branch, index and working tree are not touched.
          </li>
        </ul>
      </ConfirmDialog>
    </section>
  );
}

function titleOf(board: Board | null, id: string): string {
  return board?.screens.find((s) => s.id === id || s.aliases.includes(id))?.title ?? id;
}

// ---------------------------------------------------------------- screens grid

/** tryShotsOf keys in board order, a screen's devices together (its primary first). */
function orderedScreens(board: Board | null, _task: Task, keys: string[], shots: Record<string, ShotRef | undefined>[]): string[] {
  const order = new Map((board?.screens ?? []).map((s, i) => [s.id, i]));
  const deviceOfKey = (key: string) => shots.map((m) => m[key]?.device).find((d) => d !== undefined) ?? "";
  const screenOf = (key: string) => screenOfKey(key, deviceOfKey(key));
  return [...keys].sort((a, b) => (order.get(screenOf(a)) ?? 999) - (order.get(screenOf(b)) ?? 999) || Number(deviceOfKey(a) !== "") - Number(deviceOfKey(b) !== "") || a.localeCompare(b));
}

function ScreensGrid({ task, slug, board, it, shots }: { task: Task; slug: string; board: Board | null; it: Iteration; shots: Record<string, ShotRef> }) {
  const comments = useComments(slug).data;
  const ids = orderedScreens(board, task, Object.keys(shots), [shots]);
  if (!board)
    return (
      <div className="pairs" aria-busy="true">
        {[0, 1].map((i) => (
          <Skeleton key={i} height={320} radius={14} />
        ))}
      </div>
    );
  if (ids.length === 0) return <NoScreens task={task} slug={slug} it={it} />;
  const regress = new Set(it.regressions.map((r) => tryKey(r.screenId, r.device)));
  const screenOf = (key: string) => screenOfKey(key, shots[key].device ?? "");
  const asked = askedScreens(task, comments);
  const first = ids.filter((k) => asked.has(screenOf(k)));
  // Nothing asked was captured (a change from the bottom bar): every screen is the answer.
  const main = first.length ? first : ids;
  const rest = first.length ? ids.filter((k) => !asked.has(screenOf(k))) : [];
  const pair = (key: string) => <Pair key={key} slug={slug} task={task} board={board} screenId={screenOf(key)} device={shots[key].device ?? ""} after={shots[key]} label={`Try ${it.n}`} regression={regress.has(key)} />;
  return (
    <>
      <ul className="pairs">{main.map(pair)}</ul>
      {rest.length > 0 && (
        <details className="tries__more">
          <summary>Also changed ({rest.length})</summary>
          <ul className="pairs">{rest.map(pair)}</ul>
        </details>
      )}
    </>
  );
}

/** The screens a thread was asked about: its comments' screens and its context screens. */
export function askedScreens(task: Task, comments: Comment[] | null | undefined): Set<string> {
  const out = new Set<string>();
  for (const c of comments ?? []) if (c.screenId && task.commentIds.includes(c.id)) out.add(c.screenId);
  for (const ref of task.context ?? []) if (ref.kind === "screen") out.add(ref.id);
  return out;
}

/** Check other screens: capture the rest of the app into this try (the turn-end capture covered the asked screens). */
function CheckOtherScreens({ task, slug, it }: { task: Task; slug: string; it: Iteration }) {
  const [busy, setBusy] = useState(false);
  if (task.state !== "review" || task.iterations.at(-1)?.n !== it.n) return null;
  return (
    <Button
      size="sm"
      variant="ghost"
      icon="layers"
      loading={busy}
      title="Capture the rest of the app into this try"
      onClick={async () => {
        setBusy(true);
        await action(() => threadsApi.captureRest(slug, task.number, it.n), { success: "Capturing the other screens", error: "Couldn't capture the other screens" });
        setBusy(false);
      }}
    >
      Check other screens
    </Button>
  );
}

/** A try whose shots are no longer on the board (applied, discarded) or that captured nothing. */
function NoScreens({ task, slug, it }: { task: Task; slug: string; it: Iteration }) {
  const comments = useComments(slug).data;
  const screenId = comments?.find((c) => task.commentIds.includes(c.id) && c.screenId)?.screenId ?? it.missing[0]?.screenId ?? null;
  const applied = task.appliedIteration === it.n;
  const count = plural(it.shotIds.length, "screen");
  if (it.shotIds.length === 0)
    return (
      <EmptyState icon="image" title="No screens captured" size="compact">
        This try changed code that no flow reaches, so there is nothing to compare. Check the code diff.
      </EmptyState>
    );
  return (
    <EmptyState
      icon={applied ? "check" : "image"}
      title={applied ? `Try ${it.n} is on ${task.targetBranch}` : task.state === "discarded" ? "Discarded try" : `${count} captured`}
      size="compact"
      actions={
        screenId && (
          <Link to={paths.board(slug, { screen: screenId })} className="btn btn--secondary btn--sm">
            <Icon name="board" size={14} className="btn__icon" />
            <span className="btn__label">Show on the board</span>
          </Link>
        )
      }
    >
      {applied && task.error
        ? task.error
        : applied
        ? `Its ${count} became the screens' new versions: the board shows them, and the version viewer compares them with the earlier ones.`
        : task.state === "discarded"
          ? `Its ${count} stay with the try ref but are no longer on the board.`
          : ["working", "needs-you", "capturing", "preparing", "sending"].includes(task.state)
            ? "The agent is still on this thread: try screens show here again once its turn ends."
            : "Try screens show here while the thread waits for your review."}
    </EmptyState>
  );
}

/** The comment of the thread pinned on this screen and device, with the shot it was pinned on. */
function commentOn(task: Task, comments: Comment[] | null | undefined, screenId: string, device: string): Comment | null {
  return (comments ?? []).find((c) => task.commentIds.includes(c.id) && c.screenId === screenId && (c.device ?? "") === device && !!c.shotId) ?? null;
}

const shotCache = new Map<string, Promise<Shot>>();
/** A shot by id, fetched once per page load (shots never change). */
function useShot(slug: string, id: string | null, known: ShotRef | null): { shot: ShotRef | null; loading: boolean } {
  const [got, setGot] = useState<{ id: string; shot: ShotRef | null } | null>(null);
  const need = !!id && !known;
  useEffect(() => {
    if (!need || !id) return;
    let live = true;
    const k = `${slug}/${id}`;
    let p = shotCache.get(k);
    if (!p) {
      p = api.shot(slug, id);
      shotCache.set(k, p);
      p.catch(() => shotCache.delete(k));
    }
    p.then((shot) => live && setGot({ id, shot })).catch(() => live && setGot({ id, shot: null }));
    return () => {
      live = false;
    };
  }, [slug, id, need]);
  if (!id) return { shot: null, loading: false };
  if (known) return { shot: known, loading: false };
  return got?.id === id ? { shot: got.shot, loading: false } : { shot: null, loading: true };
}

/**
 * Before: the commented shot ("Commented · v4", with the comment's marks) when the thread's comment was pinned on
 * this screen and device; otherwise the current version on the same device (or the one before the thread's applied
 * version).
 */
export function useBefore(slug: string, board: Board | null, task: Task, screenId: string, device: string): { side: CompareSide | null; loading: boolean; isNew: boolean } {
  const comments = useComments(slug).data;
  const pinned = commentOn(task, comments, screenId, device);
  const scr0 = board?.screens.find((s) => s.id === screenId) ?? null;
  const on = scr0 ? screenOn(scr0, device) : null;
  const known = pinned && on ? ([on.current, ...on.candidates].find((x) => x?.id === pinned.shotId) ?? null) : null;
  const commented = useShot(slug, pinned?.shotId ?? null, known);
  const fallback = useCurrentBefore(slug, board, task, screenId, device);
  if (pinned && commented.loading) return { side: null, loading: true, isNew: false };
  if (pinned && commented.shot) {
    const c = commented.shot;
    return {
      side: {
        id: c.id,
        url: c.url,
        width: c.width,
        height: c.height,
        label: c.version ? `Commented · v${c.version}` : "Commented",
        tone: "neutral",
        marks: { annotations: pinned.annotations, pin: { x: pinned.x, y: pinned.y, n: pinned.number } },
      },
      loading: false,
      isNew: false,
    };
  }
  return fallback;
}

function useCurrentBefore(slug: string, board: Board | null, task: Task, screenId: string, device: string): { side: CompareSide | null; loading: boolean; isNew: boolean } {
  const scr = board?.screens.find((s) => s.id === screenId) ?? null;
  const current = scr ? (screenOn(scr, device)?.current ?? null) : null;
  const own = current?.taskId === task.id;
  const detail = useScreen(own ? slug : null, own ? screenId : null);
  if (!scr) return { side: null, loading: !board, isNew: false };
  if (!own) {
    const c = current;
    if (!c || c.kind === "iteration") return { side: null, loading: false, isNew: true };
    return { side: { id: c.id, url: c.url, width: c.width, height: c.height, label: c.version ? `v${c.version}` : "Current", tone: "neutral" }, loading: false, isNew: false };
  }
  const versions = (device ? detail.data?.devices?.[device]?.versions : detail.data?.versions) ?? [];
  const prev = [...versions].filter((v) => v.id !== current?.id && v.taskId !== task.id).sort((a, b) => (b.version ?? 0) - (a.version ?? 0))[0];
  if (detail.loading) return { side: null, loading: true, isNew: false };
  return prev ? { side: { id: prev.id, url: prev.url, width: prev.width, height: prev.height, label: `v${prev.version}`, tone: "neutral" }, loading: false, isNew: false } : { side: null, loading: false, isNew: true };
}

function Pair({ slug, task, board, screenId, device, after, label, regression }: { slug: string; task: Task; board: Board | null; screenId: string; device: string; after: ShotRef; label: string; regression: boolean }) {
  const before = useBefore(slug, board, task, screenId, device);
  const [open, setOpen] = useState(false);
  const title = titleOn(board, screenId, device);
  const wide = after.width > after.height;
  const afterSide: CompareSide = { id: after.id, url: after.url, width: after.width, height: after.height, label, tone: "try" };
  return (
    <li className={cx("pair", wide && "pair--wide", regression && "pair--regression")}>
      <div className="pair__head">
        <span className="pair__title">{title}</span>
        {regression && (
          <Badge tone="error" icon="warning">
            Regression
          </Badge>
        )}
        {before.side && (
          <Button size="sm" variant="ghost" icon="split-view" onClick={() => setOpen(true)} className="pair__cmp">
            Compare
          </Button>
        )}
      </div>
      <button type="button" className="pair__shots" onClick={() => before.side && setOpen(true)} disabled={!before.side} aria-label={`Compare ${title}: before and ${label}`}>
        <figure className="pair__fig">
          <figcaption>{before.side ? before.side.label : "Before"}</figcaption>
          <div className="pair__img" style={{ aspectRatio: `${after.width} / ${after.height}` }}>
            {before.loading ? (
              <Skeleton width="100%" height="100%" radius={0} />
            ) : before.side ? (
              <>
                <img src={before.side.url} alt={`${title}, before`} loading="lazy" />
                <ShotMarks side={before.side} />
              </>
            ) : (
              <span className="pair__none">{before.isNew ? "New screen" : "No earlier shot"}</span>
            )}
          </div>
        </figure>
        <span className="pair__arrow" aria-hidden="true">
          <Icon name="arrow-right" size={14} />
        </span>
        <figure className="pair__fig pair__fig--after">
          <figcaption>{label}</figcaption>
          <div className="pair__img" style={{ aspectRatio: `${after.width} / ${after.height}` }}>
            <img src={after.url} alt={`${title}, ${label}`} loading="lazy" />
          </div>
        </figure>
      </button>
      <CompareDialog open={open} onClose={() => setOpen(false)} project={slug} title={`${title}: before vs ${label}`} a={before.side} b={afterSide} />
    </li>
  );
}

// ---------------------------------------------------------------- code diff

function CodeDiff({ task, it }: { task: Task; it: Iteration }) {
  const others = task.iterations.filter((t) => t.n !== it.n);
  const [base, setBase] = useState<string>("fork");
  const [state, setState] = useState<{ status: "loading" | "ready" | "error"; diff?: string; error?: string }>({ status: "loading" });
  const [retry, setRetry] = useState(0);
  useEffect(() => {
    let live = true;
    setState({ status: "loading" });
    api
      .tryDiff(task.id, it.n, base === "fork" ? "fork" : Number(base))
      .then((r) => live && setState({ status: "ready", diff: r.diff }))
      .catch((err) => live && setState({ status: "error", error: errorMessage(err) }));
    return () => {
      live = false;
    };
  }, [task.id, it.n, base, retry]);
  return (
    <div className="codediff">
      <div className="codediff__bar">
        <Select
          label="Compare with"
          size="sm"
          value={base}
          onChange={(e) => setBase(e.target.value)}
          options={[{ value: "fork", label: "The fork (what you commented on)" }, ...others.map((o) => ({ value: String(o.n), label: `Try ${o.n} · ${o.label}` }))]}
          className="codediff__select"
        />
      </div>
      {state.status === "error" ? (
        <ErrorState title="Couldn't load the diff" error={state.error} onRetry={() => setRetry((n) => n + 1)} size="compact" />
      ) : state.status === "loading" ? (
        <div className="codediff__loading">
          <Skeleton height={36} radius={10} />
          <Skeleton height={200} radius={10} />
        </div>
      ) : (
        <UnifiedDiff diff={state.diff ?? ""} collapseAfter={4} onOpenFile={(path, line) => openCode({ path, line, task: task.id })} />
      )}
    </div>
  );
}

// ---------------------------------------------------------------- A/B

function AB({ task, slug, board, shots, current }: { task: Task; slug: string; board: Board | null; shots: Record<number, Record<string, ShotRef>>; current: number }) {
  const tries = task.iterations;
  const [a, setA] = useState(() => String(tries.find((t) => t.n < current)?.n ?? tries[0].n));
  const [b, setB] = useState(String(current));
  const [open, setOpen] = useState<string | null>(null);
  const sa = shots[Number(a)] ?? {};
  const sb = shots[Number(b)] ?? {};
  const ids = orderedScreens(board, task, [...new Set([...Object.keys(sa), ...Object.keys(sb)])], [sb, sa]);
  const opts = tries.map((t) => ({ value: String(t.n), label: `Try ${t.n} · ${t.label}` }));
  const side = (s: ShotRef | undefined, n: string): CompareSide | null => (s ? { id: s.id, url: s.url, width: s.width, height: s.height, label: `Try ${n}`, tone: "try" } : null);
  return (
    <div className="ab">
      <div className="ab__bar">
        <Select label="A" size="sm" value={a} onChange={(e) => setA(e.target.value)} options={opts} />
        <Button
          size="sm"
          variant="ghost"
          icon="refresh"
          onClick={() => {
            setA(b);
            setB(a);
          }}
          aria-label="Swap A and B"
          className="ab__swap"
        >
          Swap
        </Button>
        <Select label="B" size="sm" value={b} onChange={(e) => setB(e.target.value)} options={opts} />
      </div>
      {ids.length === 0 ? (
        <EmptyState icon="image" title="No screens to compare" size="compact">
          Neither try has screens on the board right now.
        </EmptyState>
      ) : (
        <ul className="pairs">
          {ids.map((id) => {
            const A = sa[id];
            const B = sb[id];
            const ref = B ?? A!;
            const title = titleOn(board, screenOfKey(id, ref.device ?? ""), ref.device);
            return (
              <li key={id} className={cx("pair", ref.width > ref.height && "pair--wide")}>
                <div className="pair__head">
                  <span className="pair__title">{title}</span>
                </div>
                <button type="button" className="pair__shots" disabled={!A || !B} onClick={() => setOpen(id)} aria-label={`Compare ${title}: Try ${a} and Try ${b}`}>
                  {[
                    [A, a],
                    [B, b],
                  ].map(([s, n], i) => (
                    <figure key={i} className={cx("pair__fig", i === 1 && "pair__fig--after")}>
                      <figcaption>
                        {i === 0 ? "A" : "B"} · Try {n as string}
                      </figcaption>
                      <div className="pair__img" style={{ aspectRatio: `${ref.width} / ${ref.height}` }}>
                        {s ? <img src={(s as ShotRef).url} alt={`${title}, Try ${n as string}`} loading="lazy" /> : <span className="pair__none">Not captured</span>}
                      </div>
                    </figure>
                  ))}
                </button>
                <CompareDialog open={open === id} onClose={() => setOpen(null)} project={slug} title={`${title}: Try ${a} vs Try ${b}`} a={side(A, a)} b={side(B, b)} />
              </li>
            );
          })}
        </ul>
      )}
    </div>
  );
}
