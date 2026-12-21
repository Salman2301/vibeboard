// Smart guides for the design canvas: snap a moving box (or the edges being resized) to the edges and centres of its
// siblings and its parent, within 6 screen px, and describe the red guide lines and spacing labels the overlay draws.
// Pure math on world-space rects.
import type { Guide, Rect } from "./store";

export const SNAP_PX = 6;

export interface SnapResult {
  dx: number;
  dy: number;
  guides: Guide[];
}

const xs = (r: Rect) => [r.x, r.x + r.w / 2, r.x + r.w];
const ys = (r: Rect) => [r.y, r.y + r.h / 2, r.y + r.h];

/** The best snap of `moving` (already offset by the drag) to `targets`; threshold in world px. */
export function snapRect(moving: Rect, targets: Rect[], threshold: number, axes: { x: boolean; y: boolean } = { x: true, y: true }): SnapResult {
  let bestX: { d: number; at: number; t: Rect } | null = null;
  let bestY: { d: number; at: number; t: Rect } | null = null;
  const mx = xs(moving);
  const my = ys(moving);
  for (const t of targets) {
    if (axes.x)
      for (const c of xs(t))
        for (const m of mx) {
          const d = c - m;
          if (Math.abs(d) <= threshold && (!bestX || Math.abs(d) < Math.abs(bestX.d))) bestX = { d, at: c, t };
        }
    if (axes.y)
      for (const c of ys(t))
        for (const m of my) {
          const d = c - m;
          if (Math.abs(d) <= threshold && (!bestY || Math.abs(d) < Math.abs(bestY.d))) bestY = { d, at: c, t };
        }
  }
  const dx = bestX?.d ?? 0;
  const dy = bestY?.d ?? 0;
  const snapped: Rect = { x: moving.x + dx, y: moving.y + dy, w: moving.w, h: moving.h };
  const guides: Guide[] = [];
  if (bestX) guides.push(...guidesFor("x", bestX.at, snapped, targets));
  if (bestY) guides.push(...guidesFor("y", bestY.at, snapped, targets));
  return { dx, dy, guides };
}

/** A guide line along `at` spanning the moving rect and every target touching that line, with gap labels. */
function guidesFor(axis: "x" | "y", at: number, m: Rect, targets: Rect[]): Guide[] {
  const eps = 0.5;
  const on = targets.filter((t) => (axis === "x" ? xs(t) : ys(t)).some((v) => Math.abs(v - at) < eps));
  const out: Guide[] = [];
  let lo = axis === "x" ? m.y : m.x;
  let hi = axis === "x" ? m.y + m.h : m.x + m.w;
  for (const t of on) {
    lo = Math.min(lo, axis === "x" ? t.y : t.x);
    hi = Math.max(hi, axis === "x" ? t.y + t.h : t.x + t.w);
  }
  out.push(axis === "x" ? { x1: at, y1: lo, x2: at, y2: hi } : { x1: lo, y1: at, x2: hi, y2: at });
  // Spacing to the nearest target on that line (the gap between the boxes).
  let best: Guide | null = null;
  let bestGap = Infinity;
  for (const t of on) {
    if (axis === "x") {
      const gap = t.y > m.y + m.h ? t.y - (m.y + m.h) : m.y > t.y + t.h ? m.y - (t.y + t.h) : -1;
      if (gap > 0 && gap < bestGap) {
        bestGap = gap;
        const y1 = t.y > m.y ? m.y + m.h : t.y + t.h;
        best = { x1: at, y1, x2: at, y2: y1 + gap, label: String(Math.round(gap)) };
      }
    } else {
      const gap = t.x > m.x + m.w ? t.x - (m.x + m.w) : m.x > t.x + t.w ? m.x - (t.x + t.w) : -1;
      if (gap > 0 && gap < bestGap) {
        bestGap = gap;
        const x1 = t.x > m.x ? m.x + m.w : t.x + t.w;
        best = { x1, y1: at, x2: x1 + gap, y2: at, label: String(Math.round(gap)) };
      }
    }
  }
  if (best) out.push(best);
  return out;
}

/** Snap single edges (resizing): each moving x or y value snaps to the nearest target line. */
export function snapEdges(movingX: number[], movingY: number[], targets: Rect[], threshold: number): { dx: number; dy: number; lines: { x?: number; y?: number } } {
  let bx: { d: number; at: number } | null = null;
  let by: { d: number; at: number } | null = null;
  for (const t of targets) {
    for (const c of xs(t))
      for (const m of movingX) {
        const d = c - m;
        if (Math.abs(d) <= threshold && (!bx || Math.abs(d) < Math.abs(bx.d))) bx = { d, at: c };
      }
    for (const c of ys(t))
      for (const m of movingY) {
        const d = c - m;
        if (Math.abs(d) <= threshold && (!by || Math.abs(d) < Math.abs(by.d))) by = { d, at: c };
      }
  }
  return { dx: bx?.d ?? 0, dy: by?.d ?? 0, lines: { x: bx?.at, y: by?.at } };
}

/** Distances from `a` to `b` for the ⌥ measure: up to four labelled lines. */
export function measureBetween(a: Rect, b: Rect): Guide[] {
  const out: Guide[] = [];
  const acx = a.x + a.w / 2;
  const acy = a.y + a.h / 2;
  const inside = a.x >= b.x && a.y >= b.y && a.x + a.w <= b.x + b.w && a.y + a.h <= b.y + b.h;
  if (inside) {
    // a inside b: distances to b's four edges.
    out.push({ x1: acx, y1: b.y, x2: acx, y2: a.y, label: String(Math.round(a.y - b.y)) });
    out.push({ x1: acx, y1: a.y + a.h, x2: acx, y2: b.y + b.h, label: String(Math.round(b.y + b.h - a.y - a.h)) });
    out.push({ x1: b.x, y1: acy, x2: a.x, y2: acy, label: String(Math.round(a.x - b.x)) });
    out.push({ x1: a.x + a.w, y1: acy, x2: b.x + b.w, y2: acy, label: String(Math.round(b.x + b.w - a.x - a.w)) });
    return out.filter((g) => g.label !== "0");
  }
  if (b.x >= a.x + a.w) out.push({ x1: a.x + a.w, y1: acy, x2: b.x, y2: acy, label: String(Math.round(b.x - a.x - a.w)) });
  else if (b.x + b.w <= a.x) out.push({ x1: b.x + b.w, y1: acy, x2: a.x, y2: acy, label: String(Math.round(a.x - b.x - b.w)) });
  if (b.y >= a.y + a.h) out.push({ x1: acx, y1: a.y + a.h, x2: acx, y2: b.y, label: String(Math.round(b.y - a.y - a.h)) });
  else if (b.y + b.h <= a.y) out.push({ x1: acx, y1: b.y + b.h, x2: acx, y2: a.y, label: String(Math.round(a.y - b.y - b.h)) });
  return out;
}
