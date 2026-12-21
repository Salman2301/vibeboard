// The design canvas's document model (docs/plans/design-canvas.md): frames (artboards for web and mobile screens) that
// hold a tree of nodes, each node an HTML element with a whitelisted inline style. The canvas renders the tree as real
// DOM, the AI designer writes it as HTML (src/shared/design-html.ts parses that), and Build hands the exported HTML to
// a coding agent. Shared by the daemon and the web app: pure, no Node imports, only erasable TypeScript.
import type { Id, ISODate, ModelSelection, RuntimeMode } from "./types.ts";

// ---------------------------------------------------------------- devices

/** What a frame is designed for. Web frames build into a Playwright app, ios/android frames into a Maestro app. */
export type DesignPlatform = "web" | "ios" | "android";
export const DESIGN_PLATFORMS: readonly DesignPlatform[] = ["web", "ios", "android"];

export type DesignDeviceKind = "phone" | "tablet" | "desktop";

/** A frame size preset. Web presets name the capture device (src/shared/devices.ts) a built screen is compared at. */
export interface DesignDevice {
  id: string;
  label: string;
  platform: DesignPlatform;
  kind: DesignDeviceKind;
  width: number;
  height: number;
  /** Web only: the capture preset with the same viewport width ("desktop", "tablet", "mobile"). */
  captureDevice?: string;
  /** Phones: the safe area the OS draws over (status bar, home indicator), in px. Preview draws the bezel around it. */
  safeTop?: number;
  safeBottom?: number;
  /** Preview bezel corner radius, in px. */
  radius?: number;
}

/** Presets, by platform then size. The first preset of a platform is its default. */
export const DESIGN_DEVICES: readonly DesignDevice[] = [
  { id: "iphone-16-pro", label: "iPhone 16 Pro", platform: "ios", kind: "phone", width: 402, height: 874, safeTop: 62, safeBottom: 34, radius: 55 },
  { id: "iphone-16-pro-max", label: "iPhone 16 Pro Max", platform: "ios", kind: "phone", width: 440, height: 956, safeTop: 62, safeBottom: 34, radius: 55 },
  { id: "iphone-se", label: "iPhone SE", platform: "ios", kind: "phone", width: 375, height: 667, safeTop: 20, safeBottom: 0, radius: 0 },
  { id: "ipad-pro-11", label: "iPad Pro 11\"", platform: "ios", kind: "tablet", width: 834, height: 1194, safeTop: 24, safeBottom: 20, radius: 18 },
  { id: "pixel-9", label: "Pixel 9", platform: "android", kind: "phone", width: 412, height: 923, safeTop: 40, safeBottom: 24, radius: 44 },
  { id: "galaxy-s24", label: "Galaxy S24", platform: "android", kind: "phone", width: 360, height: 780, safeTop: 36, safeBottom: 24, radius: 40 },
  { id: "android-tablet", label: "Android tablet", platform: "android", kind: "tablet", width: 800, height: 1280, safeTop: 24, safeBottom: 24, radius: 18 },
  { id: "desktop", label: "Desktop", platform: "web", kind: "desktop", width: 1280, height: 832, captureDevice: "desktop" },
  { id: "desktop-wide", label: "Desktop wide", platform: "web", kind: "desktop", width: 1440, height: 1024, captureDevice: "desktop" },
  { id: "tablet-web", label: "Tablet (web)", platform: "web", kind: "tablet", width: 800, height: 1280, captureDevice: "tablet" },
  { id: "mobile-web", label: "Mobile (web)", platform: "web", kind: "phone", width: 412, height: 839, captureDevice: "mobile" },
];

/** A preset by id; null for an unknown id (a custom size). */
export function designDevice(id: string | null | undefined): DesignDevice | null {
  return (id && DESIGN_DEVICES.find((d) => d.id === id)) || null;
}

/** The default preset of a platform. */
export function defaultDevice(platform: DesignPlatform): DesignDevice {
  return DESIGN_DEVICES.find((d) => d.platform === platform) as DesignDevice;
}

// ---------------------------------------------------------------- nodes

/**
 * box: a container (div, section, button, nav…), also rectangles and ellipses drawn with the shape tools.
 * text: text content. image: an <img>. icon: a glyph of the design icon set. svg: sanitized SVG markup (illustrations,
 * charts, lines). input: a form control (input, textarea, select), drawn with its placeholder or value.
 */
export type DesignNodeType = "box" | "text" | "image" | "icon" | "svg" | "input";
export const DESIGN_NODE_TYPES: readonly DesignNodeType[] = ["box", "text", "image", "icon", "svg", "input"];

/** The HTML element a node exports as. Which tags a type may use: DESIGN_TAGS_BY_TYPE. */
export type DesignTag =
  | "div" | "section" | "header" | "footer" | "main" | "nav" | "aside" | "article" | "form" | "figure"
  | "ul" | "ol" | "li" | "button" | "a" | "label"
  | "span" | "p" | "h1" | "h2" | "h3" | "h4" | "h5" | "h6" | "small" | "strong" | "em" | "code" | "pre" | "blockquote" | "figcaption"
  | "img" | "input" | "textarea" | "select" | "hr" | "svg";

export const DESIGN_TAGS_BY_TYPE: Readonly<Record<DesignNodeType, readonly DesignTag[]>> = {
  box: ["div", "section", "header", "footer", "main", "nav", "aside", "article", "form", "figure", "ul", "ol", "li", "button", "a", "label", "hr"],
  text: ["span", "p", "h1", "h2", "h3", "h4", "h5", "h6", "small", "strong", "em", "code", "pre", "blockquote", "figcaption", "label", "a", "button", "li"],
  image: ["img"],
  icon: ["svg"],
  svg: ["svg"],
  input: ["input", "textarea", "select"],
};

/** The tag a new node of a type gets. */
export const DEFAULT_TAG: Readonly<Record<DesignNodeType, DesignTag>> = { box: "div", text: "p", image: "img", icon: "svg", svg: "svg", input: "input" };

/**
 * CSS properties a node may set, camelCase as in React's style prop. Values are CSS strings ("12px", "#fff",
 * "linear-gradient(…)", "0 1px 2px rgb(0 0 0 / .1)"). Anything else is dropped by sanitizeStyle
 * (src/shared/design-validate.ts), as are values with url() other than http(s) and data:image, expression(),
 * javascript: or "<".
 */
export const DESIGN_STYLE_PROPS = [
  // layout and box
  "display", "position", "top", "right", "bottom", "left", "zIndex",
  "width", "height", "minWidth", "maxWidth", "minHeight", "maxHeight", "aspectRatio", "boxSizing",
  "flex", "flexGrow", "flexShrink", "flexBasis", "flexDirection", "flexWrap",
  "justifyContent", "alignItems", "alignContent", "alignSelf", "justifySelf", "order",
  "gap", "rowGap", "columnGap",
  "gridTemplateColumns", "gridTemplateRows", "gridColumn", "gridRow", "gridAutoFlow",
  "padding", "paddingTop", "paddingRight", "paddingBottom", "paddingLeft",
  "margin", "marginTop", "marginRight", "marginBottom", "marginLeft",
  "overflow", "overflowX", "overflowY",
  // paint
  "background", "backgroundColor", "backgroundImage", "backgroundSize", "backgroundPosition", "backgroundRepeat", "backgroundClip",
  "border", "borderTop", "borderRight", "borderBottom", "borderLeft", "borderWidth", "borderStyle", "borderColor",
  "borderRadius", "borderTopLeftRadius", "borderTopRightRadius", "borderBottomRightRadius", "borderBottomLeftRadius",
  "outline", "outlineOffset", "boxShadow", "opacity", "filter", "backdropFilter", "mixBlendMode",
  "transform", "transformOrigin", "clipPath", "visibility", "cursor",
  // text
  "color", "fontFamily", "fontSize", "fontWeight", "fontStyle", "lineHeight", "letterSpacing",
  "textAlign", "textDecoration", "textTransform", "textShadow", "textOverflow", "whiteSpace", "wordBreak", "verticalAlign",
  // media and svg
  "objectFit", "objectPosition", "fill", "stroke", "strokeWidth",
] as const;
export type DesignStyleProp = (typeof DESIGN_STYLE_PROPS)[number];
export type DesignStyle = Partial<Record<DesignStyleProp, string>>;

/** A run of text with its own style inside a text node ("Hello <strong>world</strong>"). */
export interface DesignTextSpan {
  text: string;
  style?: DesignStyle;
  /** A link run. */
  href?: string;
}

/** Prototype: tapping the node goes to another frame (or back). Build turns these into navigation. */
export interface DesignLink {
  /** A frame id of the project, or "back". */
  to: string;
  transition: "push" | "modal" | "fade" | "none";
}
export const DESIGN_TRANSITIONS: readonly DesignLink["transition"][] = ["push", "modal", "fade", "none"];

/** Build annotations: what the element is and does, in words the coding agent reads. All optional. */
export interface DesignSpec {
  /** What it is: "button", "list", "form", "tab bar", "chart"… (free text, short). */
  role?: string;
  /** What it does: "Submit the form: create the habit (POST /api/habits) and go back". */
  action?: string;
  /** What data it shows: "habits[] from the database: name, color, streak, done today". */
  data?: string;
  /** Anything else for the builder: states, validation, empty and error states. */
  notes?: string;
}

export interface DesignNode {
  /** "n_" + 8..24 [a-z0-9]; a frame's root uses the frame's id. Unique within the project. */
  id: string;
  type: DesignNodeType;
  /** Layer name. */
  name: string;
  tag: DesignTag;
  style: DesignStyle;
  /** box only. Order is paint order (last on top) and flow order. */
  children?: DesignNode[];
  /** text, and button/label/a boxes drawn as text: plain text ("\n" is a line break). Ignored when spans is set. */
  text?: string;
  /** text: styled runs (imported HTML). Editing the text in place turns them back into plain text. */
  spans?: DesignTextSpan[];
  /** image: http(s) URL, data:image/* (at most MAX_DATA_URL chars) or an attachment URL of the project (/api/p/…). */
  src?: string;
  alt?: string;
  /** icon: a name of the design icon set (web/src/design/icons). */
  icon?: string;
  /** svg: sanitized SVG markup (one <svg> element). */
  svg?: string;
  /** input: what the control shows. */
  attrs?: { placeholder?: string; value?: string; inputType?: string; href?: string };
  /** Drawn with a shape tool: the layer icon, and ellipses keep border-radius 50%. */
  shape?: "rect" | "ellipse" | "line";
  hidden?: boolean;
  locked?: boolean;
  link?: DesignLink | null;
  spec?: DesignSpec | null;
  /** The project component this stands for ("Button", from the Design system's components): Build uses it. */
  component?: string | null;
}

// ---------------------------------------------------------------- frames

/** screen: a screen of an app (Build builds these). component: a reusable piece. note: a canvas-only board (not built). */
export type DesignFrameKind = "screen" | "component" | "note";
export const DESIGN_FRAME_KINDS: readonly DesignFrameKind[] = ["screen", "component", "note"];

/** The last Build that included the frame. */
export interface DesignBuildInfo {
  taskId: Id;
  taskNumber: number;
  scope: DesignBuildScope;
  at: ISODate;
}

/**
 * A top-level artboard on the canvas: a screen for one platform and device. `root` is its content: a box whose id is
 * the frame's id and whose style sets the background, padding and layout (its width and height follow the frame's).
 * Canvas coordinates are px with y down; a frame's children are positioned inside it.
 */
export interface DesignFrame {
  /** "frm_" + 8..24 [a-z0-9]. */
  id: string;
  name: string;
  kind: DesignFrameKind;
  x: number;
  y: number;
  width: number;
  height: number;
  /** A DESIGN_DEVICES id, or null for a custom size. */
  device: string | null;
  platform: DesignPlatform;
  /**
   * The board screen this frame builds into: the screenshot name the build's e2e flow takes (a SCREEN_ID_PATTERN slug,
   * unique among the project's frames). Defaults to screenIdFrom(name).
   */
  screenId: string;
  /** The project app (vibeboard.config.json apps key) it builds into; null: Build picks one of the platform. */
  appId: string | null;
  /** The route it should live at ("/habits/:id"), a hint for Build. */
  route: string | null;
  /** The first screen of its flow (Preview starts here). */
  start: boolean;
  /** Notes for the builder about the whole screen: data, states, rules. */
  notes: string;
  root: DesignNode;
  build: DesignBuildInfo | null;
  /** Who wrote it last: the owner in the canvas or an agent over MCP (with its task, when a vibeboard thread). */
  updatedBy: { kind: "owner" | "agent"; taskId: Id | null };
  /** Bumped by the daemon on every write; a PUT names the version it edited. */
  version: number;
  createdAt: ISODate;
  updatedAt: ISODate;
}

/** What a client sends to create or replace a frame: the daemon owns version, timestamps, updatedBy and build. */
export type DesignFrameInput = Omit<DesignFrame, "id" | "version" | "createdAt" | "updatedAt" | "updatedBy" | "build"> & { id?: string };

// ---------------------------------------------------------------- API

/** GET /api/p/:project/design (viewer). */
export interface DesignDoc {
  frames: DesignFrame[];
}

/** PUT /api/p/:project/design/frames/:id. baseVersion null overwrites whatever is there. */
export interface DesignPutBody {
  frame: DesignFrameInput;
  baseVersion: number | null;
}

/** POST /api/p/:project/design/batch: all or nothing; a stale baseVersion fails the whole batch with 409. */
export interface DesignBatchBody {
  put: DesignPutBody[];
  delete: string[];
}
export interface DesignBatchResult {
  frames: DesignFrame[];
  deleted: string[];
}

/** The body of a 409 design_conflict answer: the frame as the daemon has it now (null: it was deleted). */
export interface DesignConflict {
  error: string;
  code: "design_conflict";
  current: DesignFrame | null;
}

/** POST /api/p/:project/design/import: a frame made from HTML, or (frameId) a frame's content replaced by it. */
export interface DesignImportBody {
  html: string;
  name?: string;
  device?: string | null;
  platform?: DesignPlatform;
  x?: number;
  y?: number;
  frameId?: string;
}

/** POST /api/p/:project/design/generate: a `design` thread that draws frames on the canvas with the MCP tools. */
export interface DesignGenerateBody {
  prompt: string;
  platform: DesignPlatform;
  device?: string | null;
  /** Frames to rework instead of new ones. */
  frameIds?: string[];
  attachmentIds?: Id[];
  model?: ModelSelection | null;
}

/** ui: screens with sample data. full: screens, API, database (schema, migrations, seed) and the wiring between them. */
export type DesignBuildScope = "ui" | "full";

/** POST /api/p/:project/design/build: a `build` thread that implements the frames in the real code. */
export interface DesignBuildBody {
  frameIds: string[];
  scope: DesignBuildScope;
  /** What the owner adds for the builder (stack choices, backend rules). */
  notes?: string;
  /** PNG renders of the frames the canvas uploaded (POST /api/p/:project/attachments), attached to the thread. */
  attachmentIds?: Id[];
  model?: ModelSelection | null;
  runtimeMode?: RuntimeMode | null;
}

/** The bus event a frame write emits (also over SSE): versions lets a client skip frames it already has. */
export interface DesignChangedEvent {
  type: "design.changed";
  projectId: Id;
  /** Frame id → its version now, or null when deleted. */
  frames: Record<string, number | null>;
}

/** A frame as Build and the MCP tools describe it to an agent. */
export interface DesignFrameExport {
  id: string;
  name: string;
  kind: DesignFrameKind;
  platform: DesignPlatform;
  device: string | null;
  width: number;
  height: number;
  screenId: string;
  appId: string | null;
  route: string | null;
  start: boolean;
  notes: string;
  /** Standalone HTML of the frame (frameToHtml). */
  html: string;
  /** Prototype links; `to` names the target as "Home (@home)", or is "back". */
  links: { from: string; nodeId: string; to: string; transition: DesignLink["transition"] }[];
  /** Build annotations of its nodes. */
  specs: { nodeId: string; name: string; spec: DesignSpec; component: string | null }[];
  /** Project components its nodes stand for. */
  components: string[];
  version: number;
}

// ---------------------------------------------------------------- limits

export const MAX_FRAMES = 300;
export const MAX_NODES_PER_FRAME = 5000;
export const MAX_DEPTH = 48;
export const MAX_TEXT = 20_000;
export const MAX_NAME = 120;
export const MAX_NOTES = 8000;
export const MAX_STYLE_VALUE = 1000;
export const MAX_SVG = 200_000;
export const MAX_DATA_URL = 600_000;
/** A frame's JSON at most (a PUT larger than this is refused). */
export const MAX_FRAME_BYTES = 3_000_000;
/** HTML handed to import and the MCP tools at most. */
export const MAX_HTML = 1_000_000;
export const MIN_FRAME_SIZE = 16;
export const MAX_FRAME_SIZE = 20_000;
/** Canvas coordinates stay within this many px of the origin. */
export const MAX_CANVAS_COORD = 1_000_000;

// ---------------------------------------------------------------- ids and names

export const FRAME_ID_PATTERN = /^frm_[a-z0-9]{8,24}$/;
export const NODE_ID_PATTERN = /^(n|frm)_[a-z0-9]{8,24}$/;
/** Board screen ids a frame may build into: lower-case words joined by "-". */
export const SCREEN_ID_PATTERN = /^[a-z0-9][a-z0-9-]{0,62}$/;

const ID_ALPHABET = "abcdefghijklmnopqrstuvwxyz0123456789";

/** A random id with the prefix ("n" or "frm"): 12 characters of [a-z0-9] after "_". Uses crypto.getRandomValues. */
export function newDesignId(prefix: "n" | "frm"): string {
  const bytes = new Uint8Array(12);
  globalThis.crypto.getRandomValues(bytes);
  let out = "";
  for (const b of bytes) out += ID_ALPHABET[b % ID_ALPHABET.length];
  return `${prefix}_${out}`;
}

/** A screen id from a frame name: "Sign in · Step 2" → "sign-in-step-2"; "screen" when nothing is left. */
export function screenIdFrom(name: string): string {
  const slug = name
    .normalize("NFKD")
    .replace(/[̀-ͯ]/g, "")
    .toLowerCase()
    .replace(/[^a-z0-9]+/g, "-")
    .replace(/^-+|-+$/g, "")
    .slice(0, 63)
    .replace(/-+$/g, "");
  return slug || "screen";
}

/** `base`, or base-2, base-3… — the first not in `taken`. */
export function uniqueScreenId(base: string, taken: ReadonlySet<string>): string {
  const root = SCREEN_ID_PATTERN.test(base) ? base : screenIdFrom(base);
  if (!taken.has(root)) return root;
  for (let n = 2; ; n++) {
    const candidate = `${root.slice(0, 58)}-${n}`;
    if (!taken.has(candidate)) return candidate;
  }
}

// ---------------------------------------------------------------- tree helpers

/** Every node of the tree, depth first, parents before children, with its parent (null for the root). */
export function* walkNodes(root: DesignNode, parent: DesignNode | null = null): Generator<{ node: DesignNode; parent: DesignNode | null; depth: number }> {
  const stack: { node: DesignNode; parent: DesignNode | null; depth: number }[] = [{ node: root, parent, depth: 0 }];
  while (stack.length) {
    const item = stack.pop() as { node: DesignNode; parent: DesignNode | null; depth: number };
    yield item;
    const kids = item.node.children;
    if (kids) for (let i = kids.length - 1; i >= 0; i--) stack.push({ node: kids[i] as DesignNode, parent: item.node, depth: item.depth + 1 });
  }
}

/** The node with this id in the tree, or null. */
export function findNode(root: DesignNode, id: string): DesignNode | null {
  for (const { node } of walkNodes(root)) if (node.id === id) return node;
  return null;
}

/** The parent of the node with this id (null for the root or an unknown id). */
export function findParent(root: DesignNode, id: string): DesignNode | null {
  for (const { node, parent } of walkNodes(root)) if (node.id === id) return parent;
  return null;
}

/** How many nodes the tree has. */
export function countNodes(root: DesignNode): number {
  let n = 0;
  for (const _ of walkNodes(root)) n++;
  return n;
}

/** A deep copy of the subtree with fresh node ids (the root keeps `rootId` when given). */
export function cloneWithNewIds(node: DesignNode, rootId?: string): DesignNode {
  const copy = structuredClone(node);
  for (const { node: n, depth } of walkNodes(copy)) n.id = depth === 0 && rootId ? rootId : newDesignId("n");
  return copy;
}

/** "24px" → 24; "24" → 24; anything else (%, auto, calc) → null. */
export function px(value: string | undefined | null): number | null {
  if (value == null) return null;
  const m = /^\s*(-?\d+(?:\.\d+)?)(px)?\s*$/.exec(value);
  return m ? Number(m[1]) : null;
}

/** A px string, rounded to 2 decimals: 24 → "24px". */
export const toPx = (n: number): string => `${Math.round(n * 100) / 100}px`;

/** True when the node is placed with position: absolute (free placement, like Figma's absolute children). */
export const isAbsolute = (node: DesignNode): boolean => node.style.position === "absolute";

/** True when the box lays its children out with flex (Figma's auto layout). */
export const isAutoLayout = (node: DesignNode): boolean => node.type === "box" && (node.style.display === "flex" || node.style.display === "inline-flex");

/** A new empty frame's root box. */
export function newFrameRoot(id: string, width: number, height: number, background = "#ffffff"): DesignNode {
  return { id, type: "box", name: "Frame", tag: "div", style: { position: "relative", width: toPx(width), height: toPx(height), backgroundColor: background, overflow: "hidden" }, children: [] };
}
