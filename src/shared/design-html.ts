// HTML ↔ design nodes for the design canvas (docs/plans/design-canvas.md, "HTML ↔ nodes"). parseDesignHtml and
// parseFrameHtml turn real-world HTML (what an AI designer writes, a paste, a UI-kit snippet) into sanitized node
// trees with their own small tokenizer (no DOMParser, no dependencies: it runs in Node and in browsers). frameToHtml
// and nodeToHtml write a tree back as HTML with inline styles and the design meta as data-* attributes, so an export
// parses back to the same tree. DESIGN_RESET_CSS is the one CSS reset the canvas, the export and the preview share.
import {
  DESIGN_PLATFORMS,
  DESIGN_FRAME_KINDS,
  FRAME_ID_PATTERN,
  MAX_HTML,
  NODE_ID_PATTERN,
  SCREEN_ID_PATTERN,
  designDevice,
  px,
  walkNodes,
  type DesignFrame,
  type DesignFrameKind,
  type DesignNode,
  type DesignPlatform,
  type DesignSpec,
  type DesignStyle,
  type DesignTag,
  type DesignTextSpan,
} from "./design.ts";
import { DESIGN_ICONS, isDesignIcon } from "./design-icons.ts";
import {
  DesignValidationError,
  cleanName,
  defaultNodeName,
  escapeAttr,
  escapeHtml,
  safeHref,
  safeImageUrl,
  sanitizeNode,
  sanitizeSvg,
  styleFromCss,
  styleToCss,
  tokenizeMarkup,
  type MarkupToken,
} from "./design-validate.ts";

export { camelToCss, cssToCamel, decodeEntities, escapeAttr, escapeHtml, parseCssDeclarations, styleFromCss, styleToCss } from "./design-validate.ts";

// ---------------------------------------------------------------- the CSS reset

// Every value here is either a browser default made explicit or a common reset rule, so the canvas (where the app's
// own stylesheet also applies: heading spacing, code chips, image max-width, font features) and a bare exported page
// render a frame the same way.
const RESET_RULES: [string, string][] = [
  ["*, *::before, *::after", "box-sizing: border-box; margin: 0; padding: 0; border: 0 solid"],
  ["h1, h2, h3, h4, h5, h6, p, blockquote, figcaption, pre", "font-size: inherit; font-weight: inherit; line-height: inherit; letter-spacing: inherit"],
  ["code, pre", "font-family: ui-monospace, SFMono-Regular, Menlo, Consolas, monospace; font-size: 1em; color: inherit; background: none; border-radius: 0; overflow-wrap: normal"],
  ["ul, ol", "list-style: none"],
  ["a, a:hover", "color: inherit; text-decoration: inherit"],
  ["button, input, textarea, select", "font: inherit; color: inherit; letter-spacing: inherit; background: transparent"],
  ["button", "cursor: pointer"],
  ["textarea", "resize: none"],
  ["img, svg", "display: block; max-width: none"],
  ["table", "border-collapse: collapse"],
];
const RESET_ROOT =
  "font-family: Inter, system-ui, sans-serif; line-height: 1.4; font-feature-settings: normal; text-rendering: auto; -webkit-font-smoothing: antialiased; -moz-osx-font-smoothing: grayscale";

/** The family the reset gives text with no font of its own: every exported page loads it. */
export const DESIGN_DEFAULT_FONT = "Inter";

/**
 * The reset scoped to the elements under `scope` (a CSS selector for the frame's root, e.g. ".dc-frame"): the root
 * itself gets the default font and line height. The canvas uses this; documents use DESIGN_RESET_CSS.
 */
export function designResetCss(scope: string): string {
  const rules = RESET_RULES.map(([sel, body]) => `${sel.split(",").map((s) => `${scope} ${s.trim()}`).join(", ")} { ${body}; }`);
  return [`${scope} { ${RESET_ROOT}; }`, `${scope}, ${scope}::before, ${scope}::after { box-sizing: border-box; }`, ...rules].join("\n");
}

/** The reset for a standalone page (export, the HTML route, Play): the rules on every element, the font on body. */
export const DESIGN_RESET_CSS: string = [...RESET_RULES.map(([sel, body]) => `${sel} { ${body}; }`), `body { margin: 0; ${RESET_ROOT}; }`].join("\n");

// ---------------------------------------------------------------- fonts

/** Google Fonts families the export links, with the weights each one has. */
const GOOGLE_FONTS: Record<string, string> = {
  Inter: "400;500;600;700;800", Roboto: "400;500;700", "Open Sans": "400;500;600;700", Lato: "400;700;900", Montserrat: "400;500;600;700;800",
  Poppins: "400;500;600;700;800", Nunito: "400;500;600;700;800", Raleway: "400;500;600;700", "Playfair Display": "400;500;600;700",
  Merriweather: "400;700", "DM Sans": "400;500;600;700", Manrope: "400;500;600;700;800", "Space Grotesk": "400;500;600;700",
  "IBM Plex Sans": "400;500;600;700", "IBM Plex Mono": "400;500;600", "JetBrains Mono": "400;500;600;700", "Work Sans": "400;500;600;700",
  Rubik: "400;500;600;700", Outfit: "400;500;600;700", "Plus Jakarta Sans": "400;500;600;700;800", "Fira Sans": "400;500;600;700",
  Lora: "400;500;600;700", Karla: "400;500;600;700", Mulish: "400;500;600;700", Sora: "400;500;600;700", Figtree: "400;500;600;700",
  Geist: "400;500;600;700", "Geist Mono": "400;500;600", "Source Sans 3": "400;600;700", "Noto Sans": "400;500;600;700",
  "Instrument Serif": "400", "Space Mono": "400;700", "Libre Baskerville": "400;700", "Bricolage Grotesque": "400;500;600;700",
};

/** The Google Fonts families a font-family value names (the first match of each). */
function familiesIn(value: string | undefined, into: Set<string>): void {
  if (!value) return;
  for (const part of value.split(",")) {
    const name = part.trim().replace(/^["']|["']$/g, "");
    if (Object.prototype.hasOwnProperty.call(GOOGLE_FONTS, name)) into.add(name);
  }
}

/** Every Google Fonts family the tree uses (styles and span styles), in first-use order. */
export function fontFamiliesOf(root: DesignNode): string[] {
  const found = new Set<string>();
  for (const { node } of walkNodes(root)) {
    familiesIn(node.style.fontFamily, found);
    for (const span of node.spans ?? []) familiesIn(span.style?.fontFamily, found);
  }
  return [...found];
}

/** The Google Fonts stylesheet URL for the families (with their weights), or null when there are none. */
export function googleFontsHref(families: readonly string[]): string | null {
  const known = families.filter((f) => Object.prototype.hasOwnProperty.call(GOOGLE_FONTS, f));
  if (!known.length) return null;
  return `https://fonts.googleapis.com/css2?${known.map((f) => `family=${f.replace(/ /g, "+")}:wght@${GOOGLE_FONTS[f]}`).join("&")}&display=swap`;
}

// ---------------------------------------------------------------- the element tree

interface El {
  tag: string;
  attrs: Map<string, string>;
  children: (El | string)[];
  /** svg: its markup as written (sanitized when it becomes a node). */
  raw?: string;
}

const VOID = new Set(["area", "base", "br", "col", "embed", "hr", "img", "input", "link", "meta", "param", "source", "track", "wbr", "keygen"]);
/** A start tag of these closes an open <p> (as in a browser). */
const CLOSES_P = new Set([
  "address", "article", "aside", "blockquote", "details", "dialog", "div", "dl", "fieldset", "figcaption", "figure", "footer", "form",
  "h1", "h2", "h3", "h4", "h5", "h6", "header", "hgroup", "hr", "main", "menu", "nav", "ol", "p", "pre", "section", "table", "ul", "search",
]);
/** Implicit closes stop at these. */
const SCOPE = new Set(["#root", "html", "body", "button", "td", "th", "table", "template", "svg"]);
const HEADINGS = new Set(["h1", "h2", "h3", "h4", "h5", "h6"]);

function closeImplied(stack: El[], tag: string): void {
  const top = () => stack[stack.length - 1] as El;
  const popTo = (match: (t: string) => boolean, stopAt: ReadonlySet<string>): void => {
    for (let k = stack.length - 1; k > 0; k--) {
      const t = (stack[k] as El).tag;
      if (match(t)) {
        stack.length = k;
        return;
      }
      if (stopAt.has(t)) return;
    }
  };
  if (CLOSES_P.has(tag)) popTo((t) => t === "p", SCOPE);
  if (HEADINGS.has(tag) && HEADINGS.has(top().tag)) stack.pop();
  if (tag === "li") popTo((t) => t === "li", new Set([...SCOPE, "ul", "ol"]));
  if (tag === "dt" || tag === "dd") popTo((t) => t === "dt" || t === "dd", new Set([...SCOPE, "dl"]));
  if (tag === "option") popTo((t) => t === "option", new Set([...SCOPE, "select"]));
  if (tag === "tr") popTo((t) => t === "tr", new Set([...SCOPE, "thead", "tbody", "tfoot"]));
  if (tag === "td" || tag === "th") popTo((t) => t === "td" || t === "th", new Set([...SCOPE, "tr"]));
  if (tag === "thead" || tag === "tbody" || tag === "tfoot") popTo((t) => t === "thead" || t === "tbody" || t === "tfoot", SCOPE);
  if (tag === "a") popTo((t) => t === "a", SCOPE);
}

/** The element tree of an HTML source, built like a browser builds it for the cases real HTML needs. */
function buildTree(src: string): El {
  const tokens = tokenizeMarkup(src);
  const root: El = { tag: "#root", attrs: new Map(), children: [] };
  const stack: El[] = [root];
  for (let k = 0; k < tokens.length; k++) {
    const t = tokens[k] as MarkupToken;
    const top = stack[stack.length - 1] as El;
    if (t.kind === "text") {
      top.children.push(t.text);
      continue;
    }
    if (t.kind === "end") {
      if (t.name === "br") {
        top.children.push({ tag: "br", attrs: new Map(), children: [] });
        continue;
      }
      for (let j = stack.length - 1; j > 0; j--) {
        if ((stack[j] as El).tag === t.name) {
          stack.length = j;
          break;
        }
      }
      continue;
    }
    closeImplied(stack, t.name);
    const parent = stack[stack.length - 1] as El;
    const el: El = { tag: t.name, attrs: new Map(t.attrs.map(([n, v]) => [n.toLowerCase(), v])), children: [] };
    parent.children.push(el);
    if (t.name === "svg") {
      // Keep the markup as written (case matters in SVG); skip to the matching </svg>.
      if (t.selfClosing) {
        el.raw = src.slice(t.start, t.end);
        continue;
      }
      let depth = 1;
      let j = k + 1;
      for (; j < tokens.length; j++) {
        const u = tokens[j] as MarkupToken;
        if (u.kind === "start" && u.name === "svg" && !u.selfClosing) depth++;
        else if (u.kind === "end" && u.name === "svg" && --depth === 0) break;
      }
      const end = tokens[j] as MarkupToken | undefined;
      el.raw = src.slice(t.start, end && end.kind === "end" ? end.end : src.length);
      k = j;
      continue;
    }
    if (!VOID.has(t.name) && !t.selfClosing) stack.push(el);
  }
  return root;
}

// ---------------------------------------------------------------- HTML → nodes

/** Elements dropped with their content. */
const DROPPED = new Set(["script", "style", "iframe", "object", "embed", "link", "meta", "template", "noscript", "canvas", "video", "audio", "head", "title", "base", "source", "track", "param", "map", "area", "frame", "frameset", "applet", "dialog", "math", "slot", "portal", "datalist"]);
/** Inline formatting: inside text they become styled spans. */
const INLINE = new Set(["strong", "b", "em", "i", "u", "s", "strike", "del", "ins", "code", "kbd", "samp", "a", "span", "br", "small", "sub", "sup", "mark", "abbr", "cite", "q", "var", "time", "font", "bdi", "bdo", "data", "dfn", "wbr"]);
/** Tags a text node keeps. */
const TEXT_TAGS = new Set<string>(["span", "p", "h1", "h2", "h3", "h4", "h5", "h6", "label", "a", "li", "small", "strong", "em", "code", "pre", "blockquote", "figcaption"]);
/** Tags a box keeps (others become div). */
const BOX_TAGS = new Set<string>(["div", "section", "header", "footer", "main", "nav", "aside", "article", "form", "figure", "ul", "ol", "li", "button", "a", "label", "hr"]);
/** Element → the text tag it maps to when it holds only text. */
const TEXT_ALIAS: Record<string, string> = { b: "strong", i: "em", kbd: "code", samp: "code", var: "em", cite: "em", u: "span", s: "span", strike: "span", del: "span", ins: "span", mark: "span", sub: "span", sup: "span", abbr: "span", q: "span", time: "span", font: "span", dt: "p", dd: "p", legend: "p", summary: "p", caption: "p", address: "p", center: "p", option: "span" };
const TABLE_DISPLAY: Record<string, string> = { table: "table", thead: "table-header-group", tbody: "table-row-group", tfoot: "table-footer-group", tr: "table-row", td: "table-cell", th: "table-cell", caption: "table-caption", colgroup: "table-column-group", col: "table-column" };
/** Attributes that make an element its own node (never folded into a text's spans). */
const META_ATTRS = ["data-id", "data-name", "data-icon", "data-link-to", "data-component", "data-role", "data-action", "data-data", "data-notes", "data-hidden", "data-locked", "data-shape"];
const MONO = "ui-monospace, SFMono-Regular, Menlo, monospace";
/** Browser default sizes and weights the reset takes away: imported HTML keeps looking as written. */
const TAG_DEFAULTS: Record<string, DesignStyle> = {
  h1: { fontSize: "2em", fontWeight: "700" }, h2: { fontSize: "1.5em", fontWeight: "700" }, h3: { fontSize: "1.17em", fontWeight: "700" },
  h4: { fontWeight: "700" }, h5: { fontSize: "0.83em", fontWeight: "700" }, h6: { fontSize: "0.67em", fontWeight: "700" },
  strong: { fontWeight: "700" }, b: { fontWeight: "700" }, th: { fontWeight: "700" }, em: { fontStyle: "italic" }, i: { fontStyle: "italic" },
  code: { fontFamily: MONO }, pre: { fontFamily: MONO, whiteSpace: "pre" }, small: { fontSize: "0.85em" },
};
/** Inline formatting → the style a span run gets. */
const INLINE_STYLE: Record<string, DesignStyle> = {
  strong: { fontWeight: "700" }, b: { fontWeight: "700" }, em: { fontStyle: "italic" }, i: { fontStyle: "italic" }, cite: { fontStyle: "italic" },
  var: { fontStyle: "italic" }, dfn: { fontStyle: "italic" }, u: { textDecoration: "underline" }, ins: { textDecoration: "underline" },
  s: { textDecoration: "line-through" }, strike: { textDecoration: "line-through" }, del: { textDecoration: "line-through" },
  code: { fontFamily: MONO }, kbd: { fontFamily: MONO }, samp: { fontFamily: MONO }, mark: { backgroundColor: "#fff3a3" },
  small: { fontSize: "0.85em" }, sub: { verticalAlign: "sub", fontSize: "0.75em" }, sup: { verticalAlign: "super", fontSize: "0.75em" },
};

export interface ParseHtmlOptions {
  /** data-link-to values that are not frame ids ("Settings", "settings"): the frame id they name, or null. */
  resolveLink?: (ref: string) => string | null;
  /** Node ids already used where the nodes will go: a data-id among them gets a fresh id. */
  takenIds?: Iterable<string>;
  /** Depth the parsed nodes will sit at in their frame (the frame's root is 0; default 1): MAX_DEPTH counts from it. */
  depth?: number;
  /** Nodes already in the frame, for MAX_NODES_PER_FRAME (default 0). */
  existingNodes?: number;
}

interface Conv {
  opts: ParseHtmlOptions;
  warnings: Set<string>;
}

/** A node before sanitizing (sanitizeNode checks and normalises it). */
type RawNode = Record<string, unknown> & { type: string; style: DesignStyle; children?: RawNode[] };

const attr = (el: El, name: string): string | undefined => el.attrs.get(name);
const hasMeta = (el: El): boolean => META_ATTRS.some((a) => el.attrs.has(a));
const isEl = (c: El | string): c is El => typeof c !== "string";
const isBlank = (c: El | string): boolean => typeof c === "string" && !/[^ \t\n\r\f]/.test(c);

function styleOf(el: El, conv: Conv): DesignStyle {
  if (el.attrs.has("class")) conv.warnings.add("class attributes are ignored: write inline styles.");
  const style = styleFromCss(attr(el, "style") ?? "");
  const defaults = TAG_DEFAULTS[el.tag];
  const table = TABLE_DISPLAY[el.tag];
  return { ...(defaults ?? {}), ...(table ? { display: table } : {}), ...style };
}

const isFlexOrGrid = (style: DesignStyle): boolean => /^(inline-)?(flex|grid)$/.test(style.display ?? "");
const isBlockish = (style: DesignStyle): boolean => /^(inline-)?(flex|grid|block)$|^inline-block$|^table/.test(style.display ?? "") || style.position === "absolute" || style.position === "fixed";

/** An inline formatting element whose content may fold into a text's spans. */
function isInlineFormatting(el: El, conv: Conv): boolean {
  if (!INLINE.has(el.tag) || hasMeta(el)) return false;
  if (el.tag === "br") return true;
  if (isBlockish(styleOf(el, conv))) return false;
  return el.children.every((c) => !isEl(c) || isInlineFormatting(c, conv));
}

/** True when an element's content is only text and inline formatting. */
const inlineOnly = (el: El, conv: Conv): boolean => el.children.every((c) => !isEl(c) || isInlineFormatting(c, conv));

const hasText = (children: (El | string)[]): boolean => children.some((c) => (typeof c === "string" ? /[^ \t\n\r\f]/.test(c) : c.tag !== "br" && hasText(c.children)));

interface Run {
  text: string;
  style: DesignStyle;
  href?: string;
}

function collectRuns(children: (El | string)[], inherited: DesignStyle, href: string | undefined, conv: Conv, out: Run[]): void {
  for (const c of children) {
    if (typeof c === "string") {
      out.push({ text: c, style: inherited, ...(href ? { href } : {}) });
      continue;
    }
    if (c.tag === "br") {
      out.push({ text: "\u0000", style: inherited, ...(href ? { href } : {}) });
      continue;
    }
    if (c.tag === "wbr") continue;
    const own = c.tag === "font" ? { ...(attr(c, "color") ? styleFromCss(`color: ${attr(c, "color")}`) : {}), ...styleOf(c, conv) } : styleOf(c, conv);
    const style = { ...inherited, ...(INLINE_STYLE[c.tag] ?? {}), ...own };
    const link = c.tag === "a" ? (safeHref(attr(c, "href")) ?? href ?? "#") : href;
    collectRuns(c.children, style, link, conv, out);
  }
}

const sameStyle = (a: DesignStyle, b: DesignStyle): boolean => {
  const ka = Object.keys(a);
  const kb = Object.keys(b);
  return ka.length === kb.length && ka.every((k) => a[k as keyof DesignStyle] === b[k as keyof DesignStyle]);
};

/** The text (or styled spans) of inline content, whitespace collapsed as a browser does (kept in pre). */
function textOf(children: (El | string)[], pre: boolean, conv: Conv): { text?: string; spans?: DesignTextSpan[] } {
  const runs: Run[] = [];
  collectRuns(children, {}, undefined, conv, runs);
  if (!pre) {
    for (const r of runs) r.text = r.text.replace(/[ \t\n\r\f]+/g, " ");
    // Collapse spaces across runs and around line breaks, trim the ends.
    let prevSpace = true;
    for (const r of runs) {
      if (r.text === "\u0000") {
        prevSpace = true;
        continue;
      }
      if (prevSpace) r.text = r.text.replace(/^ /, "");
      if (r.text) prevSpace = r.text.endsWith(" ");
    }
    for (let k = runs.length - 1; k >= 0; k--) {
      const r = runs[k] as Run;
      if (r.text === "\u0000") continue;
      const next = runs.slice(k + 1).find((n) => n.text !== "");
      if (!next || next.text === "\u0000") r.text = r.text.replace(/ $/, "");
      if (r.text) break;
    }
    for (let k = 0; k < runs.length; k++) {
      const next = runs[k + 1];
      if (next?.text === "\u0000") (runs[k] as Run).text = (runs[k] as Run).text.replace(/ $/, "");
    }
  } else {
    // A newline right after <pre> is dropped by browsers.
    if (runs[0]) runs[0].text = runs[0].text.replace(/^\r?\n/, "");
  }
  const merged: Run[] = [];
  for (const r of runs) {
    const text = r.text.replace(/\u0000/g, "\n");
    if (!text) continue;
    const last = merged[merged.length - 1];
    if (last && last.href === r.href && sameStyle(last.style, r.style)) last.text += text;
    else merged.push({ ...r, text });
  }
  if (!merged.length) return { text: "" };
  if (merged.length === 1 && !merged[0]?.href && !Object.keys(merged[0]?.style ?? {}).length) return { text: merged[0]?.text ?? "" };
  return { spans: merged.map((r) => ({ text: r.text, ...(Object.keys(r.style).length ? { style: r.style } : {}), ...(r.href ? { href: r.href } : {}) })) };
}

const plainText = (t: { text?: string; spans?: DesignTextSpan[] }): string => t.text ?? (t.spans ?? []).map((s) => s.text).join("");
const snippet = (text: string): string => cleanName(text.replace(/\n/g, " "), "").slice(0, 40).trim();

/** The meta every node may carry: data-id, data-name, link, spec, component, shape, hidden, locked. */
function metaOf(el: El, conv: Conv, node: RawNode): void {
  const id = attr(el, "data-id");
  if (id && NODE_ID_PATTERN.test(id) && !id.startsWith("frm_")) node.id = id;
  const name = attr(el, "data-name");
  if (name && name.trim()) node.name = name;
  const to = attr(el, "data-link-to")?.trim();
  if (to) {
    const target = to === "back" || FRAME_ID_PATTERN.test(to) ? to : (conv.opts.resolveLink?.(to) ?? null);
    if (target) node.link = { to: target, transition: attr(el, "data-link-transition") ?? "push" };
    else conv.warnings.add(`The link to "${to.slice(0, 60)}" was dropped: no frame has that name or screen id yet. Create the frame, then link with design_edit_nodes (link_to).`);
  }
  const spec: DesignSpec = {};
  for (const [key, a] of [["role", "data-role"], ["action", "data-action"], ["data", "data-data"], ["notes", "data-notes"]] as const) {
    const v = attr(el, a);
    if (v && v.trim()) spec[key] = v.trim();
  }
  if (Object.keys(spec).length) node.spec = spec;
  const component = attr(el, "data-component");
  if (component && component.trim()) node.component = component;
  const shape = attr(el, "data-shape");
  if (shape) node.shape = shape;
  if (flag(attr(el, "data-hidden"))) {
    node.hidden = true;
    if (node.style.display === "none") delete node.style.display;
  }
  if (flag(attr(el, "data-locked"))) node.locked = true;
}

const flag = (v: string | undefined): boolean => v !== undefined && v !== "false" && v !== "0";

/** width="24" / height="24" attributes as px styles when the style has none. */
function sizeAttrs(el: El, style: DesignStyle): void {
  for (const dim of ["width", "height"] as const) {
    const v = attr(el, dim);
    if (style[dim] || !v) continue;
    const n = Number(v.replace(/px$/, ""));
    if (Number.isFinite(n) && n > 0) style[dim] = `${n}px`;
    else if (/^\d+(\.\d+)?%$/.test(v)) style[dim] = v;
  }
}

function boxName(tag: string, style: DesignStyle): string {
  if (tag !== "div") return defaultNodeName("box", tag as DesignTag);
  if (style.display === "grid" || style.display === "inline-grid") return "Grid";
  if (isFlexOrGrid(style)) return /^column/.test(style.flexDirection ?? "") ? "Column" : "Row";
  return "Box";
}

/** A text node from inline content. */
function textNode(tag: string, style: DesignStyle, children: (El | string)[], pre: boolean, conv: Conv): RawNode {
  const content = textOf(children, pre || /^pre/.test(style.whiteSpace ?? ""), conv);
  const name = snippet(plainText(content)) || defaultNodeName("text", tag as DesignTag);
  return { type: "text", tag, style, name, ...content };
}

/** The nodes of an element's children in a box: runs of inline content become text nodes (span). */
function childNodes(el: El, style: DesignStyle, pre: boolean, conv: Conv): RawNode[] {
  const out: RawNode[] = [];
  const flexLike = isFlexOrGrid(style);
  let run: (El | string)[] = [];
  const flush = () => {
    const items = run;
    run = [];
    if (!hasText(items)) return;
    const els = items.filter(isEl);
    // One styled inline element alone in the run: it is the node itself (keeps its tag and style).
    if (els.length === 1 && items.every((c) => c === els[0] || isBlank(c)) && els[0]?.tag !== "br") {
      out.push(...convert(els[0] as El, pre, conv));
      return;
    }
    out.push(textNode("span", {}, items, pre, conv));
  };
  for (const c of el.children) {
    if (!flexLike && (typeof c === "string" || isInlineFormatting(c, conv))) {
      run.push(c);
      continue;
    }
    flush();
    if (typeof c === "string") {
      if (/[^ \t\n\r\f]/.test(c)) out.push(textNode("span", {}, [c], pre, conv));
      continue;
    }
    if (c.tag === "br") continue;
    out.push(...convert(c, pre, conv));
  }
  flush();
  return out;
}

/** The node (or nodes, for transparent wrappers) an element becomes. */
function convert(el: El, pre: boolean, conv: Conv): RawNode[] {
  const tag = el.tag;
  if (DROPPED.has(tag)) {
    if (tag === "script") conv.warnings.add("script elements were dropped.");
    if (tag === "style") conv.warnings.add("style elements are ignored: write inline styles.");
    if (tag === "iframe" || tag === "video" || tag === "canvas" || tag === "audio") conv.warnings.add(`${tag} elements were dropped: use an image or a box instead.`);
    return [];
  }
  if (tag === "html" || tag === "body" || tag === "picture" || tag === "colgroup" || tag === "noembed") return el.children.flatMap((c) => (isEl(c) ? convert(c, pre, conv) : /[^ \t\n\r\f]/.test(c) ? [textNode("p", {}, [c], pre, conv)] : []));
  if (tag === "br" || tag === "wbr" || tag === "col") return [];
  const icon = attr(el, "data-icon")?.trim();
  // Icons take no tag defaults (an <i data-icon> is not italic text).
  const style = icon ? styleFromCss(attr(el, "style") ?? "") : styleOf(el, conv);

  // Icons: <svg data-icon="name">, <i data-icon="name">.
  if (icon) {
    if (!isDesignIcon(icon)) conv.warnings.add(`Unknown icon "${icon.slice(0, 40)}": design_guide lists the icon names.`);
    sizeAttrs(el, style);
    style.width ??= "24px";
    style.height ??= "24px";
    const stroke = attr(el, "stroke");
    if (stroke && !style.color && stroke !== "currentColor" && stroke !== "none") Object.assign(style, styleFromCss(`color: ${stroke}`));
    const sw = attr(el, "stroke-width");
    // 2 is the icon default the export writes: not a style of its own.
    if (sw && sw !== "2" && !style.strokeWidth && /^\d+(\.\d+)?$/.test(sw)) style.strokeWidth = sw;
    const node: RawNode = { type: "icon", tag: "svg", style, icon, name: icon };
    metaOf(el, conv, node);
    return [node];
  }
  if (tag === "svg") {
    let svg: string;
    try {
      svg = sanitizeSvg(el.raw ?? "<svg></svg>");
    } catch (err) {
      if (!(err instanceof DesignValidationError)) throw err;
      conv.warnings.add(`An svg was dropped: ${err.message}.`);
      return [];
    }
    sizeAttrs(el, style);
    const node: RawNode = { type: "svg", tag: "svg", style, svg, name: "Vector" };
    metaOf(el, conv, node);
    return [node];
  }
  if (tag === "img") {
    sizeAttrs(el, style);
    const rawSrc = attr(el, "src");
    const src = safeImageUrl(rawSrc);
    if (rawSrc && !src) conv.warnings.add("An image source was dropped: use an https URL.");
    const alt = attr(el, "alt");
    const node: RawNode = { type: "image", tag: "img", style, ...(src ? { src } : {}), ...(alt ? { alt } : {}), name: snippet(alt ?? "") || "Image" };
    metaOf(el, conv, node);
    return [node];
  }
  if (tag === "input" || tag === "textarea" || tag === "select") {
    const type = (attr(el, "type") ?? "text").toLowerCase();
    if (tag === "input" && type === "hidden") return [];
    const placeholder = attr(el, "placeholder");
    let value = attr(el, "value");
    if (tag === "textarea") value = el.children.filter((c): c is string => typeof c === "string").join("").replace(/^\r?\n/, "") || undefined;
    if (tag === "select") {
      const options = el.children.flatMap((c) => (isEl(c) && c.tag === "optgroup" ? c.children : [c])).filter((c): c is El => isEl(c) && c.tag === "option");
      const chosen = options.find((o) => o.attrs.has("selected")) ?? options[0];
      value = chosen ? (attr(chosen, "value") !== undefined && !hasText(chosen.children) ? attr(chosen, "value") : plainText(textOf(chosen.children, false, conv))) : undefined;
    }
    const attrs: Record<string, string> = {};
    if (placeholder) attrs.placeholder = placeholder;
    if (value) attrs.value = value;
    if (tag === "input") attrs.inputType = type;
    const node: RawNode = { type: "input", tag, style, attrs, name: snippet(placeholder ?? value ?? "") || defaultNodeName("input", tag as DesignTag) };
    metaOf(el, conv, node);
    return [node];
  }
  if (tag === "hr") {
    const node: RawNode = { type: "box", tag: "hr", style, children: [], name: "Divider" };
    metaOf(el, conv, node);
    return [node];
  }
  if (tag === "button" && attr(el, "type") === "hidden") return [];

  const isPre = pre || tag === "pre" || /^pre/.test(style.whiteSpace ?? "");
  const flexLike = isFlexOrGrid(style);
  const href = tag === "a" ? safeHref(attr(el, "href")) : null;
  const textTag = TEXT_TAGS.has(tag) ? tag : TEXT_ALIAS[tag];
  const divLike = !TEXT_TAGS.has(tag) && !BOX_TAGS.has(tag) && !TABLE_DISPLAY[tag] && !TEXT_ALIAS[tag];

  if (!flexLike && inlineOnly(el, conv)) {
    const texty = hasText(el.children);
    // An empty inline element with a size or a fill is a shape (a dot, a bar): a box.
    if (!texty && (INLINE.has(tag) || divLike || tag === "div" || (!textTag && !BOX_TAGS.has(tag)))) {
      const node: RawNode = { type: "box", tag: BOX_TAGS.has(tag) ? tag : "div", style, children: [], name: boxName(BOX_TAGS.has(tag) ? tag : "div", style) };
      if (href) node.attrs = { href };
      metaOf(el, conv, node);
      return [node];
    }
    if (textTag) {
      const node = textNode(TEXT_TAGS.has(textTag) ? textTag : "span", style, el.children, isPre, conv);
      if (href) node.attrs = { href };
      metaOf(el, conv, node);
      return [node];
    }
    if (tag === "div" || divLike) {
      const node = textNode("p", style, el.children, isPre, conv);
      metaOf(el, conv, node);
      return [node];
    }
    // A button, table cell or section holding only text: the box with one text child that inherits its style.
    const boxTag = BOX_TAGS.has(tag) ? tag : "div";
    const child = textNode("span", {}, el.children, isPre, conv);
    const node: RawNode = { type: "box", tag: boxTag, style, children: texty ? [child] : [], name: tag === "button" && texty ? (child.name as string) : boxName(boxTag, style) };
    if (href) node.attrs = { href };
    metaOf(el, conv, node);
    return [node];
  }

  const boxTag = BOX_TAGS.has(tag) ? tag : "div";
  const node: RawNode = { type: "box", tag: boxTag, style, children: childNodes(el, style, isPre, conv), name: boxName(boxTag, style) };
  if (href) node.attrs = { href };
  metaOf(el, conv, node);
  return [node];
}

function checkSize(html: unknown): string {
  if (typeof html !== "string") throw new DesignValidationError("html must be a string", "invalid_html");
  if (html.length > MAX_HTML) throw new DesignValidationError(`The HTML is longer than ${MAX_HTML} characters`, "too_large");
  return html;
}

function sanitizeAll(raw: RawNode[], opts: ParseHtmlOptions): DesignNode[] {
  const ids = new Set(opts.takenIds ?? []);
  const count = { n: opts.existingNodes ?? 0 };
  return raw.map((node) => sanitizeNode(node, { ids, count, depth: opts.depth ?? 1 }));
}

/** What parseDesignHtml returns: sanitized nodes, and notes about what was dropped (for the agent or the person). */
export interface ParsedHtml {
  nodes: DesignNode[];
  warnings: string[];
}

/**
 * An HTML fragment (or a whole document: its body) as sanitized design nodes, following the rules of
 * docs/plans/design-canvas.md: img → image, svg[data-icon] → icon, other svg → sanitized svg, inputs → input, text-only
 * elements → text (inline formatting → spans), everything else → boxes. data-id is kept when valid and not taken.
 * Throws DesignValidationError when the HTML is too large or the tree breaks a limit.
 */
export function parseDesignHtml(html: string, opts: ParseHtmlOptions = {}): ParsedHtml {
  const src = checkSize(html);
  const conv: Conv = { opts, warnings: new Set() };
  const tree = buildTree(src);
  const raw = childNodes(tree, {}, false, conv).map((n) => (n.type === "text" && n.tag === "span" && !Object.keys(n.style).length ? { ...n, tag: "p" } : n));
  return { nodes: sanitizeAll(raw, opts), warnings: [...conv.warnings] };
}

/** Frame meta read from a frame root's data-* attributes and size. */
export interface FrameHtmlMeta {
  id?: string;
  name?: string;
  screenId?: string;
  platform?: DesignPlatform;
  device?: string;
  kind?: DesignFrameKind;
  route?: string;
  start?: boolean;
  appId?: string;
  notes?: string;
  /** From the root's style width / height in px. */
  width?: number;
  height?: number;
}

/** What parseFrameHtml returns: the frame root's style, its content, the frame meta it carried, and warnings. */
export interface ParsedFrameHtml {
  style: DesignStyle;
  children: DesignNode[];
  meta: FrameHtmlMeta;
  warnings: string[];
}

/** The style a frame root gets when the HTML has several top-level elements (or only text). */
export const DEFAULT_ROOT_STYLE: Readonly<DesignStyle> = { position: "relative", display: "flex", flexDirection: "column", backgroundColor: "#ffffff", overflow: "hidden" };

function frameMeta(el: El, style: DesignStyle): FrameHtmlMeta {
  const meta: FrameHtmlMeta = {};
  const id = attr(el, "data-id");
  if (id && FRAME_ID_PATTERN.test(id)) meta.id = id;
  const name = attr(el, "data-name");
  if (name && name.trim()) meta.name = cleanName(name, "Frame");
  const screenId = attr(el, "data-screen-id")?.trim();
  if (screenId && SCREEN_ID_PATTERN.test(screenId)) meta.screenId = screenId;
  const platform = attr(el, "data-platform");
  if (platform && (DESIGN_PLATFORMS as readonly string[]).includes(platform)) meta.platform = platform as DesignPlatform;
  const device = attr(el, "data-device");
  if (device && designDevice(device)) meta.device = device;
  const kind = attr(el, "data-kind");
  if (kind && (DESIGN_FRAME_KINDS as readonly string[]).includes(kind)) meta.kind = kind as DesignFrameKind;
  const route = attr(el, "data-route");
  if (route && route.trim()) meta.route = route.trim();
  if (el.attrs.has("data-start")) meta.start = flag(attr(el, "data-start"));
  const app = attr(el, "data-app-id");
  if (app && app.trim()) meta.appId = app.trim();
  const notes = attr(el, "data-frame-notes");
  if (notes && notes.trim()) meta.notes = notes;
  const w = px(style.width);
  const h = px(style.height);
  if (w && w > 0) meta.width = w;
  if (h && h > 0) meta.height = h;
  return meta;
}

/**
 * A frame's HTML: one root element sized to the frame, whose style becomes the frame root's style and whose children
 * the frame's content (the frame meta comes from its data-* attributes). Several top-level elements, or only text,
 * are wrapped in a default root (DEFAULT_ROOT_STYLE, plus the body's style when the HTML is a document).
 */
export function parseFrameHtml(html: string, opts: ParseHtmlOptions = {}): ParsedFrameHtml {
  const src = checkSize(html);
  const conv: Conv = { opts, warnings: new Set() };
  const tree = buildTree(src);
  // The container: the document's body, else the fragment itself.
  const findBody = (el: El): El | null => {
    for (const c of el.children) {
      if (!isEl(c)) continue;
      if (c.tag === "body") return c;
      if (c.tag === "html") return findBody(c) ?? c;
    }
    return null;
  };
  const container = findBody(tree) ?? tree;
  const visible = container.children.filter((c) => (isEl(c) ? !DROPPED.has(c.tag) : !isBlank(c)));
  const only = visible.length === 1 && isEl(visible[0] as El | string) ? (visible[0] as El) : null;
  const candidate = only && !only.attrs.has("data-icon") && !["img", "svg", "input", "textarea", "select", "hr", "br"].includes(only.tag) ? only : null;

  let style: DesignStyle;
  let children: RawNode[];
  let meta: FrameHtmlMeta = {};
  const converted = candidate ? convert(candidate, false, conv) : [];
  const rootNode = converted.length === 1 && converted[0]?.type === "box" ? converted[0] : null;
  if (candidate && rootNode) {
    style = { ...rootNode.style };
    children = rootNode.children ?? [];
    meta = frameMeta(candidate, style);
  } else {
    style = { ...DEFAULT_ROOT_STYLE, ...(container.tag === "body" ? styleOf(container, conv) : {}) };
    children = childNodes(container, style, false, conv).map((n) => (n.type === "text" && n.tag === "span" && !Object.keys(n.style).length ? { ...n, tag: "p" } : n));
    // The wrapped content: the converted single element if it was one (an image, a text).
    if (candidate && !rootNode) children = converted;
  }
  return { style, children: sanitizeAll(children, { ...opts, depth: 1 }), meta, warnings: [...conv.warnings] };
}

// ---------------------------------------------------------------- nodes → HTML

export interface NodeHtmlOptions {
  /** Write data-id on every element (a round trip keeps node ids). */
  ids?: boolean;
  /** Indent nested boxes (default true). */
  pretty?: boolean;
}

const GENERIC_NAMES = new Set(["Box", "Row", "Column", "Grid", "Frame", "Text", "Heading", "Link", "Button", "Image", "Icon", "Vector", "Input", "Text area", "Select", "Divider", "List", "List item", "Label", "Section", "Header", "Footer", "Main", "Nav", "Aside", "Article", "Form", "Figure", "Rectangle", "Ellipse", "Line"]);

function nodeText(node: DesignNode): string {
  return node.text ?? (node.spans ?? []).map((s) => s.text).join("");
}

function metaAttrs(node: DesignNode, opts: NodeHtmlOptions): string {
  let out = "";
  if (opts.ids) out += ` data-id="${escapeAttr(node.id)}"`;
  const auto = node.type === "icon" ? node.icon : node.type === "image" ? snippet(node.alt ?? "") : snippet(nodeText(node));
  if (opts.ids || (!GENERIC_NAMES.has(node.name) && node.name !== auto)) out += ` data-name="${escapeAttr(node.name)}"`;
  if (node.link) {
    out += ` data-link-to="${escapeAttr(node.link.to)}"`;
    if (node.link.transition !== "push") out += ` data-link-transition="${escapeAttr(node.link.transition)}"`;
  }
  if (node.spec?.role) out += ` data-role="${escapeAttr(node.spec.role)}"`;
  if (node.spec?.action) out += ` data-action="${escapeAttr(node.spec.action)}"`;
  if (node.spec?.data) out += ` data-data="${escapeAttr(node.spec.data)}"`;
  if (node.spec?.notes) out += ` data-notes="${escapeAttr(node.spec.notes)}"`;
  if (node.component) out += ` data-component="${escapeAttr(node.component)}"`;
  if (node.shape) out += ` data-shape="${node.shape}"`;
  if (node.hidden) out += ` data-hidden="true"`;
  if (node.locked) out += ` data-locked="true"`;
  return out;
}

function styleAttr(style: DesignStyle, hidden?: boolean): string {
  const css = styleToCss(hidden ? { ...style, display: "none" } : style);
  return css ? ` style="${escapeAttr(css)}"` : "";
}

const textHtml = (text: string): string => escapeHtml(text).replace(/\n/g, "<br>");

function spanHtml(span: DesignTextSpan): string {
  const inner = textHtml(span.text);
  const style = span.style ?? {};
  const keys = Object.keys(style);
  if (span.href) return `<a href="${escapeAttr(span.href)}"${styleAttr(style)}>${inner}</a>`;
  if (!keys.length) return inner;
  if (keys.length === 1 && (style.fontWeight === "700" || style.fontWeight === "bold")) return `<strong>${inner}</strong>`;
  if (keys.length === 1 && style.fontStyle === "italic") return `<em>${inner}</em>`;
  return `<span${styleAttr(style)}>${inner}</span>`;
}

function iconHtml(node: DesignNode, meta: string): string {
  const name = node.icon ?? "help-circle";
  const inner = isDesignIcon(name) ? DESIGN_ICONS[name] : '<rect x="4" y="4" width="16" height="16" rx="3" stroke-dasharray="3 3"/>';
  const size = (dim: "width" | "height") => px(node.style[dim]) ?? 24;
  const sw = node.style.strokeWidth && /^\d+(\.\d+)?$/.test(node.style.strokeWidth) ? node.style.strokeWidth : "2";
  return `<svg data-icon="${escapeAttr(name)}"${meta} xmlns="http://www.w3.org/2000/svg" width="${size("width")}" height="${size("height")}" viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="${sw}" stroke-linecap="round" stroke-linejoin="round"${styleAttr(node.style, node.hidden)}>${inner}</svg>`;
}

function write(node: DesignNode, opts: NodeHtmlOptions, indent: string): string {
  const meta = metaAttrs(node, opts);
  const style = styleAttr(node.style, node.hidden);
  const href = node.tag === "a" && node.attrs?.href ? ` href="${escapeAttr(node.attrs.href)}"` : "";
  switch (node.type) {
    case "text": {
      const inner = node.spans?.length ? node.spans.map(spanHtml).join("") : textHtml(node.text ?? "");
      return `<${node.tag}${meta}${href}${style}>${inner}</${node.tag}>`;
    }
    case "image":
      return `<img${meta}${node.src ? ` src="${escapeAttr(node.src)}"` : ""} alt="${escapeAttr(node.alt ?? "")}"${style}>`;
    case "icon":
      return iconHtml(node, meta);
    case "svg": {
      const svg = node.svg ?? '<svg xmlns="http://www.w3.org/2000/svg"></svg>';
      return svg.replace(/^<svg\b/, `<svg${meta}${style}`);
    }
    case "input": {
      const a = node.attrs ?? {};
      const ph = a.placeholder ? ` placeholder="${escapeAttr(a.placeholder)}"` : "";
      if (node.tag === "textarea") return `<textarea${meta}${ph}${style}>${escapeHtml(a.value ?? "")}</textarea>`;
      if (node.tag === "select") return `<select${meta}${style}><option>${escapeHtml(a.value ?? a.placeholder ?? "")}</option></select>`;
      const type = a.inputType && a.inputType !== "text" ? ` type="${escapeAttr(a.inputType)}"` : "";
      return `<input${meta}${type}${ph}${a.value ? ` value="${escapeAttr(a.value)}"` : ""}${style}>`;
    }
    default: {
      if (node.tag === "hr") return `<hr${meta}${style}>`;
      const kids = node.children ?? [];
      if (!kids.length) return `<${node.tag}${meta}${href}${style}>${node.text ? textHtml(node.text) : ""}</${node.tag}>`;
      const pretty = opts.pretty !== false;
      const inner = indent + "  ";
      const body = kids.map((k) => (pretty ? `\n${inner}` : "") + write(k, opts, inner)).join("");
      return `<${node.tag}${meta}${href}${style}>${body}${pretty ? `\n${indent}` : ""}</${node.tag}>`;
    }
  }
}

/** A node (and its subtree) as HTML: inline styles, the design meta as data-* attributes, icons as inline <svg>. */
export function nodeToHtml(node: DesignNode, opts: NodeHtmlOptions = {}): string {
  return write(node, opts, "");
}

export interface FrameHtmlOptions extends NodeHtmlOptions {
  /** A full page: doctype, viewport at the frame width, fonts, the reset (default false: the root element only). */
  document?: boolean;
}

/**
 * A frame as HTML: its root element (data-name, data-screen-id, data-platform, data-device… carry the frame's meta)
 * with the content inside; with `document`, a standalone page that renders like the canvas.
 */
export function frameToHtml(frame: DesignFrame, opts: FrameHtmlOptions = {}): string {
  const root = frame.root;
  let meta = opts.ids ? ` data-id="${escapeAttr(frame.id)}"` : "";
  meta += ` data-name="${escapeAttr(frame.name)}" data-screen-id="${escapeAttr(frame.screenId)}" data-platform="${frame.platform}"`;
  if (frame.device) meta += ` data-device="${escapeAttr(frame.device)}"`;
  if (frame.kind !== "screen") meta += ` data-kind="${frame.kind}"`;
  if (frame.route) meta += ` data-route="${escapeAttr(frame.route)}"`;
  if (frame.appId) meta += ` data-app-id="${escapeAttr(frame.appId)}"`;
  if (frame.start) meta += ` data-start="true"`;
  if (frame.notes) meta += ` data-frame-notes="${escapeAttr(frame.notes)}"`;
  const pretty = opts.pretty !== false;
  const kids = root.children ?? [];
  const body = kids.map((k) => (pretty ? "\n  " : "") + write(k, opts, "  ")).join("");
  const style = styleAttr({ ...root.style, width: `${frame.width}px`, height: `${frame.height}px` });
  const element = `<${root.tag}${meta}${style}>${body}${pretty && kids.length ? "\n" : ""}</${root.tag}>`;
  if (!opts.document) return element;
  // The reset's default font too, so text without a font of its own renders as on the canvas.
  const fonts = googleFontsHref([...new Set([DESIGN_DEFAULT_FONT, ...fontFamiliesOf(root)])]);
  const head = [
    '<meta charset="utf-8">',
    `<meta name="viewport" content="width=${Math.round(frame.width)}, initial-scale=1">`,
    `<title>${escapeHtml(frame.name)}</title>`,
    ...(fonts ? ['<link rel="preconnect" href="https://fonts.googleapis.com">', '<link rel="preconnect" href="https://fonts.gstatic.com" crossorigin>', `<link rel="stylesheet" href="${escapeAttr(fonts)}">`] : []),
    `<style>\n${DESIGN_RESET_CSS}\n</style>`,
  ];
  return `<!doctype html>\n<html lang="en">\n<head>\n${head.join("\n")}\n</head>\n<body>\n${element}\n</body>\n</html>\n`;
}
