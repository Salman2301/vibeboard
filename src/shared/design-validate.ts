// Checks and normalises what clients send to the design canvas (docs/plans/design-canvas.md, decision 7): frames,
// node trees, inline styles and SVG markup. Unknown properties are dropped, hostile values (script URLs, expression(),
// markup in styles, event handlers in SVG) are dropped or refused, and limits from design.ts are enforced. Also holds
// the small markup tokenizer and CSS declaration parser that sanitizeSvg and the HTML parser (design-html.ts) share.
// Pure: no Node imports (the web app uses it too).
import {
  DEFAULT_TAG,
  DESIGN_DEVICES,
  DESIGN_FRAME_KINDS,
  DESIGN_NODE_TYPES,
  DESIGN_PLATFORMS,
  DESIGN_STYLE_PROPS,
  DESIGN_TAGS_BY_TYPE,
  DESIGN_TRANSITIONS,
  FRAME_ID_PATTERN,
  MAX_CANVAS_COORD,
  MAX_DATA_URL,
  MAX_DEPTH,
  MAX_FRAME_SIZE,
  MAX_NAME,
  MAX_NODES_PER_FRAME,
  MAX_NOTES,
  MAX_STYLE_VALUE,
  MAX_SVG,
  MAX_TEXT,
  MIN_FRAME_SIZE,
  NODE_ID_PATTERN,
  SCREEN_ID_PATTERN,
  defaultDevice,
  designDevice,
  newDesignId,
  screenIdFrom,
  toPx,
  type DesignFrameInput,
  type DesignFrameKind,
  type DesignLink,
  type DesignNode,
  type DesignNodeType,
  type DesignPlatform,
  type DesignSpec,
  type DesignStyle,
  type DesignStyleProp,
  type DesignTag,
  type DesignTextSpan,
} from "./design.ts";

// ---------------------------------------------------------------- errors

/** A client sent something the canvas cannot take. `code` is a stable slug; the daemon answers 400 with it. */
export class DesignValidationError extends Error {
  code: string;
  constructor(message: string, code = "invalid_design") {
    super(message);
    this.name = "DesignValidationError";
    this.code = code;
  }
}

const fail = (message: string, code?: string): never => {
  throw new DesignValidationError(message, code);
};

// ---------------------------------------------------------------- entities

const NAMED_ENTITIES: Record<string, string> = {
  amp: "&", lt: "<", gt: ">", quot: '"', apos: "'", nbsp: "\u00a0", copy: "©", reg: "®", trade: "™",
  hellip: "…", mdash: "—", ndash: "–", lsquo: "‘", rsquo: "’", ldquo: "“", rdquo: "”", sbquo: "‚", bdquo: "„",
  bull: "•", middot: "·", times: "×", divide: "÷", deg: "°", euro: "€", pound: "£", yen: "¥", cent: "¢",
  laquo: "«", raquo: "»", lsaquo: "‹", rsaquo: "›", larr: "←", rarr: "→", uarr: "↑", darr: "↓", harr: "↔",
  check: "✓", cross: "✗", starf: "★", star: "☆", hearts: "♥", plusmn: "±", minus: "−", frac12: "½", frac14: "¼",
  frac34: "¾", para: "¶", sect: "§", ensp: "\u2002", emsp: "\u2003", thinsp: "\u2009", zwj: "\u200d", zwnj: "\u200c",
  shy: "\u00ad", iexcl: "¡", iquest: "¿", prime: "′", Prime: "″", infin: "∞", le: "≤", ge: "≥", ne: "≠", asymp: "≈",
  sup2: "²", sup3: "³", micro: "µ", dagger: "†", Dagger: "‡", permil: "‰", loz: "◊", spades: "♠", clubs: "♣", diams: "♦",
  rArr: "⇒", lArr: "⇐", hArr: "⇔", crarr: "↵", eacute: "é", egrave: "è", aacute: "á", agrave: "à", oacute: "ó",
  uacute: "ú", iacute: "í", ntilde: "ñ", ccedil: "ç", uuml: "ü", ouml: "ö", auml: "ä", szlig: "ß", Eacute: "É",
};
/** Named entities a browser also decodes without the trailing semicolon. */
const LEGACY_ENTITIES = new Set(["amp", "lt", "gt", "quot", "nbsp", "copy", "reg"]);

/** Text with HTML character references decoded (numeric ones and the common named ones). Unknown names stay as written. */
export function decodeEntities(text: string): string {
  if (!text.includes("&")) return text;
  return text.replace(/&(#[0-9]{1,8}|#[xX][0-9a-fA-F]{1,7}|[A-Za-z][A-Za-z0-9]{1,31})(;?)/g, (whole, body: string, semi: string) => {
    if (body[0] === "#") {
      const code = body[1] === "x" || body[1] === "X" ? parseInt(body.slice(2), 16) : parseInt(body.slice(1), 10);
      if (!Number.isFinite(code) || code <= 0 || code > 0x10ffff || (code >= 0xd800 && code <= 0xdfff)) return "\ufffd";
      return String.fromCodePoint(code);
    }
    const value = NAMED_ENTITIES[body];
    if (value === undefined || (!semi && !LEGACY_ENTITIES.has(body))) return whole;
    return value;
  });
}

/** Text safe inside an HTML element. */
export const escapeHtml = (text: string): string => text.replace(/&/g, "&amp;").replace(/</g, "&lt;").replace(/>/g, "&gt;");

/** Text safe inside a double-quoted HTML attribute. */
export const escapeAttr = (text: string): string => text.replace(/&/g, "&amp;").replace(/"/g, "&quot;").replace(/</g, "&lt;").replace(/>/g, "&gt;");

// ---------------------------------------------------------------- the markup tokenizer

/** A token of HTML or SVG markup. Names are lower-cased in `name` and kept as written in `rawName`. */
export type MarkupToken =
  | { kind: "start"; name: string; rawName: string; attrs: [string, string][]; selfClosing: boolean; start: number; end: number }
  | { kind: "end"; name: string; start: number; end: number }
  | { kind: "text"; text: string };

/** Elements whose content is not markup: script and style (dropped by every caller), textarea and title (text). */
const RAW_TEXT = new Set(["script", "style", "textarea", "title", "noscript", "template", "xmp", "iframe", "noembed", "noframes"]);
/** Raw-text elements whose content is text with entities (the others are code and stay as written). */
const RCDATA = new Set(["textarea", "title"]);

const TAG_NAME = /[A-Za-z][^\s/>\0]*/y;
const ATTR_NAME = /[^\s/>"'=\0][^\s/>"'=\0]*/y;
const UNQUOTED = /[^\s>]*/y;
const SPACE = /[\s/]*/y;
const WS = /\s*/y;

function readAt(re: RegExp, src: string, at: number): string {
  re.lastIndex = at;
  const m = re.exec(src);
  return m ? m[0] : "";
}

/**
 * Tokens of an HTML (or SVG) source, tolerant like a browser's tokenizer: comments, doctypes, CDATA and processing
 * instructions are skipped, attributes may be unquoted or valueless, a lone "<" is text, and the content of script,
 * style, textarea and the like is one text token. Text and attribute values come entity-decoded.
 */
export function tokenizeMarkup(src: string): MarkupToken[] {
  const out: MarkupToken[] = [];
  const n = src.length;
  let i = 0;
  const text = (s: string) => {
    if (s) out.push({ kind: "text", text: decodeEntities(s) });
  };
  while (i < n) {
    const lt = src.indexOf("<", i);
    if (lt < 0) {
      text(src.slice(i));
      break;
    }
    if (lt > i) text(src.slice(i, lt));
    const next = src[lt + 1];
    if (src.startsWith("<!--", lt)) {
      const end = src.indexOf("-->", lt + 4);
      i = end < 0 ? n : end + 3;
      continue;
    }
    if (src.startsWith("<![CDATA[", lt)) {
      const end = src.indexOf("]]>", lt + 9);
      out.push({ kind: "text", text: src.slice(lt + 9, end < 0 ? n : end) });
      i = end < 0 ? n : end + 3;
      continue;
    }
    if (next === "!" || next === "?") {
      const end = src.indexOf(">", lt + 2);
      i = end < 0 ? n : end + 1;
      continue;
    }
    if (next === "/") {
      const name = readAt(TAG_NAME, src, lt + 2);
      const end = src.indexOf(">", lt + 2);
      if (!name) {
        // "</>" or "</ 3": a bogus comment in HTML; skip it.
        i = end < 0 ? n : end + 1;
        continue;
      }
      out.push({ kind: "end", name: name.toLowerCase(), start: lt, end: end < 0 ? n : end + 1 });
      i = end < 0 ? n : end + 1;
      continue;
    }
    const rawName = next && /[A-Za-z]/.test(next) ? readAt(TAG_NAME, src, lt + 1) : "";
    if (!rawName) {
      text("<");
      i = lt + 1;
      continue;
    }
    // Attributes.
    let j = lt + 1 + rawName.length;
    const attrs: [string, string][] = [];
    let selfClosing = false;
    let closed = false;
    while (j < n) {
      const space = readAt(SPACE, src, j);
      if (space.endsWith("/") && src[j + space.length] === ">") selfClosing = true;
      j += space.length;
      if (j >= n) break;
      if (src[j] === ">") {
        closed = true;
        j++;
        break;
      }
      let attrName = readAt(ATTR_NAME, src, j);
      if (!attrName) {
        // A stray quote or "=": skip one character.
        j++;
        continue;
      }
      j += attrName.length;
      j += readAt(WS, src, j).length;
      let value = "";
      if (src[j] === "=") {
        j++;
        j += readAt(WS, src, j).length;
        const q = src[j];
        if (q === '"' || q === "'") {
          const end = src.indexOf(q, j + 1);
          value = src.slice(j + 1, end < 0 ? n : end);
          j = end < 0 ? n : end + 1;
        } else {
          value = readAt(UNQUOTED, src, j);
          j += value.length;
        }
      }
      attrName = attrName.trim();
      if (attrName && !attrs.some(([a]) => a.toLowerCase() === attrName.toLowerCase())) attrs.push([attrName, decodeEntities(value)]);
    }
    if (!closed) break; // an unterminated tag at the end: dropped, as a browser does.
    const name = rawName.toLowerCase();
    out.push({ kind: "start", name, rawName, attrs, selfClosing, start: lt, end: j });
    i = j;
    if (RAW_TEXT.has(name) && !selfClosing) {
      const close = new RegExp(`</${name}[\\s/>]`, "ig");
      close.lastIndex = j;
      const m = close.exec(src);
      const contentEnd = m ? m.index : n;
      const content = src.slice(j, contentEnd);
      if (content) out.push({ kind: "text", text: RCDATA.has(name) ? decodeEntities(content) : content });
      const closeEnd = m ? src.indexOf(">", m.index) : -1;
      out.push({ kind: "end", name, start: contentEnd, end: closeEnd < 0 ? n : closeEnd + 1 });
      i = closeEnd < 0 ? n : closeEnd + 1;
    }
  }
  return out;
}

// ---------------------------------------------------------------- CSS declarations

/**
 * "color: red; background: url(data:image/png;base64,…)" → [["color", "red"], ["background", "url(…)"]], names
 * lower-cased. Semicolons inside parentheses or quotes do not split; declarations without a colon are skipped.
 */
export function parseCssDeclarations(css: string): [string, string][] {
  const out: [string, string][] = [];
  let depth = 0;
  let quote = "";
  let start = 0;
  const push = (end: number) => {
    const decl = css.slice(start, end);
    const colon = decl.indexOf(":");
    if (colon > 0) {
      const name = decl.slice(0, colon).trim().toLowerCase();
      const value = decl.slice(colon + 1).trim();
      if (name && value) out.push([name, value]);
    }
    start = end + 1;
  };
  for (let k = 0; k < css.length; k++) {
    const c = css[k];
    if (quote) {
      if (c === quote) quote = "";
      else if (c === "\\") k++;
    } else if (c === '"' || c === "'") quote = c;
    else if (c === "(") depth++;
    else if (c === ")") depth = Math.max(0, depth - 1);
    else if (c === ";" && depth === 0) push(k);
  }
  push(css.length);
  return out;
}

/** "background-color" → "backgroundColor"; "-webkit-x" → "WebkitX". */
export const cssToCamel = (name: string): string => name.trim().replace(/^-ms-/, "ms-").replace(/-([a-z])/g, (_, c: string) => c.toUpperCase());

/** "backgroundColor" → "background-color"; "WebkitX" → "-webkit-x". */
export const camelToCss = (name: string): string => name.replace(/[A-Z]/g, (c) => `-${c.toLowerCase()}`).replace(/^ms-/, "-ms-");

// ---------------------------------------------------------------- URLs

/** /api/p/<project>/attachments/<id>: a project attachment (an uploaded image). */
const ATTACHMENT_URL = /^\/api\/p\/[A-Za-z0-9_-]{1,80}\/attachments\/[A-Za-z0-9_.-]{1,120}$/;
const DATA_IMAGE = /^data:image\/(png|jpe?g|gif|webp|avif|bmp|svg\+xml)(;[a-z0-9=._-]+)*(;base64)?,[A-Za-z0-9+/=%._~!$&'()*,;:@?-]*$/i;

/**
 * An image source the canvas may load: http(s), data:image/* (at most MAX_DATA_URL characters) or a project
 * attachment URL. The URL trimmed, or null when it is anything else.
 */
export function safeImageUrl(value: unknown): string | null {
  if (typeof value !== "string") return null;
  const url = value.trim();
  if (!url || /[\s"'<>\\`]/.test(url.replace(/^data:[^,]*,/, ""))) return null;
  if (/^https?:\/\/[^/\s]+/i.test(url)) return url.length <= 4000 ? url : null;
  if (/^data:/i.test(url)) return url.length <= MAX_DATA_URL && DATA_IMAGE.test(url) ? url : null;
  if (ATTACHMENT_URL.test(url)) return url;
  return null;
}

/** A link target a design may carry (spans and anchors): http(s), mailto:, tel:, a fragment or a site path. */
export function safeHref(value: unknown): string | null {
  if (typeof value !== "string") return null;
  const href = value.trim();
  if (!href || href.length > 2000 || /[\s"'<>\\`\0-\x1f]/.test(href)) return null;
  if (/^(https?:\/\/|mailto:|tel:)/i.test(href)) return href;
  if (/^[#/?]/.test(href) && !href.startsWith("//")) return href;
  return null;
}

// ---------------------------------------------------------------- styles

const STYLE_PROPS = new Set<string>(DESIGN_STYLE_PROPS);
/** Numbers given for these stay unitless; numbers for any other property become px. */
const UNITLESS = new Set(["zIndex", "opacity", "flexGrow", "flexShrink", "order", "fontWeight", "lineHeight", "flex", "aspectRatio"]);
/** Functions that load resources or run code without url(): never allowed. */
const BANNED_FUNCTIONS = /(^|[^a-z-])(expression|image-set|-webkit-image-set|image|cross-fade|-webkit-cross-fade|element|-moz-element|src|paint)\s*\(/i;
const BANNED_WORDS = /javascript:|vbscript:|livescript:|-moz-binding|behavior\s*:|@import|<\/?|\\/i;

/**
 * A CSS value with every url(…) checked: image sources (http(s), data:image, project attachments) for `images`,
 * only local references url(#id) for `fragments`. Returns the value with each url rewritten as url("…"), or null
 * when the value is hostile or malformed (markup, escapes, comments, script URLs, expression(), braces, a semicolon
 * outside a url, !important).
 */
export function safeCssValue(raw: string, urls: "images" | "fragments" = "images"): string | null {
  if (raw.includes("\u0001")) return null;
  let value = raw.replace(/\s+/g, " ").trim();
  if (!value) return null;
  // The urls first: a data URL may hold ";" and "," that are fine there.
  const found: string[] = [];
  let bad = false;
  value = value.replace(/url\(\s*(?:"([^"]*)"|'([^']*)'|([^)"'\s]*))\s*\)/gi, (_m, dq?: string, sq?: string, bare?: string) => {
    const url = (dq ?? sq ?? bare ?? "").trim();
    const ok = urls === "fragments" ? (/^#[A-Za-z_][\w.:-]{0,120}$/.test(url) ? url : null) : safeImageUrl(url);
    if (!ok) bad = true;
    found.push(ok ?? "");
    return `\u0001${found.length - 1}\u0001`;
  });
  if (bad) return null;
  if (value.length > MAX_STYLE_VALUE) return null;
  if (/url\s*\(/i.test(value) || /[;{}!<>"\\\0\u0002-\u001f`]/.test(value.replace(/"[^"\\<>]*"/g, "")) || value.includes("/*")) return null;
  if (BANNED_FUNCTIONS.test(value) || BANNED_WORDS.test(value)) return null;
  // Quotes must pair (font names); a stray one could end an attribute.
  if ((value.match(/"/g)?.length ?? 0) % 2 || (value.match(/'/g)?.length ?? 0) % 2) return null;
  return value.replace(/\u0001(\d+)\u0001/g, (_m, k: string) => `url("${found[Number(k)]}")`);
}

/** The words of a CSS value split on spaces outside parentheses ("calc(100% - 8px) 0" → two words). */
function cssWords(value: string): string[] {
  const out: string[] = [];
  let depth = 0;
  let word = "";
  for (const ch of value) {
    if (ch === "(") depth++;
    else if (ch === ")") depth = Math.max(0, depth - 1);
    if (depth === 0 && /\s/.test(ch)) {
      if (word) out.push(word);
      word = "";
    } else word += ch;
  }
  if (word) out.push(word);
  return out;
}

const INSET_SIDES = ["top", "right", "bottom", "left"] as const;

/** The four sides of an inset shorthand ("0", "8px 16px", "0 auto 0 0"), in CSS order; null for more than four values. */
function insetSides(value: string): [string, string, string, string] | null {
  const words = cssWords(value);
  if (words.length < 1 || words.length > 4) return null;
  const [top, right = top, bottom = top, left = right] = words;
  return [top, right, bottom, left];
}

/**
 * Only the whitelisted properties (DESIGN_STYLE_PROPS, camelCase; kebab-case keys are accepted and converted) with
 * safe values (safeCssValue). Numbers become px (unitless for opacity, zIndex, flex, fontWeight, lineHeight…). The
 * inset shorthand becomes top, right, bottom and left (a later property wins, as in CSS). Never throws: what is not
 * allowed is left out.
 */
export function sanitizeStyle(input: unknown): DesignStyle {
  const out: DesignStyle = {};
  if (!input || typeof input !== "object" || Array.isArray(input)) return out;
  for (const [rawKey, rawValue] of Object.entries(input as Record<string, unknown>)) {
    const key = rawKey.includes("-") ? cssToCamel(rawKey) : rawKey;
    if (key === "inset") {
      const whole = typeof rawValue === "number" ? (Number.isFinite(rawValue) ? toPx(rawValue) : null) : typeof rawValue === "string" ? safeCssValue(rawValue) : null;
      const sides = whole === null ? null : insetSides(whole);
      if (sides) {
        INSET_SIDES.forEach((side, i) => {
          const value = safeCssValue(sides[i]);
          if (value !== null) out[side] = value;
        });
      }
      continue;
    }
    if (!STYLE_PROPS.has(key)) continue;
    let value: string | null = null;
    if (typeof rawValue === "number") {
      if (Number.isFinite(rawValue)) value = UNITLESS.has(key) ? String(rawValue) : toPx(rawValue);
    } else if (typeof rawValue === "string") value = safeCssValue(rawValue);
    if (value !== null) out[key as DesignStyleProp] = value;
  }
  return out;
}

/** A style from a CSS declaration list ("color: red; font-size: 14px"), sanitized. */
export function styleFromCss(css: string): DesignStyle {
  const obj: Record<string, string> = {};
  for (const [name, value] of parseCssDeclarations(css)) obj[cssToCamel(name)] = value;
  return sanitizeStyle(obj);
}

/** A style as a CSS declaration list ("color: red; font-size: 14px"), in the style's key order. */
export function styleToCss(style: DesignStyle): string {
  return Object.entries(style)
    .filter(([, v]) => typeof v === "string" && v !== "")
    .map(([k, v]) => `${camelToCss(k)}: ${v}`)
    .join("; ");
}

// ---------------------------------------------------------------- SVG

/** SVG elements kept (lower-case → canonical). Everything else is dropped with its content. */
const SVG_ELEMENTS = new Map(
  [
    "svg", "g", "path", "circle", "ellipse", "rect", "line", "polyline", "polygon", "defs", "linearGradient", "radialGradient",
    "stop", "clipPath", "mask", "pattern", "title", "desc", "text", "tspan", "symbol", "filter", "feGaussianBlur", "feOffset",
    "feBlend", "feFlood", "feComposite", "feMerge", "feMergeNode", "feColorMatrix", "feDropShadow", "feMorphology",
  ].map((e) => [e.toLowerCase(), e]),
);
/** SVG attributes kept (lower-case → canonical): geometry and presentation only. */
const SVG_ATTRS = new Map(
  [
    "xmlns", "viewBox", "preserveAspectRatio", "width", "height", "x", "y", "x1", "y1", "x2", "y2", "cx", "cy", "r", "rx", "ry", "fx", "fy",
    "d", "points", "pathLength", "transform", "fill", "fill-opacity", "fill-rule", "clip-rule", "stroke", "stroke-width",
    "stroke-linecap", "stroke-linejoin", "stroke-dasharray", "stroke-dashoffset", "stroke-miterlimit", "stroke-opacity",
    "opacity", "color", "display", "visibility", "vector-effect", "shape-rendering", "offset", "stop-color", "stop-opacity",
    "gradientUnits", "gradientTransform", "spreadMethod", "patternUnits", "patternContentUnits", "patternTransform",
    "clipPathUnits", "maskUnits", "maskContentUnits", "id", "clip-path", "mask", "filter", "href", "font-size", "font-family",
    "font-weight", "font-style", "text-anchor", "dominant-baseline", "letter-spacing", "dx", "dy", "rotate", "textLength",
    "stdDeviation", "in", "in2", "result", "mode", "values", "type", "flood-color", "flood-opacity", "operator", "k1", "k2",
    "k3", "k4", "radius", "filterUnits", "primitiveUnits", "aria-hidden", "aria-label", "role", "focusable", "style",
  ].map((a) => [a.toLowerCase(), a]),
);
/** The SVG element and attribute names sanitizeSvg keeps, lower-case (the canvas checks its DOM pass against them). */
export const SVG_ELEMENT_NAMES: ReadonlySet<string> = new Set(SVG_ELEMENTS.keys());
export const SVG_ATTRIBUTE_NAMES: ReadonlySet<string> = new Set(SVG_ATTRS.keys());
const SVG_STYLE_PROPS = new Set([
  "fill", "fill-opacity", "fill-rule", "stroke", "stroke-width", "stroke-linecap", "stroke-linejoin", "stroke-dasharray",
  "stroke-dashoffset", "stroke-opacity", "opacity", "stop-color", "stop-opacity", "color", "display", "visibility",
  "font-size", "font-family", "font-weight", "font-style", "text-anchor", "letter-spacing", "mix-blend-mode", "clip-path", "mask", "filter",
]);
const SVG_TEXT_ELEMENTS = new Set(["text", "tspan", "title", "desc"]);
const SVG_NS = "http://www.w3.org/2000/svg";
const MAX_SVG_ELEMENTS = 20_000;

function svgAttrValue(name: string, value: string): string | null {
  const v = value.trim();
  if (v.length > MAX_SVG) return null;
  if (name === "xmlns") return SVG_NS;
  if (name === "href") return /^#[A-Za-z_][\w.:-]{0,120}$/.test(v) ? v : null;
  if (name === "style") {
    const kept: string[] = [];
    for (const [prop, val] of parseCssDeclarations(v)) {
      if (!SVG_STYLE_PROPS.has(prop)) continue;
      const safe = safeCssValue(val, "fragments");
      if (safe !== null) kept.push(`${prop}: ${safe}`);
    }
    return kept.length ? kept.join("; ") : null;
  }
  if (name === "d" || name === "points" || name === "values") return /^[\d\s.,eE+\-a-zA-Z;]*$/.test(v) && !/script/i.test(v) ? v : null;
  if (/url\s*\(/i.test(v)) return safeCssValue(v, "fragments");
  if (v.length > MAX_STYLE_VALUE || /javascript:|vbscript:|data:|[<>`\\]/i.test(v)) return null;
  return v;
}

/**
 * One <svg> element with only geometric and presentation elements and attributes: no script, foreignObject, image,
 * use, animation, event handlers, external references or CSS beyond presentation properties. Text is escaped. Throws
 * DesignValidationError when the markup is larger than MAX_SVG or holds no <svg> element.
 */
export function sanitizeSvg(markup: unknown): string {
  if (typeof markup !== "string") return fail("svg must be a string of <svg> markup", "invalid_svg");
  if (markup.length > MAX_SVG) return fail(`The svg is larger than ${MAX_SVG} characters`, "too_large");
  const tokens = tokenizeMarkup(markup);
  let out = "";
  const stack: string[] = [];
  let skip = 0; // depth inside a dropped element
  let skipName = "";
  let rootDone = false;
  let elements = 0;
  for (const t of tokens) {
    if (rootDone) break;
    if (t.kind === "start") {
      if (skip) {
        if (t.name === skipName && !t.selfClosing) skip++;
        continue;
      }
      const canonical = SVG_ELEMENTS.get(t.name);
      const isRoot = stack.length === 0;
      if (isRoot && t.name !== "svg") continue; // anything before the root svg
      if (!canonical || stack.length >= MAX_DEPTH || ++elements > MAX_SVG_ELEMENTS) {
        if (!t.selfClosing) {
          skip = 1;
          skipName = t.name;
        }
        continue;
      }
      let attrs = "";
      const written = new Set<string>(); // href and xlink:href are one attribute: never write it twice
      for (const [rawAttr, value] of t.attrs) {
        const lower = rawAttr.toLowerCase();
        const attr = SVG_ATTRS.get(lower === "xlink:href" ? "href" : lower);
        if (!attr || written.has(attr)) continue;
        written.add(attr);
        const safe = svgAttrValue(attr, value);
        if (safe !== null) attrs += ` ${attr}="${escapeAttr(safe)}"`;
      }
      if (isRoot && !attrs.includes(" xmlns=")) attrs = ` xmlns="${SVG_NS}"${attrs}`;
      if (t.selfClosing) {
        out += `<${canonical}${attrs}/>`;
        if (isRoot) rootDone = true;
      } else {
        out += `<${canonical}${attrs}>`;
        stack.push(canonical);
      }
    } else if (t.kind === "end") {
      if (skip) {
        if (t.name === skipName) skip--;
        continue;
      }
      const at = stack.map((s) => s.toLowerCase()).lastIndexOf(t.name);
      if (at < 0) continue;
      while (stack.length > at) out += `</${stack.pop()}>`;
      if (stack.length === 0) rootDone = true;
    } else if (!skip && stack.length && SVG_TEXT_ELEMENTS.has((stack[stack.length - 1] as string).toLowerCase())) {
      out += escapeHtml(t.text);
    }
  }
  while (stack.length) out += `</${stack.pop()}>`;
  if (!out.startsWith("<svg")) return fail("The svg markup has no <svg> element", "invalid_svg");
  return out;
}

// ---------------------------------------------------------------- nodes

const INPUT_TYPES = new Set(["text", "email", "password", "number", "search", "tel", "url", "date", "time", "datetime-local", "month", "week", "checkbox", "radio", "range", "color", "file", "submit", "button"]);
const ICON_NAME = /^[a-z0-9][a-z0-9-]{0,39}$/;
const MAX_ATTR = 1000;
const MAX_SPANS = 2000;

const isObject = (v: unknown): v is Record<string, unknown> => !!v && typeof v === "object" && !Array.isArray(v);

/** A one-line name: trimmed, control characters removed, at most MAX_NAME characters. */
export function cleanName(value: unknown, fallback: string): string {
  if (typeof value !== "string") return fallback;
  const name = value.replace(/[\0-\x1f\x7f]+/g, " ").replace(/\s+/g, " ").trim().slice(0, MAX_NAME).trim();
  return name || fallback;
}

/** Free text (notes, specs): control characters other than newlines and tabs removed; longer than `max` refused. */
function cleanText(value: unknown, max: number, what: string): string {
  if (typeof value !== "string") return "";
  if (value.length > max) fail(`${what} is longer than ${max} characters`, "too_large");
  return value.replace(/\r\n?/g, "\n").replace(/[\0-\x08\x0b\x0c\x0e-\x1f\x7f]/g, "");
}

/** A Build annotation with its empty fields left out; null when nothing is left. */
export function sanitizeSpec(input: unknown): DesignSpec | null {
  if (!isObject(input)) return null;
  const spec: DesignSpec = {};
  const role = typeof input.role === "string" ? cleanName(input.role, "") : "";
  if (role) spec.role = role;
  for (const key of ["action", "data", "notes"] as const) {
    const text = cleanText(input[key], MAX_NOTES, `spec.${key}`).trim();
    if (text) spec[key] = text;
  }
  return Object.keys(spec).length ? spec : null;
}

/** A prototype link: to a frame id or "back", with a known transition (default push); null when not a link. */
export function sanitizeLink(input: unknown): DesignLink | null {
  if (!isObject(input) || typeof input.to !== "string") return null;
  const to = input.to.trim();
  if (to !== "back" && !FRAME_ID_PATTERN.test(to)) return null;
  const transition = (DESIGN_TRANSITIONS as readonly unknown[]).includes(input.transition) ? (input.transition as DesignLink["transition"]) : "push";
  return { to, transition };
}

function sanitizeSpans(input: unknown): DesignTextSpan[] | undefined {
  if (!Array.isArray(input)) return undefined;
  if (input.length > MAX_SPANS) fail(`A text has more than ${MAX_SPANS} spans`, "too_large");
  const spans: DesignTextSpan[] = [];
  let total = 0;
  for (const raw of input) {
    if (!isObject(raw) || typeof raw.text !== "string") continue;
    total += raw.text.length;
    if (total > MAX_TEXT) fail(`A text is longer than ${MAX_TEXT} characters`, "too_large");
    const span: DesignTextSpan = { text: cleanText(raw.text, MAX_TEXT, "text") };
    const style = sanitizeStyle(raw.style);
    if (Object.keys(style).length) span.style = style;
    const href = safeHref(raw.href);
    if (href) span.href = href;
    spans.push(span);
  }
  return spans;
}

export interface SanitizeNodeOptions {
  /** Ids already used in the frame: a node whose id is in it (or that has none) gets a fresh id; ids are added. */
  ids?: Set<string>;
  /** Nodes counted so far in the frame (MAX_NODES_PER_FRAME); shared across calls for one frame. */
  count?: { n: number };
  /** Depth of this node in its frame (the root is 0). */
  depth?: number;
}

interface NodeState {
  ids: Set<string>;
  count: { n: number };
}

function nodeAt(input: unknown, depth: number, state: NodeState, rootId: string | null): DesignNode {
  if (!isObject(input)) return fail("A node must be an object", "invalid_node");
  if (depth > MAX_DEPTH) fail(`The tree is deeper than ${MAX_DEPTH} levels`, "too_deep");
  if (++state.count.n > MAX_NODES_PER_FRAME) fail(`A frame has more than ${MAX_NODES_PER_FRAME} nodes`, "too_many_nodes");
  const type = input.type as DesignNodeType;
  if (!(DESIGN_NODE_TYPES as readonly unknown[]).includes(type)) fail(`Unknown node type ${JSON.stringify(input.type)}`, "invalid_node");

  let id: string;
  if (rootId) id = rootId;
  else if (input.id === undefined || input.id === null || input.id === "") id = newDesignId("n");
  else if (typeof input.id !== "string" || !NODE_ID_PATTERN.test(input.id)) return fail(`Invalid node id ${JSON.stringify(input.id).slice(0, 60)}`, "invalid_id");
  // A frame id below the root (a frame pasted as a node): a fresh node id.
  else id = input.id.startsWith("frm_") ? newDesignId("n") : input.id;
  while (state.ids.has(id) && !rootId) id = newDesignId("n");
  state.ids.add(id);

  const tag = (DESIGN_TAGS_BY_TYPE[type] as readonly unknown[]).includes(input.tag) ? (input.tag as DesignTag) : DEFAULT_TAG[type];
  const node: DesignNode = { id, type, name: cleanName(input.name, defaultNodeName(type, tag)), tag, style: sanitizeStyle(input.style) };

  if (type === "box") {
    const kids = Array.isArray(input.children) ? input.children : [];
    node.children = kids.map((child) => nodeAt(child, depth + 1, state, null));
    // Absolute children are placed relative to their parent box (decision 2).
    if (node.children.some((c) => c.style.position === "absolute") && (!node.style.position || node.style.position === "static")) node.style.position = "relative";
  }
  if (typeof input.text === "string" && (type === "text" || type === "box")) node.text = cleanText(input.text, MAX_TEXT, "text");
  if (type === "text") {
    const spans = sanitizeSpans(input.spans);
    if (spans && spans.length) node.spans = spans;
    if (node.text === undefined && !node.spans) node.text = "";
  }
  if (type === "image") {
    const src = safeImageUrl(input.src);
    if (src) node.src = src;
    if (typeof input.alt === "string") node.alt = cleanText(input.alt, MAX_ATTR, "alt");
  }
  if (type === "icon") node.icon = typeof input.icon === "string" && ICON_NAME.test(input.icon) ? input.icon : "help-circle";
  if (type === "svg") node.svg = sanitizeSvg(input.svg);
  if (isObject(input.attrs)) {
    const a = input.attrs;
    const attrs: NonNullable<DesignNode["attrs"]> = {};
    if (type === "input") {
      if (typeof a.placeholder === "string") attrs.placeholder = cleanText(a.placeholder, MAX_ATTR, "placeholder");
      if (typeof a.value === "string") attrs.value = cleanText(a.value, MAX_TEXT, "value");
      if (typeof a.inputType === "string" && INPUT_TYPES.has(a.inputType)) attrs.inputType = a.inputType;
    }
    const href = safeHref(a.href);
    if (href && tag === "a") attrs.href = href;
    if (Object.keys(attrs).length) node.attrs = attrs;
  }
  if (input.shape === "rect" || input.shape === "ellipse" || input.shape === "line") node.shape = input.shape;
  if (input.hidden === true) node.hidden = true;
  if (input.locked === true) node.locked = true;
  const link = sanitizeLink(input.link);
  if (link) node.link = link;
  const spec = sanitizeSpec(input.spec);
  if (spec) node.spec = spec;
  if (typeof input.component === "string") {
    const component = cleanName(input.component, "");
    if (component) node.component = component;
  }
  return node;
}

/** The layer name a node gets when it has none. */
export function defaultNodeName(type: DesignNodeType, tag: DesignTag): string {
  switch (type) {
    case "text":
      return /^h[1-6]$/.test(tag) ? "Heading" : tag === "a" ? "Link" : tag === "button" ? "Button" : "Text";
    case "image":
      return "Image";
    case "icon":
      return "Icon";
    case "svg":
      return "Vector";
    case "input":
      return tag === "textarea" ? "Text area" : tag === "select" ? "Select" : "Input";
    default:
      return BOX_NAMES[tag] ?? "Box";
  }
}
const BOX_NAMES: Partial<Record<DesignTag, string>> = {
  section: "Section", header: "Header", footer: "Footer", main: "Main", nav: "Nav", aside: "Aside", article: "Article",
  form: "Form", figure: "Figure", ul: "List", ol: "List", li: "List item", button: "Button", a: "Link", label: "Label", hr: "Divider",
};

/**
 * A node tree checked and normalised: known types and tags (an unknown tag becomes the type's default), whitelisted
 * styles, safe URLs and SVG, unknown properties dropped. Missing or repeated ids get fresh ones. Throws
 * DesignValidationError on a malformed node, an invalid id, or a tree beyond MAX_DEPTH / MAX_NODES_PER_FRAME.
 */
export function sanitizeNode(input: unknown, opts: SanitizeNodeOptions = {}): DesignNode {
  return nodeAt(input, opts.depth ?? 1, { ids: opts.ids ?? new Set(), count: opts.count ?? { n: 0 } }, null);
}

/** Root style properties that would move the frame's content off its frame: dropped (the frame's x/y place it). */
const ROOT_DROPPED: readonly DesignStyleProp[] = ["margin", "marginTop", "marginRight", "marginBottom", "marginLeft", "top", "right", "bottom", "left", "minWidth", "maxWidth", "minHeight", "maxHeight", "transform", "zIndex", "flex", "flexGrow", "flexShrink", "flexBasis", "alignSelf", "order"];

function finiteNumber(value: unknown): number | null {
  const n = typeof value === "string" && value.trim() !== "" ? Number(value) : value;
  return typeof n === "number" && Number.isFinite(n) ? n : null;
}

const round2 = (n: number): number => Math.round(n * 100) / 100;
const clamp = (n: number, lo: number, hi: number): number => Math.min(hi, Math.max(lo, n));

/**
 * A frame from a client, checked and normalised (the daemon adds version, timestamps, updatedBy and build): a valid
 * id (`opts.id` wins; none: a fresh one), a known kind, platform and device (unknown device: a custom size), a size
 * within MIN/MAX_FRAME_SIZE (default: the device's), coordinates within MAX_CANVAS_COORD, a SCREEN_ID_PATTERN
 * screen id (default screenIdFrom(name)), and a root box whose id is the frame id and whose width and height are
 * the frame's. Unknown properties are dropped. Throws DesignValidationError.
 */
export function sanitizeFrameInput(input: unknown, opts: { id?: string } = {}): DesignFrameInput & { id: string } {
  if (!isObject(input)) return fail("A frame must be an object", "invalid_frame");
  const rawId = opts.id ?? input.id;
  let id: string;
  if (rawId === undefined || rawId === null || rawId === "") id = newDesignId("frm");
  else if (typeof rawId !== "string" || !FRAME_ID_PATTERN.test(rawId)) return fail(`Invalid frame id ${JSON.stringify(rawId).slice(0, 60)}`, "invalid_id");
  else id = rawId;

  const name = cleanName(input.name, "Frame");
  const kind: DesignFrameKind = (DESIGN_FRAME_KINDS as readonly unknown[]).includes(input.kind) ? (input.kind as DesignFrameKind) : "screen";
  const device = typeof input.device === "string" ? designDevice(input.device) : null;
  const platform: DesignPlatform = (DESIGN_PLATFORMS as readonly unknown[]).includes(input.platform) ? (input.platform as DesignPlatform) : (device?.platform ?? "web");
  const preset = device ?? defaultDevice(platform);
  const width = round2(clamp(finiteNumber(input.width) ?? preset.width, MIN_FRAME_SIZE, MAX_FRAME_SIZE));
  const height = round2(clamp(finiteNumber(input.height) ?? preset.height, MIN_FRAME_SIZE, MAX_FRAME_SIZE));
  const x = round2(clamp(finiteNumber(input.x) ?? 0, -MAX_CANVAS_COORD, MAX_CANVAS_COORD));
  const y = round2(clamp(finiteNumber(input.y) ?? 0, -MAX_CANVAS_COORD, MAX_CANVAS_COORD));
  const screenId = typeof input.screenId === "string" && input.screenId.trim() ? (SCREEN_ID_PATTERN.test(input.screenId.trim()) ? input.screenId.trim() : screenIdFrom(input.screenId)) : screenIdFrom(name);
  const appId = typeof input.appId === "string" && /^[A-Za-z0-9._-]{1,64}$/.test(input.appId.trim()) ? input.appId.trim() : null;
  const route = typeof input.route === "string" && input.route.trim() ? cleanName(input.route, "").slice(0, 300) || null : null;
  const notes = cleanText(input.notes, MAX_NOTES, "notes");

  const state: NodeState = { ids: new Set(), count: { n: 0 } };
  let root: DesignNode;
  if (input.root === undefined || input.root === null) {
    root = { id, type: "box", name: "Frame", tag: "div", style: { position: "relative", backgroundColor: "#ffffff", overflow: "hidden" }, children: [] };
  } else {
    if (!isObject(input.root) || input.root.type !== "box") return fail("A frame's root must be a box", "invalid_frame");
    root = nodeAt(input.root, 0, state, id);
  }
  for (const prop of ROOT_DROPPED) delete root.style[prop];
  if (!root.style.position || root.style.position === "static" || root.style.position === "absolute" || root.style.position === "fixed" || root.style.position === "sticky") root.style.position = "relative";
  root.style.width = toPx(width);
  root.style.height = toPx(height);
  root.name = cleanName(root.name, "Frame");
  delete root.link;
  delete root.hidden;

  return {
    id,
    name,
    kind,
    x,
    y,
    width,
    height,
    device: device ? device.id : null,
    platform,
    screenId,
    appId,
    route,
    start: input.start === true,
    notes,
    root,
  };
}

/** True when the id is a device preset of DESIGN_DEVICES. */
export const isDesignDevice = (id: unknown): boolean => typeof id === "string" && DESIGN_DEVICES.some((d) => d.id === id);
