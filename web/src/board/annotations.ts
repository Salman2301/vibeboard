// Board annotations' geometry (Annotate.tsx draws them): a drag or a pen stroke in board px becomes a drawing or shape
// item (its box in board px, its points in 0..1 of the box, as src/board/items.ts checks them), and back to SVG.
// Shift keeps circles and squares, and snaps arrows and lines to 45°. Pure: unit-tested in
// test/unit/web/annotations.test.ts.
import type { BoardItemData, BoardItemKind, BoardShape } from "../../../src/shared/types.ts";

export type Pt = [number, number];

/** The tools of the annotate toolbar: select (move, delete) and one per thing drawn. */
export type AnnotationTool = "select" | "pen" | BoardShape;

/** As the daemon checks them (src/board/items.ts). */
export const MAX_POINTS = 2000;
export const MIN_BOX = 40;
export const MIN_STROKE = 0.5;
export const MAX_STROKE = 500;
/** The stroke widths of the toolbar, in screen px at the zoom the mark is drawn at. */
export const STROKE_SIZES = [2, 4, 8] as const;

/** The item a finished mark becomes (POST /board-items). */
export interface AnnotationInput {
  kind: Extract<BoardItemKind, "drawing" | "shape">;
  x: number;
  y: number;
  w: number;
  h: number;
  data: BoardItemData;
}

/** Ramer–Douglas–Peucker: the points that keep the stroke within `epsilon` px of what was drawn (ends always kept). */
export function simplify(points: readonly Pt[], epsilon: number): Pt[] {
  if (points.length <= 2) return points.map((p) => [p[0], p[1]]);
  const keep = new Uint8Array(points.length);
  keep[0] = keep[points.length - 1] = 1;
  const stack: [number, number][] = [[0, points.length - 1]];
  while (stack.length) {
    const [a, b] = stack.pop()!;
    let max = -1;
    let at = -1;
    for (let i = a + 1; i < b; i++) {
      const d = segmentDistance(points[i], points[a], points[b]);
      if (d > max) {
        max = d;
        at = i;
      }
    }
    if (at !== -1 && max > epsilon) {
      keep[at] = 1;
      stack.push([a, at], [at, b]);
    }
  }
  return points.filter((_, i) => keep[i]).map((p) => [p[0], p[1]]);
}

function segmentDistance(p: Pt, a: Pt, b: Pt): number {
  const dx = b[0] - a[0];
  const dy = b[1] - a[1];
  const len = dx * dx + dy * dy;
  const t = len ? Math.max(0, Math.min(1, ((p[0] - a[0]) * dx + (p[1] - a[1]) * dy) / len)) : 0;
  return Math.hypot(p[0] - (a[0] + t * dx), p[1] - (a[1] + t * dy));
}

/** A pen stroke simplified to at most `max` points: `epsilon` doubled until it fits. */
export function simplifyTo(points: readonly Pt[], epsilon: number, max = MAX_POINTS): Pt[] {
  let eps = Math.max(epsilon, 1e-6);
  let out = simplify(points, eps);
  while (out.length > max) {
    eps *= 2;
    out = simplify(points, eps);
  }
  return out;
}

/** The integer box around `points`, `pad` px wider on each side, at least `min` px each way (centred). */
export function annotationBox(points: readonly Pt[], pad: number, min = MIN_BOX): { x: number; y: number; w: number; h: number } {
  const xs = points.map((p) => p[0]);
  const ys = points.map((p) => p[1]);
  const span = (lo: number, hi: number): [number, number] => {
    let start = Math.floor(lo - pad);
    let size = Math.ceil(hi + pad) - start;
    if (size < min) {
      start = Math.round((lo + hi) / 2 - min / 2);
      size = min;
    }
    return [start, size];
  };
  const [x, w] = span(Math.min(...xs), Math.max(...xs));
  const [y, h] = span(Math.min(...ys), Math.max(...ys));
  return { x, y, w, h };
}

/** Board px to 0..1 of the box (rounded to 0.0001, as the daemon keeps them). */
export function normalise(points: readonly Pt[], box: { x: number; y: number; w: number; h: number }): Pt[] {
  const r = (v: number) => Math.round(Math.max(0, Math.min(1, v)) * 10_000) / 10_000;
  return points.map((p) => [r((p[0] - box.x) / box.w), r((p[1] - box.y) / box.h)]);
}

/** 0..1 of a w × h box to px in it. */
export function denormalise(points: readonly Pt[], w: number, h: number): Pt[] {
  return points.map((p) => [p[0] * w, p[1] * h]);
}

/**
 * Where a shape's drag ends: with shift, ellipses and rectangles keep a square box (the larger side) and arrows and
 * lines snap to the nearest 45°.
 */
export function constrainEnd(start: Pt, end: Pt, shape: BoardShape, shift: boolean): Pt {
  if (!shift) return end;
  const dx = end[0] - start[0];
  const dy = end[1] - start[1];
  if (shape === "ellipse" || shape === "rect") {
    const side = Math.max(Math.abs(dx), Math.abs(dy));
    return [start[0] + (dx < 0 ? -side : side), start[1] + (dy < 0 ? -side : side)];
  }
  const len = Math.hypot(dx, dy);
  const angle = Math.round(Math.atan2(dy, dx) / (Math.PI / 4)) * (Math.PI / 4);
  return [start[0] + round2(len * Math.cos(angle)), start[1] + round2(len * Math.sin(angle))];
}

const round2 = (v: number) => Math.round(v * 100) / 100;

/** The stroke width saved for a toolbar size drawn at `zoom`: the same on-screen width as drawn, in board px. */
export function strokeAt(screenPx: number, zoom: number): number {
  return Math.max(MIN_STROKE, Math.min(MAX_STROKE, Math.round((screenPx / (zoom || 1)) * 100) / 100));
}

/**
 * A finished mark (points in board px) as the item to create; null when there is nothing to keep (a shape dragged less
 * than `minDrag` board px, an empty stroke). Pen strokes are simplified to within `epsilon` board px.
 */
export function toAnnotation(tool: Exclude<AnnotationTool, "select">, points: readonly Pt[], stroke: number, opts: { epsilon: number; minDrag: number }): AnnotationInput | null {
  if (!points.length) return null;
  if (tool === "pen") {
    const pts = simplifyTo(points.length === 1 ? [points[0], points[0]] : points, opts.epsilon);
    if (pts.length < 2) pts.push([pts[0][0], pts[0][1]]);
    const box = annotationBox(pts, stroke / 2 + 2);
    return { kind: "drawing", ...box, data: { stroke, points: normalise(pts, box) } };
  }
  const from = points[0];
  const to = points[points.length - 1];
  if (Math.hypot(to[0] - from[0], to[1] - from[1]) < opts.minDrag) return null;
  const pad = tool === "arrow" ? stroke * 2.5 + 2 : stroke / 2 + 2;
  const box = annotationBox([from, to], pad);
  return { kind: "shape", ...box, data: { stroke, shape: tool, points: normalise([from, to], box) } };
}

// ---------------------------------------------------------------- SVG

/** A smooth path through the points (quadratic curves between midpoints). */
export function penPath(points: readonly Pt[]): string {
  if (!points.length) return "";
  const f = (v: number) => String(Math.round(v * 100) / 100);
  const [first] = points;
  if (points.length < 3) return `M${f(first[0])} ${f(first[1])}${points.slice(1).map((p) => ` L${f(p[0])} ${f(p[1])}`).join("")}`;
  let d = `M${f(first[0])} ${f(first[1])}`;
  for (let i = 1; i < points.length - 1; i++) {
    const [x, y] = points[i];
    const [nx, ny] = points[i + 1];
    d += ` Q${f(x)} ${f(y)} ${f((x + nx) / 2)} ${f((y + ny) / 2)}`;
  }
  const last = points[points.length - 1];
  return `${d} L${f(last[0])} ${f(last[1])}`;
}

/** An arrow: the shaft (stopping inside the head) and the head's triangle, for a stroke width. */
export function arrowGeometry(from: Pt, to: Pt, stroke: number): { shaft: [Pt, Pt]; head: [Pt, Pt, Pt] } {
  const ang = Math.atan2(to[1] - from[1], to[0] - from[0]);
  const len = Math.max(stroke * 4, 10);
  const a: Pt = [to[0] - len * Math.cos(ang - 0.45), to[1] - len * Math.sin(ang - 0.45)];
  const b: Pt = [to[0] - len * Math.cos(ang + 0.45), to[1] - len * Math.sin(ang + 0.45)];
  const end: Pt = [to[0] - (len / 2) * Math.cos(ang), to[1] - (len / 2) * Math.sin(ang)];
  return { shaft: [from, end], head: [to, a, b] };
}

// ---------------------------------------------------------------- comment marks (on a shot, in % of it)

/** A mark drawn on a shot while writing a comment (the comment's Annotation.kind). */
export type CommentMark = "box" | "ellipse" | "arrow" | "line" | "pen";
/** The composer's tool row: pick an element, drop a plain pin, or draw one of the marks. */
export type CommentTool = "select" | "pin" | CommentMark;
export const COMMENT_MARKS: readonly CommentMark[] = ["box", "ellipse", "arrow", "line", "pen"];
export const isCommentMark = (tool: CommentTool | null | undefined): tool is CommentMark => !!tool && (COMMENT_MARKS as readonly string[]).includes(tool);

/** The board's ink names as the hex a comment stores (src/comments/render.ts reads hex; "ink" is theme-dependent, so not here). */
export const INK_HEX = { red: "#f04438", orange: "#f79009", yellow: "#eab308", green: "#17b26a", blue: "#2e90fa", pink: "#ee46bc" } as const;
export type InkName = keyof typeof INK_HEX;
export const COMMENT_INKS = Object.keys(INK_HEX) as InkName[];

/** The board ink of a comment colour (for a board item drawn from the composer's tools); red when it is not one of ours. */
export function inkOfHex(hex: string): InkName {
  const found = COMMENT_INKS.find((k) => INK_HEX[k] === hex.toLowerCase());
  return found ?? "red";
}

/** A comment mark as the board shape it draws on the empty board (the composer's tools there make board items). */
export function boardToolOf(mark: CommentMark): Exclude<AnnotationTool, "select"> {
  return mark === "box" ? "rect" : mark;
}

/** Stroke sizes 1..3 against the medium default, as src/comments/render.ts scales them in the image T3 gets. */
export function commentStrokeScale(stroke: 1 | 2 | 3 | undefined): number {
  return stroke === 1 ? 0.5 : stroke === 3 ? 1.75 : 1;
}

/**
 * Shift on a shot: points are % of a w x h shot, so squares and 45° are worked out in px and turned back into %.
 */
export function constrainPercent(start: Pt, end: Pt, mark: CommentMark, shift: boolean, w: number, h: number): Pt {
  if (!shift || mark === "pen" || w <= 0 || h <= 0) return end;
  const toPx = (p: Pt): Pt => [(p[0] / 100) * w, (p[1] / 100) * h];
  const [x, y] = constrainEnd(toPx(start), toPx(end), mark === "box" ? "rect" : mark, true);
  const clampPct = (v: number) => Math.round(Math.max(0, Math.min(100, v)) * 10) / 10;
  return [clampPct((x / w) * 100), clampPct((y / h) * 100)];
}

/** Where the pin of a comment that starts with a mark goes: a shape's centre, a pen stroke's first point, an arrow's tip. */
export function pinForMark(mark: CommentMark, points: readonly Pt[]): Pt {
  const first = points[0] ?? [50, 50];
  const last = points[points.length - 1] ?? first;
  if (mark === "box" || mark === "ellipse") return [Math.round(((first[0] + last[0]) / 2) * 10) / 10, Math.round(((first[1] + last[1]) / 2) * 10) / 10];
  if (mark === "arrow") return last;
  return first;
}
