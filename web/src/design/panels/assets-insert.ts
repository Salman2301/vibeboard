// Putting assets on the canvas (docs/plans/design-canvas.md, "Left panel"): UI kit pieces, templates, icons,
// project components and project tokens. A click inserts into the selected frame or box (centred), else the frame at
// the canvas centre, else a new frame sized for the piece; a drag from the Assets panel drops at the pointer
// (useAssetDrop). Bars stretch to the box's width and dock to its top or bottom edge. One undo step each.
import { useEffect, type DragEvent as ReactDragEvent } from "react";
import { isAutoLayout, newDesignId, px, toPx, type DesignNode, type DesignStyle } from "../../../../src/shared/design";
import { boxAtPoint } from "../canvas/interactions";
import { clientToWorld, getCanvasEl, nodeEl, worldRect } from "../dom";
import { addFrames, createFrame, insertNodes, selectionFrameIds, setStyle, setTool, viewportCentre, zoomToSelection } from "../ops";
import { framesInOrder, getDesign } from "../store";
import { locate } from "../tree";
import { KIT, TEMPLATES, kitNodes, templateFrame, type KitItem, type TemplateItem } from "../library";
import { fillPatch, tx } from "./inspect-model";

export const ASSET_MIME = "application/x-vibeboard-asset";

export type AssetRef = { kind: "kit"; id: string } | { kind: "template"; id: string } | { kind: "icon"; name: string } | { kind: "component"; name: string };

/** Where a drop lands: a world point and the box under the client point. */
interface Drop {
  at: { x: number; y: number };
  parentId: string | null;
}

/** The box new pieces go into when nothing says otherwise (see the file header); null: none on the canvas. */
function targetBox(): string | null {
  const s = getDesign();
  if (s.selection.length === 1) {
    const l = locate(s, s.selection[0]!);
    if (l) {
      if (l.node.type === "box" && l.node.tag !== "hr" && (l.depth === 0 || (l.node.children?.length ?? 0) > 0 || isAutoLayout(l.node))) return l.node.id;
      if (l.parentId) return l.parentId;
    }
  } else if (s.selection.length > 1) {
    const fid = selectionFrameIds()[0];
    if (fid) return fid;
  }
  const c = viewportCentre();
  const frames = framesInOrder();
  for (let i = frames.length - 1; i >= 0; i--) {
    const f = frames[i]!;
    if (c.x >= f.x && c.x <= f.x + f.width && c.y >= f.y && c.y <= f.y + f.height) return f.id;
  }
  return null;
}

/** A new frame for a piece of this platform and width, centred on the canvas (or at `at`). */
function frameFor(group: KitItem["group"] | "icon", width: number, at?: { x: number; y: number }): string {
  const device = group === "android" ? "pixel-9" : group === "web" || width > 600 ? "desktop" : "iphone-16-pro";
  const size = device === "desktop" ? { w: 1280, h: 832 } : device === "pixel-9" ? { w: 412, h: 923 } : { w: 402, h: 874 };
  const c = at ?? viewportCentre();
  return createFrame({ device }, { x: Math.round(c.x - size.w / 2), y: Math.round(c.y - size.h / 2) });
}

/** The inner box (padding box) of a node in world px. */
function innerRect(id: string): { x: number; y: number; w: number; h: number } | null {
  const r = worldRect(id);
  if (!r) return null;
  const el = nodeEl(id);
  if (!el) return r;
  const cs = getComputedStyle(el);
  const bl = parseFloat(cs.borderLeftWidth) || 0;
  const bt = parseFloat(cs.borderTopWidth) || 0;
  const br = parseFloat(cs.borderRightWidth) || 0;
  const bb = parseFloat(cs.borderBottomWidth) || 0;
  return { x: r.x + bl, y: r.y + bt, w: r.w - bl - br, h: r.h - bt - bb };
}

/** Insert a UI kit piece. Returns the new node ids. */
export function insertKit(item: KitItem, drop?: Drop): string[] {
  const src = kitNodes(item);
  if (!src.length || getDesign().readOnly) return [];
  let out: string[] = [];
  tx(() => {
    let parentId = drop ? drop.parentId : targetBox();
    if (!parentId) parentId = frameFor(item.group, item.width, drop?.at);
    const loc = locate(getDesign(), parentId);
    if (!loc) return;
    const parent = loc.node;
    const flow = isAutoLayout(parent);
    const column = flow && (parent.style.flexDirection ?? "row").startsWith("column");
    const nodes: DesignNode[] = src.map((n) => structuredClone(n));
    const root = nodes[0]!;
    const box = innerRect(parentId) ?? { x: 0, y: 0, w: item.width, h: item.height };
    if (flow) {
      if (item.fill && column) {
        const style: DesignStyle = { ...root.style, alignSelf: "stretch" };
        delete style.width;
        root.style = style;
      }
      out = insertNodes(nodes, { parentId, ...(drop ? { at: drop.at } : {}) });
      return;
    }
    const w = item.fill ? box.w : (px(root.style.width) ?? item.width);
    const h = px(root.style.height) ?? item.height;
    if (item.fill) root.style = { ...root.style, width: toPx(Math.round(w)) };
    // Free placement: docked bars at an edge, other pieces centred (on the drop point or in the box).
    let left: number;
    let top: number;
    if (drop) {
      left = item.fill ? 0 : drop.at.x - box.x - w / 2;
      top = item.dock === "top" && drop.at.y - box.y < h ? 0 : drop.at.y - box.y - h / 2;
    } else if (item.dock) {
      left = 0;
      top = item.dock === "top" ? 0 : box.h - h;
    } else {
      left = item.fill ? 0 : (box.w - w) / 2;
      top = (box.h - h) / 2;
    }
    root.style = { ...root.style, position: "absolute", left: toPx(Math.round(Math.max(-w + 8, left))), top: toPx(Math.round(Math.max(-h + 8, top))) };
    out = insertNodes(nodes, { parentId, keepPosition: true });
  });
  setTool("move");
  return out;
}

/** Insert a template as a new frame (at a drop point: its top-left there). Selects it; a click also zooms to it. */
export function insertTemplate(item: TemplateItem, drop?: Drop): string[] {
  if (getDesign().readOnly) return [];
  const frame = templateFrame(item);
  if (drop) {
    frame.x = Math.round(drop.at.x - item.width / 2);
    frame.y = Math.round(drop.at.y - 40);
  }
  const ids = addFrames([frame], drop ? { keepPosition: true } : {});
  setTool("move");
  if (!drop) requestAnimationFrame(() => zoomToSelection());
  return ids;
}

/** Insert an icon node (24px, the selection's text colour when it has one). */
export function insertIcon(name: string, drop?: Drop): string[] {
  if (getDesign().readOnly) return [];
  const node: DesignNode = { id: newDesignId("n"), type: "icon", name, tag: "svg", icon: name, style: { width: "24px", height: "24px", color: "#0f172a", flexShrink: "0" } };
  return placeSimple(node, 24, 24, drop);
}

/** A named placeholder for a project component: Build replaces it with the real component. */
export function insertComponent(name: string, drop?: Drop): string[] {
  if (getDesign().readOnly) return [];
  const node: DesignNode = {
    id: newDesignId("n"),
    type: "box",
    name,
    tag: "div",
    component: name,
    style: { width: "180px", height: "48px", display: "flex", alignItems: "center", justifyContent: "center", gap: "8px", border: "1.5px dashed #a5b4fc", borderRadius: "10px", backgroundColor: "rgba(99, 102, 241, 0.06)", color: "#4338ca", fontSize: "13px", fontWeight: "600" },
    children: [{ id: newDesignId("n"), type: "text", name, tag: "span", text: name, style: {} }],
  };
  return placeSimple(node, 180, 48, drop);
}

function placeSimple(node: DesignNode, w: number, h: number, drop?: Drop): string[] {
  let out: string[] = [];
  tx(() => {
    let parentId = drop ? drop.parentId : targetBox();
    if (!parentId) parentId = frameFor("icon", w, drop?.at);
    const loc = locate(getDesign(), parentId);
    if (!loc) return;
    if (isAutoLayout(loc.node) || !drop) {
      out = insertNodes([node], { parentId, ...(drop ? { at: drop.at } : {}) });
      return;
    }
    const box = innerRect(parentId) ?? { x: 0, y: 0, w: 0, h: 0 };
    out = insertNodes([{ ...node, style: { ...node.style, position: "absolute", left: toPx(Math.round(drop.at.x - box.x - w / 2)), top: toPx(Math.round(drop.at.y - box.y - h / 2)) } }], { parentId, keepPosition: true });
  });
  setTool("move");
  return out;
}

/** A project colour on the selection: text and icons take it as their colour, other layers as their fill. */
export function applyColor(css: string): boolean {
  const s = getDesign();
  if (s.readOnly || !s.selection.length) return false;
  tx(() => {
    for (const id of s.selection) {
      const n = locate(s, id)?.node;
      if (!n) continue;
      if (n.type === "text" || n.type === "icon") setStyle([id], { color: css });
      else setStyle([id], fillPatch({ kind: "solid", value: css }, n));
    }
  });
  return true;
}

/** A project type token on the selection: a size sets font-size, a family sets font-family, a weight font-weight. */
export function applyTypeToken(value: string): boolean {
  const s = getDesign();
  if (s.readOnly || !s.selection.length) return false;
  const v = value.trim();
  let patch: DesignStyle;
  if (/^\d+(\.\d+)?(px|rem|em)$/.test(v)) {
    const n = parseFloat(v);
    patch = { fontSize: v.endsWith("px") ? v : `${Math.round(n * 16 * 100) / 100}px` };
  } else if (/^[1-9]00$/.test(v)) patch = { fontWeight: v };
  else if (/^\d+(\.\d+)?$/.test(v)) patch = { lineHeight: v };
  else patch = { fontFamily: v };
  setStyle(s.selection, patch);
  return true;
}

/** A project radius token on the selection. */
export function applyRadius(value: string): boolean {
  const s = getDesign();
  const n = parseFloat(value);
  if (s.readOnly || !s.selection.length || !Number.isFinite(n)) return false;
  setStyle(s.selection, { borderRadius: value.trim().endsWith("rem") ? `${n * 16}px` : value.trim(), borderTopLeftRadius: "", borderTopRightRadius: "", borderBottomRightRadius: "", borderBottomLeftRadius: "" });
  return true;
}

/** Insert an asset by reference (a drop, a click). */
export function insertAsset(ref: AssetRef, drop?: Drop): string[] {
  if (ref.kind === "kit") {
    const item = KIT.find((k) => k.id === ref.id);
    return item ? insertKit(item, drop) : [];
  }
  if (ref.kind === "template") {
    const item = TEMPLATES.find((t) => t.id === ref.id);
    return item ? insertTemplate(item, drop) : [];
  }
  if (ref.kind === "icon") return insertIcon(ref.name, drop);
  return insertComponent(ref.name, drop);
}

/** Start dragging an asset (Assets panel tiles). */
export function startAssetDrag(e: ReactDragEvent, ref: AssetRef): void {
  e.dataTransfer.setData(ASSET_MIME, JSON.stringify(ref));
  e.dataTransfer.setData("text/plain", ref.kind === "icon" || ref.kind === "component" ? ref.name : ref.id);
  e.dataTransfer.effectAllowed = "copy";
}

function parseRef(text: string): AssetRef | null {
  try {
    const r = JSON.parse(text) as AssetRef;
    if (r && (r.kind === "kit" || r.kind === "template") && typeof r.id === "string") return r;
    if (r && (r.kind === "icon" || r.kind === "component") && typeof r.name === "string") return r;
  } catch {
    /* not ours */
  }
  return null;
}

/** While the Assets panel is open: assets dragged onto the canvas insert at the drop point. */
export function useAssetDrop(): void {
  useEffect(() => {
    const overCanvas = (e: DragEvent) => {
      const el = getCanvasEl();
      return !!el && e.target instanceof Node && el.contains(e.target) && !!e.dataTransfer?.types.includes(ASSET_MIME);
    };
    const onOver = (e: DragEvent) => {
      if (!overCanvas(e) || getDesign().readOnly) return;
      e.preventDefault();
      if (e.dataTransfer) e.dataTransfer.dropEffect = "copy";
    };
    const onDrop = (e: DragEvent) => {
      if (!overCanvas(e) || getDesign().readOnly) return;
      const ref = parseRef(e.dataTransfer?.getData(ASSET_MIME) ?? "");
      if (!ref) return;
      e.preventDefault();
      e.stopPropagation();
      const at = clientToWorld(e.clientX, e.clientY);
      insertAsset(ref, { at, parentId: ref.kind === "template" ? null : boxAtPoint(e.clientX, e.clientY) });
    };
    window.addEventListener("dragover", onOver);
    window.addEventListener("drop", onDrop, true);
    return () => {
      window.removeEventListener("dragover", onOver);
      window.removeEventListener("drop", onDrop, true);
    };
  }, []);
}
