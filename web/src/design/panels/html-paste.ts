// Pasted HTML on the design canvas. HTML of a whole frame (a frame root with data-screen-id / data-device /
// data-platform, as "Copy as HTML" writes it, or a sized document pasted with nothing selected) becomes a new frame;
// anything else becomes nodes, which the clipboard inserts into the selection or the frame under the viewport centre.
// Link targets written as frame names or screen ids ("Settings", "settings") resolve to frame ids.
import { countNodes, type DesignFrame, type DesignNode } from "../../../../src/shared/design";
import { parseDesignHtml, parseFrameHtml, type ParseHtmlOptions } from "../../../../src/shared/design-html";
import { toast } from "../../ui";
import { addFrames, makeFrame, viewportCentre, zoomToSelection } from "../ops";
import { getDesign } from "../store";
import { locate } from "../tree";

/** A frame name or screen id → that frame's id. */
function resolveLink(ref: string): string | null {
  const key = ref.trim().toLowerCase();
  const frames = Object.values(getDesign().frames);
  const f = frames.find((x) => x.id === ref) ?? frames.find((x) => x.screenId.toLowerCase() === key) ?? frames.find((x) => x.name.trim().toLowerCase() === key);
  return f ? f.id : null;
}

/** The frame the nodes will land in, and how deep: the selected box (or its parent), else the frame under the centre. */
function target(): { frame: DesignFrame | null; depth: number } {
  const s = getDesign();
  const first = s.selection[0];
  if (first) {
    const l = locate(s, first);
    if (l) {
      const frame = s.frames[l.frameId] ?? null;
      return { frame, depth: l.node.type === "box" ? l.depth + 1 : Math.max(1, l.depth) };
    }
  }
  const c = viewportCentre();
  const frame = Object.values(s.frames).find((f) => c.x >= f.x && c.x <= f.x + f.width && c.y >= f.y && c.y <= f.y + f.height) ?? null;
  return { frame, depth: 1 };
}

/** Strip what browsers wrap copied HTML in (meta charset, fragment comments). */
function clean(html: string): string {
  return html
    .replace(/<meta[^>]*>/gi, "")
    .replace(/<!--\s*(StartFragment|EndFragment)\s*-->/gi, "")
    .trim();
}

const FRAME_ROOT = /^\s*(?:<!doctype[^>]*>\s*)?(?:<html[^>]*>\s*)?(?:<head>[\s\S]*?<\/head>\s*)?(?:<body[^>]*>\s*)?<[a-z][a-z0-9]*\b[^>]*\bdata-(?:screen-id|device|platform)\s*=/i;
const DOCUMENT = /^\s*(?:<!doctype|<html[\s>]|<body[\s>])/i;

function asFrame(html: string): boolean {
  const s = getDesign();
  const r = parseFrameHtml(html, { resolveLink });
  const w = r.meta.width;
  const h = r.meta.height;
  if (!r.children.length && !w) return false;
  const frame = makeFrame({ device: r.meta.device ?? null, width: w, height: h, name: r.meta.name, platform: r.meta.platform, kind: r.meta.kind ?? "screen" });
  const root: DesignNode = { ...frame.root, style: { ...r.style, position: "relative", width: `${frame.width}px`, height: `${frame.height}px` }, children: r.children };
  const made: DesignFrame = {
    ...frame,
    root,
    screenId: r.meta.screenId ?? frame.screenId,
    route: r.meta.route ?? null,
    appId: r.meta.appId ?? null,
    notes: r.meta.notes ?? "",
  };
  if (s.readOnly) return false;
  addFrames([made]);
  requestAnimationFrame(() => requestAnimationFrame(zoomToSelection));
  if (r.warnings.length) toast({ title: "Pasted as a new frame", body: r.warnings.slice(0, 2).join(" "), tone: "neutral" });
  return true;
}

/**
 * The clipboard's HTML handler: true when the HTML was imported as a frame here, nodes for the clipboard to insert,
 * or null to fall back to plain text.
 */
export function importPastedHtml(raw: string): DesignNode[] | true | null {
  const html = clean(raw);
  if (!html) return null;
  try {
    const s = getDesign();
    if (FRAME_ROOT.test(html) || (DOCUMENT.test(html) && !s.selection.length)) {
      if (asFrame(html)) return true;
    }
    const t = target();
    const opts: ParseHtmlOptions = { resolveLink, depth: t.depth, existingNodes: t.frame ? countNodes(t.frame.root) : 0 };
    const r = parseDesignHtml(html, opts);
    if (!r.nodes.length) return null;
    if (r.warnings.length) toast({ title: "Pasted with changes", body: r.warnings.slice(0, 2).join(" "), tone: "neutral" });
    return r.nodes;
  } catch {
    return null;
  }
}
