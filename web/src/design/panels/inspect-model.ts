// What the inspector edits: the selection resolved to items (node, its frame, its parent), and the read and write
// rules for the values that span several style properties (geometry, sizing in auto layout, alignment, fills, strokes,
// radius). Every write goes through ops.ts (setStyle, updateNodes, updateFrame, setGeometry) so it lands in undo and
// saves; a write that touches several items or properties is one undo step.
import { isAutoLayout, px, toPx, type DesignFrame, type DesignNode, type DesignStyle } from "../../../../src/shared/design";
import { rectInParent, worldRect } from "../dom";
import { setGeometry, setStyle, updateFrame } from "../ops";
import { beginTx, endTx, type DesignState } from "../store";
import { locate } from "../tree";
import { fourSides, fourToCss, parseBorder, round2, type Border } from "./css";

export interface Item {
  id: string;
  node: DesignNode;
  /** Set when the item is a frame (its root). */
  frame: DesignFrame | null;
  /** The frame the node is in. */
  owner: DesignFrame;
  parent: DesignNode | null;
}

/** The selection as items (unknown ids dropped). */
export function itemsOf(s: Pick<DesignState, "frames" | "order" | "selection">): Item[] {
  const out: Item[] = [];
  for (const id of s.selection) {
    const l = locate(s, id);
    if (!l) continue;
    const owner = s.frames[l.frameId];
    if (!owner) continue;
    const parent = l.parentId ? (locate(s, l.parentId)?.node ?? null) : null;
    out.push({ id, node: l.node, frame: s.frames[id] ?? null, owner, parent });
  }
  return out;
}

/** Run several edits as one undo step. */
export function tx(fn: () => void): void {
  beginTx();
  try {
    fn();
  } finally {
    endTx();
  }
}

// ---------------------------------------------------------------- geometry

export interface Geom {
  x: number;
  y: number;
  w: number;
  h: number;
  /** X and Y can be typed (frames and absolute nodes). */
  movable: boolean;
}

export function geomOf(it: Item): Geom {
  if (it.frame) return { x: it.frame.x, y: it.frame.y, w: it.frame.width, h: it.frame.height, movable: true };
  const abs = it.node.style.position === "absolute";
  const r = it.parent ? rectInParent(it.id, it.parent.id) : worldRect(it.id);
  return {
    x: abs ? (px(it.node.style.left) ?? round2(r?.x ?? 0)) : round2(r?.x ?? 0),
    y: abs ? (px(it.node.style.top) ?? round2(r?.y ?? 0)) : round2(r?.y ?? 0),
    w: px(it.node.style.width) ?? round2(r?.w ?? 0),
    h: px(it.node.style.height) ?? round2(r?.h ?? 0),
    movable: abs,
  };
}

/** Set x / y / w / h on every item (frames, absolute nodes; flow nodes take w/h as a fixed size). One undo step. */
export function setGeom(items: Item[], patch: Partial<Record<"x" | "y" | "w" | "h", number>>, lockRatio = false): void {
  tx(() => {
    const geo: { id: string; x?: number; y?: number; w?: number; h?: number }[] = [];
    for (const it of items) {
      const g = geomOf(it);
      const p = { ...patch };
      if (lockRatio && g.w > 0 && g.h > 0) {
        if (p.w !== undefined && p.h === undefined) p.h = round2((p.w * g.h) / g.w);
        else if (p.h !== undefined && p.w === undefined) p.w = round2((p.h * g.w) / g.h);
      }
      if (it.frame) {
        updateFrame(it.id, { ...(p.x !== undefined ? { x: p.x } : {}), ...(p.y !== undefined ? { y: p.y } : {}), ...(p.w !== undefined ? { width: p.w } : {}), ...(p.h !== undefined ? { height: p.h } : {}) });
      } else if (g.movable) {
        geo.push({ id: it.id, ...(p.x !== undefined ? { x: p.x } : {}), ...(p.y !== undefined ? { y: p.y } : {}), ...(p.w !== undefined ? { w: Math.max(0, p.w) } : {}), ...(p.h !== undefined ? { h: Math.max(0, p.h) } : {}) });
      } else {
        const st: DesignStyle = {};
        if (p.w !== undefined) Object.assign(st, sizingPatch(it, "width", "fixed", Math.max(0, p.w)));
        if (p.h !== undefined) Object.assign(st, sizingPatch(it, "height", "fixed", Math.max(0, p.h)));
        if (Object.keys(st).length) setStyle([it.id], st);
      }
    }
    if (geo.length) setGeometry(geo);
  });
}

// ---------------------------------------------------------------- sizing in auto layout

export type Sizing = "fixed" | "hug" | "fill";

/** True when the item's parent lays it out with auto layout (and it is not placed absolutely). */
export const inFlow = (it: Item): boolean => !it.frame && !!it.parent && isAutoLayout(it.parent) && it.node.style.position !== "absolute";

const isRow = (n: DesignNode | null) => !!n && (n.style.flexDirection ?? "row").startsWith("row");

/** Whether the size along `dim` is fixed, hugs the content or fills the parent. */
export function sizingOf(it: Item, dim: "width" | "height"): Sizing {
  const st = it.node.style;
  if (it.frame) return "fixed";
  if (inFlow(it)) {
    const main = isRow(it.parent) === (dim === "width");
    if (main) {
      const grow = Number(st.flexGrow ?? (st.flex ? st.flex.split(" ")[0] : "0"));
      if (grow >= 1) return "fill";
      return px(st[dim]) !== null ? "fixed" : st[dim] === "100%" ? "fill" : "hug";
    }
    if (px(st[dim]) !== null) return "fixed";
    if (st[dim] === "100%" || st.alignSelf === "stretch") return "fill";
    const pa = it.parent?.style.alignItems;
    if (!st.alignSelf && (!pa || pa === "stretch" || pa === "normal")) return "fill";
    return "hug";
  }
  if (px(st[dim]) !== null) return "fixed";
  if (st[dim] === "100%") return "fill";
  return "hug";
}

/** The style patch that gives the item this sizing along `dim` (`size`: the fixed size, default its measured one). */
export function sizingPatch(it: Item, dim: "width" | "height", mode: Sizing, size?: number): DesignStyle {
  const flow = inFlow(it);
  const main = flow && isRow(it.parent) === (dim === "width");
  const minKey = dim === "width" ? "minWidth" : "minHeight";
  const measured = size ?? geomOf(it)[dim === "width" ? "w" : "h"];
  const patch: DesignStyle = {};
  if (mode === "fixed") {
    patch[dim] = toPx(Math.round(measured * 100) / 100);
    if (main) {
      patch.flex = "";
      patch.flexGrow = "";
      patch.flexBasis = "";
      patch.flexShrink = "0";
    } else if (flow && it.node.style.alignSelf === "stretch") patch.alignSelf = "";
  } else if (mode === "hug") {
    patch[dim] = "";
    if (main) {
      patch.flex = "";
      patch.flexGrow = "";
      patch.flexBasis = "";
    } else if (flow) {
      const pa = it.parent?.style.alignItems;
      patch.alignSelf = !pa || pa === "stretch" || pa === "normal" ? "flex-start" : "";
    }
  } else {
    if (main) {
      patch[dim] = "";
      patch.flex = "1 1 0";
      patch.flexGrow = "";
      patch.flexBasis = "";
      patch[minKey] = "0";
    } else if (flow) {
      patch[dim] = "";
      patch.alignSelf = "stretch";
    } else patch[dim] = "100%";
  }
  return patch;
}

// ---------------------------------------------------------------- auto layout alignment

export type Axis3 = "start" | "center" | "end";

const toAxis = (v: string | undefined): Axis3 | null => {
  if (!v || v === "flex-start" || v === "start" || v === "normal" || v === "stretch" || v === "left" || v === "baseline") return "start";
  if (v === "center") return "center";
  if (v === "flex-end" || v === "end" || v === "right") return "end";
  return null;
};
const fromAxis = (a: Axis3): string => (a === "start" ? "flex-start" : a === "end" ? "flex-end" : "center");

/** The 3×3 alignment of an auto layout box: x (horizontal) and y (vertical), whatever its direction. */
export function alignmentOf(n: DesignNode): { x: Axis3 | null; y: Axis3 | null; between: boolean } {
  const row = isRow(n);
  const between = n.style.justifyContent === "space-between" || n.style.justifyContent === "space-around" || n.style.justifyContent === "space-evenly";
  const main = between ? null : toAxis(n.style.justifyContent);
  const cross = toAxis(n.style.alignItems);
  return row ? { x: main, y: cross, between } : { x: cross, y: main, between };
}

/** The patch for a 3×3 cell (keeps space-between on the main axis when it is on). */
export function alignmentPatch(n: DesignNode, x: Axis3, y: Axis3): DesignStyle {
  const row = isRow(n);
  const { between } = alignmentOf(n);
  const main = row ? x : y;
  const cross = row ? y : x;
  return { ...(between ? {} : { justifyContent: fromAxis(main) }), alignItems: fromAxis(cross) };
}

// ---------------------------------------------------------------- padding and radius

export function paddingOf(n: DesignNode): [number, number, number, number] {
  const base = fourSides(n.style.padding) ?? [0, 0, 0, 0];
  const side = (k: keyof DesignStyle, i: number) => px(n.style[k]) ?? base[i] ?? 0;
  return [side("paddingTop", 0), side("paddingRight", 1), side("paddingBottom", 2), side("paddingLeft", 3)];
}

export function paddingPatch(v: [number, number, number, number]): DesignStyle {
  return { padding: fourToCss(v), paddingTop: "", paddingRight: "", paddingBottom: "", paddingLeft: "" };
}

export function radiusOf(n: DesignNode): [number, number, number, number] {
  const base = fourSides(n.style.borderRadius) ?? [0, 0, 0, 0];
  const side = (k: keyof DesignStyle, i: number) => px(n.style[k]) ?? base[i] ?? 0;
  return [side("borderTopLeftRadius", 0), side("borderTopRightRadius", 1), side("borderBottomRightRadius", 2), side("borderBottomLeftRadius", 3)];
}

export function radiusPatch(v: [number, number, number, number]): DesignStyle {
  const all = v.every((x) => x === 0);
  return { borderRadius: all ? "" : fourToCss(v), borderTopLeftRadius: "", borderTopRightRadius: "", borderBottomRightRadius: "", borderBottomLeftRadius: "" };
}

// ---------------------------------------------------------------- fill

export type FillKind = "solid" | "gradient" | "image";

export interface Fill {
  kind: FillKind;
  /** solid: the colour; gradient: the gradient; image: the background-image value. */
  value: string;
}

export function fillOf(n: DesignNode): Fill | null {
  const st = n.style;
  const bg = st.background?.trim();
  const img = st.backgroundImage?.trim();
  if (img && /gradient\(/.test(img)) return { kind: "gradient", value: img };
  if (img && /url\(/.test(img)) return { kind: "image", value: img };
  if (bg && /gradient\(/.test(bg)) return { kind: "gradient", value: (/(\w+-gradient\(.*\))/s.exec(bg)?.[1] ?? bg) };
  if (bg && /url\(/.test(bg)) return { kind: "image", value: (/(url\([^)]*\))/.exec(bg)?.[1] ?? bg) };
  if (st.backgroundColor) return { kind: "solid", value: st.backgroundColor };
  if (bg && bg !== "none" && bg !== "transparent") return { kind: "solid", value: bg };
  return null;
}

const CLEAR_FILL: DesignStyle = { background: "", backgroundColor: "", backgroundImage: "", backgroundSize: "", backgroundPosition: "", backgroundRepeat: "" };

/** The style patch for a fill (null removes the fill). The background shorthand is always replaced by longhands. */
export function fillPatch(fill: Fill | null, n?: DesignNode): DesignStyle {
  if (!fill) return { ...CLEAR_FILL };
  if (fill.kind === "solid") return { ...CLEAR_FILL, backgroundColor: fill.value };
  if (fill.kind === "gradient") return { ...CLEAR_FILL, backgroundImage: fill.value };
  return { ...CLEAR_FILL, backgroundImage: fill.value, backgroundSize: n?.style.backgroundSize || "cover", backgroundPosition: n?.style.backgroundPosition || "center", backgroundRepeat: "no-repeat" };
}

// ---------------------------------------------------------------- stroke

export type Sides = "all" | "top" | "right" | "bottom" | "left";
const SIDE_KEY = { top: "borderTop", right: "borderRight", bottom: "borderBottom", left: "borderLeft" } as const;

export function strokeOf(n: DesignNode): (Border & { sides: Sides }) | null {
  const st = n.style;
  const all = parseBorder(st.border);
  if (all && all.style !== "none") return { ...all, sides: "all" };
  if (st.borderWidth || st.borderColor || st.borderStyle) {
    const w = px(st.borderWidth) ?? 1;
    if (w > 0 && st.borderStyle !== "none") return { width: w, style: st.borderStyle || "solid", color: st.borderColor || "currentColor", sides: "all" };
  }
  for (const side of ["top", "right", "bottom", "left"] as const) {
    const b = parseBorder(st[SIDE_KEY[side]]);
    if (b && b.style !== "none") return { ...b, sides: side };
  }
  return null;
}

const CLEAR_STROKE: DesignStyle = { border: "", borderTop: "", borderRight: "", borderBottom: "", borderLeft: "", borderWidth: "", borderStyle: "", borderColor: "" };

export function strokePatch(s: (Border & { sides: Sides }) | null): DesignStyle {
  if (!s) return { ...CLEAR_STROKE };
  const css = `${round2(s.width)}px ${s.style} ${s.color}`;
  return { ...CLEAR_STROKE, ...(s.sides === "all" ? { border: css } : { [SIDE_KEY[s.sides]]: css }) };
}
