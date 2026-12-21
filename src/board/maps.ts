// Element maps: what a web screenshot shows, element by element (box, selector, component, styles), and
// for React dev builds the component instances behind it (owners, sources), stored content-addressed next
// to the images at <home>/projects/<id>/maps/<hash>.json.
// The shot runtime (src/runner/shot-runtime.mjs) builds them inside the user's test process; the store
// does not trust that: it validates every field and applies the privacy rules again.
import { mkdir, readFile, rename, stat, writeFile } from "node:fs/promises";
import { dirname, join } from "node:path";
import { sha256 } from "../core/util.ts";
import type { ElementMap, Id, MapComponent, MapElement, MapScroller, ShotCapture } from "../shared/types.ts";
import { isHash } from "./images.ts";

const MAX_FILE_BYTES = 8 * 1024 * 1024;
const MAX_ELEMENTS = 1500;
const MAX_STYLES = 2000;
const MAX_LINKS = 500;
const MAX_ARIA = 100_000;
const MAX_SCROLLERS = 100;
const MAX_HIDDEN = 200;
/** Mirrors src/runner/shot-runtime.mjs MAX_COMPONENTS. */
const MAX_COMPONENTS = 3000;
const MASK = "•••";

// Mirrors src/runner/shot-runtime.mjs: what production-data masking treats as personal data.
const EMAIL = /[A-Z0-9._%+-]+@[A-Z0-9-]+(?:\.[A-Z0-9-]+)*\.[A-Z]{2,}/gi;
const PHONE_LIKE = /\+?\(?\d[\d\s().-]{7,}\d/g;
const DATE_LIKE = /^\d{4}[-/.]\d{1,2}[-/.]\d{1,2}$|^\d{1,2}[-/.]\d{1,2}[-/.]\d{2,4}$/;
/** Roles that keep their text with production data: what an agent needs to act, never the records shown. */
const KEEP_TEXT_ROLES = new Set([
  "button", "link", "textbox", "searchbox", "checkbox", "radio", "combobox", "listbox", "option", "menuitem", "menuitemcheckbox",
  "menuitemradio", "tab", "switch", "slider", "spinbutton", "treeitem", "heading",
]);
/** Aria roles whose snapshot line ends in the field's value: the value is never stored. */
const VALUE_ROLES = new Set(["textbox", "searchbox", "combobox", "spinbutton", "slider"]);

export interface MapPrivacy {
  /** The run's secret values: masked wherever they show. */
  secrets?: string[];
  /** The project runs against production data: text only on interactive elements and headings, emails and phone numbers masked. */
  productionData?: boolean;
}

export class MapStore {
  private home: string;

  constructor(home: string) {
    this.home = home;
  }

  path(projectId: Id, hash: string): string {
    if (!isHash(hash)) throw new Error(`invalid map hash: ${hash}`);
    return join(this.home, "projects", projectId, "maps", `${hash}.json`);
  }

  /**
   * Store the map a run attached (`vibeboard-map:<name>` JSON at `jsonPath`): urls and links reduced to paths,
   * text redacted with the run's secrets (and trimmed further with production data). Returns its hash,
   * the page path it was taken at, the same-origin link paths and the shot's capture geometry. Throws when
   * the file is not an element map.
   */
  async store(projectId: Id, jsonPath: string, opts: MapPrivacy = {}): Promise<{ hash: string; url: string | null; links: string[]; capture: ShotCapture }> {
    const size = (await stat(jsonPath)).size;
    if (size > MAX_FILE_BYTES) throw new Error(`element map is too large (${Math.round(size / 1024)} KB)`);
    let raw: unknown;
    try {
      raw = JSON.parse(await readFile(jsonPath, "utf8"));
    } catch {
      throw new Error("element map is not JSON");
    }
    const map = sanitizeMap(raw, opts);
    const bytes = Buffer.from(JSON.stringify(map));
    const hash = sha256(bytes);
    const path = this.path(projectId, hash);
    if (!(await stat(path).then(() => true, () => false))) {
      await mkdir(dirname(path), { recursive: true });
      const tmp = `${path}.${process.pid}.${Date.now()}.tmp`;
      await writeFile(tmp, bytes);
      await rename(tmp, path);
    }
    return { hash, url: map.url, links: map.links, capture: captureOfMap(map) };
  }

  /** The stored map, or null when there is none. */
  async read(projectId: Id, hash: string): Promise<ElementMap | null> {
    try {
      return JSON.parse(await readFile(this.path(projectId, hash), "utf8")) as ElementMap;
    } catch {
      return null;
    }
  }
}

/** A shot's capture geometry from its element map (v1 maps: viewport and dpr only). */
export function captureOfMap(map: ElementMap): ShotCapture {
  return { viewport: { w: Math.round(map.viewport.w), h: Math.round(map.viewport.h) }, dpr: map.dpr, fold: map.fold ?? null, cut: map.cut ?? null, hidden: map.hidden?.count ?? null };
}

/** Elements an agent acts on or reads by: interactive ones and headings (with production data, the only ones with text). */
export function actionable(el: Pick<MapElement, "tag" | "role">): boolean {
  return KEEP_TEXT_ROLES.has(el.role ?? "") || /^h[1-6]$/.test(el.tag);
}

/**
 * What guests get: the screen, never the code behind it. An allow-list, field by field (a new map field
 * stays owner-only until it is added here): no component table, React build, source paths, component
 * names, styles or aria; the code fields every reader expects are there, empty.
 */
export function guestMap(map: ElementMap): ElementMap {
  const out: ElementMap = {
    v: map.v,
    url: map.url,
    title: map.title,
    viewport: { w: map.viewport.w, h: map.viewport.h },
    page: { w: map.page.w, h: map.page.h },
    dpr: map.dpr,
    elements: map.elements.map((e) => ({
      i: e.i,
      tag: e.tag,
      role: e.role,
      name: e.name,
      text: e.text,
      testId: e.testId,
      selector: e.selector,
      box: e.box,
      parent: e.parent,
      component: [],
      source: null,
      style: null,
    })),
    styles: [],
    links: map.links,
    aria: null,
  };
  if (map.scrollers !== undefined) out.scrollers = map.scrollers.map((s) => ({ box: s.box, selector: s.selector, down: s.down, right: s.right }));
  if (map.hidden !== undefined) out.hidden = map.hidden ? { count: map.hidden.count, selectors: map.hidden.selectors } : null;
  if (map.cut !== undefined) out.cut = map.cut;
  if (map.fold !== undefined) out.fold = map.fold;
  return out;
}

// ------------------------------------------------------------------ validation and privacy

type Json = Record<string, unknown>;

const isObject = (v: unknown): v is Json => !!v && typeof v === "object" && !Array.isArray(v);
const finite = (v: unknown, fallback = 0): number => (typeof v === "number" && Number.isFinite(v) ? v : fallback);

function text(v: unknown, max: number): string | null {
  if (typeof v !== "string") return null;
  const t = v.trim();
  return t ? t.slice(0, max) : null;
}

function size(v: unknown, what: string): { w: number; h: number } {
  if (!isObject(v)) throw new Error(`element map has no ${what}`);
  const w = finite(v.w);
  const h = finite(v.h);
  if (w <= 0 || h <= 0 || w > 100_000 || h > 1_000_000) throw new Error(`element map has an invalid ${what}`);
  return { w, h };
}

/** A URL or path as a path: no origin, query or hash. "" for other origins' URLs and junk. */
function pathOf(v: unknown): string {
  if (typeof v !== "string") return "";
  const value = v.trim().split(/[?#]/, 1)[0] ?? "";
  if (value.startsWith("/") && !value.startsWith("//")) return value;
  return "";
}

/** The page's own URL as a path ("https://app.dev/orders/42?x=1" → "/orders/42"). */
function pagePath(v: unknown): string {
  if (typeof v === "string" && /^https?:\/\//i.test(v.trim())) {
    try {
      return new URL(v.trim()).pathname;
    } catch {
      return "";
    }
  }
  return pathOf(v);
}

function maskPersonal(value: string): string {
  return value.replace(EMAIL, MASK).replace(PHONE_LIKE, (match) => {
    const digits = match.replace(/\D/g, "").length;
    return digits >= 9 && digits <= 15 && !DATE_LIKE.test(match.trim()) ? MASK : match;
  });
}

/**
 * A stored-safe element map from whatever a run attached: every field checked and capped, urls and links
 * as paths, the run's secrets masked, field values out of the aria snapshot; with production data, text
 * only on interactive elements and headings and emails and phone numbers masked. Throws when it is not
 * an element map at all.
 */
export function sanitizeMap(raw: unknown, opts: MapPrivacy = {}): ElementMap {
  if (!isObject(raw) || (raw.v !== 1 && raw.v !== 2) || !Array.isArray(raw.elements)) throw new Error("not an element map (v1 or v2)");
  const production = opts.productionData === true;
  // Longest first, so a secret that contains another is masked whole.
  const secrets = [...new Set((opts.secrets ?? []).filter((s) => typeof s === "string" && s.length >= 4).flatMap((s) => [s, encodeURIComponent(s)]))].sort((a, b) => b.length - a.length);
  const clean = (value: string | null): string | null => {
    if (value === null) return null;
    let out = value;
    for (const secret of secrets) if (out.includes(secret)) out = out.split(secret).join(MASK);
    return production ? maskPersonal(out) : out;
  };

  const styles = (Array.isArray(raw.styles) ? raw.styles : []).slice(0, MAX_STYLES).map((s) => {
    const style: Record<string, string> = {};
    if (!isObject(s)) return style;
    for (const [prop, value] of Object.entries(s).slice(0, 20)) {
      const v = text(value, 200);
      if (/^[a-z-]{1,40}$/.test(prop) && v) style[prop] = v;
    }
    return style;
  });

  const elements = raw.elements.slice(0, MAX_ELEMENTS).map((e, i): MapElement => {
    const el = isObject(e) ? e : {};
    const tag = text(el.tag, 40)?.toLowerCase() ?? "unknown";
    const role = text(el.role, 40);
    const keepsText = !production || actionable({ tag, role });
    const box = Array.isArray(el.box) && el.box.length === 4 ? el.box.map((n) => Math.round(finite(n))) : [0, 0, 0, 0];
    const parent = typeof el.parent === "number" && Number.isInteger(el.parent) && el.parent >= 0 && el.parent < i ? el.parent : null;
    const style = typeof el.style === "number" && Number.isInteger(el.style) && el.style >= 0 && el.style < styles.length ? el.style : null;
    let selector = clean(text(el.selector, 400)) ?? tag;
    // A role selector names the element: with production data only where its text may show.
    if (!keepsText && selector.startsWith("getByRole(")) selector = tag;
    return {
      i,
      tag,
      role,
      name: keepsText ? clean(text(el.name, 200)) : null,
      text: keepsText ? clean(text(el.text, 200)) : null,
      testId: clean(text(el.testId, 120)),
      selector,
      box: box as MapElement["box"],
      parent,
      component: (Array.isArray(el.component) ? el.component : []).map((c) => text(c, 80)).filter((c): c is string => c !== null).slice(0, 8),
      source: clean(text(el.source, 300)),
      style,
    };
  });

  const viewport = size(raw.viewport, "viewport");
  const dpr = finite(raw.dpr, 1);
  const map: ElementMap = {
    v: 1,
    url: clean(pagePath(raw.url)) || "/",
    title: clean(text(raw.title, 300)) ?? "",
    viewport,
    page: isObject(raw.page) ? size(raw.page, "page size") : viewport,
    dpr: dpr > 0 && dpr <= 10 ? dpr : 1,
    elements,
    styles,
    links: [...new Set((Array.isArray(raw.links) ? raw.links : []).map((l) => clean(pathOf(l))).filter((l): l is string => !!l))].slice(0, MAX_LINKS),
    aria: typeof raw.aria === "string" && raw.aria.trim() ? clean(cleanAria(raw.aria.slice(0, MAX_ARIA * 2), production)) : null,
  };
  if (raw.v === 1) return map;

  const scrollers = (Array.isArray(raw.scrollers) ? raw.scrollers : []).slice(0, MAX_SCROLLERS).flatMap((s): MapScroller[] => {
    if (!isObject(s) || !Array.isArray(s.box) || s.box.length !== 4) return [];
    const down = Math.max(0, Math.round(finite(s.down)));
    const right = Math.max(0, Math.round(finite(s.right)));
    const selector = clean(text(s.selector, 400));
    if (!selector || (!down && !right)) return [];
    return [{ box: s.box.map((n) => Math.round(finite(n))) as MapScroller["box"], selector, down, right }];
  });
  const hidden = isObject(raw.hidden)
    ? {
        count: Math.max(0, Math.round(finite(raw.hidden.count))),
        selectors: (Array.isArray(raw.hidden.selectors) ? raw.hidden.selectors : []).map((s) => clean(text(s, 400))).filter((s): s is string => !!s).slice(0, MAX_HIDDEN),
      }
    : null;
  const px = (v: unknown): number | null => (typeof v === "number" && Number.isFinite(v) && v > 0 && v <= 1_000_000 ? Math.round(v) : null);
  const out: ElementMap = { ...map, v: 2, scrollers, hidden, cut: px(raw.cut), fold: px(raw.fold) };
  if ("react" in raw) out.react = isObject(raw.react) ? { dev: raw.react.dev === true, version: raw.react.version === 18 || raw.react.version === 19 ? raw.react.version : null } : null;
  if (!Array.isArray(raw.components)) return out;
  const components = sanitizeComponents(raw.components, clean);
  out.components = components;
  // Per element: indices into the table, or null.
  const instance = (v: unknown): number | null => (typeof v === "number" && Number.isInteger(v) && v >= 0 && v < components.length ? v : null);
  const rawElements = raw.elements as unknown[];
  out.elements = elements.map((el, i) => {
    const r = isObject(rawElements[i]) ? rawElements[i] : {};
    const next = { ...el };
    if ("c" in r) next.c = instance(r.c);
    if ("p" in r) next.p = instance(r.p);
    return next;
  });
  return out;
}

/** A map's component table, field by field: an owner or parent must come before its instance, sites and names capped and masked. */
function sanitizeComponents(raw: unknown[], clean: (value: string | null) => string | null): MapComponent[] {
  return raw.slice(0, MAX_COMPONENTS).map((c, i): MapComponent => {
    const o = isObject(c) ? c : {};
    const before = (v: unknown): number | null => (typeof v === "number" && Number.isInteger(v) && v >= 0 && v < i ? v : null);
    const row: MapComponent = { name: clean(text(o.name, 80)) ?? "Anonymous", owner: before(o.owner), parent: before(o.parent), at: clean(text(o.at, 300)), usedAt: clean(text(o.usedAt, 300)) };
    if (o.lib === true) row.lib = true;
    const env = text(o.env, 40);
    if (env) row.env = env;
    if (o.approx === true) row.approx = true;
    row.box = Array.isArray(o.box) && o.box.length === 4 && o.box.every((n) => typeof n === "number" && Number.isFinite(n)) ? (o.box.map((n) => Math.round(n as number)) as MapComponent["box"]) : null;
    return row;
  });
}

function unquote(value: string): string {
  if (!value.startsWith('"')) return value;
  try {
    return String(JSON.parse(value));
  } catch {
    return value.slice(1, -1);
  }
}

/**
 * An aria snapshot without what must not be stored (mirrors the runtime's): field values (Playwright
 * prints them, passwords too), refs to a page that is gone, link queries; with production data also
 * every text that is not on an interactive element or a heading.
 */
export function cleanAria(aria: string, production: boolean): string {
  const out: string[] = [];
  // Lines deeper than this are dropped whole (a block value, a field's value).
  let skipDeeperThan = -1;
  // Inside a field: only its properties (placeholder) stay, and a combobox's options; its value never.
  let field: { indent: number; options: boolean } | null = null;
  for (const line of aria.split("\n")) {
    const indent = line.length - line.trimStart().length;
    if (skipDeeperThan >= 0) {
      if (indent > skipDeeperThan || !line.trim()) continue;
      skipDeeperThan = -1;
    }
    if (field && indent <= field.indent) field = null;
    if (field && !/^\s*- \//.test(line) && !(field.options && /^\s*- (?:option|listbox|group)\b/.test(line))) {
      skipDeeperThan = indent;
      continue;
    }
    const prop = /^(\s*)- (\/[\w-]+):(.*)$/.exec(line);
    if (prop) {
      if (prop[2] !== "/url") out.push(line);
      else {
        const raw = unquote(prop[3].trim());
        // Other origins keep theirs; this app's links are paths.
        const path = /^[a-z][a-z0-9+.-]*:/i.test(raw) ? raw.split(/[?#]/, 1)[0] : pathOf(raw);
        if (path) out.push(`${prop[1]}- /url: ${path}`);
      }
      continue;
    }
    const m = /^(\s*)- ([a-z]+)((?: "(?:[^"\\]|\\.)*")?)((?: \[[^\]]*\])*)(?::(.*))?$/.exec(line);
    if (!m) {
      // Nothing it can tell is safe: with production data, left out.
      if (!production) out.push(line);
      continue;
    }
    const [, pad, role, quoted, attrs, rest] = m;
    const keep = !production || KEEP_TEXT_ROLES.has(role);
    const value = rest?.trim() ?? "";
    // "- text: …" is nothing but text.
    if (role === "text" && !keep) continue;
    const dropValue = VALUE_ROLES.has(role) || !keep;
    if (dropValue && /^[|>]/.test(value)) skipDeeperThan = indent;
    else if (VALUE_ROLES.has(role) && rest !== undefined && !value) field = { indent, options: role === "combobox" };
    const tail = rest === undefined ? "" : dropValue && value ? "" : `:${rest}`;
    out.push(`${pad}- ${role}${keep ? quoted : ""}${attrs.replace(/ \[ref=[^\]]*\]/g, "")}${tail}`);
  }
  const joined = out.join("\n");
  return joined.length > MAX_ARIA ? `${joined.slice(0, MAX_ARIA)}\n… (truncated)` : joined;
}

const UUID = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i;
/** Long hex ids (object ids, hashes): 12+ hex characters with at least one digit, so words like "facade" stay. */
const LONG_HEX = /^(?=[a-f]*\d)[0-9a-f]{12,}$/i;
/** CUIDs ("cmxwlqmbq0002drhi9howsepw"), cuid2 and nanoid-like ids: 16+ letters and digits with at least two digits. */
const CUID = /^c[a-z0-9]{20,32}$/;
const OPAQUE_ID = /^(?=(?:\D*\d){2})[A-Za-z0-9]{16,}$/;

/**
 * A route as the board compares them: the path of a URL (or a path) without query or hash, with numeric,
 * uuid, long-hex and CUID/nanoid-like segments as ":id". "https://x.dev/orders/42?tab=1#top" → "/orders/:id".
 */
export function normalizeRoute(urlOrPath: string): string {
  let path = urlOrPath.trim();
  if (/^[a-z][a-z0-9+.-]*:\/\//i.test(path)) {
    try {
      path = new URL(path).pathname;
    } catch {
      // Not a URL after all: treated as a path below.
    }
  }
  path = path.split(/[?#]/, 1)[0] ?? "";
  const segments = path
    .split("/")
    .filter(Boolean)
    .map((segment) => (/^\d+$/.test(segment) || UUID.test(segment) || LONG_HEX.test(segment) || CUID.test(segment) || OPAQUE_ID.test(segment) ? ":id" : segment));
  return `/${segments.join("/")}`;
}
