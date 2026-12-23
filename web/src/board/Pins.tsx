// Comment pins, annotation drawings, and the annotate surface used while composing.
import { useRef, useState, type CSSProperties, type PointerEvent as ReactPointerEvent } from "react";
import type { Annotation, Comment } from "../../../src/shared/types";
import { PathLoader, cx } from "../ui";
import { commentStrokeScale, constrainPercent, type CommentMark, type Pt } from "./annotations";
import { PIN_STATE_LABEL, clamp, truncate, type PinState } from "./model";

// ---------------------------------------------------------------- pin

export interface PinProps {
  comment: Pick<Comment, "id" | "number" | "x" | "y" | "text">;
  state: PinState;
  selected?: boolean;
  /** Pinned on an older version than the one shown. */
  old?: boolean;
  unread?: boolean;
  draft?: boolean;
  onClick?: () => void;
  style?: CSSProperties;
  className?: string;
}

export function Pin({ comment, state, selected, old, unread, draft, onClick, style, className }: PinProps) {
  // A pin loads while its thread works, and while the comment itself is still being sent (it has no number yet).
  const loading = state === "working" || (!comment.number && !draft);
  const n = comment.number ? String(comment.number) : draft ? "+" : "…";
  const label = draft ? "New comment" : `Comment #${comment.number || "new"}, ${PIN_STATE_LABEL[state]}${old ? ", pinned on an older version" : ""}: ${truncate(comment.text, 80)}`;
  return (
    <button
      type="button"
      className={cx("pin", "nodrag", "nopan", `pin--${state}`, selected && "is-selected", old && "pin--old", unread && "pin--unread", draft && "pin--draft", className)}
      style={{ left: `${comment.x}%`, top: `${comment.y}%`, ...style }}
      aria-label={label}
      title={draft ? undefined : old ? "Pinned on an older screenshot" : undefined}
      data-pin={comment.id}
      onClick={(e) => {
        e.stopPropagation();
        onClick?.();
      }}
      onPointerDown={(e) => e.stopPropagation()}
    >
      <span className="pin__body">
        <span className="pin__n">{n}</span>
      </span>
      {loading && <PathLoader shape="pin" className="pin__loader" />}
      {unread && <span className="pin__unread" aria-hidden="true" />}
    </button>
  );
}

// ---------------------------------------------------------------- annotations

function toPx(p: [number, number], w: number, h: number): [number, number] {
  return [(p[0] / 100) * w, (p[1] / 100) * h];
}

function Shape({ a, w, h, sw: base }: { a: Annotation; w: number; h: number; sw: number }) {
  const sw = base * commentStrokeScale(a.stroke);
  const two = a.points.length >= 2 ? [toPx(a.points[0], w, h), toPx(a.points[1], w, h)] : null;
  if ((a.kind === "box" || a.kind === "ellipse") && two) {
    const [[x1, y1], [x2, y2]] = two;
    if (a.kind === "ellipse") return <ellipse cx={(x1 + x2) / 2} cy={(y1 + y2) / 2} rx={Math.abs(x2 - x1) / 2} ry={Math.abs(y2 - y1) / 2} fill="none" stroke={a.color} strokeWidth={sw} />;
    return <rect x={Math.min(x1, x2)} y={Math.min(y1, y2)} width={Math.abs(x2 - x1)} height={Math.abs(y2 - y1)} rx={sw * 1.5} fill="none" stroke={a.color} strokeWidth={sw} />;
  }
  if (a.kind === "line" && two) {
    const [[x1, y1], [x2, y2]] = two;
    return <line x1={x1} y1={y1} x2={x2} y2={y2} stroke={a.color} strokeWidth={sw} strokeLinecap="round" />;
  }
  if (a.kind === "arrow" && two) {
    const [[x1, y1], [x2, y2]] = two;
    const ang = Math.atan2(y2 - y1, x2 - x1);
    const len = sw * 4.2;
    const p1: [number, number] = [x2 - len * Math.cos(ang - 0.45), y2 - len * Math.sin(ang - 0.45)];
    const p2: [number, number] = [x2 - len * Math.cos(ang + 0.45), y2 - len * Math.sin(ang + 0.45)];
    return (
      <g stroke={a.color} strokeWidth={sw} strokeLinecap="round" strokeLinejoin="round">
        <line x1={x1} y1={y1} x2={x2 - (len / 2) * Math.cos(ang)} y2={y2 - (len / 2) * Math.sin(ang)} />
        <polygon points={`${x2},${y2} ${p1[0]},${p1[1]} ${p2[0]},${p2[1]}`} fill={a.color} />
      </g>
    );
  }
  if (a.kind === "pen" && a.points.length >= 2) {
    const d = a.points.map((p, i) => `${i ? "L" : "M"}${toPx(p, w, h).join(" ")}`).join(" ");
    return <path d={d} fill="none" stroke={a.color} strokeWidth={sw} strokeLinecap="round" strokeLinejoin="round" />;
  }
  return null;
}

export function Annotations({ items, w, h, dim, className }: { items: Annotation[]; w: number; h: number; dim?: boolean; className?: string }) {
  if (!items.length) return null;
  const sw = Math.max(2, w / 115);
  return (
    <svg className={cx("annotations", dim && "annotations--dim", className)} viewBox={`0 0 ${w} ${h}`} preserveAspectRatio="none" aria-hidden="true">
      <g className="annotations__halo">
        {items.map((a) => (
          <Shape key={`h${a.id}`} a={{ ...a, color: "rgb(0 0 0 / 0.35)" }} w={w} h={h} sw={sw + 2} />
        ))}
      </g>
      {items.map((a) => (
        <Shape key={a.id} a={a} w={w} h={h} sw={sw} />
      ))}
    </svg>
  );
}

// ---------------------------------------------------------------- annotate surface (drawing on a shot)

let seq = 0;

/**
 * Drawing a comment mark on a shot. `w` x `h` is the whole shot at the surface's width; the surface covers the part of
 * it that is shown (top-aligned, a card's crop or all of it), and points are in % of the whole shot. Shift makes
 * squares, circles and 45° lines. A finished mark goes to `onMark` (the draft's, or a new draft's first mark).
 */
export function AnnotateSurface({ tool, color, stroke, w, h, onMark }: { tool: CommentMark; color: string; stroke: 1 | 2 | 3; w: number; h: number; onMark: (a: Annotation) => void }) {
  const ref = useRef<HTMLDivElement>(null);
  const [live, setLive] = useState<Annotation | null>(null);
  const pct = (e: ReactPointerEvent): Pt => {
    const r = ref.current!.getBoundingClientRect();
    const fullH = r.width * (h / w);
    return [Math.round(clamp(((e.clientX - r.left) / r.width) * 100, 0, 100) * 10) / 10, Math.round(clamp(((e.clientY - r.top) / fullH) * 100, 0, (r.height / fullH) * 100) * 10) / 10];
  };
  return (
    <div
      ref={ref}
      className={cx("annotate-surface", "nodrag", "nopan", "nowheel", `annotate-surface--${tool}`)}
      role="img"
      aria-label={`Drawing a ${tool} on the screenshot`}
      onPointerDown={(e) => {
        e.stopPropagation();
        e.preventDefault();
        (e.target as HTMLElement).setPointerCapture(e.pointerId);
        const p = pct(e);
        setLive({ id: `an_${Date.now().toString(36)}_${seq++}`, kind: tool, points: tool === "pen" ? [p] : [p, p], color, ...(stroke !== 2 ? { stroke } : {}) });
      }}
      onPointerMove={(e) => {
        if (!live) return;
        const p = pct(e);
        if (live.kind === "pen") return setLive({ ...live, points: [...live.points, p] });
        const r = ref.current!.getBoundingClientRect();
        setLive({ ...live, points: [live.points[0], constrainPercent(live.points[0], p, tool, e.shiftKey, r.width, r.width * (h / w))] });
      }}
      onPointerUp={() => {
        if (!live) return;
        const [a, b] = [live.points[0], live.points[live.points.length - 1]];
        const big = Math.hypot(b[0] - a[0], b[1] - a[1]) > 1.5 || live.points.length > 4;
        if (big) onMark(live);
        setLive(null);
      }}
      onClick={(e) => e.stopPropagation()}
    >
      {live && (
        <div className="shot-frame__page" style={{ aspectRatio: `${w} / ${h}` }}>
          <Annotations items={[live]} w={w} h={h} />
        </div>
      )}
    </div>
  );
}
