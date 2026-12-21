// The design canvas's editor state (zustand, like the rest of web/src): the document (frames by id + canvas order),
// selection, hover, the active tool, the viewport, text editing, undo/redo history, and the transient drawings of an
// interaction (marquee, guides, insertion line, drawing preview) the overlay paints.
//
// Read it with the hook:   const sel = useDesign((s) => s.selection);
// Change the document only through commitDoc (ops.ts does), so every edit lands in history and in sync:
//   commitDoc((doc) => ({ ...doc, frames: { ...doc.frames, [id]: next } }));
//   beginTx(); …many commitDoc calls (a drag, a slider scrub)… endTx();   // one undo step
//   undo(); redo();
// Remote frames (another writer, a 409) come in through applyRemote, which bypasses history and dirty tracking and
// rewrites history so undo never brings back what an agent replaced.
import { create } from "zustand";
import type { DesignFrame } from "../../../src/shared/design";
import type { Doc } from "./tree";

export type Tool = "move" | "hand" | "frame" | "rect" | "ellipse" | "line" | "text" | "image";

export interface Viewport {
  /** Screen px of the world origin, relative to the canvas element. */
  x: number;
  y: number;
  /** 0.02 … 64. */
  zoom: number;
}

export const MIN_ZOOM = 0.02;
export const MAX_ZOOM = 64;

/** World-space rectangle (canvas px). */
export interface Rect {
  x: number;
  y: number;
  w: number;
  h: number;
}

/** A smart guide (world space): a line from (x1,y1) to (x2,y2), with an optional spacing label. */
export interface Guide {
  x1: number;
  y1: number;
  x2: number;
  y2: number;
  label?: string;
}

/** What the overlay draws during an interaction. All world space. */
export interface Transient {
  marquee: Rect | null;
  guides: Guide[];
  /** Auto layout reorder: where the dragged node would land. */
  insertion: { x1: number; y1: number; x2: number; y2: number } | null;
  /** A node dragged out of its auto layout, or a frame being drawn: an outline. */
  ghost: Rect | null;
  /** Drawing preview of a shape tool. */
  draw: (Rect & { tool: Tool; line?: { x1: number; y1: number; x2: number; y2: number } }) | null;
  /** The size label under the selection while it changes (overrides the measured one). */
  sizeLabel: string | null;
}

export type SaveState = "saved" | "saving" | "offline" | "error";

export interface DesignState extends Doc {
  slug: string | null;
  status: "idle" | "loading" | "ready" | "error";
  error: string | null;
  /** Owner can edit; guests only look. */
  readOnly: boolean;
  /** Node ids (a frame's id selects the frame). */
  selection: string[];
  hover: string | null;
  tool: Tool;
  /** The device preset a click with the frame tool places. */
  frameDevice: string;
  viewport: Viewport;
  /** The text node being edited in place. */
  editing: string | null;
  /** The pointer interaction running ("move", "resize", "marquee", "draw", "pan"), or null. */
  interaction: string | null;
  transient: Transient;
  /** Space held: the canvas pans. */
  spaceDown: boolean;
  /** ⌥ held: hovering measures distances. */
  altDown: boolean;
  canUndo: boolean;
  canRedo: boolean;
  save: { state: SaveState; pending: number; message: string | null };
  /** Bumped when the canvas' DOM may have moved without a doc change (fonts, images loaded): the overlay re-measures. */
  layoutTick: number;
}

export const EMPTY_TRANSIENT: Transient = { marquee: null, guides: [], insertion: null, ghost: null, draw: null, sizeLabel: null };

const initial = (): DesignState => ({
  frames: {},
  order: [],
  slug: null,
  status: "idle",
  error: null,
  readOnly: false,
  selection: [],
  hover: null,
  tool: "move",
  frameDevice: "iphone-16-pro",
  viewport: { x: 0, y: 0, zoom: 1 },
  editing: null,
  interaction: null,
  transient: EMPTY_TRANSIENT,
  spaceDown: false,
  altDown: false,
  canUndo: false,
  canRedo: false,
  save: { state: "saved", pending: 0, message: null },
  layoutTick: 0,
});

export const useDesign = create<DesignState>()(() => initial());
export const getDesign = useDesign.getState;
export const setDesign = useDesign.setState;

/** Start over for another project (or a reload). */
export function resetDesign(slug: string | null): void {
  past.length = 0;
  future.length = 0;
  txDepth = 0;
  txStart = null;
  setDesign({ ...initial(), slug });
}

export const docOf = (s: Pick<DesignState, "frames" | "order">): Doc => ({ frames: s.frames, order: s.order });

/** Frames in canvas order. */
export function framesInOrder(s: Pick<DesignState, "frames" | "order"> = getDesign()): DesignFrame[] {
  const out: DesignFrame[] = [];
  for (const id of s.order) {
    const f = s.frames[id];
    if (f) out.push(f);
  }
  return out;
}

// ---------------------------------------------------------------- doc listeners (sync)

/** Called after every local doc change with the frames that changed and the ones that were deleted. */
type DocListener = (changed: string[], deleted: string[]) => void;
let docListener: DocListener | null = null;
export function setDocListener(fn: DocListener | null): void {
  docListener = fn;
}

function diffDocs(a: Doc, b: Doc): { changed: string[]; deleted: string[] } {
  const changed: string[] = [];
  const deleted: string[] = [];
  for (const id of Object.keys(b.frames)) if (a.frames[id] !== b.frames[id]) changed.push(id);
  for (const id of Object.keys(a.frames)) if (!b.frames[id]) deleted.push(id);
  return { changed, deleted };
}

// ---------------------------------------------------------------- history

interface Snapshot extends Doc {
  selection: string[];
}

const MAX_HISTORY = 200;
/** Snapshots applyRemote kept for a conflict, with the frame whose local copy they hold: later remote updates of that frame leave it alone. */
const keptLocal = new WeakMap<Snapshot, string>();
const past: Snapshot[] = [];
const future: Snapshot[] = [];
let txDepth = 0;
let txStart: Snapshot | null = null;

const snapshot = (): Snapshot => {
  const s = getDesign();
  return { frames: s.frames, order: s.order, selection: s.selection };
};

function pushPast(snap: Snapshot): void {
  past.push(snap);
  if (past.length > MAX_HISTORY) past.shift();
  future.length = 0;
  setDesign({ canUndo: true, canRedo: false });
}

/**
 * Replace the document with `fn(doc)`. Records an undo step (or joins the running transaction), and tells sync which
 * frames changed. Returns false (and changes nothing) when read-only or when fn returned the same doc.
 */
export function commitDoc(fn: (doc: Doc) => Doc, opts: { selection?: string[] } = {}): boolean {
  const s = getDesign();
  if (s.readOnly) return false;
  const before = docOf(s);
  const after = fn(before);
  if (after.frames === before.frames && after.order === before.order) {
    if (opts.selection) setDesign({ selection: opts.selection });
    return false;
  }
  if (txDepth === 0) pushPast(snapshot());
  setDesign({ frames: after.frames, order: after.order, ...(opts.selection ? { selection: opts.selection } : {}) });
  const { changed, deleted } = diffDocs(before, after);
  docListener?.(changed, deleted);
  return true;
}

/** Start a transaction: every commit until the matching endTx is one undo step. Nests. */
export function beginTx(): void {
  if (txDepth === 0) txStart = snapshot();
  txDepth++;
}

/** End a transaction (see beginTx). */
export function endTx(): void {
  if (txDepth === 0) return;
  txDepth--;
  if (txDepth > 0 || !txStart) return;
  const s = getDesign();
  if (s.frames !== txStart.frames || s.order !== txStart.order) pushPast(txStart);
  txStart = null;
}

/** True while a transaction is open (a drag or a scrub). */
export const inTx = (): boolean => txDepth > 0;

function restore(target: Snapshot): void {
  const s = getDesign();
  const before = docOf(s);
  const selection = target.selection.filter((id) => !!target.frames[id] || Object.values(target.frames).some((f) => f && hasNode(f, id)));
  setDesign({ frames: target.frames, order: target.order, selection, editing: null, hover: null });
  const { changed, deleted } = diffDocs(before, target);
  docListener?.(changed, deleted);
}

function hasNode(f: DesignFrame, id: string): boolean {
  const stack = [f.root];
  while (stack.length) {
    const n = stack.pop()!;
    if (n.id === id) return true;
    if (n.children) stack.push(...n.children);
  }
  return false;
}

export function undo(): void {
  if (txDepth > 0 || getDesign().readOnly) return;
  const prev = past.pop();
  if (!prev) return;
  future.push(snapshot());
  restore(prev);
  setDesign({ canUndo: past.length > 0, canRedo: true });
}

export function redo(): void {
  if (txDepth > 0 || getDesign().readOnly) return;
  const next = future.pop();
  if (!next) return;
  past.push(snapshot());
  restore(next);
  setDesign({ canUndo: true, canRedo: future.length > 0 });
}

/**
 * A frame as another writer has it now (null: deleted), put in place without an undo step or a save. History
 * entries take it too, so undo cannot resurrect an older copy over the agent's work. With `keepLocal` (a conflict
 * replaced unsaved edits), the document as it was stays one undo away: undo puts the local copy back, and it saves
 * over the newer version.
 */
export function applyRemote(id: string, frame: DesignFrame | null, opts: { keepLocal?: boolean } = {}): void {
  const local = opts.keepLocal ? snapshot() : null;
  const patch = (d: Snapshot): Snapshot => {
    const kept = keptLocal.get(d);
    if (kept === id) return d; // the owner's copy of this frame, kept after a conflict
    if (!(id in d.frames) && !frame) return d;
    const frames = { ...d.frames };
    if (frame) frames[id] = frame;
    else delete frames[id];
    const order = frame ? (d.order.includes(id) ? d.order : [...d.order, id]) : d.order.filter((x) => x !== id);
    const out = { ...d, frames, order };
    if (kept) keptLocal.set(out, kept);
    return out;
  };
  for (let i = 0; i < past.length; i++) past[i] = patch(past[i]!);
  for (let i = 0; i < future.length; i++) future[i] = patch(future[i]!);
  if (txStart) txStart = patch(txStart);
  const s = getDesign();
  const cur = patch(snapshot());
  const exists = (sid: string) => !!cur.frames[sid] || Object.values(cur.frames).some((f) => f && hasNode(f, sid));
  const selection = s.selection.filter(exists);
  setDesign({ frames: cur.frames, order: cur.order, selection, editing: s.editing && exists(s.editing) ? s.editing : null });
  if (local && local.frames[id] !== cur.frames[id]) {
    keptLocal.set(local, id);
    pushPast(local);
  }
}

/** Put the transient overlay drawings (merged). */
export function setTransient(patch: Partial<Transient>): void {
  setDesign((s) => ({ transient: { ...s.transient, ...patch } }));
}

export function clearTransient(): void {
  setDesign({ transient: EMPTY_TRANSIENT });
}

// Dev builds: the store on window for scripted checks (never in production builds).
if (import.meta.env.DEV) (globalThis as { __design?: unknown }).__design = { getDesign, undo, redo };
