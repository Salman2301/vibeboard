// Watch a thread's change live (?live=n): the commented shot next to the same page served by the dev server of the
// thread's checkout, so edits show as the agent makes them (the app's own hot reload). A message box sends "bigger"
// while it works. The try captured at the turn's end stays the record; this is only a window.
//   {liveTarget(task, comments, board, isWeb) && <Button onClick={() => setQuery({ live: task.number })}>Watch live</Button>}
import { useEffect, useLayoutEffect, useRef, useState, type KeyboardEvent } from "react";
import type { Board, Comment, Id, ShotRef, Task } from "../../../src/shared/types";
import { api, errorMessage } from "../api";
import { screenOn } from "../board/devices";
import { Button, Icon, IconButton, Kbd, Portal, Skeleton, Spinner, TaskStateChip, useFocusTrap, useInterval, useLayer } from "../ui";
import { ShotMarks } from "./CompareDialog";
import { StationLine } from "./Station";
import { askedScreens, tryShotsOf, useBefore } from "./Tries";
import "./task.css";

/** A dev server stops after 10 idle minutes; asking again keeps it up while the window is open. */
const KEEP_ALIVE_MS = 4 * 60_000;
const SETTLED = ["applied", "discarded"];

export interface LiveTarget {
  screenId: string;
  /** The shot whose page is opened live: the commented one, else the latest try's, else the screen's current. */
  shotId: Id;
  title: string;
  /** The CSS viewport the shot was taken at, so the page lays out as it did in the capture. */
  viewport: { w: number; h: number };
}

function viewportOf(shot: ShotRef | null | undefined): { w: number; h: number } | null {
  if (!shot) return null;
  if (shot.capture?.viewport) return shot.capture.viewport;
  return shot.width > shot.height ? { w: 1280, h: 800 } : { w: 390, h: 844 };
}

/**
 * The page to watch for a thread: the first screen it is about (asked, then the latest try's, then any it captured)
 * that belongs to a web app. Null when there is none, or the thread is settled.
 */
export function liveTarget(task: Task, comments: readonly Comment[] | null | undefined, board: Board | null, isWeb: (app: string) => boolean): LiveTarget | null {
  if (!board || SETTLED.includes(task.state)) return null;
  const tries = tryShotsOf(board, task);
  const last = task.iterations.at(-1)?.n ?? null;
  const lastShots = last ? (tries[last] ?? {}) : {};
  const order = [...askedScreens(task, comments as Comment[]), ...Object.keys(lastShots), ...board.screens.filter((s) => s.candidates.some((c) => c.taskId === task.id)).map((s) => s.id)];
  for (const id of new Set(order)) {
    const screen = board.screens.find((s) => s.id === id);
    if (!screen || !isWeb(screen.app)) continue;
    const on = screenOn(screen, "");
    const commented = (comments ?? []).find((c) => task.commentIds.includes(c.id) && c.screenId === id && c.shotId);
    const tried = lastShots[id] ?? null;
    const shotId = commented?.shotId ?? tried?.id ?? on?.current?.id ?? null;
    if (!shotId) continue;
    const viewport = viewportOf(on?.current) ?? viewportOf(tried) ?? { w: 1280, h: 800 };
    return { screenId: id, shotId, title: screen.title, viewport };
  }
  return null;
}

/** The page at `viewport` width, scaled down to fit its box (never up), as tall as the box allows. */
function useFit(viewportW: number): { box: React.RefObject<HTMLDivElement | null>; scale: number; height: number } {
  const box = useRef<HTMLDivElement>(null);
  const [size, setSize] = useState({ w: 0, h: 0 });
  useLayoutEffect(() => {
    const el = box.current;
    if (!el) return;
    const ro = new ResizeObserver(([e]) => setSize({ w: e.contentRect.width, h: e.contentRect.height }));
    ro.observe(el);
    return () => ro.disconnect();
  }, []);
  const scale = size.w > 0 ? Math.min(1, size.w / viewportW) : 1;
  return { box, scale, height: size.h / scale };
}

export function LiveOverlay({ task, slug, board, target, onClose }: { task: Task; slug: string; board: Board | null; target: LiveTarget; onClose: () => void }) {
  const ref = useRef<HTMLElement>(null);
  useLayer(true, { modal: true, onEscape: onClose });
  useFocusTrap(ref, true, { autoFocus: true, restore: true });
  const before = useBefore(slug, board, task, target.screenId, "");
  const [live, setLive] = useState<{ url: string; from: string } | null>(null);
  const [error, setError] = useState<string | null>(null);
  const [frameKey, setFrameKey] = useState(0);
  const fit = useFit(target.viewport.w);

  const load = async (quiet: boolean) => {
    if (!quiet) setError(null);
    try {
      const out = await api.taskLive(task.id, target.shotId);
      setLive((prev) => (prev && prev.url === out.url && prev.from === out.from ? prev : out));
      setError(null);
    } catch (err) {
      setError(errorMessage(err));
    }
  };
  useEffect(() => {
    setLive(null);
    void load(false);
    // Only a new thread or page asks again; the keep-alive below covers the rest.
  }, [task.id, target.shotId]);
  useInterval(() => void load(true), live ? KEEP_ALIVE_MS : null);

  // Apps without hot reload show the turn's edits once it ends.
  const wasWorking = useRef(task.state === "working");
  useEffect(() => {
    const working = task.state === "working";
    if (wasWorking.current && !working) setFrameKey((k) => k + 1);
    wasWorking.current = working;
  }, [task.state]);

  // A parked thread comes back to its station on a message; ask again once it is at work.
  const desk = task.station?.desk?.state ?? null;
  useEffect(() => {
    if (error && desk === "attached") void load(false);
  }, [desk]);

  return (
    <Portal>
      <section ref={ref} className="live-overlay" role="dialog" aria-modal="true" aria-label={`Watch thread #${task.number} live`}>
        <header className="review-overlay__head">
          <button type="button" className="review-overlay__back" onClick={onClose} data-autofocus>
            <Icon name="chevron-left" size={14} />
            Board
          </button>
          <h2 className="review-overlay__title" title={task.title}>
            <span className="review-overlay__n">Thread #{task.number}</span>
            <span className="review-overlay__name">{task.title}</span>
          </h2>
          <TaskStateChip state={task.state} tryNumber={task.iterations.at(-1)?.n ?? null} kind={task.kind} />
          <StationLine task={task} compact className="review-overlay__station" />
          <span className="review-overlay__hint">
            <Kbd keys="esc" /> to close
          </span>
        </header>
        <div className="live-overlay__body">
          <figure className="live-overlay__side">
            <figcaption className="live-overlay__cap">{before.side?.label ?? "Before"}</figcaption>
            <div className="live-overlay__before">
              {before.loading ? (
                <Skeleton width="100%" height={240} radius={0} />
              ) : before.side ? (
                <div className="live-overlay__shot" style={{ aspectRatio: `${before.side.width} / ${before.side.height}` }}>
                  <img src={before.side.url} alt={`${target.title}, before`} />
                  <ShotMarks side={before.side} />
                </div>
              ) : (
                <span className="live-overlay__none">{before.isNew ? "New screen" : "No earlier shot"}</span>
              )}
            </div>
          </figure>
          <figure className="live-overlay__side live-overlay__side--live">
            <figcaption className="live-overlay__cap">
              <span className="live-overlay__dot" aria-hidden />
              Live{live ? ` from ${live.from}` : ""}
              <span className="live-overlay__url" title={live?.url}>
                {live ? new URL(live.url).pathname : target.title}
              </span>
              {live && (
                <>
                  <IconButton icon="refresh" size="sm" label="Reload" onClick={() => setFrameKey((k) => k + 1)} />
                  <IconButton icon="external" size="sm" label="Open in a new tab" onClick={() => window.open(live.url, "_blank", "noopener")} />
                </>
              )}
            </figcaption>
            <div ref={fit.box} className="live-overlay__frame">
              {live ? (
                <iframe
                  key={`${live.url}#${frameKey}`}
                  src={live.url}
                  title={`${target.title}, live`}
                  style={{ width: target.viewport.w, height: fit.height, transform: `scale(${fit.scale})` }}
                />
              ) : error ? (
                <div className="live-overlay__msg" role="alert">
                  <p>{error}</p>
                  <Button size="sm" icon="refresh" onClick={() => void load(false)}>
                    Try again
                  </Button>
                </div>
              ) : (
                <div className="live-overlay__msg">
                  <Spinner size={18} />
                  <p>Starting the dev server…</p>
                </div>
              )}
            </div>
          </figure>
        </div>
        <LiveSay task={task} />
      </section>
    </Portal>
  );
}

/** One line to the agent while you watch ("bigger", "keep the old colour"). */
function LiveSay({ task }: { task: Task }) {
  const [text, setText] = useState("");
  const [busy, setBusy] = useState(false);
  const [error, setError] = useState<string | null>(null);
  const send = async () => {
    const t = text.trim();
    if (!t || busy) return;
    setBusy(true);
    setError(null);
    try {
      await api.sayToTask(task.id, t);
      setText("");
    } catch (err) {
      setError(errorMessage(err));
    } finally {
      setBusy(false);
    }
  };
  const onKey = (e: KeyboardEvent<HTMLInputElement>) => {
    if (e.key === "Enter" && !e.shiftKey && !e.nativeEvent.isComposing) {
      e.preventDefault();
      void send();
    }
  };
  return (
    <footer className="live-overlay__say">
      <input
        className="live-overlay__input"
        value={text}
        onChange={(e) => setText(e.target.value)}
        onKeyDown={onKey}
        placeholder="Tell the agent what to change while you watch: “bigger”, “keep the old colour”…"
        aria-label={`Message thread #${task.number}`}
      />
      <Button size="sm" variant="primary" icon="send" loading={busy} disabled={!text.trim()} onClick={() => void send()}>
        Send
      </Button>
      {error && (
        <span className="live-overlay__err" role="alert">
          {error}
        </span>
      )}
    </footer>
  );
}
