// The canvas: @xyflow/react with board semantics (wheel pans, ⌘/ctrl+wheel and pinch zoom), the
// world-anchored dot grid, zoom/fit/minimap controls, the Move/Comment toggle, and the floating
// panel (composer or thread) that follows its anchor while you pan and zoom.
import { useLayoutEffect, useRef, type MouseEvent as ReactMouseEvent, type ReactNode } from "react";
import { Background, BackgroundVariant, MiniMap, ReactFlow, applyNodeChanges, useReactFlow, useStore, type NodeChange, type Viewport } from "@xyflow/react";
import { Icon, IconButton, Kbd, Segmented, cx, useIsPhone } from "../ui";
import { setMode, toggleMinimap, useBoardUi, type BoardMode } from "./boardStore";
import type { BoardNode, StepEdge } from "./layout";
import { edgeTypes, nodeTypes } from "./nodes";

export interface Anchor {
  /** Node the anchor is relative to (null = absolute board px). */
  nodeId: string | null;
  dx: number;
  dy: number;
  /** When the panel has to flip to the left, anchor it this many board px further left (so it
   *  doesn't cover the thing it belongs to, e.g. the note being written). */
  flipDx?: number;
}

/** Keeps a panel next to a board point while the camera moves (desktop popovers). */
export function FloatingPanel({ anchor, children, width = 360, label }: { anchor: Anchor; children: ReactNode; width?: number; label: string }) {
  const ref = useRef<HTMLDivElement>(null);
  const heightRef = useRef(0);
  const [tx, ty, zoom] = useStore((s) => s.transform);
  const nx = useStore((s) => (anchor.nodeId ? (s.nodeLookup.get(anchor.nodeId)?.internals.positionAbsolute.x ?? 0) : 0));
  const ny = useStore((s) => (anchor.nodeId ? (s.nodeLookup.get(anchor.nodeId)?.internals.positionAbsolute.y ?? 0) : 0));
  const cw = useStore((s) => s.width);
  const ch = useStore((s) => s.height);
  const sx = (nx + anchor.dx) * zoom + tx;
  const sy = (ny + anchor.dy) * zoom + ty;
  // Use left/top (not transform) so the board-panel-in keyframe animation on transform doesn't fly in from (0,0).
  const position = (el: HTMLDivElement, h: number) => {
    let left = sx + 26;
    if (left + width > cw - 12) left = sx - (anchor.flipDx ?? 0) * zoom - 26 - width;
    left = Math.max(12, Math.min(left, cw - width - 12));
    let top = sy - 40;
    top = Math.max(12, Math.min(top, ch - h - 12));
    el.style.left = `${Math.round(left)}px`;
    el.style.top = `${Math.round(top)}px`;
    el.dataset.side = left < sx ? "left" : "right";
  };
  const posRef = useRef(position);
  posRef.current = position;
  useLayoutEffect(() => {
    const el = ref.current;
    if (!el) return;
    heightRef.current = el.offsetHeight;
    posRef.current(el, heightRef.current);
    const ro = new ResizeObserver(() => {
      heightRef.current = el.offsetHeight;
      posRef.current(el, heightRef.current);
    });
    ro.observe(el);
    return () => ro.disconnect();
  }, []);
  useLayoutEffect(() => {
    const el = ref.current;
    if (el) position(el, heightRef.current);
  }, [sx, sy, cw, ch, zoom, width, anchor.flipDx]);
  const offscreen = sx < -40 || sy < -40 || sx > cw + 40 || sy > ch + 40;
  return (
    <div ref={ref} className={cx("float-panel", offscreen && "is-offscreen")} style={{ width, maxHeight: Math.max(240, ch - 24) }} role="dialog" aria-label={label}>
      {children}
    </div>
  );
}

function ZoomControls({ onFit }: { onFit: () => void }) {
  const rf = useReactFlow();
  const zoom = useStore((s) => s.transform[2]);
  const minimap = useBoardUi((s) => s.minimap);
  const phone = useIsPhone();
  if (phone) {
    return (
      <div className="board-tools board-tools--phone-fit">
        <IconButton icon="maximize" label="Fit the board" variant="secondary" onClick={onFit} />
      </div>
    );
  }
  return (
    <div className="board-zoom" role="toolbar" aria-label="Zoom">
      <IconButton icon="minus" label="Zoom out" shortcut="-" size="sm" onClick={() => rf.zoomOut({ duration: 160 })} />
      <button type="button" className="board-zoom__pct" onClick={() => rf.zoomTo(1, { duration: 200 })} title="Zoom to 100% (0)">
        {Math.round(zoom * 100)}%
      </button>
      <IconButton icon="plus" label="Zoom in" shortcut="+" size="sm" onClick={() => rf.zoomIn({ duration: 160 })} />
      <span className="board-zoom__sep" aria-hidden="true" />
      <IconButton icon="maximize" label="Fit the board" shortcut="f" size="sm" onClick={onFit} />
      <IconButton icon="compass" label={minimap ? "Hide the minimap" : "Show the minimap"} size="sm" pressed={minimap} onClick={toggleMinimap} />
    </div>
  );
}

function ModeToggle({ mode, canComment }: { mode: BoardMode; canComment: boolean }) {
  const phone = useIsPhone();
  if (!canComment) return null;
  if (phone) {
    return (
      <button type="button" className={cx("mode-pill", mode === "comment" && "mode-pill--on")} onClick={() => setMode(mode === "comment" ? "move" : "comment")} aria-pressed={mode === "comment"}>
        <Icon name={mode === "comment" ? "check" : "comment"} size={16} />
        {mode === "comment" ? "Done" : "Comment"}
      </button>
    );
  }
  return (
    <div className="board-mode">
      <Segmented
        label="Board mode"
        size="sm"
        value={mode}
        onChange={setMode}
        items={[
          { id: "move", label: "Move", icon: "arrow-up-right", title: "Move (M)" },
          { id: "comment", label: "Comment", icon: "comment", title: "Comment (C)" },
        ]}
      />
      <span className="board-mode__hint">
        {mode === "comment" ? (
          <>Click a screenshot to pin · the board for a note</>
        ) : (
          <>
            Drag or scroll to pan · <Kbd keys="mod" tone="subtle" /> + scroll or pinch to zoom
          </>
        )}
      </span>
    </div>
  );
}

/** The world-anchored dot grid. Dots keep a readable on-screen size, and the grid gets sparser
 *  as you zoom out (24 → 48 → 96 board px) so it never turns into noise. */
function Dots() {
  const zoom = useStore((s) => s.transform[2]);
  const gap = zoom < 0.3 ? 96 : zoom < 0.6 ? 48 : 24;
  // On-screen dot diameter (xyflow scales `size` by the zoom).
  const px = Math.min(2.4, Math.max(1.5, 1 + 0.8 * zoom));
  const size = px / zoom;
  return <Background id="dots" variant={BackgroundVariant.Dots} gap={gap} size={size} color="var(--board-dot)" />;
}

export interface CanvasProps {
  nodes: BoardNode[];
  edges: StepEdge[];
  setNodes: (fn: (ns: BoardNode[]) => BoardNode[]) => void;
  defaultViewport: Viewport;
  readOnly: boolean;
  canComment: boolean;
  onPaneClick: (flow: { x: number; y: number }, comment: boolean) => void;
  /** Right-click on the board's background (the pane, a lane, a section or band header): the board menu. */
  onBoardMenu?: (event: MouseEvent | ReactMouseEvent, flow: { x: number; y: number }) => void;
  onMove: (v: Viewport) => void;
  onMoveEnd: (v: Viewport) => void;
  onFit: () => void;
  onInit: () => void;
  children?: ReactNode;
}

export function Canvas({ nodes, edges, setNodes, defaultViewport, readOnly, canComment, onPaneClick, onBoardMenu, onMove, onMoveEnd, onFit, onInit, children }: CanvasProps) {
  const rf = useReactFlow();
  const mode = useBoardUi((s) => s.mode);
  const minimap = useBoardUi((s) => s.minimap);
  const wrap = useRef<HTMLDivElement>(null);
  const commenting = mode === "comment" && canComment && !readOnly;

  const syncZoom = (v: Viewport) => {
    const el = wrap.current;
    if (!el) return;
    el.style.setProperty("--board-zoom", String(v.zoom));
    el.dataset.tier = v.zoom < 0.4 ? "far" : v.zoom < 0.7 ? "mid" : "near";
  };

  return (
    <div ref={wrap} className={cx("board-canvas", commenting && "board-canvas--comment", readOnly && "board-canvas--readonly")} data-tier="mid">
      <ReactFlow<BoardNode, StepEdge>
        nodes={nodes}
        edges={edges}
        nodeTypes={nodeTypes}
        edgeTypes={edgeTypes}
        onNodesChange={(changes: NodeChange<BoardNode>[]) =>
          // Board items are not in this list (their own store keeps them): a change about one must not make a new list,
          // or measuring an item would draw the board again, which measures it again, forever.
          setNodes((ns) => {
            const known = new Set(ns.map((n) => n.id));
            const ours = changes.filter((c) => !("id" in c) || known.has(c.id));
            return ours.length ? applyNodeChanges(ours, ns) : ns;
          })
        }
        defaultViewport={defaultViewport}
        minZoom={0.04}
        maxZoom={2.5}
        panOnScroll
        zoomOnScroll={false}
        zoomOnPinch
        zoomOnDoubleClick={false}
        panOnDrag
        nodesDraggable={false}
        nodesConnectable={false}
        elementsSelectable={false}
        nodesFocusable
        edgesFocusable={false}
        deleteKeyCode={null}
        selectionKeyCode={null}
        multiSelectionKeyCode={null}
        onlyRenderVisibleElements
        proOptions={{ hideAttribution: true }}
        onInit={(inst) => {
          syncZoom(inst.getViewport());
          onInit();
        }}
        onMove={(_, v) => {
          syncZoom(v);
          onMove(v);
        }}
        onMoveEnd={(_, v) => onMoveEnd(v)}
        onPaneClick={(e) => onPaneClick(rf.screenToFlowPosition({ x: e.clientX, y: e.clientY }), commenting)}
        onNodeClick={(e, node) => {
          // Clicks on a lane's background count as clicks on the board (a note in comment mode).
          if (node.type === "lane" || node.type === "section" || node.type === "band" || node.type === "frontier") {
            if ((e.target as HTMLElement).closest("button, a, input")) return;
            onPaneClick(rf.screenToFlowPosition({ x: e.clientX, y: e.clientY }), commenting);
          }
        }}
        onPaneContextMenu={onBoardMenu ? (e) => onBoardMenu(e, rf.screenToFlowPosition({ x: e.clientX, y: e.clientY })) : undefined}
        onNodeContextMenu={(e, node) => {
          if (!onBoardMenu || !(node.type === "lane" || node.type === "section" || node.type === "band" || node.type === "frontier")) return;
          if ((e.target as HTMLElement).closest("button, a, input, textarea")) return;
          onBoardMenu(e, rf.screenToFlowPosition({ x: e.clientX, y: e.clientY }));
        }}
        aria-label="Board: sections of the app, lanes of flows and their screens"
      >
        <Dots />
        {minimap && (
          <MiniMap
            pannable
            zoomable
            position="bottom-right"
            className="board-minimap"
            nodeBorderRadius={6}
            nodeStrokeWidth={0}
            nodeColor={(n) => (n.type === "annotation" ? "transparent" : n.type === "screen" ? "var(--text-muted)" : n.type === "note" ? "var(--note-bg)" : n.type === "section" || n.type === "band" ? "var(--border)" : "var(--board-lane-band)")}
            nodeClassName={(n) => (n.type === "frontier" ? "board-minimap__frontier" : "")}
            maskColor="color-mix(in srgb, var(--bg) 70%, transparent)"
            ariaLabel="Minimap"
          />
        )}
      </ReactFlow>
      <ZoomControls onFit={onFit} />
      <ModeToggle mode={mode} canComment={canComment && !readOnly} />
      {children}
    </div>
  );
}
