// The editing commands of the design canvas: what the canvas, the shortcuts, the context menu, the panels
// (web/src/design/panels) and the flows (web/src/design/flows) call. Every command is one undo step (wrap several in
// beginTx/endTx from store.ts to merge them) and saves by itself (sync.ts watches the document).
//
// Nodes
//   insertNodes(nodes, target?)        → new ids. Fresh ids are assigned. target: { parentId?, index?, at?: world point
//                                        (centre), keepPosition? }. Without a parent: the selected box or frame, the
//                                        frame under `at` or the viewport centre, else a new frame. In an auto layout
//                                        box nodes flow (after the selected child, or before a trailing tab bar or
//                                        footer: flowInsertIndex); elsewhere they become absolute (centred, or kept).
//   updateNodes(ids, fn)               fn gets a copy of each node (style copied too) to change in place or replace.
//   setStyle(ids, patch)               merge style; "" or undefined removes a property.
//   moveNodes(ids, parentId, index)    reparent / reorder (layers drag). Absolute nodes keep their place on screen.
//   deleteNodes(ids) / deleteSelection()
//   duplicate(ids?, offset?)           frames go right of the original; nodes go after it (+10px when absolute).
//   group(ids?) / ungroup(ids?) / frameSelection(ids?)
//   addAutoLayout(ids?) / removeAutoLayout(ids?)
//   zOrder(ids, "forward" | "backward" | "front" | "back")
//   align(ids, "left" | "hcenter" | "right" | "top" | "vcenter" | "bottom")   one node: within its parent
//   distribute(ids, "x" | "y")
//   nudge(dx, dy)                      absolute nodes and frames move; flow children reorder along their axis.
//   rename(id, name) / toggleHidden(ids?) / toggleLocked(ids?)
// Frames
//   createFrame({ device?, width?, height?, name?, platform?, kind? }, at?)  → frame id (at: world top-left; default:
//                                        right of the rightmost frame, 120px apart, top-aligned with it)
//   addFrames(frames)                  put whole frames (templates, paste); ids and screen ids are made unique.
//   updateFrame(id, patch)             x, y, width, height (the root follows), device, name, screenId, platform, …
// Selection and view
//   select(ids, mode?) / selectAll() / selectChildren() / selectParent() / clearSelection()
//   zoomToFit() / zoomToSelection() / zoomTo(zoom, anchor?) / zoomBy(factor, anchor?) / panBy(dx, dy)
//   setTool(tool)
// Reading
//   selectedNodes(), frameOf(id), nodeById(id), isFrameId(id), selectionFrameIds(), selectionScope()
import {
  DESIGN_DEVICES,
  cloneWithNewIds,
  designDevice,
  isAbsolute,
  isAutoLayout,
  newDesignId,
  newFrameRoot,
  px,
  screenIdFrom,
  toPx,
  uniqueScreenId,
  MAX_CANVAS_COORD,
  MAX_FRAME_SIZE,
  MIN_FRAME_SIZE,
  type DesignFrame,
  type DesignFrameKind,
  type DesignNode,
  type DesignPlatform,
  type DesignStyle,
} from "../../../src/shared/design";
import { canvasSize, nodeEl, rectInParent, unionRect, worldRect } from "./dom";
import { flowInsertIndex, framePositionAfter } from "./placement";
import { MAX_ZOOM, MIN_ZOOM, beginTx, commitDoc, endTx, framesInOrder, getDesign, setDesign, type Rect, type Tool } from "./store";
import { cleanStyle, editTree, insertIntoTree, locate, pathTo, removeFromTree, topmost, treeIndex, withRoot, type Doc } from "./tree";

// ---------------------------------------------------------------- reading

export const isFrameId = (id: string): boolean => !!getDesign().frames[id];

export function nodeById(id: string): DesignNode | null {
  return locate(getDesign(), id)?.node ?? null;
}

/** The frame a node is in (a frame id gives the frame). */
export function frameOf(id: string): DesignFrame | null {
  const s = getDesign();
  const l = locate(s, id);
  return l ? (s.frames[l.frameId] ?? null) : null;
}

export function selectedNodes(): DesignNode[] {
  const s = getDesign();
  return s.selection.map((id) => locate(s, id)?.node).filter((n): n is DesignNode => !!n);
}

/** The frames the selection touches (frames selected, or the frames of selected nodes), in canvas order. */
export function selectionFrameIds(): string[] {
  const s = getDesign();
  const set = new Set<string>();
  for (const id of s.selection) {
    const l = locate(s, id);
    if (l) set.add(l.frameId);
  }
  return s.order.filter((id) => set.has(id));
}

/** The box whose children a click picks first: the parent of the selection, or null (frame level). */
export function selectionScope(): string | null {
  const s = getDesign();
  const first = s.selection[0];
  if (!first || s.frames[first]) return null;
  return locate(s, first)?.parentId ?? null;
}

const ABS_KEYS: (keyof DesignStyle)[] = ["position", "left", "top", "right", "bottom"];
const FLEX_KEYS: (keyof DesignStyle)[] = ["display", "flexDirection", "flexWrap", "gap", "rowGap", "columnGap", "justifyContent", "alignItems", "alignContent"];

function withoutKeys(style: DesignStyle, keys: (keyof DesignStyle)[]): DesignStyle {
  const out = { ...style };
  for (const k of keys) delete out[k];
  return out;
}

const round = (n: number): number => Math.round(n * 100) / 100;
const clampCoord = (n: number): number => Math.max(-MAX_CANVAS_COORD, Math.min(MAX_CANVAS_COORD, round(n)));
const clampSize = (n: number): number => Math.max(MIN_FRAME_SIZE, Math.min(MAX_FRAME_SIZE, Math.round(n)));

/** Absolute placement in a parent. */
function placeAbs(style: DesignStyle, r: Rect, size: boolean): DesignStyle {
  const out: DesignStyle = { ...withoutKeys(style, ["right", "bottom"]), position: "absolute", left: toPx(r.x), top: toPx(r.y) };
  if (size) {
    out.width = toPx(Math.max(0, r.w));
    out.height = toPx(Math.max(0, r.h));
  }
  return out;
}

/** A box that holds absolute children must be their containing block. */
function ensureRelative(n: DesignNode): DesignNode {
  const pos = n.style.position;
  if (pos === "relative" || pos === "absolute" || pos === "fixed" || pos === "sticky") return n;
  return { ...n, style: { ...n.style, position: "relative" } };
}

/** Commit a set of per-frame root edits. */
function commitRoots(edits: Map<string, (root: DesignNode) => DesignNode>, selection?: string[]): boolean {
  return commitDoc((doc) => {
    let frames = doc.frames;
    for (const [fid, fn] of edits) {
      const f = frames[fid];
      if (!f) continue;
      const root = fn(f.root);
      if (root !== f.root) {
        if (frames === doc.frames) frames = { ...frames };
        frames[fid] = withRoot(f, root);
      }
    }
    return frames === doc.frames ? doc : { ...doc, frames };
  }, selection ? { selection } : {});
}

/** Ids grouped by their frame (unknown ids dropped). */
function byFrame(ids: readonly string[]): Map<string, string[]> {
  const s = getDesign();
  const out = new Map<string, string[]>();
  for (const id of ids) {
    const l = locate(s, id);
    if (!l) continue;
    const list = out.get(l.frameId) ?? [];
    list.push(id);
    out.set(l.frameId, list);
  }
  return out;
}

const sel = (ids?: readonly string[]): string[] => [...(ids ?? getDesign().selection)];

// ---------------------------------------------------------------- node edits

/** Change nodes: fn gets a copy (style copied) to mutate, or returns a replacement. Frames' roots by frame id. */
export function updateNodes(ids: readonly string[], fn: (node: DesignNode) => DesignNode | void): boolean {
  const edits = new Map<string, (root: DesignNode) => DesignNode>();
  for (const [fid, list] of byFrame(ids)) {
    edits.set(fid, (root) =>
      editTree(root, new Set(list), (n) => {
        const copy: DesignNode = { ...n, style: { ...n.style } };
        return fn(copy) ?? copy;
      }),
    );
  }
  return commitRoots(edits);
}

/** Merge a style patch into nodes; "" or undefined removes the property. A frame root's size stays the frame's. */
export function setStyle(ids: readonly string[], patch: DesignStyle): boolean {
  const s = getDesign();
  const frameIds = ids.filter((id) => s.frames[id]);
  beginTx();
  try {
    const changed = updateNodes(ids, (n) => {
      n.style = cleanStyle({ ...n.style, ...patch });
      if (s.frames[n.id]) {
        n.style.width = toPx(s.frames[n.id]!.width);
        n.style.height = toPx(s.frames[n.id]!.height);
      }
    });
    // A frame's width/height set through its root's style resize the frame.
    for (const id of frameIds) {
      const w = px(patch.width);
      const h = px(patch.height);
      if (w !== null || h !== null) updateFrame(id, { ...(w !== null ? { width: w } : {}), ...(h !== null ? { height: h } : {}) });
    }
    return changed;
  } finally {
    endTx();
  }
}

export function rename(id: string, name: string): void {
  const clean = name.trim().slice(0, 120);
  if (!clean) return;
  if (isFrameId(id)) {
    updateFrame(id, { name: clean });
    return;
  }
  updateNodes([id], (n) => {
    n.name = clean;
  });
}

export function toggleHidden(ids?: readonly string[]): void {
  const list = sel(ids).filter((id) => !isFrameId(id));
  if (!list.length) return;
  const nodes = list.map(nodeById);
  const hide = !nodes.every((n) => n?.hidden);
  // The selection stays, so the same shortcut shows them again.
  updateNodes(list, (n) => {
    if (hide) n.hidden = true;
    else delete n.hidden;
  });
}

export function toggleLocked(ids?: readonly string[]): void {
  const list = sel(ids).filter((id) => !isFrameId(id));
  if (!list.length) return;
  const lock = !list.map(nodeById).every((n) => n?.locked);
  updateNodes(list, (n) => {
    if (lock) n.locked = true;
    else delete n.locked;
  });
}

/** Delete nodes and frames. */
export function deleteNodes(ids: readonly string[]): void {
  const s = getDesign();
  const frames = ids.filter((id) => s.frames[id]);
  const nodes = ids.filter((id) => !s.frames[id]);
  const groups = byFrame(nodes);
  const gone = new Set(ids);
  commitDoc(
    (doc) => {
      const next = { ...doc.frames };
      for (const fid of frames) delete next[fid];
      for (const [fid, list] of groups) {
        const f = next[fid];
        if (f) next[fid] = withRoot(f, removeFromTree(f.root, new Set(list)));
      }
      return { frames: next, order: doc.order.filter((id) => !frames.includes(id)) };
    },
    { selection: s.selection.filter((id) => !gone.has(id)) },
  );
  setDesign({ editing: null, hover: null });
}

export function deleteSelection(): void {
  const s = getDesign();
  if (!s.selection.length) return;
  deleteNodes(s.selection);
  setDesign({ selection: [] });
}

// ---------------------------------------------------------------- frames

function nowIso(): string {
  return new Date().toISOString();
}

/**
 * Where a new frame goes: 120px right of the rightmost frame, top-aligned with it, so it continues that row. The
 * daemon places an agent's frames the same way (DesignStore.placeRight).
 */
export function nextFramePosition(): { x: number; y: number } {
  const at = framePositionAfter(framesInOrder());
  return { x: clampCoord(at.x), y: clampCoord(at.y) };
}

function takenScreenIds(except?: string): Set<string> {
  return new Set(framesInOrder().filter((f) => f.id !== except).map((f) => f.screenId));
}

function nextScreenName(): string {
  const names = new Set(framesInOrder().map((f) => f.name));
  for (let n = framesInOrder().length + 1; ; n++) if (!names.has(`Screen ${n}`)) return `Screen ${n}`;
}

export interface FrameSpec {
  device?: string | null;
  width?: number;
  height?: number;
  name?: string;
  platform?: DesignPlatform;
  kind?: DesignFrameKind;
}

/** A new frame object (not added). */
export function makeFrame(spec: FrameSpec, at?: { x: number; y: number }): DesignFrame {
  const dev = designDevice(spec.device ?? null);
  const width = clampSize(spec.width ?? dev?.width ?? 402);
  const height = clampSize(spec.height ?? dev?.height ?? 874);
  const id = newDesignId("frm");
  const name = spec.name?.trim() || nextScreenName();
  const pos = at ?? nextFramePosition();
  const now = nowIso();
  return {
    id,
    name,
    kind: spec.kind ?? "screen",
    x: clampCoord(pos.x),
    y: clampCoord(pos.y),
    width,
    height,
    device: dev && dev.width === width && dev.height === height ? dev.id : null,
    platform: spec.platform ?? dev?.platform ?? (width >= 700 ? "web" : "ios"),
    screenId: uniqueScreenId(screenIdFrom(name), takenScreenIds()),
    appId: null,
    route: null,
    start: framesInOrder().length === 0,
    notes: "",
    root: newFrameRoot(id, width, height),
    build: null,
    updatedBy: { kind: "owner", taskId: null },
    version: 0,
    createdAt: now,
    updatedAt: now,
  };
}

/** Create a frame from a preset or a size; selects it. */
export function createFrame(spec: FrameSpec, at?: { x: number; y: number }): string {
  const frame = makeFrame(spec, at);
  commitDoc((doc) => ({ frames: { ...doc.frames, [frame.id]: frame }, order: [...doc.order, frame.id] }), { selection: [frame.id] });
  return frame.id;
}

/** Add whole frames (a template, a paste): fresh ids, unique screen ids, placed in a row after the others unless they have a position. */
export function addFrames(frames: DesignFrame[], opts: { keepPosition?: boolean } = {}): string[] {
  const ids: string[] = [];
  const taken = takenScreenIds();
  const made: DesignFrame[] = [];
  let pos = nextFramePosition();
  for (const src of frames) {
    const id = newDesignId("frm");
    const screenId = uniqueScreenId(src.screenId || screenIdFrom(src.name), taken);
    taken.add(screenId);
    const at = opts.keepPosition ? { x: src.x, y: src.y } : pos;
    const now = nowIso();
    made.push({ ...structuredClone(src), id, screenId, x: clampCoord(at.x), y: clampCoord(at.y), root: cloneWithNewIds(src.root, id), build: null, version: 0, createdAt: now, updatedAt: now, updatedBy: { kind: "owner", taskId: null }, start: false });
    pos = { x: clampCoord(at.x + src.width + 120), y: at.y };
    ids.push(id);
  }
  commitDoc((doc) => {
    const next = { ...doc.frames };
    for (const f of made) next[f.id] = f;
    return { frames: next, order: [...doc.order, ...made.map((f) => f.id)] };
  }, { selection: ids });
  return ids;
}

/** Change a frame's own fields. Width/height resize the root; a device sets both (unless given). */
export function updateFrame(id: string, patch: Partial<Omit<DesignFrame, "id" | "root" | "version" | "createdAt" | "updatedAt" | "updatedBy" | "build">>): boolean {
  return commitDoc((doc) => {
    const f = doc.frames[id];
    if (!f) return doc;
    const next: DesignFrame = { ...f, ...patch };
    if (patch.device !== undefined && patch.device !== null && patch.width === undefined && patch.height === undefined) {
      const dev = designDevice(patch.device);
      if (dev) {
        next.width = dev.width;
        next.height = dev.height;
        next.platform = patch.platform ?? dev.platform;
      }
    }
    next.width = clampSize(next.width);
    next.height = clampSize(next.height);
    next.x = clampCoord(next.x);
    next.y = clampCoord(next.y);
    if (patch.screenId !== undefined) next.screenId = uniqueScreenId(screenIdFrom(patch.screenId) || "screen", takenScreenIds(id));
    // A custom size drops the preset; the preset's size (either orientation) keeps it.
    if ((patch.width !== undefined || patch.height !== undefined) && next.device) {
      const dev = designDevice(next.device);
      if (!dev || !((dev.width === next.width && dev.height === next.height) || (dev.width === next.height && dev.height === next.width))) next.device = null;
    }
    if (next.width !== f.width || next.height !== f.height) next.root = { ...f.root, style: { ...f.root.style, width: toPx(next.width), height: toPx(next.height) } };
    if (next.start && !f.start) {
      // One start frame per platform flow is plenty: starting here unmarks the others of the platform.
      const frames = { ...doc.frames, [id]: next };
      for (const o of Object.values(doc.frames)) if (o.id !== id && o.start && o.platform === next.platform) frames[o.id] = { ...o, start: false };
      return { ...doc, frames };
    }
    return { ...doc, frames: { ...doc.frames, [id]: next } };
  });
}

// ---------------------------------------------------------------- insert, move

export interface InsertTarget {
  parentId?: string;
  index?: number;
  /** World point the inserted nodes are centred on. */
  at?: { x: number; y: number };
  /** Keep the nodes' own left/top (a paste into the same kind of parent). */
  keepPosition?: boolean;
  /** Select the inserted nodes (default true). */
  select?: boolean;
}

function frameAt(p: { x: number; y: number }): DesignFrame | null {
  const frames = framesInOrder();
  for (let i = frames.length - 1; i >= 0; i--) {
    const f = frames[i]!;
    if (p.x >= f.x && p.x <= f.x + f.width && p.y >= f.y && p.y <= f.y + f.height) return f;
  }
  return null;
}

/** The world point at the centre of the canvas. */
export function viewportCentre(): { x: number; y: number } {
  const { w, h } = canvasSize();
  const v = getDesign().viewport;
  return { x: (w / 2 - v.x) / v.zoom, y: (h / 2 - v.y) / v.zoom };
}

/** Where inserted nodes go when the caller does not say: the selected box or frame, else a frame under the point. */
function defaultParent(at?: { x: number; y: number }): string | null {
  const s = getDesign();
  if (s.selection.length === 1) {
    const l = locate(s, s.selection[0]!);
    if (l) {
      if (l.node.type === "box" && (l.depth === 0 || (l.node.children?.length ?? 0) > 0 || !isAbsolute(l.node) || l.node.style.backgroundColor)) return l.node.id;
      if (l.parentId) return l.parentId;
    }
  } else if (s.selection.length > 1) {
    const fid = selectionFrameIds()[0];
    if (fid) return fid;
  }
  const f = frameAt(at ?? viewportCentre());
  return f ? f.id : null;
}

/** Insert nodes (fresh ids). Returns the new ids. See the file header for where they go. */
export function insertNodes(nodes: DesignNode[], target: InsertTarget = {}): string[] {
  if (!nodes.length || getDesign().readOnly) return [];
  const copies = nodes.map((n) => cloneWithNewIds(n));
  let parentId = target.parentId ?? defaultParent(target.at);
  beginTx();
  try {
    if (!parentId) {
      // No frame to put them in: a new frame that fits them.
      const w = Math.max(...copies.map((n) => px(n.style.width) ?? 0));
      const dev = w > 600 ? DESIGN_DEVICES.find((d) => d.id === "desktop") : DESIGN_DEVICES[0];
      const at = target.at ?? viewportCentre();
      parentId = createFrame({ device: dev?.id ?? null }, { x: at.x - (dev?.width ?? 400) / 2, y: at.y - (dev?.height ?? 800) / 2 });
    }
    const s = getDesign();
    const loc = locate(s, parentId);
    if (!loc) return [];
    const parent = loc.node.type === "box" ? loc.node : loc.parentId ? locate(s, loc.parentId)!.node : loc.node;
    const flow = isAutoLayout(parent);
    const index = target.index ?? (flow ? flowInsertIndex(parent, s.selection) : -1);
    let placed: DesignNode[];
    if (flow) {
      placed = copies.map((n) => ({ ...n, style: withoutKeys(n.style, ABS_KEYS) }));
    } else {
      const pr = worldRect(parent.id) ?? { x: 0, y: 0, w: 400, h: 400 };
      const sizes = copies.map((n) => ({ x: px(n.style.left) ?? 0, y: px(n.style.top) ?? 0, w: px(n.style.width) ?? 120, h: px(n.style.height) ?? 40 }));
      const keep = target.keepPosition && copies.every(isAbsolute);
      const bb = unionRect(sizes)!;
      let dx: number;
      let dy: number;
      if (keep && bb.x + bb.w <= pr.w + 1 && bb.y + bb.h <= pr.h + 1) {
        dx = 0;
        dy = 0;
      } else {
        const c = target.at ? { x: target.at.x - pr.x, y: target.at.y - pr.y } : { x: pr.w / 2, y: pr.h / 2 };
        dx = c.x - (bb.x + bb.w / 2);
        dy = c.y - (bb.y + bb.h / 2);
        if (!copies.every(isAbsolute)) {
          // Flow nodes have no left/top of their own: stack them from the centre.
          dx = c.x - bb.w / 2;
          dy = c.y - bb.h / 2;
        }
      }
      placed = copies.map((n, i) => {
        const r = sizes[i]!;
        const style: DesignStyle = { ...n.style, position: "absolute", left: toPx(Math.round(r.x + dx)), top: toPx(Math.round(r.y + dy)) };
        return { ...n, style };
      });
    }
    const ids = placed.map((n) => n.id);
    commitRoots(new Map([[loc.frameId, (root: DesignNode) => insertIntoTree(flow ? root : editTree(root, new Set([parent.id]), ensureRelative), parent.id, index, placed)]]), target.select === false ? undefined : ids);
    return ids;
  } finally {
    endTx();
  }
}

/** Move nodes into `parentId` at `index` (-1: the end). Absolute nodes keep their place on screen. */
export function moveNodes(ids: readonly string[], parentId: string, index: number): void {
  const s = getDesign();
  const ploc = locate(s, parentId);
  if (!ploc || ploc.node.type !== "box") return;
  const candidates = sel(ids).filter((id) => {
    const l = locate(s, id);
    // Not frames, and not into themselves.
    return !!l && l.depth > 0 && !(l.frameId === ploc.frameId && pathTo(s.frames[ploc.frameId]!.root, parentId).includes(id));
  });
  const list = candidates.filter((id) => {
    const l = locate(s, id)!;
    return !pathTo(s.frames[l.frameId]!.root, id).slice(0, -1).some((a) => candidates.includes(a));
  });
  if (!list.length) return;
  const flow = isAutoLayout(ploc.node);
  const pr = worldRect(parentId);
  const moved: DesignNode[] = [];
  for (const id of list) {
    const n = locate(s, id)!.node;
    if (flow) moved.push({ ...n, style: withoutKeys(n.style, ABS_KEYS) });
    else if (isAbsolute(n)) {
      const r = worldRect(id);
      moved.push(r && pr ? { ...n, style: placeAbs(n.style, { x: Math.round(r.x - pr.x), y: Math.round(r.y - pr.y), w: r.w, h: r.h }, false) } : n);
    } else moved.push(n);
  }
  // The index counts the parent's children before the move: discount moved siblings above it.
  let at = index;
  if (at >= 0) at -= list.filter((id) => {
    const l = locate(s, id)!;
    return l.parentId === parentId && l.index < index;
  }).length;
  commitDoc((doc) => {
    let frames = { ...doc.frames };
    for (const [fid, group] of byFrame(list)) frames[fid] = withRoot(frames[fid]!, removeFromTree(frames[fid]!.root, new Set(group)));
    const f = frames[ploc.frameId]!;
    const root = flow ? f.root : editTree(f.root, new Set([parentId]), ensureRelative);
    frames = { ...frames, [ploc.frameId]: withRoot(f, insertIntoTree(root, parentId, at, moved)) };
    return { ...doc, frames };
  }, { selection: list });
}

/** Duplicate nodes or frames; selects the copies. */
export function duplicate(ids?: readonly string[], offset = 10): string[] {
  const s = getDesign();
  const list = sel(ids);
  const frames = list.filter((id) => s.frames[id]);
  const nodes = list.filter((id) => !s.frames[id]);
  const out: string[] = [];
  beginTx();
  try {
    if (frames.length) {
      const srcs = frames.map((id) => s.frames[id]!);
      const made = addFrames(
        srcs.map((f) => ({ ...f, x: offset === 0 ? f.x : f.x + f.width + 120 })),
        { keepPosition: true },
      );
      out.push(...made);
    }
    for (const [fid, group] of byFrame(nodes)) {
      const f = getDesign().frames[fid]!;
      const top = topmost(f.root, group);
      const idx = treeIndex(f.root);
      const clones = new Map<string, DesignNode>();
      for (const id of top) {
        const n = idx.get(id)!.node;
        const c = cloneWithNewIds(n);
        if (isAbsolute(c) && offset) c.style = { ...c.style, left: toPx((px(c.style.left) ?? 0) + offset), top: toPx((px(c.style.top) ?? 0) + offset) };
        clones.set(id, c);
        out.push(c.id);
      }
      // Each copy goes right after its original.
      const parents = new Set(top.map((id) => idx.get(id)!.parentId!).filter(Boolean));
      commitRoots(
        new Map([
          [
            fid,
            (root: DesignNode) =>
              editTree(root, parents, (p) => {
                const kids: DesignNode[] = [];
                for (const k of p.children ?? []) {
                  kids.push(k);
                  const c = clones.get(k.id);
                  if (c) kids.push(c);
                }
                return { ...p, children: kids };
              }),
          ],
        ]),
      );
    }
    setDesign({ selection: out });
    return out;
  } finally {
    endTx();
  }
}

// ---------------------------------------------------------------- group, auto layout

/** Siblings of the selection that can be wrapped together (the first node's parent), in child order. */
function siblingsOf(ids: readonly string[]): { frameId: string; parentId: string; ids: string[] } | null {
  const s = getDesign();
  const first = ids.map((id) => locate(s, id)).find((l) => l && l.depth > 0);
  if (!first || !first.parentId) return null;
  const parent = locate(s, first.parentId)!.node;
  const set = new Set(ids);
  const kids = (parent.children ?? []).filter((c) => set.has(c.id)).map((c) => c.id);
  return kids.length ? { frameId: first.frameId, parentId: first.parentId, ids: kids } : null;
}

/** Wrap nodes in a new box; returns its id. */
function wrap(ids: readonly string[], box: Partial<DesignNode> & { name: string; style?: DesignStyle }): string | null {
  const sib = siblingsOf(ids);
  if (!sib) return null;
  const s = getDesign();
  const parent = locate(s, sib.parentId)!.node;
  const nodes = sib.ids.map((id) => locate(s, id)!.node);
  const allAbs = nodes.every(isAbsolute);
  const id = newDesignId("n");
  let wrapper: DesignNode;
  if (allAbs) {
    const rects = sib.ids.map((cid) => rectInParent(cid, sib.parentId));
    const bb = unionRect(rects) ?? { x: 0, y: 0, w: 100, h: 100 };
    const r = { x: Math.round(bb.x), y: Math.round(bb.y), w: Math.round(bb.w), h: Math.round(bb.h) };
    wrapper = {
      id,
      type: "box",
      tag: "div",
      ...box,
      style: { ...(box.style ?? {}), position: "absolute", left: toPx(r.x), top: toPx(r.y), width: toPx(r.w), height: toPx(r.h) },
      children: nodes.map((n, i) => {
        const cr = rects[i];
        return { ...n, style: { ...n.style, left: toPx(Math.round((cr?.x ?? px(n.style.left) ?? 0) - r.x)), top: toPx(Math.round((cr?.y ?? px(n.style.top) ?? 0) - r.y)) } };
      }),
    };
  } else {
    const flexParent = isAutoLayout(parent);
    const style: DesignStyle = { ...(box.style ?? {}) };
    if (flexParent) {
      style.display = "flex";
      style.flexDirection = parent.style.flexDirection ?? "row";
      if (parent.style.gap) style.gap = parent.style.gap;
    }
    wrapper = { id, type: "box", tag: "div", ...box, style, children: nodes };
  }
  // Free layers: the group takes the topmost member's slot, so nothing changes visually.
  // Flow children: it takes the first member's slot, so reading order stays.
  const gone = new Set(sib.ids);
  const kidsNow = parent.children ?? [];
  const firstIndex = allAbs
    ? kidsNow.reduce((top, c, i) => (gone.has(c.id) ? i : top), -1) + 1
    : kidsNow.findIndex((c) => c.id === sib.ids[0]);
  commitRoots(
    new Map([
      [
        sib.frameId,
        (root: DesignNode) =>
          editTree(root, new Set([sib.parentId]), (p) => {
            const kids = (p.children ?? []).filter((c) => !gone.has(c.id));
            const before = (p.children ?? []).slice(0, firstIndex).filter((c) => !gone.has(c.id)).length;
            kids.splice(before, 0, wrapper);
            return { ...p, children: kids };
          }),
      ],
    ]),
    [id],
  );
  return id;
}

/** ⌘G: wrap the selected siblings in a box. */
export function group(ids?: readonly string[]): string | null {
  return wrap(sel(ids).filter((id) => !isFrameId(id)), { name: "Group" });
}

/** ⌥⌘G: wrap the selected siblings in a frame-like box (white, clips its content). */
export function frameSelection(ids?: readonly string[]): string | null {
  return wrap(sel(ids).filter((id) => !isFrameId(id)), { name: "Frame", style: { backgroundColor: "#ffffff", overflow: "hidden" } });
}

/** ⇧⌘G: put the children of the selected boxes in their place. */
export function ungroup(ids?: readonly string[]): void {
  const s = getDesign();
  const boxes = sel(ids)
    .map((id) => locate(s, id))
    .filter((l): l is NonNullable<typeof l> => !!l && l.depth > 0 && l.node.type === "box" && (l.node.children?.length ?? 0) > 0);
  if (!boxes.length) return;
  const newSel: string[] = [];
  const plans = new Map<string, { boxId: string; parentId: string; kids: DesignNode[] }[]>();
  for (const b of boxes) {
    const parent = locate(s, b.parentId!)!.node;
    const flowParent = isAutoLayout(parent);
    const kids = (b.node.children ?? []).map((k) => {
      newSel.push(k.id);
      if (flowParent) return { ...k, style: withoutKeys(k.style, ABS_KEYS) };
      if (isAbsolute(b.node) || isAbsolute(k)) {
        const r = rectInParent(k.id, parent.id);
        if (r) return { ...k, style: placeAbs(k.style, { x: Math.round(r.x), y: Math.round(r.y), w: r.w, h: r.h }, !isAbsolute(k) && !k.style.width) };
      }
      return k;
    });
    const list = plans.get(b.frameId) ?? [];
    list.push({ boxId: b.node.id, parentId: parent.id, kids });
    plans.set(b.frameId, list);
  }
  const edits = new Map<string, (root: DesignNode) => DesignNode>();
  for (const [fid, list] of plans) {
    edits.set(fid, (root) => {
      const byParent = new Map<string, Map<string, DesignNode[]>>();
      for (const p of list) {
        const m = byParent.get(p.parentId) ?? new Map<string, DesignNode[]>();
        m.set(p.boxId, p.kids);
        byParent.set(p.parentId, m);
      }
      return editTree(root, new Set(byParent.keys()), (p) => {
        const m = byParent.get(p.id)!;
        const out: DesignNode[] = [];
        for (const k of p.children ?? []) {
          const repl = m.get(k.id);
          if (repl) out.push(...repl);
          else out.push(k);
        }
        return ensureRelative({ ...p, children: out });
      });
    });
  }
  commitRoots(edits, newSel);
}

/** ⇧A: auto layout on the selected box (direction from how its children sit), or wrap the selection in one. */
export function addAutoLayout(ids?: readonly string[]): void {
  const s = getDesign();
  const list = sel(ids);
  if (!list.length) return;
  beginTx();
  try {
    let boxId: string | null = null;
    const only = list.length === 1 ? locate(s, list[0]!) : null;
    if (only && only.node.type === "box" && !isAutoLayout(only.node)) boxId = only.node.id;
    else if (only && isAutoLayout(only.node)) return;
    else boxId = wrap(list.filter((id) => !isFrameId(id)), { name: "Auto layout" });
    if (!boxId) return;
    const cur = getDesign();
    const box = locate(cur, boxId)!.node;
    const kids = box.children ?? [];
    const rects = kids.map((k) => rectInParent(k.id, boxId!) ?? { x: px(k.style.left) ?? 0, y: px(k.style.top) ?? 0, w: px(k.style.width) ?? 0, h: px(k.style.height) ?? 0 });
    const br = worldRect(boxId) ?? { x: 0, y: 0, w: 0, h: 0 };
    // Direction: the axis the children are spread along.
    const spreadX = rects.length > 1 ? Math.max(...rects.map((r) => r.x + r.w / 2)) - Math.min(...rects.map((r) => r.x + r.w / 2)) : 0;
    const spreadY = rects.length > 1 ? Math.max(...rects.map((r) => r.y + r.h / 2)) - Math.min(...rects.map((r) => r.y + r.h / 2)) : 1;
    const row = spreadX > spreadY;
    const order = kids.map((k, i) => ({ k, r: rects[i]! })).sort((a, b) => (row ? a.r.x - b.r.x : a.r.y - b.r.y));
    let gapSum = 0;
    for (let i = 1; i < order.length; i++) {
      const a = order[i - 1]!.r;
      const b = order[i]!.r;
      gapSum += Math.max(0, row ? b.x - (a.x + a.w) : b.y - (a.y + a.h));
    }
    const gap = order.length > 1 ? Math.round(gapSum / (order.length - 1)) : 0;
    const bb = unionRect(rects) ?? { x: 0, y: 0, w: 0, h: 0 };
    const pad = (n: number) => toPx(Math.max(0, Math.round(n)));
    const isWrapper = only === null || only.node.id !== boxId;
    updateNodes([boxId], (n) => {
      n.style = {
        ...n.style,
        display: "flex",
        flexDirection: row ? "row" : "column",
        gap: toPx(gap),
        alignItems: "flex-start",
        paddingTop: pad(isWrapper ? 0 : bb.y),
        paddingLeft: pad(isWrapper ? 0 : bb.x),
        paddingRight: pad(isWrapper ? 0 : br.w - (bb.x + bb.w)),
        paddingBottom: pad(isWrapper ? 0 : br.h - (bb.y + bb.h)),
      };
      delete n.style.padding;
      // A new wrapper hugs its content.
      if (isWrapper) {
        delete n.style.width;
        delete n.style.height;
      }
      n.children = order.map(({ k }) => ({ ...k, style: withoutKeys(k.style, ABS_KEYS) }));
    });
    setDesign({ selection: [boxId] });
  } finally {
    endTx();
  }
}

/** Turn auto layout off: children become absolute where they are now. */
export function removeAutoLayout(ids?: readonly string[]): void {
  const s = getDesign();
  const boxes = sel(ids).filter((id) => {
    const n = locate(s, id)?.node;
    return n && isAutoLayout(n);
  });
  if (!boxes.length) return;
  const rectsByBox = new Map<string, Map<string, Rect>>();
  const sizeByBox = new Map<string, Rect | null>();
  for (const b of boxes) {
    const m = new Map<string, Rect>();
    for (const k of locate(s, b)!.node.children ?? []) {
      const r = rectInParent(k.id, b);
      if (r) m.set(k.id, r);
    }
    rectsByBox.set(b, m);
    sizeByBox.set(b, worldRect(b));
  }
  updateNodes(boxes, (n) => {
    n.style = withoutKeys(n.style, FLEX_KEYS);
    n.style.position = n.style.position === "absolute" ? "absolute" : "relative";
    const size = sizeByBox.get(n.id);
    if (size && !isFrameId(n.id)) {
      n.style.width = n.style.width ?? toPx(Math.round(size.w));
      n.style.height = n.style.height ?? toPx(Math.round(size.h));
    }
    const m = rectsByBox.get(n.id)!;
    n.children = (n.children ?? []).map((k) => {
      const r = m.get(k.id);
      return r ? { ...k, style: placeAbs(k.style, { x: Math.round(r.x), y: Math.round(r.y), w: Math.round(r.w), h: Math.round(r.h) }, true) } : k;
    });
  });
}

// ---------------------------------------------------------------- order, align, nudge

export type ZOrder = "forward" | "backward" | "front" | "back";

export function zOrder(ids: readonly string[] | undefined, dir: ZOrder): void {
  const s = getDesign();
  const list = sel(ids);
  const frames = list.filter((id) => s.frames[id]);
  const reorder = <T,>(arr: T[], picked: (t: T) => boolean): T[] => {
    const out = [...arr];
    if (dir === "front") return [...out.filter((t) => !picked(t)), ...out.filter(picked)];
    if (dir === "back") return [...out.filter(picked), ...out.filter((t) => !picked(t))];
    if (dir === "forward") {
      for (let i = out.length - 2; i >= 0; i--) if (picked(out[i]!) && !picked(out[i + 1]!)) [out[i], out[i + 1]] = [out[i + 1]!, out[i]!];
    } else {
      for (let i = 1; i < out.length; i++) if (picked(out[i]!) && !picked(out[i - 1]!)) [out[i], out[i - 1]] = [out[i - 1]!, out[i]!];
    }
    return out;
  };
  beginTx();
  try {
    if (frames.length) commitDoc((doc) => ({ ...doc, order: reorder(doc.order, (id) => frames.includes(id)) }));
    const nodes = new Set(list.filter((id) => !s.frames[id]));
    const parents = new Map<string, Set<string>>();
    for (const id of nodes) {
      const l = locate(s, id);
      if (!l?.parentId) continue;
      const set = parents.get(l.frameId) ?? new Set<string>();
      set.add(l.parentId);
      parents.set(l.frameId, set);
    }
    const edits = new Map<string, (root: DesignNode) => DesignNode>();
    for (const [fid, ps] of parents) edits.set(fid, (root) => editTree(root, ps, (p) => ({ ...p, children: reorder(p.children ?? [], (c) => nodes.has(c.id)) })));
    commitRoots(edits);
  } finally {
    endTx();
  }
}

/** Move absolute nodes and frames by a world delta. */
function moveBy(ids: readonly string[], dx: number, dy: number): void {
  const s = getDesign();
  beginTx();
  try {
    const frames = ids.filter((id) => s.frames[id]);
    if (frames.length)
      commitDoc((doc) => {
        const next = { ...doc.frames };
        for (const id of frames) {
          const f = next[id]!;
          next[id] = { ...f, x: clampCoord(f.x + dx), y: clampCoord(f.y + dy) };
        }
        return { ...doc, frames: next };
      });
    const nodes = ids.filter((id) => !s.frames[id] && (() => {
      const n = nodeById(id);
      return n ? isAbsolute(n) : false;
    })());
    if (nodes.length)
      updateNodes(nodes, (n) => {
        n.style.left = toPx(round((px(n.style.left) ?? 0) + dx));
        n.style.top = toPx(round((px(n.style.top) ?? 0) + dy));
      });
  } finally {
    endTx();
  }
}

/** Arrow keys: move absolute nodes and frames; flow children of auto layout step along its axis. */
export function nudge(dx: number, dy: number): void {
  const s = getDesign();
  const list = s.selection;
  if (!list.length) return;
  beginTx();
  try {
    moveBy(list, dx, dy);
    // Flow children: reorder within an auto layout parent.
    for (const id of list) {
      const l = locate(getDesign(), id);
      if (!l || l.depth === 0 || isAbsolute(l.node) || !l.parentId) continue;
      const parent = locate(getDesign(), l.parentId)!.node;
      if (!isAutoLayout(parent)) continue;
      const row = (parent.style.flexDirection ?? "row").startsWith("row");
      const step = Math.sign(row ? dx : dy);
      if (!step) continue;
      const to = l.index + step;
      if (to < 0 || to >= (parent.children?.length ?? 0)) continue;
      moveNodes([id], l.parentId, step > 0 ? to + 1 : to);
    }
    setDesign({ selection: list });
  } finally {
    endTx();
  }
}

export type AlignEdge = "left" | "hcenter" | "right" | "top" | "vcenter" | "bottom";

/** Align nodes to their bounding box, or one node within its parent. Only absolute nodes and frames move. */
export function align(ids: readonly string[] | undefined, edge: AlignEdge): void {
  const s = getDesign();
  const list = sel(ids);
  if (!list.length) return;
  const rects = list.map((id) => ({ id, r: worldRect(id) }));
  let target: Rect | null;
  if (list.length === 1) {
    const l = locate(s, list[0]!);
    if (!l?.parentId) return;
    target = worldRect(l.parentId);
  } else target = unionRect(rects.map((x) => x.r));
  if (!target) return;
  beginTx();
  try {
    for (const { id, r } of rects) {
      if (!r) continue;
      let dx = 0;
      let dy = 0;
      if (edge === "left") dx = target.x - r.x;
      if (edge === "right") dx = target.x + target.w - (r.x + r.w);
      if (edge === "hcenter") dx = target.x + target.w / 2 - (r.x + r.w / 2);
      if (edge === "top") dy = target.y - r.y;
      if (edge === "bottom") dy = target.y + target.h - (r.y + r.h);
      if (edge === "vcenter") dy = target.y + target.h / 2 - (r.y + r.h / 2);
      if (dx || dy) moveBy([id], Math.round(dx), Math.round(dy));
    }
  } finally {
    endTx();
  }
}

/** Equal gaps between three or more nodes along an axis. */
export function distribute(ids: readonly string[] | undefined, axis: "x" | "y"): void {
  const list = sel(ids);
  const rects = list.map((id) => ({ id, r: worldRect(id) })).filter((x): x is { id: string; r: Rect } => !!x.r);
  if (rects.length < 3) return;
  const start = (r: Rect) => (axis === "x" ? r.x : r.y);
  const size = (r: Rect) => (axis === "x" ? r.w : r.h);
  rects.sort((a, b) => start(a.r) - start(b.r));
  const first = rects[0]!.r;
  const last = rects[rects.length - 1]!.r;
  const total = start(last) + size(last) - start(first) - rects.reduce((n, x) => n + size(x.r), 0);
  const gap = total / (rects.length - 1);
  let pos = start(first);
  beginTx();
  try {
    for (const { id, r } of rects) {
      const d = Math.round(pos - start(r));
      if (d) moveBy([id], axis === "x" ? d : 0, axis === "y" ? d : 0);
      pos += size(r) + gap;
    }
  } finally {
    endTx();
  }
}

// ---------------------------------------------------------------- selection

export type SelectMode = "replace" | "add" | "toggle";

export function select(ids: readonly string[], mode: SelectMode = "replace"): void {
  const s = getDesign();
  if (mode === "replace") {
    setDesign({ selection: [...ids], editing: null });
    return;
  }
  let next = [...s.selection];
  for (const id of ids) {
    if (next.includes(id)) {
      if (mode === "toggle") next = next.filter((x) => x !== id);
    } else next.push(id);
  }
  // Frames and nodes inside them do not mix: the newest pick wins.
  const last = ids[ids.length - 1];
  if (last) {
    const lastIsFrame = isFrameId(last);
    next = next.filter((id) => isFrameId(id) === lastIsFrame || id === last);
  }
  setDesign({ selection: next, editing: null });
}

export const clearSelection = (): void => setDesign({ selection: [], editing: null });

/** ⌘A: every sibling of the selection, or every frame. */
export function selectAll(): void {
  const s = getDesign();
  const scope = selectionScope();
  if (!scope) {
    setDesign({ selection: [...s.order] });
    return;
  }
  const n = locate(s, scope)?.node;
  setDesign({ selection: (n?.children ?? []).filter((c) => !c.hidden && !c.locked).map((c) => c.id) });
}

/** Enter: the children of the selected boxes. */
export function selectChildren(): void {
  const kids = selectedNodes().flatMap((n) => (n.children ?? []).filter((c) => !c.hidden && !c.locked).map((c) => c.id));
  if (kids.length) setDesign({ selection: kids });
}

/** ⇧Enter / Esc: the parents of the selection (frames: nothing). */
export function selectParent(): void {
  const s = getDesign();
  const parents = new Set<string>();
  for (const id of s.selection) {
    const l = locate(s, id);
    if (l?.parentId) parents.add(l.parentId);
  }
  setDesign({ selection: [...parents], editing: null });
}

// ---------------------------------------------------------------- view

export function setTool(tool: Tool): void {
  setDesign({ tool, editing: null });
}

const clampZoom = (z: number): number => Math.max(MIN_ZOOM, Math.min(MAX_ZOOM, z));

/** Zoom to `zoom`, keeping the canvas point `anchor` (default: the centre) where it is. */
export function zoomTo(zoom: number, anchor?: { x: number; y: number }): void {
  const s = getDesign();
  const v = s.viewport;
  const { w, h } = canvasSize();
  const a = anchor ?? { x: w / 2, y: h / 2 };
  const z = clampZoom(zoom);
  const wx = (a.x - v.x) / v.zoom;
  const wy = (a.y - v.y) / v.zoom;
  setDesign({ viewport: { zoom: z, x: a.x - wx * z, y: a.y - wy * z } });
}

export function zoomBy(factor: number, anchor?: { x: number; y: number }): void {
  zoomTo(getDesign().viewport.zoom * factor, anchor);
}

export function panBy(dx: number, dy: number): void {
  const v = getDesign().viewport;
  setDesign({ viewport: { ...v, x: v.x + dx, y: v.y + dy } });
}

/** Fit a world rect in the canvas with a margin (never above 100% unless it is tiny). */
export function zoomToRect(r: Rect, opts: { maxZoom?: number; margin?: number } = {}): void {
  const { w, h } = canvasSize();
  const m = opts.margin ?? 64;
  const z = clampZoom(Math.min((w - m * 2) / Math.max(r.w, 1), (h - m * 2) / Math.max(r.h, 1), opts.maxZoom ?? 1));
  setDesign({ viewport: { zoom: z, x: w / 2 - (r.x + r.w / 2) * z, y: h / 2 - (r.y + r.h / 2) * z } });
}

/** ⇧1: everything on the canvas. */
export function zoomToFit(): void {
  const r = unionRect(framesInOrder().map((f) => ({ x: f.x, y: f.y, w: f.width, h: f.height })));
  if (!r) {
    const { w, h } = canvasSize();
    setDesign({ viewport: { zoom: 1, x: w / 2, y: h / 2 } });
    return;
  }
  zoomToRect(r);
}

/** ⇧2: the selection. */
export function zoomToSelection(): void {
  const r = unionRect(getDesign().selection.map((id) => worldRect(id)));
  if (r) zoomToRect(r, { maxZoom: 8 });
  else zoomToFit();
}

/** The document, for callers that need it whole (sync, clipboard). */
export const currentDoc = (): Doc => {
  const s = getDesign();
  return { frames: s.frames, order: s.order };
};

/** The left/top a point gets inside a box (its padding box), in world px. */
export function pointInBox(boxId: string, at: { x: number; y: number }): { x: number; y: number } {
  const pr = worldRect(boxId) ?? { x: 0, y: 0, w: 0, h: 0 };
  const el = nodeEl(boxId);
  const cs = el ? getComputedStyle(el) : null;
  return { x: at.x - pr.x - (cs ? parseFloat(cs.borderLeftWidth) || 0 : 0), y: at.y - pr.y - (cs ? parseFloat(cs.borderTopWidth) || 0 : 0) };
}

/**
 * Insert one node (kept id) with its top-left at a world point inside a box: absolute there, or appended as a flow
 * child when the box has auto layout. Selects it; returns its id (null when the box is unknown).
 */
export function addNodeAt(parentId: string, node: DesignNode, at: { x: number; y: number }): string | null {
  const s = getDesign();
  const loc = locate(s, parentId);
  if (!loc || loc.node.type !== "box") return null;
  const flow = isAutoLayout(loc.node);
  let placed: DesignNode;
  if (flow) placed = { ...node, style: withoutKeys(node.style, ABS_KEYS) };
  else {
    const p = pointInBox(parentId, at);
    placed = { ...node, style: { ...node.style, position: "absolute", left: toPx(Math.round(p.x)), top: toPx(Math.round(p.y)) } };
  }
  commitRoots(new Map([[loc.frameId, (root: DesignNode) => insertIntoTree(flow ? root : editTree(root, new Set([parentId]), ensureRelative), parentId, -1, [placed])]]), [placed.id]);
  return placed.id;
}

/** Replace the left/top/width/height of absolute nodes and the geometry of frames in one commit (drags). */
export function setGeometry(items: { id: string; x?: number; y?: number; w?: number; h?: number }[]): void {
  const s = getDesign();
  const frameItems = items.filter((i) => s.frames[i.id]);
  const nodeItems = new Map(items.filter((i) => !s.frames[i.id]).map((i) => [i.id, i]));
  commitDoc((doc) => {
    let frames = doc.frames;
    if (frameItems.length) {
      frames = { ...frames };
      for (const it of frameItems) {
        const f = frames[it.id]!;
        const width = it.w !== undefined ? clampSize(it.w) : f.width;
        const height = it.h !== undefined ? clampSize(it.h) : f.height;
        let next: DesignFrame = { ...f, x: it.x !== undefined ? clampCoord(it.x) : f.x, y: it.y !== undefined ? clampCoord(it.y) : f.y, width, height };
        if (width !== f.width || height !== f.height) {
          next.root = { ...f.root, style: { ...f.root.style, width: toPx(width), height: toPx(height) } };
          const dev = designDevice(f.device);
          if (dev && !((dev.width === width && dev.height === height) || (dev.width === height && dev.height === width))) next = { ...next, device: null };
        }
        frames[it.id] = next;
      }
    }
    if (nodeItems.size) {
      for (const [fid, list] of byFrame([...nodeItems.keys()])) {
        const f = frames[fid]!;
        const root = editTree(f.root, new Set(list), (n) => {
          const it = nodeItems.get(n.id)!;
          const style = { ...n.style };
          if (it.x !== undefined) style.left = toPx(Math.round(it.x * 100) / 100);
          if (it.y !== undefined) style.top = toPx(Math.round(it.y * 100) / 100);
          if (it.w !== undefined) style.width = toPx(Math.max(0, Math.round(it.w * 100) / 100));
          if (it.h !== undefined) style.height = toPx(Math.max(0, Math.round(it.h * 100) / 100));
          return { ...n, style };
        });
        if (frames === doc.frames) frames = { ...frames };
        frames[fid] = withRoot(f, root);
      }
    }
    return frames === doc.frames ? doc : { ...doc, frames };
  });
}
