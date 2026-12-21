// The design library the Assets panel offers (docs/plans/design-canvas.md, "Left panel"): the UI kit (Common, Web,
// iOS, Android pieces) and full-screen templates. Each entry is HTML in the dialect parseDesignHtml reads, parsed on
// first use and cached; inserting clones the nodes with fresh ids (ops.insertNodes, ops.addFrames).
//
//   kitNodes(item)        → DesignNode[] (one root per piece)
//   templateFrame(item)   → a DesignFrame ready for addFrames
import { designDevice, toPx, type DesignFrame, type DesignNode, type DesignPlatform } from "../../../../src/shared/design";
import { parseDesignHtml, parseFrameHtml } from "../../../../src/shared/design-html";
import { makeFrame } from "../ops";
import { ANDROID_KIT } from "./kit-android";
import { COMMON_KIT } from "./kit-common";
import { IOS_KIT } from "./kit-ios";
import { WEB_KIT } from "./kit-web";
import { MOBILE_TEMPLATES } from "./templates-mobile";
import { WEB_TEMPLATES } from "./templates-web";

export type KitGroup = "common" | "web" | "ios" | "android";

/** A UI kit piece: one root element with an explicit width. */
export interface KitItem {
  id: string;
  name: string;
  group: KitGroup;
  html: string;
  /** The root's width and height in px (the preview and drop placement use them). */
  width: number;
  height: number;
  /** Stretches to the width of the box it goes into (bars, full-width sections). */
  fill?: boolean;
  /** Bars: placed at the top or bottom edge of a free-placement frame. */
  dock?: "top" | "bottom";
  /** Extra words the search matches. */
  keywords?: string;
}

/** A full screen: becomes a new frame. */
export interface TemplateItem {
  id: string;
  name: string;
  group: "mobile" | "web";
  platform: DesignPlatform;
  /** A DESIGN_DEVICES id, or null for a custom size. */
  device: string | null;
  width: number;
  height: number;
  html: string;
}

export const KIT_GROUPS: { id: KitGroup; label: string }[] = [
  { id: "common", label: "Common" },
  { id: "web", label: "Web" },
  { id: "ios", label: "iOS" },
  { id: "android", label: "Android" },
];

export const KIT: readonly KitItem[] = [...COMMON_KIT, ...WEB_KIT, ...IOS_KIT, ...ANDROID_KIT];
export const TEMPLATES: readonly TemplateItem[] = [...MOBILE_TEMPLATES, ...WEB_TEMPLATES];

const kitCache = new Map<string, DesignNode[]>();

/** The piece's nodes (parsed once; callers must not mutate them: insertNodes clones). Empty when it does not parse. */
export function kitNodes(item: KitItem): DesignNode[] {
  let nodes = kitCache.get(item.id);
  if (!nodes) {
    try {
      nodes = parseDesignHtml(item.html).nodes;
    } catch {
      nodes = [];
    }
    kitCache.set(item.id, nodes);
  }
  return nodes;
}

const templateCache = new Map<string, { style: DesignNode["style"]; children: DesignNode[] }>();

function parsedTemplate(item: TemplateItem): { style: DesignNode["style"]; children: DesignNode[] } {
  let t = templateCache.get(item.id);
  if (!t) {
    try {
      const p = parseFrameHtml(item.html);
      t = { style: p.style, children: p.children };
    } catch {
      t = { style: { backgroundColor: "#ffffff" }, children: [] };
    }
    templateCache.set(item.id, t);
  }
  return t;
}

/** The template's root (style and children, sized to the template) for previews. */
export function templateRoot(item: TemplateItem): DesignNode {
  const t = parsedTemplate(item);
  return { id: "frm_preview0000", type: "box", name: item.name, tag: "div", style: { ...t.style, position: "relative", width: toPx(item.width), height: toPx(item.height) }, children: t.children };
}

/** A new frame (not added) holding the template: addFrames gives it fresh ids and a place on the canvas. */
export function templateFrame(item: TemplateItem): DesignFrame {
  const dev = designDevice(item.device);
  const frame = makeFrame({ device: dev?.id ?? null, width: item.width, height: item.height, name: item.name, platform: item.platform, kind: "screen" });
  const t = parsedTemplate(item);
  const root: DesignNode = { ...frame.root, style: { ...t.style, position: "relative", width: toPx(frame.width), height: toPx(frame.height) }, children: structuredClone(t.children) };
  return { ...frame, root };
}
