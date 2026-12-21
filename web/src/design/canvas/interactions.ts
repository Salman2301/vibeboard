// The design canvas's pointer state machine (docs/plans/design-canvas.md, "Selecting", "Moving and resizing",
// "Tools"): one pointer gesture at a time is idle → pending → one of pan, marquee, move, reorder, resize, draw or pinch.
// Canvas.tsx feeds it native pointer events; it reads hits from the DOM, writes the document through ops.ts (a whole
// drag is one undo step), and paints marquee, smart guides, insertion line and previews through store.transient.
//
// Modifiers: ⇧ adds to the selection / locks the drag axis / keeps the ratio / squares the shape; ⌥ duplicates on drag
// / resizes and draws from the centre; ⌘ (ctrl) picks the deepest node. Space, middle button and the hand tool pan.
// Touch: one finger pans the empty canvas, a tap selects, a drag on a selected node moves it, two fingers pinch and pan.
import { designDevice, isAbsolute, isAutoLayout, newDesignId, toPx, type DesignNode } from "../../../../src/shared/design";
import { clientToCanvas, clientToWorld, intersects, nodeEl, nodesAtPoint, unionRect, worldRect } from "../dom";
import {
  addNodeAt,
  createFrame,
  duplicate,
  isFrameId,
  moveNodes,
  nodeById,
  pointInBox,
  select,
  selectionScope,
  setGeometry,
  setTool,
  updateNodes,
  zoomTo,
} from "../ops";
import { snapEdges, snapRect, SNAP_PX } from "../snap";
import { beginTx, clearTransient, endTx, framesInOrder, getDesign, setDesign, setTransient, type Rect, type Tool } from "../store";
import { locate, pathTo } from "../tree";
import { markFresh, startEditing, startFreshText } from "../text";
import { closeMenu, openMenu, startRename } from "../uiStore";
import { isMac, toast } from "../../ui";

const DRAG_START_PX = 3;

type Handle = "nw" | "n" | "ne" | "e" | "se" | "s" | "sw" | "w";

interface Base {
  pointerId: number;
  startClient: { x: number; y: number };
  startWorld: { x: number; y: number };
}

type Gesture =
  | (Base & { kind: "pending"; hit: string | null; deep: boolean; shift: boolean; alt: boolean; touch: boolean; frameBg: boolean; label: boolean })
  | (Base & { kind: "pan"; vx: number; vy: number })
  | (Base & { kind: "marquee"; base: string[]; candidates: { id: string; r: Rect }[] })
  | (Base & { kind: "move"; items: MoveItem[]; startBox: Rect; targets: Rect[] })
  | (Base & { kind: "reorder"; id: string; parentId: string; startRect: Rect; el: HTMLElement | null; drop: Drop | null })
  | (Base & { kind: "resize"; handle: Handle; items: ResizeItem[]; startBox: Rect; targets: Rect[] })
  | (Base & { kind: "draw"; tool: Tool; parentId: string | null });

interface MoveItem {
  id: string;
  frame: boolean;
  x0: number;
  y0: number;
}

interface ResizeItem {
  id: string;
  frame: boolean;
  abs: boolean;
  world: Rect;
  /** left/top in its parent (absolute nodes). */
  x0: number;
  y0: number;
  text: boolean;
}

type Drop = { kind: "index"; parentId: string; index: number } | { kind: "abs"; parentId: string; at: { x: number; y: number } } | null;

let g: Gesture | null = null;
const touches = new Map<number, { x: number; y: number }>();
let pinch: { d0: number; z0: number; mid0: { x: number; y: number }; vx: number; vy: number } | null = null;

const zoom = () => getDesign().viewport.zoom;

// ---------------------------------------------------------------- hits

/** The node a click picks at this element, per the scope rules (selection first, then its siblings, then frame children). */
export function resolveHit(target: EventTarget | null, deep: boolean): string | null {
  const el = target instanceof Element ? (target.closest("[data-nid]") as HTMLElement | null) : null;
  if (!el || el.closest(".dz-label")) return null;
  const nid = el.dataset.nid!;
  const s = getDesign();
  const loc = locate(s, nid);
  if (!loc) return null;
  const root = s.frames[loc.frameId]!.root;
  const path = pathTo(root, nid);
  if (deep) return nid;
  // A selected ancestor keeps the click (so a selected group drags as one), but never the frame itself: clicking
  // into a selected frame picks its child, like any frame.
  for (const id of s.selection) if (id !== path[0] && path.includes(id)) return id;
  const scope = selectionScope();
  if (scope) {
    const i = path.indexOf(scope);
    if (i >= 0 && i < path.length - 1) return path[i + 1]!;
  }
  return path[1] ?? path[0]!;
}

/** The deepest box under a client point that can take children (not inside `exclude`). */
export function boxAtPoint(cx: number, cy: number): string | null {
  return boxAt(cx, cy);
}

function boxAt(cx: number, cy: number, exclude: string | null = null): string | null {
  const s = getDesign();
  for (const id of nodesAtPoint(cx, cy)) {
    const loc = locate(s, id);
    if (!loc || loc.node.type !== "box" || loc.node.tag === "hr") continue;
    if (exclude && pathTo(s.frames[loc.frameId]!.root, id).includes(exclude)) continue;
    return id;
  }
  // Under the pointer but over a frame that is not rendered (far off) or on its edge: the frame's geometry.
  const p = clientToWorld(cx, cy);
  const frames = framesInOrder();
  for (let i = frames.length - 1; i >= 0; i--) {
    const f = frames[i]!;
    if (p.x >= f.x && p.x <= f.x + f.width && p.y >= f.y && p.y <= f.y + f.height && f.id !== exclude) return f.id;
  }
  return null;
}

// ---------------------------------------------------------------- pointer events

const isDrawTool = (t: Tool) => t === "frame" || t === "rect" || t === "ellipse" || t === "line" || t === "text";

export function onPointerDown(e: PointerEvent, canvas: HTMLElement): void {
  const target = e.target as Element;
  if (target.closest(".dz-text-editing")) return;
  if (target.closest("[data-dz-ui]")) return; // floating chrome over the canvas
  closeMenu();
  const s = getDesign();
  // Leaving a text edit: blur commits it.
  if (s.editing) (document.activeElement as HTMLElement | null)?.blur?.();

  if (e.pointerType === "touch") {
    touches.set(e.pointerId, { x: e.clientX, y: e.clientY });
    if (touches.size === 2) {
      cancelGesture();
      const [a, b] = [...touches.values()];
      const mid = clientToCanvas((a!.x + b!.x) / 2, (a!.y + b!.y) / 2);
      pinch = { d0: Math.hypot(a!.x - b!.x, a!.y - b!.y) || 1, z0: zoom(), mid0: mid, vx: s.viewport.x, vy: s.viewport.y };
      return;
    }
    if (touches.size > 2) return;
  } else if (e.button === 2) return; // the context menu handles it
  if (g) return;

  const base: Base = { pointerId: e.pointerId, startClient: { x: e.clientX, y: e.clientY }, startWorld: clientToWorld(e.clientX, e.clientY) };
  canvas.setPointerCapture?.(e.pointerId);

  if (e.button === 1 || s.spaceDown || s.tool === "hand") {
    e.preventDefault();
    startPan(base);
    return;
  }
  const handle = (target.closest("[data-handle]") as HTMLElement | null)?.dataset.handle as Handle | undefined;
  if (handle && !s.readOnly) {
    startResize(base, handle);
    return;
  }
  const label = target.closest(".dz-label") as HTMLElement | null;
  if (label) {
    const fid = label.dataset.frame!;
    if (e.shiftKey) select([fid], "toggle");
    else if (!s.selection.includes(fid)) select([fid]);
    g = { ...base, kind: "pending", hit: fid, deep: false, shift: e.shiftKey, alt: e.altKey, touch: e.pointerType === "touch", frameBg: false, label: true };
    return;
  }
  if (isDrawTool(s.tool) && !s.readOnly) {
    const parentId = boxAt(e.clientX, e.clientY);
    g = { ...base, kind: "draw", tool: s.tool, parentId };
    setDesign({ interaction: "draw" });
    return;
  }
  const deep = isMac ? e.metaKey : e.ctrlKey;
  const hit = resolveHit(target, deep);
  const frameBg = !!hit && isFrameId(hit) && !s.selection.includes(hit);
  if (e.pointerType === "touch") {
    // One finger: pans unless it starts on a selected node.
    g = { ...base, kind: "pending", hit, deep, shift: false, alt: false, touch: true, frameBg, label: false };
    return;
  }
  if (hit && !frameBg) {
    if (e.shiftKey) select([hit], "toggle");
    else if (!s.selection.includes(hit)) select([hit]);
  }
  g = { ...base, kind: "pending", hit, deep, shift: e.shiftKey, alt: e.altKey, touch: false, frameBg, label: false };
}

export function onPointerMove(e: PointerEvent): void {
  if (e.pointerType === "touch" && touches.has(e.pointerId)) {
    touches.set(e.pointerId, { x: e.clientX, y: e.clientY });
    if (pinch && touches.size >= 2) {
      const [a, b] = [...touches.values()];
      const d = Math.hypot(a!.x - b!.x, a!.y - b!.y) || 1;
      const mid = clientToCanvas((a!.x + b!.x) / 2, (a!.y + b!.y) / 2);
      // Pan by the midpoint's travel, zoom around it.
      setDesign({ viewport: { zoom: pinch.z0, x: pinch.vx + (mid.x - pinch.mid0.x), y: pinch.vy + (mid.y - pinch.mid0.y) } });
      zoomTo(pinch.z0 * (d / pinch.d0), mid);
      return;
    }
  }
  if (!g) {
    if (e.pointerType === "mouse" || e.pointerType === "pen") hoverAt(e);
    return;
  }
  if (e.pointerId !== g.pointerId) return;
  const world = clientToWorld(e.clientX, e.clientY);
  switch (g.kind) {
    case "pending": {
      if (Math.hypot(e.clientX - g.startClient.x, e.clientY - g.startClient.y) < DRAG_START_PX) return;
      const p = g;
      const s = getDesign();
      if (p.touch) {
        if (p.hit && s.selection.includes(p.hit) && !s.readOnly) startMove(p);
        else startPan(p);
      } else if (!p.hit || p.frameBg) startMarquee(p, e.shiftKey);
      else if (s.readOnly) startMarquee(p, e.shiftKey);
      else startMove(p);
      onPointerMove(e);
      return;
    }
    case "pan": {
      const v = getDesign().viewport;
      setDesign({ viewport: { ...v, x: g.vx + (e.clientX - g.startClient.x), y: g.vy + (e.clientY - g.startClient.y) } });
      return;
    }
    case "marquee": {
      const r = rectFrom(g.startWorld, world);
      const hits = g.candidates.filter((c) => intersects(c.r, r)).map((c) => c.id);
      const selection = e.shiftKey ? [...new Set([...g.base, ...hits])] : hits;
      setDesign({ selection, transient: { ...getDesign().transient, marquee: r } });
      return;
    }
    case "move":
      dragMove(g, world, e.shiftKey);
      return;
    case "reorder":
      dragReorder(g, e);
      return;
    case "resize":
      dragResize(g, world, e.shiftKey, e.altKey);
      return;
    case "draw":
      setTransient({ draw: drawRect(g, world, e.shiftKey, e.altKey) });
      return;
  }
}

export function onPointerUp(e: PointerEvent): void {
  if (e.pointerType === "touch") {
    touches.delete(e.pointerId);
    if (pinch) {
      if (touches.size < 2) pinch = null;
      return;
    }
  }
  if (!g || e.pointerId !== g.pointerId) return;
  const done = g;
  g = null;
  const world = clientToWorld(e.clientX, e.clientY);
  switch (done.kind) {
    case "pending":
      clickAt(done, e);
      break;
    case "move":
      finishMove(done, e);
      break;
    case "reorder":
      finishReorder(done);
      break;
    case "resize":
      endTx();
      break;
    case "draw":
      finishDraw(done, world, e.shiftKey, e.altKey);
      break;
    default:
      break;
  }
  clearTransient();
  setDesign({ interaction: null });
}

export function onPointerCancel(e: PointerEvent): void {
  touches.delete(e.pointerId);
  if (touches.size < 2) pinch = null;
  if (g && e.pointerId === g.pointerId) cancelGesture();
}

/** Abort the running gesture, keeping what it already did (a drag so far stays, as one undo step). */
export function cancelGesture(): void {
  if (!g) return;
  if (g.kind === "move" || g.kind === "resize") endTx();
  if (g.kind === "reorder" && g.el) g.el.style.opacity = "";
  g = null;
  clearTransient();
  setDesign({ interaction: null });
}

export const gestureActive = (): boolean => g !== null && g.kind !== "pending";

function hoverAt(e: PointerEvent): void {
  const s = getDesign();
  if (s.interaction || s.spaceDown || s.tool === "hand") {
    if (s.hover) setDesign({ hover: null });
    return;
  }
  const t = e.target as Element;
  const label = t.closest?.(".dz-label") as HTMLElement | null;
  const hit = label ? label.dataset.frame! : isDrawTool(s.tool) ? null : resolveHit(t, isMac ? e.metaKey : e.ctrlKey);
  if (hit !== s.hover) setDesign({ hover: hit });
}

// ---------------------------------------------------------------- click, double-click, menu

function clickAt(p: Extract<Gesture, { kind: "pending" }>, e: PointerEvent): void {
  const s = getDesign();
  if (p.touch) {
    select(p.hit ? [p.hit] : []);
    return;
  }
  if (p.label) {
    // A click on a selected frame's label among others: keep only it.
    if (!p.shift) select([p.hit!]);
    return;
  }
  if (!p.hit) {
    if (!p.shift) select([]);
    return;
  }
  if (p.frameBg) {
    select([p.hit], p.shift ? "toggle" : "replace");
    return;
  }
  // A plain click on a node of a multi-selection keeps only it.
  if (!p.shift && s.selection.length > 1 && s.selection.includes(p.hit) && !e.altKey) select([p.hit]);
}

/** Double-click: edit a text, or go one level into the box under the pointer. */
export function onDoubleClick(e: MouseEvent): void {
  const s = getDesign();
  // Pointer capture retargets the click to the canvas: look at what is under the pointer.
  const t = (document.elementFromPoint(e.clientX, e.clientY) ?? e.target) as Element;
  if (t.closest(".dz-text-editing") || t.closest("[data-dz-ui]")) return;
  const label = t.closest(".dz-label") as HTMLElement | null;
  if (label) {
    if (!s.readOnly) startRename(label.dataset.frame!);
    return;
  }
  const el = t.closest("[data-nid]") as HTMLElement | null;
  if (!el) return;
  const nid = el.dataset.nid!;
  const loc = locate(s, nid);
  if (!loc) return;
  const path = pathTo(s.frames[loc.frameId]!.root, nid);
  const cur = s.selection.length === 1 ? s.selection[0]! : null;
  if (cur) {
    const node = nodeById(cur);
    if (cur === nid || (node && (node.type === "text" || (node.type === "box" && !node.children?.length && typeof node.text === "string")) && path.includes(cur))) {
      startEditing(cur);
      return;
    }
    const i = path.indexOf(cur);
    if (i >= 0 && i < path.length - 1) {
      const next = path[i + 1]!;
      select([next]);
      const n = nodeById(next);
      if (n?.type === "text" && next === nid) startEditing(next);
      return;
    }
  }
  const hit = resolveHit(t, false);
  if (hit) {
    const n = nodeById(hit);
    if (n?.type === "text") startEditing(hit);
    else select([hit]);
  }
}

export function onContextMenu(e: MouseEvent): void {
  const t = e.target as Element;
  if (t.closest(".dz-text-editing")) return;
  e.preventDefault();
  if (t.closest("[data-dz-ui]")) return;
  const s = getDesign();
  const label = t.closest(".dz-label") as HTMLElement | null;
  const hit = label ? label.dataset.frame! : resolveHit(t, isMac ? e.metaKey : e.ctrlKey);
  if (hit && !s.selection.includes(hit)) select([hit]);
  if (!hit && !e.shiftKey) select([]);
  openMenu(e.clientX, e.clientY);
}

// ---------------------------------------------------------------- pan, marquee

function startPan(b: Base): void {
  const v = getDesign().viewport;
  g = { ...b, kind: "pan", vx: v.x, vy: v.y };
  setDesign({ interaction: "pan", hover: null });
}

function startMarquee(p: Base & { hit: string | null; frameBg: boolean }, shift: boolean): void {
  const s = getDesign();
  // Inside a frame's empty area: its direct children; on the canvas: frames.
  const frame = p.frameBg && p.hit ? s.frames[p.hit] : null;
  const candidates = frame
    ? (frame.root.children ?? []).filter((c) => !c.hidden && !c.locked).map((c) => ({ id: c.id, r: worldRect(c.id) })).filter((c): c is { id: string; r: Rect } => !!c.r)
    : framesInOrder().map((f) => ({ id: f.id, r: { x: f.x, y: f.y, w: f.width, h: f.height } }));
  g = { ...p, kind: "marquee", base: shift ? s.selection : [], candidates };
  setDesign({ interaction: "marquee", hover: null, ...(shift ? {} : { selection: [] }) });
}

function rectFrom(a: { x: number; y: number }, b: { x: number; y: number }): Rect {
  return { x: Math.min(a.x, b.x), y: Math.min(a.y, b.y), w: Math.abs(a.x - b.x), h: Math.abs(a.y - b.y) };
}

// ---------------------------------------------------------------- move

/** Rects to snap to: siblings and parent of the moving nodes (or the other frames). */
function snapTargets(ids: string[]): Rect[] {
  const s = getDesign();
  const moving = new Set(ids);
  const out: Rect[] = [];
  if (ids.every((id) => s.frames[id])) {
    for (const f of framesInOrder()) if (!moving.has(f.id)) out.push({ x: f.x, y: f.y, w: f.width, h: f.height });
    return out;
  }
  const parents = new Set<string>();
  for (const id of ids) {
    const l = locate(s, id);
    if (l?.parentId) parents.add(l.parentId);
  }
  for (const pid of parents) {
    const pr = worldRect(pid);
    if (pr) out.push(pr);
    for (const c of locate(s, pid)?.node.children ?? []) {
      if (moving.has(c.id) || c.hidden) continue;
      const r = worldRect(c.id);
      if (r) out.push(r);
    }
  }
  return out;
}

function startMove(p: Extract<Gesture, { kind: "pending" }>): void {
  const s = getDesign();
  if (s.readOnly) return;
  beginTx();
  let ids = s.selection.filter((id) => {
    const n = nodeById(id);
    return n && !n.locked;
  });
  if (p.alt && ids.length) ids = duplicate(ids, 0);
  const single = ids.length === 1 ? locate(getDesign(), ids[0]!) : null;
  if (single && single.depth > 0 && !isAbsolute(single.node) && single.parentId) {
    // A flow child: reorder in its auto layout, or drag it out.
    endTx();
    const el = nodeEl(single.node.id);
    if (el) el.style.opacity = "0.35";
    g = { ...p, kind: "reorder", id: single.node.id, parentId: single.parentId, startRect: worldRect(single.node.id) ?? { x: p.startWorld.x, y: p.startWorld.y, w: 1, h: 1 }, el, drop: null };
    setDesign({ interaction: "move", hover: null });
    return;
  }
  const items: MoveItem[] = [];
  for (const id of ids) {
    const f = getDesign().frames[id];
    if (f) {
      items.push({ id, frame: true, x0: f.x, y0: f.y });
      continue;
    }
    const loc = locate(getDesign(), id);
    if (!loc || !isAbsolute(loc.node) || !loc.parentId) continue;
    const left = parseFloat(loc.node.style.left ?? "");
    const top = parseFloat(loc.node.style.top ?? "");
    let x0 = Number.isFinite(left) && /px$|^-?[\d.]+$/.test(loc.node.style.left ?? "") ? left : NaN;
    let y0 = Number.isFinite(top) && /px$|^-?[\d.]+$/.test(loc.node.style.top ?? "") ? top : NaN;
    if (!Number.isFinite(x0) || !Number.isFinite(y0)) {
      const r = worldRect(id);
      const pr = worldRect(loc.parentId);
      x0 = r && pr ? r.x - pr.x : 0;
      y0 = r && pr ? r.y - pr.y : 0;
    }
    items.push({ id, frame: false, x0, y0 });
  }
  if (!items.length) {
    endTx();
    startMarquee({ ...p, frameBg: false, hit: null }, false);
    return;
  }
  const startBox = unionRect(items.map((i) => worldRect(i.id))) ?? { x: p.startWorld.x, y: p.startWorld.y, w: 0, h: 0 };
  g = { ...p, kind: "move", items, startBox, targets: snapTargets(items.map((i) => i.id)) };
  setDesign({ interaction: "move", hover: null, selection: ids });
}

function dragMove(m: Extract<Gesture, { kind: "move" }>, world: { x: number; y: number }, shift: boolean): void {
  let dx = world.x - m.startWorld.x;
  let dy = world.y - m.startWorld.y;
  if (shift) {
    if (Math.abs(dx) > Math.abs(dy)) dy = 0;
    else dx = 0;
  }
  const moved: Rect = { x: m.startBox.x + dx, y: m.startBox.y + dy, w: m.startBox.w, h: m.startBox.h };
  const snap = snapRect(moved, m.targets, SNAP_PX / zoom(), { x: !shift || dx !== 0, y: !shift || dy !== 0 });
  dx = Math.round(dx + snap.dx);
  dy = Math.round(dy + snap.dy);
  setGeometry(m.items.map((i) => ({ id: i.id, x: i.x0 + dx, y: i.y0 + dy })));
  setTransient({ guides: snap.guides, sizeLabel: null });
}

function finishMove(m: Extract<Gesture, { kind: "move" }>, e: PointerEvent): void {
  // An absolute node dropped over another frame moves into it.
  const nodes = m.items.filter((i) => !i.frame);
  if (nodes.length) {
    const s = getDesign();
    const p = clientToWorld(e.clientX, e.clientY);
    const frames = framesInOrder();
    let over: string | null = null;
    for (let i = frames.length - 1; i >= 0; i--) {
      const f = frames[i]!;
      if (p.x >= f.x && p.x <= f.x + f.width && p.y >= f.y && p.y <= f.y + f.height) {
        over = f.id;
        break;
      }
    }
    const ids = nodes.map((n) => n.id).filter((id) => {
      const l = locate(s, id);
      return l && over && l.frameId !== over;
    });
    if (over && ids.length) moveNodes(ids, over, -1);
  }
  endTx();
}

// ---------------------------------------------------------------- reorder (flow children)

function dragReorder(r: Extract<Gesture, { kind: "reorder" }>, e: PointerEvent): void {
  const world = clientToWorld(e.clientX, e.clientY);
  const dx = world.x - r.startWorld.x;
  const dy = world.y - r.startWorld.y;
  const ghost: Rect = { ...r.startRect, x: r.startRect.x + dx, y: r.startRect.y + dy };
  const s = getDesign();
  const parent = locate(s, r.parentId)?.node;
  const pr = worldRect(r.parentId);
  let drop: Drop = null;
  let insertion: { x1: number; y1: number; x2: number; y2: number } | null = null;
  const inside = pr && world.x >= pr.x && world.x <= pr.x + pr.w && world.y >= pr.y && world.y <= pr.y + pr.h;
  const target = inside && parent && isAutoLayout(parent) ? r.parentId : boxAt(e.clientX, e.clientY, r.id);
  const tnode = target ? locate(s, target)?.node : null;
  if (target && tnode && isAutoLayout(tnode)) {
    const row = (tnode.style.flexDirection ?? "row").startsWith("row");
    const kids = (tnode.children ?? []).filter((c) => c.id !== r.id && !c.hidden && !isAbsolute(c));
    const rects = kids.map((c) => ({ c, rr: worldRect(c.id) })).filter((x): x is { c: DesignNode; rr: Rect } => !!x.rr);
    let index = rects.length;
    for (let i = 0; i < rects.length; i++) {
      const rr = rects[i]!.rr;
      if ((row ? world.x : world.y) < (row ? rr.x + rr.w / 2 : rr.y + rr.h / 2)) {
        index = i;
        break;
      }
    }
    const tr = worldRect(target)!;
    // The line sits in the gap before the child at `index` (or after the last).
    const prev = rects[index - 1]?.rr;
    const next = rects[index]?.rr;
    if (row) {
      const x = prev && next ? (prev.x + prev.w + next.x) / 2 : next ? next.x - 2 : prev ? prev.x + prev.w + 2 : tr.x + 8;
      const ref = next ?? prev;
      insertion = { x1: x, y1: ref ? ref.y : tr.y + 4, x2: x, y2: ref ? ref.y + ref.h : tr.y + tr.h - 4 };
    } else {
      const y = prev && next ? (prev.y + prev.h + next.y) / 2 : next ? next.y - 2 : prev ? prev.y + prev.h + 2 : tr.y + 8;
      const ref = next ?? prev;
      insertion = { x1: ref ? ref.x : tr.x + 4, y1: y, x2: ref ? ref.x + ref.w : tr.x + tr.w - 4, y2: y };
    }
    // The index counts all children of the target (hidden and absolute ones too).
    const all = tnode.children ?? [];
    const realIndex = rects[index] ? all.findIndex((c) => c.id === rects[index]!.c.id) : all.length;
    drop = { kind: "index", parentId: target, index: realIndex };
  } else if (target) {
    drop = { kind: "abs", parentId: target, at: { x: ghost.x, y: ghost.y } };
  }
  r.drop = drop;
  setTransient({ ghost, insertion, guides: [] });
}

function finishReorder(r: Extract<Gesture, { kind: "reorder" }>): void {
  if (r.el) r.el.style.opacity = "";
  const drop = r.drop;
  if (!drop) return;
  if (drop.kind === "index") {
    moveNodes([r.id], drop.parentId, drop.index);
    return;
  }
  // Out of the auto layout: absolute in the box it landed on, where the ghost was.
  const box = worldRect(r.id);
  beginTx();
  try {
    moveNodes([r.id], drop.parentId, -1);
    const after = locate(getDesign(), r.id);
    if (after) {
      const p = pointInBox(drop.parentId, drop.at);
      updateNodes([r.id], (n) => {
        n.style = { ...n.style, position: "absolute", left: toPx(Math.round(p.x)), top: toPx(Math.round(p.y)) };
        // A flow child that filled its parent keeps the size it had.
        if (box && (!n.style.width || !/px$/.test(n.style.width))) n.style.width = toPx(Math.round(box.w));
      });
    }
  } finally {
    endTx();
  }
}

// ---------------------------------------------------------------- resize

function startResize(b: Base, handle: Handle): void {
  const s = getDesign();
  const items: ResizeItem[] = [];
  for (const id of s.selection) {
    const f = s.frames[id];
    const r = worldRect(id);
    if (!r) continue;
    if (f) {
      items.push({ id, frame: true, abs: true, world: r, x0: f.x, y0: f.y, text: false });
      continue;
    }
    const loc = locate(s, id);
    if (!loc || loc.node.locked || !loc.parentId) continue;
    const pr = worldRect(loc.parentId);
    const abs = isAbsolute(loc.node);
    const left = parseFloat(loc.node.style.left ?? "");
    const top = parseFloat(loc.node.style.top ?? "");
    items.push({ id, frame: false, abs, world: r, x0: Number.isFinite(left) ? left : pr ? r.x - pr.x : 0, y0: Number.isFinite(top) ? top : pr ? r.y - pr.y : 0, text: loc.node.type === "text" });
  }
  if (!items.length) return;
  beginTx();
  const startBox = unionRect(items.map((i) => i.world))!;
  g = { ...b, kind: "resize", handle, items, startBox, targets: snapTargets(items.map((i) => i.id)) };
  setDesign({ interaction: "resize", hover: null });
}

function dragResize(r: Extract<Gesture, { kind: "resize" }>, world: { x: number; y: number }, shift: boolean, alt: boolean): void {
  const b = r.startBox;
  const h = r.handle;
  let dx = world.x - r.startWorld.x;
  let dy = world.y - r.startWorld.y;
  const west = h.includes("w");
  const east = h.includes("e");
  const north = h.startsWith("n");
  const south = h.startsWith("s");
  // Snap the moving edges.
  let guides: { x1: number; y1: number; x2: number; y2: number }[] = [];
  if (!shift) {
    const mx = west ? [b.x + dx] : east ? [b.x + b.w + dx] : [];
    const my = north ? [b.y + dy] : south ? [b.y + b.h + dy] : [];
    const sn = snapEdges(mx, my, r.targets, SNAP_PX / zoom());
    dx += sn.dx;
    dy += sn.dy;
    guides = [];
    if (sn.lines.x !== undefined) guides.push({ x1: sn.lines.x, y1: b.y - 40, x2: sn.lines.x, y2: b.y + b.h + 40 });
    if (sn.lines.y !== undefined) guides.push({ x1: b.x - 40, y1: sn.lines.y, x2: b.x + b.w + 40, y2: sn.lines.y });
  }
  let x1 = b.x;
  let y1 = b.y;
  let x2 = b.x + b.w;
  let y2 = b.y + b.h;
  if (west) x1 += dx;
  if (east) x2 += dx;
  if (north) y1 += dy;
  if (south) y2 += dy;
  if (alt) {
    if (west) x2 -= dx;
    if (east) x1 -= dx;
    if (north) y2 += -dy;
    if (south) y1 -= dy;
  }
  const minSize = r.items.some((i) => i.frame) ? 16 : 1;
  let w = Math.max(minSize, x2 - x1);
  let hh = Math.max(minSize, y2 - y1);
  if (west && x2 - x1 < minSize) x1 = x2 - minSize;
  if (north && y2 - y1 < minSize) y1 = y2 - minSize;
  if (shift && b.w > 0 && b.h > 0) {
    const ratio = b.w / b.h;
    if (h === "n" || h === "s") w = hh * ratio;
    else if (h === "e" || h === "w") hh = w / ratio;
    else if (w / b.w > hh / b.h) hh = w / ratio;
    else w = hh * ratio;
    if (west) x1 = (alt ? b.x + b.w / 2 + w / 2 : b.x + b.w) - w;
    else if (!east) x1 = b.x + b.w / 2 - w / 2;
    else if (alt) x1 = b.x + b.w / 2 - w / 2;
    if (north) y1 = (alt ? b.y + b.h / 2 + hh / 2 : b.y + b.h) - hh;
    else if (!south) y1 = b.y + b.h / 2 - hh / 2;
    else if (alt) y1 = b.y + b.h / 2 - hh / 2;
  }
  const box: Rect = { x: Math.round(x1), y: Math.round(y1), w: Math.round(w), h: Math.round(hh) };
  const sx = b.w ? box.w / b.w : 1;
  const sy = b.h ? box.h / b.h : 1;
  const geo: { id: string; x?: number; y?: number; w?: number; h?: number }[] = [];
  const textFix: string[] = [];
  for (const it of r.items) {
    const nx = box.x + (it.world.x - b.x) * sx;
    const ny = box.y + (it.world.y - b.y) * sy;
    const nw = it.world.w * sx;
    const nh = it.world.h * sy;
    if (it.frame) geo.push({ id: it.id, x: nx, y: ny, w: nw, h: nh });
    else if (it.abs) geo.push({ id: it.id, x: it.x0 + (nx - it.world.x), y: it.y0 + (ny - it.world.y), w: nw, h: nh });
    else geo.push({ id: it.id, w: nw, h: nh });
    if (it.text && (west || east)) textFix.push(it.id);
  }
  setGeometry(geo);
  // Text given a width wraps inside it.
  if (textFix.some((id) => nodeById(id)?.style.whiteSpace !== "pre-wrap"))
    updateNodes(textFix, (n) => {
      n.style.whiteSpace = "pre-wrap";
    });
  setTransient({ guides, sizeLabel: `${box.w} × ${box.h}` });
}

// ---------------------------------------------------------------- draw

function drawRect(d: Extract<Gesture, { kind: "draw" }>, world: { x: number; y: number }, shift: boolean, alt: boolean): Rect & { tool: Tool; line?: { x1: number; y1: number; x2: number; y2: number } } {
  const a = d.startWorld;
  if (d.tool === "line") {
    let x2 = world.x;
    let y2 = world.y;
    if (shift) {
      const ang = Math.round(Math.atan2(y2 - a.y, x2 - a.x) / (Math.PI / 4)) * (Math.PI / 4);
      const len = Math.hypot(x2 - a.x, y2 - a.y);
      x2 = a.x + Math.cos(ang) * len;
      y2 = a.y + Math.sin(ang) * len;
    }
    return { ...rectFrom(a, { x: x2, y: y2 }), tool: d.tool, line: { x1: a.x, y1: a.y, x2, y2 } };
  }
  let w = world.x - a.x;
  let h = world.y - a.y;
  if (shift) {
    const m = Math.max(Math.abs(w), Math.abs(h));
    w = Math.sign(w || 1) * m;
    h = Math.sign(h || 1) * m;
  }
  const r = alt ? { x: a.x - Math.abs(w), y: a.y - Math.abs(h), w: Math.abs(w) * 2, h: Math.abs(h) * 2 } : rectFrom(a, { x: a.x + w, y: a.y + h });
  return { x: Math.round(r.x), y: Math.round(r.y), w: Math.round(r.w), h: Math.round(r.h), tool: d.tool };
}

const INK = "#1e1e1e";

function finishDraw(d: Extract<Gesture, { kind: "draw" }>, world: { x: number; y: number }, shift: boolean, alt: boolean): void {
  const s = getDesign();
  const moved = Math.hypot(world.x - d.startWorld.x, world.y - d.startWorld.y) * s.viewport.zoom >= DRAG_START_PX;
  const r = moved ? drawRect(d, world, shift, alt) : null;
  const at = d.startWorld;
  const parent = d.parentId;
  const id = newDesignId("n");
  let created: string | null = null;
  if (d.tool === "frame") {
    if (parent) {
      const rr = r ?? { x: at.x - 50, y: at.y - 50, w: 100, h: 100 };
      created = addNodeAt(parent, { id, type: "box", name: "Frame", tag: "div", style: { width: toPx(Math.max(1, rr.w)), height: toPx(Math.max(1, rr.h)), backgroundColor: "#ffffff", overflow: "hidden" }, children: [] }, rr);
    } else if (r && r.w >= 2 && r.h >= 2) created = createFrame({ width: r.w, height: r.h, device: null }, { x: r.x, y: r.y });
    else {
      const dev = designDevice(s.frameDevice);
      created = createFrame({ device: s.frameDevice }, { x: Math.round(at.x - (dev?.width ?? 402) / 2), y: Math.round(at.y - (dev?.height ?? 874) / 2) });
    }
  } else if (d.tool === "rect" || d.tool === "ellipse") {
    const rr = r && r.w >= 1 && r.h >= 1 ? r : { x: at.x - 50, y: at.y - 50, w: 100, h: 100 };
    const node: DesignNode = {
      id,
      type: "box",
      name: d.tool === "rect" ? "Rectangle" : "Ellipse",
      tag: "div",
      shape: d.tool,
      style: { width: toPx(rr.w), height: toPx(rr.h), backgroundColor: "#d9d9d9", ...(d.tool === "ellipse" ? { borderRadius: "50%" } : {}) },
      children: [],
    };
    if (parent) created = addNodeAt(parent, node, rr);
    else {
      // Outside every frame: a frame of that size.
      created = createFrame({ width: Math.max(16, rr.w), height: Math.max(16, rr.h), device: null }, { x: rr.x, y: rr.y });
    }
  } else if (d.tool === "line") {
    const l = r?.line ?? { x1: at.x, y1: at.y, x2: at.x + 100, y2: at.y };
    if (!parent) toast({ title: "Draw lines inside a frame", tone: "neutral" });
    else {
      const len = Math.max(1, Math.round(Math.hypot(l.x2 - l.x1, l.y2 - l.y1)));
      const deg = Math.round((Math.atan2(l.y2 - l.y1, l.x2 - l.x1) * 180) / Math.PI * 10) / 10;
      const node: DesignNode = { id, type: "box", name: "Line", tag: "div", shape: "line", style: { width: toPx(len), height: "0px", borderTop: `2px solid ${INK}`, ...(deg ? { transform: `rotate(${deg}deg)`, transformOrigin: "0 0" } : {}) }, children: [] };
      created = addNodeAt(parent, node, { x: l.x1, y: l.y1 });
    }
  } else if (d.tool === "text") {
    if (!parent) toast({ title: "Click inside a frame to add text", tone: "neutral" });
    else {
      const fixed = r && r.w >= 8;
      const node: DesignNode = { id, type: "text", name: "Text", tag: "p", text: "", style: { fontSize: "16px", lineHeight: "1.4", color: INK, whiteSpace: fixed ? "pre-wrap" : "pre", ...(fixed ? { width: toPx(r!.w) } : {}) } };
      startFreshText();
      created = addNodeAt(parent, node, fixed ? r! : { x: at.x, y: at.y - 11 });
      if (created) {
        markFresh(created);
        setTool("move");
        startEditing(created);
        return;
      }
      // Nothing created: close the transaction the fresh text opened.
      endTx();
    }
  }
  setTool("move");
  if (created) setDesign({ selection: [created] });
}
