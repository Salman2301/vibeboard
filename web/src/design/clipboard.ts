// Copy, cut and paste on the design canvas. Nodes and frames go to the system clipboard as JSON text with a marker
// (so a paste in another vibeboard tab works) and to an in-app copy. Pasting that JSON inserts sanitized copies
// (payload.ts) with fresh ids;
// pasting an image file uploads it as an image node; pasting HTML parses it into nodes (parseDesignHtml, replaceable
// with setHtmlPasteHandler); other text becomes a text node. "Copy as HTML" exports with frameToHtml / nodeToHtml
// (replaceable with setHtmlExporter), else the daemon's HTML route for a frame.
import { useEffect } from "react";
import { newDesignId, type DesignNode } from "../../../src/shared/design";
import { frameToHtml, nodeToHtml } from "../../../src/shared/design-html";
import { api } from "../api";
import { copyText, toast } from "../ui";
import { hasOpenLayer } from "../ui/layers";
import { isEditableTarget } from "../ui/util";
import { insertImageFiles } from "./images";
import { importPastedHtml } from "./panels/html-paste";
import { addFrames, deleteSelection, insertNodes, isFrameId, viewportCentre } from "./ops";
import { getDesign } from "./store";
import { locate, topmost } from "./tree";
import { useDesignUi } from "./uiStore";
import { CLIPBOARD_MARKER, parsePayload, type ClipboardPayload } from "./payload";

export { CLIPBOARD_MARKER, type ClipboardPayload } from "./payload";

let memory: ClipboardPayload | null = null;
/** Pasted HTML → a new frame (true: done), nodes to insert, or null for plain text (panels/html-paste.ts). */
let htmlPaste: ((html: string) => DesignNode[] | true | null) | null = importPastedHtml;
/** Nodes or frames → HTML (frameToHtml / nodeToHtml; W3 may replace it). */
let htmlExport: ((ids: string[]) => string | null) | null = (ids) => {
  const s = getDesign();
  const parts = ids.map((id) => {
    const f = s.frames[id];
    if (f) return frameToHtml(f, { document: true });
    const n = locate(s, id)?.node;
    return n ? nodeToHtml(n) : "";
  });
  return parts.filter(Boolean).join("\n") || null;
};

/** W2: turn pasted HTML into nodes (parseDesignHtml). Return null to fall back to plain text. */
export function setHtmlPasteHandler(fn: ((html: string) => DesignNode[] | true | null) | null): void {
  htmlPaste = fn;
}

/** W3: export nodes or frames as HTML for "Copy as HTML". */
export function setHtmlExporter(fn: ((ids: string[]) => string | null) | null): void {
  htmlExport = fn;
}

/** What the selection copies as. */
export function selectionPayload(ids: readonly string[] = getDesign().selection): ClipboardPayload | null {
  const s = getDesign();
  const frames = ids.filter((id) => s.frames[id]).map((id) => structuredClone(s.frames[id]!));
  const nodeIds = ids.filter((id) => !s.frames[id]);
  const nodes: DesignNode[] = [];
  const byFrame = new Map<string, string[]>();
  for (const id of nodeIds) {
    const l = locate(s, id);
    if (!l) continue;
    byFrame.set(l.frameId, [...(byFrame.get(l.frameId) ?? []), id]);
  }
  for (const [fid, list] of byFrame) for (const id of topmost(s.frames[fid]!.root, list)) nodes.push(structuredClone(locate(s, id)!.node));
  if (!frames.length && !nodes.length) return null;
  return { marker: CLIPBOARD_MARKER, frames, nodes };
}

/** Paste a payload: frames after the others, nodes into the selected box (or beside the selected node). */
export function pastePayload(p: ClipboardPayload): void {
  const s = getDesign();
  if (s.readOnly) return;
  if (p.frames.length) addFrames(p.frames);
  if (!p.nodes.length) return;
  let parentId: string | undefined;
  let index: number | undefined;
  if (s.selection.length === 1) {
    const l = locate(s, s.selection[0]!);
    const copiedHere = l && p.nodes.some((n) => n.id === l.node.id);
    if (l && l.node.type === "box" && !copiedHere) parentId = l.node.id;
    else if (l?.parentId) {
      parentId = l.parentId;
      index = l.index + 1;
    }
  }
  insertNodes(p.nodes, { parentId, index, keepPosition: true });
}

/** ⌘C / the menu: copy the selection to the in-app and system clipboards. */
export function copySelection(clipboard?: DataTransfer | null): boolean {
  const p = selectionPayload();
  if (!p) return false;
  memory = p;
  const text = JSON.stringify(p);
  if (clipboard) clipboard.setData("text/plain", text);
  else void navigator.clipboard?.writeText(text).catch(() => {});
  return true;
}

/** Paste from the in-app clipboard (the menu's Paste, where the system clipboard cannot be read). */
export async function pasteFromMenu(): Promise<void> {
  try {
    const text = await navigator.clipboard.readText();
    const p = parsePayload(text);
    if (p) return pastePayload(p);
  } catch {
    /* no permission: the in-app copy */
  }
  if (memory) pastePayload(memory);
}

/** "Copy as HTML" of nodes or a frame. */
export async function copyAsHtml(ids: string[]): Promise<void> {
  const slug = getDesign().slug;
  let html = htmlExport?.(ids) ?? null;
  if (!html && slug && ids.length === 1 && isFrameId(ids[0]!)) {
    try {
      const res = await fetch(api.designFrameHtmlUrl(slug, ids[0]!), { credentials: "same-origin" });
      if (res.ok) html = await res.text();
    } catch {
      /* below */
    }
  }
  if (!html) {
    toast({ title: "Copy as HTML is not ready yet", tone: "neutral" });
    return;
  }
  await copyText(html);
  toast({ title: "Copied as HTML", tone: "success" });
}

function blocked(e: Event): boolean {
  return isEditableTarget(e.target) || isEditableTarget(document.activeElement) || hasOpenLayer() || !!useDesignUi.getState().overlay;
}

/** While the design page is open: ⌘C, ⌘X and ⌘V on the canvas. */
export function useDesignClipboard(): void {
  useEffect(() => {
    const onCopy = (e: ClipboardEvent) => {
      if (blocked(e) || !getDesign().selection.length) return;
      if (copySelection(e.clipboardData)) e.preventDefault();
    };
    const onCut = (e: ClipboardEvent) => {
      if (blocked(e) || !getDesign().selection.length || getDesign().readOnly) return;
      if (copySelection(e.clipboardData)) {
        e.preventDefault();
        deleteSelection();
      }
    };
    const onPaste = (e: ClipboardEvent) => {
      if (blocked(e) || getDesign().readOnly) return;
      const data = e.clipboardData;
      if (!data) return;
      const files = [...data.files].filter((f) => f.type.startsWith("image/"));
      e.preventDefault();
      if (files.length) {
        void insertImageFiles(files);
        return;
      }
      const text = data.getData("text/plain");
      const payload = parsePayload(text);
      if (payload) return pastePayload(payload);
      const html = data.getData("text/html") || (/^\s*</.test(text) ? text : "");
      if (html && htmlPaste) {
        const nodes = htmlPaste(html);
        if (nodes === true) return;
        if (nodes?.length) {
          insertNodes(nodes);
          return;
        }
      }
      if (text.trim()) {
        const s = getDesign();
        if (!s.order.length) return;
        insertNodes([{ id: newDesignId("n"), type: "text", name: text.trim().slice(0, 40), tag: "p", text: text.slice(0, 20_000), style: { fontSize: "16px", lineHeight: "1.4", color: "#1e1e1e", whiteSpace: "pre-wrap", width: "320px" } }], { at: viewportCentre() });
        return;
      }
      if (memory) pastePayload(memory);
    };
    document.addEventListener("copy", onCopy);
    document.addEventListener("cut", onCut);
    document.addEventListener("paste", onPaste);
    return () => {
      document.removeEventListener("copy", onCopy);
      document.removeEventListener("cut", onCut);
      document.removeEventListener("paste", onPaste);
    };
  }, []);
}
