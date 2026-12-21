// Board annotations: the owner draws on the whole board (pen, ellipse, rectangle, arrow, line) in a few colours and
// stroke widths. Annotate mode (the board menu, D) shows a floating toolbar: Select (V) moves and deletes marks,
// Pen (P), Ellipse (O; shift: a circle), Rectangle (R; shift: a square), Arrow (A) and Line (L; shift snaps to 45°)
// draw. ⌘Z / Ctrl+Z undoes your last annotation of this session (or brings back the last one deleted), Delete or
// Backspace deletes the selected one, Clear all asks first; Esc leaves (BoardPage). Marks are board items (kinds
// "drawing" and "shape", src/board/items.ts) in board px, so they pan and zoom with the screens they mark; every viewer
// sees them, only the owner draws, moves or deletes. While a drawing tool is on, a left press on the board draws (it no
// longer pans: the wheel and pinch still do); with Select or annotate off, the board works as before and marks let
// every click through. In comment mode the composer's tool row draws here too: a mark tool used on the empty board (no
// screen under the pointer) makes the same board item, without entering annotate mode.
import { useEffect, useRef, useState, type PointerEvent as ReactPointerEvent } from "react";
import { useReactFlow, useStore, useStoreApi, type Node as RFNode, type NodeProps } from "@xyflow/react";
import { create } from "zustand";
import { ANNOTATION_KINDS, BOARD_INK_COLORS, type BoardItem, type BoardItemColor, type BoardShape } from "../../../src/shared/types";
import { ApiError, api } from "../api";
import { useShortcut } from "../shell/shortcuts";
import { action } from "../state";
import { Button, ConfirmDialog, Icon, IconButton, cx, toast } from "../ui";
import { STROKE_SIZES, arrowGeometry, boardToolOf, constrainEnd, denormalise, inkOfHex, isCommentMark, penPath, strokeAt, toAnnotation, type AnnotationInput, type AnnotationTool, type CommentTool, type Pt } from "./annotations";
import { boardUi, setMode, useBoardUi } from "./boardStore";
import { useBoardCtx } from "./context";
import { kept } from "./itemNodes";
import { scoped } from "./scoped";
import { addItemLocally, patchItemLocally, removeItemLocally, restoreItemLocally, useBoardItems } from "./itemsStore";
import { useNodeDrag } from "./useNodeDrag";
import "./annotate.css";

type DrawTool = Exclude<AnnotationTool, "select">;
type Mark = "pen" | BoardShape;

/** What Undo takes back: an annotation you made (deleted again) or one you deleted (made again). */
type Step = { slug: string; type: "created"; id: string } | { slug: string; type: "deleted"; item: BoardItem };

interface AnnotateState {
  on: boolean;
  tool: AnnotationTool;
  color: BoardItemColor;
  /** Index into STROKE_SIZES. */
  size: number;
  selected: string | null;
  history: Step[];
  /** AnnotateLayers mounted (the canvas of a board the owner may draw on): none, and annotate mode stays off. */
  layers: number;
}

const useAnnotate = create<AnnotateState>()(() => ({ on: false, tool: "pen", color: "red", size: 1, selected: null, history: [], layers: 0 }));

export const isAnnotation = (item: Pick<BoardItem, "kind">): boolean => ANNOTATION_KINDS.includes(item.kind);

/** Annotate mode on or off (leaving clears the selection; entering leaves comment mode). Only on a board that draws. */
export function setAnnotate(on: boolean): void {
  if (on && !useAnnotate.getState().layers) return;
  if (on && useBoardUi.getState().mode === "comment") setMode("move");
  useAnnotate.setState({ on, selected: null });
}

export function toggleAnnotate(): void {
  setAnnotate(!useAnnotate.getState().on);
}

/** Esc on the board (BoardPage): drop the selection first, then leave annotate mode. False when not annotating. */
export function annotateEscape(): boolean {
  const s = useAnnotate.getState();
  if (!s.on) return false;
  if (s.selected) useAnnotate.setState({ selected: null });
  else setAnnotate(false);
  return true;
}

const pushStep = (step: Step) => useAnnotate.setState((s) => ({ history: [...s.history.slice(-199), step] }));

// ---------------------------------------------------------------- nodes

export interface AnnotationData extends Record<string, unknown> {
  item: BoardItem;
}
export type AnnotationNode = RFNode<AnnotationData, "annotation">;

const annotationNodeOf = new WeakMap<BoardItem, AnnotationNode>();

/**
 * The canvas nodes of the annotations: above screens and notes (marks go over the screens they mark), and click-through
 * (the node itself takes no pointer; only a mark's stroke does, with Select on).
 */
export function annotationNodes(items: readonly BoardItem[]): AnnotationNode[] {
  return items.filter(isAnnotation).map((item) => kept(annotationNodeOf, item, () => ({
    // "item:" ids: BoardPage.moveNode moves and saves board items by them.
    id: `item:${item.id}`,
    type: "annotation" as const,
    position: { x: item.x, y: item.y },
    data: { item },
    draggable: false,
    selectable: false,
    focusable: false,
    className: "board-node--annotation",
    style: { pointerEvents: "none" },
    zIndex: 4,
    width: item.w,
    height: item.h,
  })));
}

/** One mark in px (of its box, or of the board): what it draws, `width` the stroke (hit areas are wider). */
function InkMark({ mark, points, width, nonScaling }: { mark: Mark; points: Pt[]; width: number; nonScaling?: boolean }) {
  const common = { strokeWidth: width, vectorEffect: nonScaling ? ("non-scaling-stroke" as const) : undefined, strokeLinecap: "round" as const, strokeLinejoin: "round" as const, fill: "none" };
  if (mark === "pen") return <path d={penPath(points)} {...common} />;
  const [a, b] = points;
  if (!a || !b) return null;
  if (mark === "ellipse") return <ellipse cx={(a[0] + b[0]) / 2} cy={(a[1] + b[1]) / 2} rx={Math.abs(b[0] - a[0]) / 2} ry={Math.abs(b[1] - a[1]) / 2} {...common} />;
  if (mark === "rect") {
    const w = Math.abs(b[0] - a[0]);
    const h = Math.abs(b[1] - a[1]);
    return <rect x={Math.min(a[0], b[0])} y={Math.min(a[1], b[1])} width={w} height={h} rx={Math.min(width * 1.5, w / 4, h / 4)} {...common} />;
  }
  if (mark === "line") return <line x1={a[0]} y1={a[1]} x2={b[0]} y2={b[1]} {...common} />;
  const g = arrowGeometry(a, b, width);
  return (
    <>
      <line x1={g.shaft[0][0]} y1={g.shaft[0][1]} x2={g.shaft[1][0]} y2={g.shaft[1][1]} {...common} />
      <polygon points={g.head.map((p) => p.join(",")).join(" ")} {...common} fill={nonScaling ? "none" : "currentColor"} />
    </>
  );
}

const markOf = (item: BoardItem): Mark => (item.kind === "drawing" ? "pen" : (item.data?.shape ?? "line"));
const MARK_LABEL: Record<Mark, string> = { pen: "Drawing", ellipse: "Ellipse", rect: "Rectangle", arrow: "Arrow", line: "Line" };

function AnnotationNodeView({ id, data }: NodeProps<AnnotationNode>) {
  const ctx = useBoardCtx();
  const { item } = data;
  const editable = ctx.owner && !ctx.readOnly;
  const interactive = useAnnotate((s) => editable && s.on && s.tool === "select");
  const selected = useAnnotate((s) => s.selected === item.id) && interactive;
  const drag = useNodeDrag(id, interactive);
  const d = item.data;
  if (!d || d.points.length < 2) return null;
  const mark = markOf(item);
  const points = denormalise(d.points, item.w, item.h);
  const down = (e: ReactPointerEvent) => {
    if (e.button !== 0) return;
    useAnnotate.setState({ selected: item.id });
    drag(e);
  };
  return (
    <div className={cx("board-annotation", `ink--${item.color}`, selected && "is-selected")} style={{ width: item.w, height: item.h }} role="img" aria-label={`${MARK_LABEL[mark]} on the board`}>
      <svg className="board-annotation__svg" width={item.w} height={item.h} viewBox={`0 0 ${item.w} ${item.h}`} aria-hidden="true">
        <g stroke="currentColor">
          <InkMark mark={mark} points={points} width={d.stroke} />
        </g>
        {interactive && (
          <g className="board-annotation__hit nopan" onPointerDown={down}>
            <InkMark mark={mark} points={points} width={d.stroke + 8} />
            <InkMark mark={mark} points={points} width={16} nonScaling />
          </g>
        )}
      </svg>
    </div>
  );
}

export const AnnotationNodeComponent = scoped(AnnotationNodeView, () => []);

// ---------------------------------------------------------------- drawing, the toolbar and the keys

const TOOLS: { id: AnnotationTool; label: string; key: string }[] = [
  { id: "select", label: "Select, move and delete", key: "v" },
  { id: "pen", label: "Pen", key: "p" },
  { id: "ellipse", label: "Ellipse (shift: circle)", key: "o" },
  { id: "rect", label: "Rectangle (shift: square)", key: "r" },
  { id: "arrow", label: "Arrow (shift: 45°)", key: "a" },
  { id: "line", label: "Line (shift: 45°)", key: "l" },
];
const SIZE_LABELS = ["Thin", "Medium", "Thick"];

/** A drawing tool's glyph (the annotate bar's and the composer's tool row; "box" is the comment's rectangle). */
export function ToolGlyph({ tool }: { tool: AnnotationTool | CommentTool }) {
  if (tool === "pen") return <Icon name="pen" size={16} />;
  if (tool === "arrow") return <Icon name="arrow-tool" size={16} />;
  if (tool === "pin") return <Icon name="pin" size={16} />;
  return (
    <svg width={16} height={16} viewBox="0 0 24 24" fill="none" stroke="currentColor" strokeWidth={1.8} strokeLinecap="round" strokeLinejoin="round" aria-hidden="true">
      {tool === "select" ? <path d="M5 3.5 18.5 10l-6 1.8-2.3 6.2L5 3.5Z" /> : tool === "ellipse" ? <ellipse cx="12" cy="12" rx="8.5" ry="6.5" /> : tool === "rect" || tool === "box" ? <rect x="4" y="5.5" width="16" height="13" rx="1.5" /> : <path d="M5 19 19 5" />}
    </svg>
  );
}

interface Live {
  mark: Mark;
  points: Pt[];
  stroke: number;
  color: BoardItemColor;
}

let pendingSeq = 0;

/** Annotate mode on the canvas (owner; a child of Canvas): the drawing, the toolbar, the keys. */
export function AnnotateLayer({ slug }: { slug: string }) {
  const ref = useRef<SVGSVGElement>(null);
  const rf = useReactFlow();
  const store = useStoreApi();
  const on = useAnnotate((s) => s.on);
  const tool = useAnnotate((s) => s.tool);
  const color = useAnnotate((s) => s.color);
  const size = useAnnotate((s) => s.size);
  const selected = useAnnotate((s) => s.selected);
  const canUndo = useAnnotate((s) => s.history.some((h) => h.slug === slug));
  const mode = useBoardUi((s) => s.mode);
  // Comment mode with a mark tool: the empty board takes the mark as a board item.
  const commentDraw = useBoardUi((s) => s.mode === "comment" && isCommentMark(s.tool));
  const items = useBoardItems(slug);
  const marks = items.filter(isAnnotation);
  const [live, setLive] = useState<Live | null>(null);
  const [pending, setPending] = useState<{ key: number; input: AnnotationInput; color: BoardItemColor }[]>([]);
  const [confirmClear, setConfirmClear] = useState(false);
  const [tx, ty, zoom] = useStore((s) => s.transform);

  // Comment mode and annotate mode don't mix; leaving the board leaves annotate mode.
  useEffect(() => {
    if (mode === "comment" && useAnnotate.getState().on) setAnnotate(false);
  }, [mode]);
  useEffect(() => {
    useAnnotate.setState((s) => ({ layers: s.layers + 1 }));
    return () => {
      setAnnotate(false);
      useAnnotate.setState((s) => ({ layers: Math.max(0, s.layers - 1) }));
    };
  }, []);

  const create = async (input: AnnotationInput, ink: BoardItemColor) => {
    const key = ++pendingSeq;
    setPending((p) => [...p, { key, input, color: ink }]);
    const item = await action(() => api.createBoardItem(slug, { ...input, color: ink }), { error: "Couldn't save the annotation" });
    setPending((p) => p.filter((x) => x.key !== key));
    if (!item) return;
    addItemLocally(slug, item);
    pushStep({ slug, type: "created", id: item.id });
  };
  const createRef = useRef(create);
  createRef.current = create;

  // A left press on the board draws with the tool (captured before the board pans); with Select, a press off every mark
  // drops the selection.
  useEffect(() => {
    const wrap = ref.current?.closest<HTMLElement>(".board-canvas");
    if ((!on && !commentDraw) || !wrap) return;
    let drawing: (Live & { pointerId: number; tool: DrawTool; zoom: number }) | null = null;
    let swallowClick = false;
    const at = (e: PointerEvent): Pt => {
      const p = rf.screenToFlowPosition({ x: e.clientX, y: e.clientY });
      return [p.x, p.y];
    };
    // Drop the stroke in progress (a second finger: the gesture is a pinch, not a drawing).
    const cancel = () => {
      if (!drawing) return;
      if (wrap.hasPointerCapture(drawing.pointerId)) wrap.releasePointerCapture(drawing.pointerId);
      drawing = null;
      setLive(null);
    };
    // The tool, ink and stroke: annotate mode's own, or in comment mode the composer's tool row (off the screens only).
    const pen = (target: Element): { tool: DrawTool; color: BoardItemColor; size: number } | null => {
      const s = useAnnotate.getState();
      if (s.on) return s.tool === "select" ? null : { tool: s.tool, color: s.color, size: s.size };
      const b = boardUi();
      if (b.mode !== "comment" || !isCommentMark(b.tool) || target.closest(".react-flow__node:not(.board-node--annotation)")) return null;
      return { tool: boardToolOf(b.tool), color: inkOfHex(b.ink), size: b.stroke - 1 };
    };
    const down = (e: PointerEvent) => {
      const s = useAnnotate.getState();
      const target = e.target as Element;
      if (drawing && e.pointerType === "touch" && e.pointerId !== drawing.pointerId) return cancel();
      if (s.on && s.tool === "select") {
        if (s.selected && !target.closest(".board-annotation__hit, .board-draw-bar")) useAnnotate.setState({ selected: null });
        return;
      }
      const ink = pen(target);
      if (!ink || e.button !== 0 || drawing || !target.closest(".react-flow") || target.closest(".react-flow__panel, button, a, input, textarea, select, [contenteditable]")) return;
      e.preventDefault();
      e.stopPropagation();
      try {
        wrap.setPointerCapture(e.pointerId);
      } catch {
        // A pointer the browser no longer tracks: drawing still follows the events that come.
      }
      const z = store.getState().transform[2];
      drawing = { pointerId: e.pointerId, tool: ink.tool, mark: ink.tool, zoom: z, points: [at(e)], stroke: strokeAt(STROKE_SIZES[ink.size] ?? 4, z), color: ink.color };
      setLive({ ...drawing });
    };
    const move = (e: PointerEvent) => {
      if (!drawing || e.pointerId !== drawing.pointerId) return;
      e.preventDefault();
      e.stopPropagation();
      const p = at(e);
      if (drawing.tool === "pen") {
        const last = drawing.points[drawing.points.length - 1];
        if (Math.hypot(p[0] - last[0], p[1] - last[1]) * drawing.zoom < 1.5) return;
        drawing.points = [...drawing.points, p];
      } else drawing.points = [drawing.points[0], constrainEnd(drawing.points[0], p, drawing.tool, e.shiftKey)];
      setLive({ ...drawing });
    };
    const up = (e: PointerEvent) => {
      if (!drawing || e.pointerId !== drawing.pointerId) return;
      e.stopPropagation();
      const d = drawing;
      drawing = null;
      setLive(null);
      if (wrap.hasPointerCapture(e.pointerId)) wrap.releasePointerCapture(e.pointerId);
      // The click that ends a stroke is not a click on the screen or pin under it.
      swallowClick = true;
      setTimeout(() => (swallowClick = false), 0);
      if (e.type === "pointercancel") return;
      const input = toAnnotation(d.tool, d.points, d.stroke, { epsilon: 0.8 / d.zoom, minDrag: 4 / d.zoom });
      if (input) void createRef.current(input, d.color);
    };
    const click = (e: MouseEvent) => {
      if (!swallowClick) return;
      swallowClick = false;
      e.preventDefault();
      e.stopPropagation();
    };
    // Touch: one finger on the board draws instead of panning it. A second finger makes it a pinch: the stroke is
    // dropped and the board (d3-zoom reads every finger down, the first included) zooms and pans.
    const touch = (e: TouchEvent) => {
      if (e.touches.length > 1) return cancel();
      if (drawing && (e.target as Element).closest(".react-flow")) e.stopPropagation();
    };
    wrap.addEventListener("pointerdown", down, true);
    wrap.addEventListener("pointermove", move, true);
    wrap.addEventListener("pointerup", up, true);
    wrap.addEventListener("pointercancel", up, true);
    wrap.addEventListener("click", click, true);
    wrap.addEventListener("touchstart", touch, true);
    return () => {
      wrap.removeEventListener("pointerdown", down, true);
      wrap.removeEventListener("pointermove", move, true);
      wrap.removeEventListener("pointerup", up, true);
      wrap.removeEventListener("pointercancel", up, true);
      wrap.removeEventListener("click", click, true);
      wrap.removeEventListener("touchstart", touch, true);
      setLive(null);
    };
  }, [on, commentDraw, rf, store]);

  // The canvas's cursor and touch handling follow the tool.
  useEffect(() => {
    const wrap = ref.current?.closest<HTMLElement>(".board-canvas");
    if (!wrap) return;
    wrap.classList.toggle("board-canvas--annotate", on);
    wrap.classList.toggle("board-canvas--annotate-draw", (on && tool !== "select") || (!on && commentDraw));
    return () => wrap.classList.remove("board-canvas--annotate", "board-canvas--annotate-draw");
  }, [on, tool, commentDraw]);

  const remove = async (item: BoardItem, step: boolean) => {
    removeItemLocally(slug, item.id);
    if (useAnnotate.getState().selected === item.id) useAnnotate.setState({ selected: null });
    try {
      await api.deleteBoardItem(slug, item.id);
      if (step) pushStep({ slug, type: "deleted", item });
    } catch (err) {
      if (err instanceof ApiError && err.status === 404) return;
      toast.error("Couldn't delete the annotation", err);
      restoreItemLocally(slug, item);
    }
  };
  const deleteSelected = () => {
    const item = marks.find((m) => m.id === useAnnotate.getState().selected);
    if (item) void remove(item, true);
  };
  const undo = async () => {
    const history = useAnnotate.getState().history;
    let i = history.length - 1;
    while (i >= 0 && history[i].slug !== slug) i--;
    if (i < 0) return;
    const step = history[i];
    useAnnotate.setState({ history: history.filter((_, j) => j !== i) });
    if (step.type === "created") {
      const item = marks.find((m) => m.id === step.id);
      if (item) await remove(item, false);
      else void api.deleteBoardItem(slug, step.id).catch(() => undefined);
      return;
    }
    const { item } = step;
    if (!item.data) return;
    const again = await action(() => api.createBoardItem(slug, { kind: item.kind, x: item.x, y: item.y, w: item.w, h: item.h, color: item.color, data: item.data }), { error: "Couldn't bring the annotation back" });
    if (!again) return;
    addItemLocally(slug, again);
    // Earlier steps about the deleted one now mean the one brought back.
    useAnnotate.setState((s) => ({ history: s.history.map((h) => (h.type === "created" && h.id === item.id ? { ...h, id: again.id } : h)) }));
  };
  // Not optimistic: the marks and Undo's steps go only once the daemon cleared them (a failed request leaves both).
  const clearAll = async () => {
    setConfirmClear(false);
    const gone = marks;
    const r = await action(() => api.clearBoardAnnotations(slug), { error: "Couldn't clear the annotations" });
    if (!r) return;
    for (const m of gone) removeItemLocally(slug, m.id);
    useAnnotate.setState((s) => ({ selected: null, history: s.history.filter((h) => h.slug !== slug) }));
    toast.success(r.removed === 1 ? "1 annotation cleared" : `${r.removed} annotations cleared`);
  };
  const pickColor = (c: BoardItemColor) => {
    useAnnotate.setState({ color: c });
    // A selected mark takes the colour too.
    const item = marks.find((m) => m.id === useAnnotate.getState().selected);
    if (item && item.color !== c) {
      patchItemLocally(slug, item.id, { color: c });
      void action(() => api.updateBoardItem(slug, item.id, { color: c }), { error: "Couldn't change the colour" });
    }
  };

  const pick = (t: AnnotationTool) => () => useAnnotate.setState((s) => ({ tool: t, selected: t === "select" ? s.selected : null }));
  useShortcut("d", toggleAnnotate, { description: "Annotate: draw on the board", group: "Board" });
  useShortcut("v", pick("select"), { description: "Annotate: select, move and delete", group: "Annotate", enabled: on });
  useShortcut("p", pick("pen"), { description: "Annotate: pen", group: "Annotate", enabled: on });
  useShortcut("o", pick("ellipse"), { description: "Annotate: ellipse (shift: circle)", group: "Annotate", enabled: on });
  useShortcut("r", pick("rect"), { description: "Annotate: rectangle (shift: square)", group: "Annotate", enabled: on });
  useShortcut("a", pick("arrow"), { description: "Annotate: arrow", group: "Annotate", enabled: on });
  useShortcut("l", pick("line"), { description: "Annotate: line", group: "Annotate", enabled: on });
  useShortcut("mod+z", () => void undo(), { description: "Annotate: undo your last annotation", group: "Annotate", enabled: on && canUndo });
  useShortcut("backspace", deleteSelected, { description: "Annotate: delete the selected annotation", group: "Annotate", enabled: on && !!selected });
  useShortcut("delete", deleteSelected, { description: "Annotate: delete the selected annotation", group: "Annotate", enabled: on && !!selected, hidden: true });

  const shown: Live[] = [
    ...pending.map((p) => ({ mark: p.input.kind === "drawing" ? ("pen" as const) : (p.input.data.shape ?? "line"), stroke: p.input.data.stroke, color: p.color, points: denormalise(p.input.data.points, p.input.w, p.input.h).map((q): Pt => [q[0] + p.input.x, q[1] + p.input.y]) })),
    ...(live ? [live] : []),
  ];

  return (
    <>
      <svg ref={ref} className="annotate-live" aria-hidden="true">
        <g transform={`translate(${tx} ${ty}) scale(${zoom})`}>
          {shown.map((m, i) => (
            <g key={i} className={`ink--${m.color}`} stroke="currentColor">
              <InkMark mark={m.mark} points={m.points} width={m.stroke} />
            </g>
          ))}
        </g>
      </svg>
      {on && (
        <div className="board-draw-bar" role="toolbar" aria-label="Annotate">
          {TOOLS.map((t) => (
            <button key={t.id} type="button" className={cx("board-draw-bar__tool", tool === t.id && "is-on")} title={`${t.label} (${t.key.toUpperCase()})`} aria-label={t.label} aria-pressed={tool === t.id} onClick={pick(t.id)}>
              <ToolGlyph tool={t.id} />
            </button>
          ))}
          <span className="board-draw-bar__sep" aria-hidden="true" />
          {BOARD_INK_COLORS.map((c) => (
            <button key={c} type="button" className={cx("board-draw-bar__swatch", `ink--${c}`, color === c && "is-on")} title={c} aria-label={`Colour: ${c}`} aria-pressed={color === c} onClick={() => pickColor(c)} />
          ))}
          <span className="board-draw-bar__sep" aria-hidden="true" />
          {STROKE_SIZES.map((px, i) => (
            <button key={px} type="button" className={cx("board-draw-bar__size", size === i && "is-on")} title={`${SIZE_LABELS[i]} stroke`} aria-label={`${SIZE_LABELS[i]} stroke`} aria-pressed={size === i} onClick={() => useAnnotate.setState({ size: i })}>
              <span style={{ height: px }} />
            </button>
          ))}
          <span className="board-draw-bar__sep" aria-hidden="true" />
          <IconButton icon="undo" label="Undo your last annotation" shortcut="mod+z" size="sm" disabled={!canUndo} onClick={() => void undo()} />
          <IconButton icon="trash" label="Delete the selected annotation" shortcut="backspace" size="sm" disabled={!selected} onClick={deleteSelected} />
          <Button size="sm" variant="ghost" disabled={!marks.length} onClick={() => setConfirmClear(true)}>
            Clear all
          </Button>
          <Button size="sm" variant="secondary" onClick={() => setAnnotate(false)} title="Leave annotate mode (Esc)">
            Done
          </Button>
        </div>
      )}
      <ConfirmDialog open={confirmClear} onClose={() => setConfirmClear(false)} onConfirm={() => void clearAll()} title={`Clear all ${marks.length === 1 ? "1 annotation" : `${marks.length} annotations`}?`} confirmLabel="Clear all" danger>
        Every drawing, circle, box, arrow and line on this board goes, for everyone who sees it. Screens, comments, stickies and images are not touched.
      </ConfirmDialog>
    </>
  );
}
