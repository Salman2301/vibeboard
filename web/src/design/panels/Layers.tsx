// The Layers tab of the design page's left panel (docs/plans/design-canvas.md, "Left panel"): frames and their nodes
// as a tree (topmost first, like Figma) with type icons, expand and collapse, select (⇧ / ⌘ add), rename on
// double-click (or ⌘R), hide and lock on hover, drag to reorder and to move into boxes, a filter, and the selection
// kept in view (its ancestors open). Edits go through ops.ts.
import { memo, useEffect, useMemo, useRef, useState, type PointerEvent as ReactPointerEvent, type ReactNode } from "react";
import type { DesignFrame, DesignNode } from "../../../../src/shared/design";
import { Icon, cx, type IconName } from "../../ui";
import { moveNodes, rename, select, toggleHidden, toggleLocked } from "../ops";
import { framesInOrder, getDesign, setDesign, useDesign } from "../store";
import { locate, pathTo } from "../tree";
import { stopRename, useDesignUi } from "../uiStore";
import { Glyph } from "./fields";
import { DesignIcon } from "./IconGrid";

// ---------------------------------------------------------------- expansion (kept across tab switches)

let expandedIds = new Set<string>();
const listeners = new Set<() => void>();
function setExpanded(next: Set<string>): void {
  expandedIds = next;
  for (const l of listeners) l();
}
function useExpanded(): Set<string> {
  const [, force] = useState(0);
  useEffect(() => {
    const l = () => force((n) => n + 1);
    listeners.add(l);
    return () => void listeners.delete(l);
  }, []);
  return expandedIds;
}
function toggleExpanded(id: string, deep = false, node?: DesignNode): void {
  const next = new Set(expandedIds);
  const open = !next.has(id);
  const ids = deep && node ? collectBoxes(node) : [id];
  for (const x of ids) {
    if (open) next.add(x);
    else next.delete(x);
  }
  setExpanded(next);
}
function collectBoxes(n: DesignNode, out: string[] = []): string[] {
  if (n.children?.length) {
    out.push(n.id);
    for (const c of n.children) collectBoxes(c, out);
  }
  return out;
}

// ---------------------------------------------------------------- rows

interface RowData {
  id: string;
  node: DesignNode;
  frame: DesignFrame | null;
  depth: number;
  /** The parent box (null for frames). */
  parentId: string | null;
  /** Index among the parent's children. */
  index: number;
  hasKids: boolean;
  open: boolean;
  /** Inside a hidden or locked ancestor. */
  dimmed: boolean;
}

function rowIcon(n: DesignNode, frame: boolean): IconName | null {
  if (frame) return "frame";
  if (n.type === "icon") return null;
  if (n.component) return "box-select";
  if (n.shape === "ellipse") return "circle";
  if (n.shape === "line") return "line";
  if (n.shape === "rect") return "square";
  switch (n.type) {
    case "text":
      return "type";
    case "image":
      return "image";
    case "svg":
      return "pen";
    case "input":
      return "box-select";
    default:
      return n.style.display === "flex" || n.style.display === "inline-flex" ? "auto-layout" : n.children?.length ? "group" : "square";
  }
}

function flatten(frames: DesignFrame[], expanded: Set<string>, filter: string): RowData[] {
  const rows: RowData[] = [];
  const q = filter.trim().toLowerCase();
  const matches = (n: DesignNode, name: string) => name.toLowerCase().includes(q) || (n.text ?? "").toLowerCase().includes(q);
  // With a filter: the rows that match and their ancestors, all open.
  const keep = (n: DesignNode, name: string): boolean => matches(n, name) || (n.children ?? []).some((c) => keep(c, c.name || c.type));
  const walk = (n: DesignNode, depth: number, parentId: string | null, index: number, dimmed: boolean, frame: DesignFrame | null) => {
    const name = frame ? frame.name : n.name || n.type;
    if (q && !keep(n, name)) return;
    const kids = n.children ?? [];
    const open = q ? kids.length > 0 : expanded.has(n.id);
    rows.push({ id: n.id, node: n, frame, depth, parentId, index, hasKids: kids.length > 0, open, dimmed });
    if (!open) return;
    for (let i = kids.length - 1; i >= 0; i--) walk(kids[i]!, depth + 1, n.id, i, dimmed || !!n.hidden || !!n.locked, null);
  };
  for (const f of frames) walk(f.root, 0, null, 0, false, f);
  return rows;
}

// ---------------------------------------------------------------- drag

type DropPos = "before" | "after" | "inside";
interface DragState {
  ids: string[];
  /** The row pressed, and whether a modifier was held (a plain click on a multi-selection narrows it on release). */
  clicked: string;
  mod: boolean;
  startY: number;
  active: boolean;
  target: { id: string; pos: DropPos } | null;
}

export function Layers({ filter }: { filter: string }) {
  const all = useDesign((s) => s.frames);
  const order = useDesign((s) => s.order);
  const selection = useDesign((s) => s.selection);
  const expanded = useExpanded();
  const frames = useMemo(() => framesInOrder({ frames: all, order }), [all, order]);
  const rows = useMemo(() => flatten(frames, expanded, filter), [frames, expanded, filter]);
  const listRef = useRef<HTMLDivElement>(null);
  const drag = useRef<DragState | null>(null);
  const [dropAt, setDropAt] = useState<{ id: string; pos: DropPos } | null>(null);
  const anchor = useRef<string | null>(null);

  // Open the ancestors of the selection and bring its first row into view.
  useEffect(() => {
    if (!selection.length) return;
    const s = getDesign();
    const next = new Set(expandedIds);
    let changed = false;
    for (const id of selection) {
      const l = locate(s, id);
      if (!l) continue;
      for (const a of pathTo(s.frames[l.frameId]!.root, id).slice(0, -1))
        if (!next.has(a)) {
          next.add(a);
          changed = true;
        }
    }
    if (changed) setExpanded(next);
    requestAnimationFrame(() => {
      const el = listRef.current?.querySelector<HTMLElement>(`[data-layer="${CSS.escape(selection[0]!)}"]`);
      el?.scrollIntoView({ block: "nearest" });
    });
  }, [selection]);

  const onRowPointerDown = (e: ReactPointerEvent, row: RowData) => {
    if (e.button !== 0 || (e.target as HTMLElement).closest("button, input")) return;
    const s = getDesign();
    const mod = e.shiftKey || e.metaKey || e.ctrlKey;
    if (e.shiftKey && anchor.current && !e.metaKey && !e.ctrlKey) {
      // ⇧-click: the rows between the last clicked one and this one (same parent only, like Figma).
      const a = rows.findIndex((r) => r.id === anchor.current);
      const b = rows.findIndex((r) => r.id === row.id);
      if (a >= 0 && b >= 0) {
        const [lo, hi] = a < b ? [a, b] : [b, a];
        const range = rows.slice(lo, hi + 1).filter((r) => r.parentId === row.parentId).map((r) => r.id);
        select(range, "add");
        return;
      }
    }
    if (mod) select([row.id], "toggle");
    else if (!s.selection.includes(row.id)) select([row.id]);
    anchor.current = row.id;
    if (row.frame || s.readOnly) return;
    const ids = getDesign().selection.includes(row.id) ? getDesign().selection.filter((id) => !s.frames[id]) : [row.id];
    drag.current = { ids, clicked: row.id, mod, startY: e.clientY, active: false, target: null };
    (e.currentTarget as HTMLElement).setPointerCapture(e.pointerId);
  };

  const onPointerMove = (e: ReactPointerEvent) => {
    const d = drag.current;
    if (!d) return;
    if (!d.active && Math.abs(e.clientY - d.startY) < 4) return;
    d.active = true;
    const el = document.elementFromPoint(e.clientX, e.clientY)?.closest<HTMLElement>("[data-layer]");
    const id = el?.dataset.layer;
    const row = id ? rows.find((r) => r.id === id) : null;
    let target: DragState["target"] = null;
    if (row && el && !d.ids.includes(row.id)) {
      const r = el.getBoundingClientRect();
      const t = (e.clientY - r.top) / r.height;
      const canHold = row.node.type === "box" && row.node.tag !== "hr";
      if (row.frame) target = { id: row.id, pos: "inside" };
      else if (canHold && t > 0.25 && t < 0.75) target = { id: row.id, pos: "inside" };
      else target = { id: row.id, pos: t < 0.5 ? "before" : "after" };
      // Not into a dragged node's own subtree.
      const s = getDesign();
      const l = locate(s, row.id);
      if (l && d.ids.some((x) => pathTo(s.frames[l.frameId]!.root, row.id).includes(x))) target = null;
    }
    d.target = target;
    setDropAt(target);
    // Scroll near the edges.
    const list = listRef.current;
    if (list) {
      const lr = list.getBoundingClientRect();
      if (e.clientY < lr.top + 24) list.scrollTop -= 8;
      else if (e.clientY > lr.bottom - 24) list.scrollTop += 8;
    }
  };

  const onPointerUp = () => {
    const d = drag.current;
    drag.current = null;
    setDropAt(null);
    if (d && !d.active && !d.mod && getDesign().selection.length > 1) select([d.clicked]);
    if (!d?.active || !d.target) return;
    const row = rows.find((r) => r.id === d.target!.id);
    if (!row) return;
    if (d.target.pos === "inside") {
      moveNodes(d.ids, row.id, -1);
      if (!expandedIds.has(row.id)) setExpanded(new Set([...expandedIds, row.id]));
    } else if (row.parentId) {
      // Rows show the topmost child first: above a row is after it in paint order.
      moveNodes(d.ids, row.parentId, d.target.pos === "before" ? row.index + 1 : row.index);
    }
  };

  if (!frames.length) return <p className="dzp-empty">No frames yet. Press F to draw one, or pick a template in Assets.</p>;
  if (!rows.length) return <p className="dzp-empty">No layer matches “{filter}”.</p>;

  return (
    <div ref={listRef} className="dzp-layers" role="tree" aria-label="Layers" aria-multiselectable="true" onPointerMove={onPointerMove} onPointerUp={onPointerUp} onPointerCancel={onPointerUp}>
      {rows.map((r) => (
        <LayerRow key={r.id} row={r} selected={selection.includes(r.id)} drop={dropAt?.id === r.id ? dropAt.pos : null} onPointerDown={onRowPointerDown} />
      ))}
    </div>
  );
}

const LayerRow = memo(function LayerRow({ row, selected, drop, onPointerDown }: { row: RowData; selected: boolean; drop: DropPos | null; onPointerDown: (e: ReactPointerEvent, row: RowData) => void }) {
  const { node, frame } = row;
  const renamingNode = useDesignUi((s) => s.renaming === row.id && !frame);
  const [renamingFrame, setRenamingFrame] = useState(false);
  const hovered = useDesign((s) => s.hover === row.id);
  const readOnly = useDesign((s) => s.readOnly);
  const name = frame ? frame.name : node.name || node.type;
  const icon = rowIcon(node, !!frame);
  let glyph: ReactNode = icon ? <Icon name={icon} size={13} /> : <DesignIcon name={node.icon ?? "square"} size={13} strokeWidth={2} />;
  if (frame?.kind === "component") glyph = <Icon name="box-select" size={13} />;
  const renaming = renamingNode || renamingFrame;
  return (
    <div
      role="treeitem"
      aria-selected={selected}
      aria-expanded={row.hasKids ? row.open : undefined}
      aria-level={row.depth + 1}
      data-layer={row.id}
      className={cx(
        "dzp-layer",
        frame && "dzp-layer--frame",
        selected && "is-selected",
        hovered && "is-hover",
        (node.hidden || row.dimmed) && "is-dim",
        drop && `is-drop-${drop}`,
      )}
      style={{ paddingLeft: 6 + row.depth * 14 }}
      onPointerDown={(e) => onPointerDown(e, row)}
      onPointerEnter={() => setDesign({ hover: row.id })}
      onPointerLeave={() => getDesign().hover === row.id && setDesign({ hover: null })}
      onDoubleClick={(e) => {
        if (readOnly || (e.target as HTMLElement).closest("button")) return;
        if (frame) setRenamingFrame(true);
        else useDesignUi.setState({ renaming: row.id });
      }}
    >
      <button
        type="button"
        className={cx("dzp-layer__caret", !row.hasKids && "is-none", row.open && "is-open")}
        tabIndex={-1}
        aria-label={row.open ? "Collapse" : "Expand"}
        onClick={(e) => row.hasKids && toggleExpanded(row.id, e.altKey, node)}
      >
        {row.hasKids && <Glyph name="chevron" size={12} />}
      </button>
      <span className={cx("dzp-layer__icon", frame && "is-frame", node.component && "is-component")}>{glyph}</span>
      {renaming ? (
        <RenameField
          id={row.id}
          name={name}
          onDone={() => {
            setRenamingFrame(false);
            stopRename();
          }}
        />
      ) : (
        <span className="dzp-layer__name">{name}</span>
      )}
      {frame && !renaming && <span className="dzp-layer__meta">{frame.screenId}</span>}
      {!frame && !readOnly && !renaming && (
        <span className={cx("dzp-layer__tools", (node.hidden || node.locked) && "is-set")}>
          <button type="button" className={cx("dzp-layer__tool", node.locked && "is-on")} title={node.locked ? "Unlock (⇧⌘L)" : "Lock (⇧⌘L)"} aria-label={node.locked ? "Unlock" : "Lock"} onClick={() => toggleLocked([row.id])}>
            <Glyph name={node.locked ? "lock" : "unlock"} size={13} />
          </button>
          <button type="button" className={cx("dzp-layer__tool", node.hidden && "is-on")} title={node.hidden ? "Show (⇧⌘H)" : "Hide (⇧⌘H)"} aria-label={node.hidden ? "Show" : "Hide"} onClick={() => toggleHidden([row.id])}>
            <Glyph name={node.hidden ? "eye-off" : "eye"} size={13} />
          </button>
        </span>
      )}
    </div>
  );
});

function RenameField({ id, name, onDone }: { id: string; name: string; onDone: () => void }) {
  const [value, setValue] = useState(name);
  const ref = useRef<HTMLInputElement>(null);
  const done = useRef(false);
  useEffect(() => {
    ref.current?.focus();
    ref.current?.select();
  }, []);
  const finish = (save: boolean) => {
    if (done.current) return;
    done.current = true;
    if (save && value.trim() && value !== name) rename(id, value);
    onDone();
  };
  return (
    <input
      ref={ref}
      className="dzp-layer__input"
      aria-label="Layer name"
      value={value}
      maxLength={120}
      onChange={(e) => setValue(e.target.value)}
      onPointerDown={(e) => e.stopPropagation()}
      onKeyDown={(e) => {
        e.stopPropagation();
        if (e.key === "Enter") finish(true);
        if (e.key === "Escape") finish(false);
      }}
      onBlur={() => finish(true)}
    />
  );
}
