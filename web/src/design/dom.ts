// Coordinates and measuring for the design canvas. Frames render as real DOM inside a transformed world layer, so the
// browser's layout is the source of truth for where a node is: these helpers read node boxes from the DOM (by their
// data-nid attribute) and convert between client, canvas (screen px inside the canvas element) and world (canvas px of
// the design, y down) coordinates.
//
//   const r = worldRect(id);              // { x, y, w, h } in world px, or null when not rendered
//   const p = clientToWorld(e.clientX, e.clientY);
import { px } from "../../../src/shared/design";
import { getDesign, type Rect, type Viewport } from "./store";
import { treeIndex } from "./tree";

let canvasEl: HTMLElement | null = null;

/** The canvas element registers itself here (one canvas at a time). */
export function setCanvasEl(el: HTMLElement | null): void {
  canvasEl = el;
}

export const getCanvasEl = (): HTMLElement | null => canvasEl;

/** The canvas element's size in px (a sane default before it mounts). */
export function canvasSize(): { w: number; h: number } {
  const r = canvasEl?.getBoundingClientRect();
  return r && r.width > 0 ? { w: r.width, h: r.height } : { w: 1200, h: 800 };
}

/** The rendered element of a node (or a frame's root, by the frame id). */
export function nodeEl(id: string): HTMLElement | null {
  if (!canvasEl) return null;
  return canvasEl.querySelector<HTMLElement>(`[data-nid="${CSS.escape(id)}"]`);
}

export function clientToCanvas(cx: number, cy: number): { x: number; y: number } {
  const r = canvasEl?.getBoundingClientRect();
  return { x: cx - (r?.left ?? 0), y: cy - (r?.top ?? 0) };
}

export function canvasToWorld(x: number, y: number, v: Viewport = getDesign().viewport): { x: number; y: number } {
  return { x: (x - v.x) / v.zoom, y: (y - v.y) / v.zoom };
}

export function worldToCanvas(x: number, y: number, v: Viewport = getDesign().viewport): { x: number; y: number } {
  return { x: x * v.zoom + v.x, y: y * v.zoom + v.y };
}

export function clientToWorld(cx: number, cy: number): { x: number; y: number } {
  const c = clientToCanvas(cx, cy);
  return canvasToWorld(c.x, c.y);
}

/** A world rect as a canvas (screen) rect. */
export function rectToCanvas(r: Rect, v: Viewport = getDesign().viewport): Rect {
  return { x: r.x * v.zoom + v.x, y: r.y * v.zoom + v.y, w: r.w * v.zoom, h: r.h * v.zoom };
}

/** A node's box in world px, measured from the DOM; frames use their own geometry. Null when not rendered. */
export function worldRect(id: string): Rect | null {
  const s = getDesign();
  const f = s.frames[id];
  if (f) return { x: f.x, y: f.y, w: f.width, h: f.height };
  const el = nodeEl(id);
  if (!el || !canvasEl) return approxWorldRect(id);
  const r = el.getBoundingClientRect();
  const c = canvasEl.getBoundingClientRect();
  const v = s.viewport;
  return { x: (r.left - c.left - v.x) / v.zoom, y: (r.top - c.top - v.y) / v.zoom, w: r.width / v.zoom, h: r.height / v.zoom };
}

/** Without DOM: the sum of absolute left/top offsets from the frame, and the style size (100 when unknown). */
export function approxWorldRect(id: string): Rect | null {
  const s = getDesign();
  for (const fid of s.order) {
    const f = s.frames[fid];
    if (!f) continue;
    const idx = treeIndex(f.root);
    let e = idx.get(id);
    if (!e) continue;
    const node = e.node;
    let x = f.x;
    let y = f.y;
    while (e && e.parentId) {
      x += px(e.node.style.left) ?? 0;
      y += px(e.node.style.top) ?? 0;
      e = idx.get(e.parentId);
    }
    return { x, y, w: px(node.style.width) ?? 100, h: px(node.style.height) ?? 100 };
  }
  return null;
}

/**
 * A node's box relative to its parent's padding box (what left/top mean for an absolute child), in world px.
 * Uses the DOM when rendered, else the style.
 */
export function rectInParent(id: string, parentId: string): Rect | null {
  const r = worldRect(id);
  const p = worldRect(parentId);
  if (!r || !p) return null;
  const pel = nodeEl(parentId);
  let bl = 0;
  let bt = 0;
  if (pel) {
    const cs = getComputedStyle(pel);
    bl = parseFloat(cs.borderLeftWidth) || 0;
    bt = parseFloat(cs.borderTopWidth) || 0;
  }
  return { x: r.x - p.x - bl, y: r.y - p.y - bt, w: r.w, h: r.h };
}

/** The union of rects (null for none). */
export function unionRect(rects: (Rect | null)[]): Rect | null {
  let out: Rect | null = null;
  for (const r of rects) {
    if (!r) continue;
    if (!out) out = { ...r };
    else {
      const x = Math.min(out.x, r.x);
      const y = Math.min(out.y, r.y);
      out = { x, y, w: Math.max(out.x + out.w, r.x + r.w) - x, h: Math.max(out.y + out.h, r.y + r.h) - y };
    }
  }
  return out;
}

export const intersects = (a: Rect, b: Rect): boolean => a.x < b.x + b.w && a.x + a.w > b.x && a.y < b.y + b.h && a.y + a.h > b.y;

/** The node ids under a client point, topmost first (only rendered, hit-testable nodes). */
export function nodesAtPoint(cx: number, cy: number): string[] {
  if (!canvasEl) return [];
  const out: string[] = [];
  for (const el of document.elementsFromPoint(cx, cy)) {
    if (!canvasEl.contains(el)) continue;
    const nid = (el as HTMLElement).dataset?.nid;
    if (nid && !out.includes(nid)) out.push(nid);
  }
  return out;
}
