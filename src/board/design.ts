// The app's design system, read from a checkout's files (docs/plans/design-system-and-menus.md, C1): token files,
// Tailwind configs, global stylesheets' custom properties, the shared components folder and Storybook, found by
// heuristics or named in vibeboard.config.json `designSystem`. Pure: the caller lists and reads the files. Tokens are
// parsed from the text, never evaluated. Which screens use a token or a component comes from element-map fingerprints.
import { basename, dirname } from "node:path/posix";
import type { DesignSystemConfig } from "../shared/config.ts";
import type { DesignComponent, DesignFile, DesignFileKind, DesignToken, DesignTokenGroup, ElementMap } from "../shared/types.ts";
import { matchesAny } from "./globs.ts";
import { sameFile, sourceFile } from "./scope.ts";

export const MAX_DESIGN_FILE_BYTES = 256 * 1024;
export const MAX_TOKENS = 600;
export const MAX_COMPONENTS = 300;
export const MAX_LISTED_FILES = 50_000;
/** Token, Tailwind and stylesheet files read at most (each up to MAX_DESIGN_FILE_BYTES). */
export const MAX_TOKEN_FILES = 40;

const SKIP = /(^|\/)(node_modules|dist|build|\.next|\.nuxt|\.svelte-kit|out|coverage|vendor|storybook-static|\.git)\//;
const TOKEN_EXT = /\.(css|scss|less|json|[cm]?[jt]s)$/;
const TOKEN_STEM = /^(design-?)?tokens?$|^theme$|^variables$|^vars$|^colou?rs$|^typography$|^spacing$|^palette$/i;
const TOKEN_DIR = /(^|\/)(tokens|theme|design-tokens)\//;
const GLOBAL_CSS = /^(globals?|index|app|main|styles?|theme|base|root|tailwind)\.(css|scss)$/i;
const TAILWIND = /^tailwind\.config\.([cm]?[jt]s)$/;
const STYLE = /\.(css|scss|sass|less)$/;
const COMPONENT_EXT = /\.(tsx|jsx|vue|svelte)$/;
const NOT_COMPONENT = /\.(test|spec|stories|story|d)\.[^.]+$|(^|\/)(__tests__|__mocks__|hooks|utils|lib)\//;
const STORY = /\.stories\.(tsx?|jsx?|mdx|svelte|vue)$/;
/** Shared component folders, the most specific first; the first one with component files wins. */
const COMPONENT_ROOTS: readonly RegExp[] = [/^(.*\/)?components\/ui\//, /^(.*\/)?design-system\//, /^packages\/ui\//, /^libs\/ui\//, /^(.*\/)?ui-kit\//, /^(apps\/[^/]+\/)?src\/ui\//];
/** Without one of those: a top-level components folder (the app's shared components, not a route's). */
const FALLBACK_ROOTS: readonly RegExp[] = [/^(apps\/[^/]+\/)?src\/components\//, /^(apps\/[^/]+\/)?components\//];

export interface DesignScan {
  source: "detected" | "config" | "none";
  files: DesignFile[];
  /** Global stylesheets kept only when they declare custom properties (read by readDesignSystem). */
  candidates: string[];
  storybook: { dir: string; stories: number } | null;
  /** Component names with a story. */
  stories: Set<string>;
  truncated: boolean;
}

/** Which files make up the design system (no file is read here). */
export function scanDesignSystem(listed: readonly string[], config?: DesignSystemConfig | null): DesignScan {
  const truncated = listed.length > MAX_LISTED_FILES;
  const paths = listed.slice(0, MAX_LISTED_FILES).filter((p) => !SKIP.test(p));
  const override = config ?? {};
  const files: DesignFile[] = [];
  const candidates: string[] = [];

  if (override.tokens) {
    for (const p of paths) if (matchesAny(p, override.tokens)) files.push({ path: p, kind: tokenKind(p) });
  } else {
    for (const p of paths) {
      const name = basename(p);
      if (TAILWIND.test(name)) files.push({ path: p, kind: "tailwind" });
      else if (TOKEN_EXT.test(name) && (TOKEN_STEM.test(stem(name)) || (TOKEN_DIR.test(p) && /\.(css|scss|json|[cm]?[jt]s)$/.test(name) && !/\.(test|spec|d)\./.test(name)))) files.push({ path: p, kind: tokenKind(p) });
      else if (GLOBAL_CSS.test(name)) candidates.push(p);
    }
  }

  let componentFiles: string[];
  if (override.components) componentFiles = paths.filter((p) => COMPONENT_EXT.test(p) && matchesAny(p, override.components as string[]));
  else {
    const isComponent = (p: string) => COMPONENT_EXT.test(p) && !NOT_COMPONENT.test(p);
    componentFiles = [];
    for (const roots of [COMPONENT_ROOTS, FALLBACK_ROOTS]) {
      for (const root of roots) {
        componentFiles = paths.filter((p) => root.test(p) && isComponent(p));
        if (componentFiles.length) break;
      }
      if (componentFiles.length) break;
    }
  }
  const capped = componentFiles.length > MAX_COMPONENTS;
  for (const p of componentFiles.slice(0, MAX_COMPONENTS)) files.push({ path: p, kind: "components" });

  let storybook: DesignScan["storybook"] = null;
  const stories = new Set<string>();
  if (override.storybook !== false) {
    const dir = typeof override.storybook === "string" ? override.storybook.replace(/\/+$/, "") : (paths.find((p) => /(^|\/)\.storybook\//.test(p))?.replace(/(^|\/)\.storybook\/.*$/, "$1.storybook") ?? null);
    const storyFiles = paths.filter((p) => STORY.test(p));
    if (dir || storyFiles.length) {
      storybook = { dir: dir ?? "", stories: storyFiles.length };
      for (const p of storyFiles) stories.add(componentName(p.replace(STORY, ".tsx")));
      for (const p of paths) if (dir && p.startsWith(`${dir}/`)) files.push({ path: p, kind: "storybook" });
      for (const p of storyFiles) files.push({ path: p, kind: "storybook" });
    }
  }

  const configured = Object.keys(override).some((k) => (override as Record<string, unknown>)[k] !== undefined);
  const any = files.length > 0 || candidates.length > 0;
  return { source: configured ? "config" : any ? "detected" : "none", files, candidates, storybook, stories, truncated: truncated || capped };
}

function tokenKind(path: string): DesignFileKind {
  const name = basename(path);
  if (TAILWIND.test(name)) return "tailwind";
  return STYLE.test(name) ? "css" : "tokens";
}

const stem = (name: string): string => name.replace(/\.[^.]+$/, "");

/** A component file's name: "button.tsx" → Button, "dropdown-menu/index.tsx" → DropdownMenu. */
export function componentName(path: string): string {
  let s = stem(basename(path));
  if (s === "index") s = basename(dirname(path)) || s;
  return s
    .split(/[-_.\s]+/)
    .filter(Boolean)
    .map((w) => w[0].toUpperCase() + w.slice(1))
    .join("");
}

export interface DesignRead {
  files: DesignFile[];
  tokens: DesignToken[];
  components: DesignComponent[];
  truncated: boolean;
}

/**
 * Reads the token files (and the stylesheet candidates, kept when they declare custom properties) and lists the
 * components. `read` answers a file's text, null when it is missing, too large or not a regular file.
 */
export function readDesignSystem(scan: DesignScan, read: (path: string) => string | null): DesignRead {
  const files: DesignFile[] = [];
  const tokens: DesignToken[] = [];
  let truncated = scan.truncated;
  let reads = 0;
  const take = (file: DesignFile, text: string) => {
    for (const t of parseTokens(file.path, text)) {
      if (tokens.length >= MAX_TOKENS) {
        truncated = true;
        return;
      }
      tokens.push(t);
    }
  };
  for (const file of scan.files) {
    if (file.kind === "components" || file.kind === "storybook") continue;
    if (reads >= MAX_TOKEN_FILES) {
      truncated = true;
      break;
    }
    reads += 1;
    const text = read(file.path);
    files.push(file);
    if (text !== null) take(file, text);
  }
  for (const path of scan.candidates) {
    if (reads >= MAX_TOKEN_FILES) {
      truncated = true;
      break;
    }
    const text = read(path);
    reads += 1;
    if (text === null || !/(^|[\s;{])--[\w-]+\s*:|@theme\b/.test(text)) continue;
    const file: DesignFile = { path, kind: "css" };
    files.push(file);
    take(file, text);
  }
  const components: DesignComponent[] = [];
  for (const file of scan.files) {
    if (file.kind !== "components" && file.kind !== "storybook") continue;
    files.push(file);
    if (file.kind === "components") components.push({ name: componentName(file.path), file: file.path, story: scan.stories.has(componentName(file.path)), screens: [] });
  }
  // Keep each path once, in the order found.
  const seen = new Set<string>();
  const unique = files.filter((f) => (seen.has(f.path) ? false : (seen.add(f.path), true)));
  return { files: unique, tokens: resolveAliases(tokens), components, truncated };
}

// ---------------------------------------------------------------- token parsing

/** Tokens of one file by its type: CSS/SCSS/Less custom properties and variables, JSON tokens, JS/TS theme objects. */
export function parseTokens(path: string, text: string): DesignToken[] {
  if (STYLE.test(path)) return parseCssTokens(path, text);
  if (/\.json$/.test(path)) return parseJsonTokens(path, text);
  return parseJsTokens(path, text);
}

/** `--name: value;` (any selector, `@theme` included), SCSS `$name: value;` and Less `@name: value;`; the first of a name wins. */
export function parseCssTokens(path: string, text: string): DesignToken[] {
  const out: DesignToken[] = [];
  const seen = new Set<string>();
  const lines = stripCssComments(text).split("\n");
  lines.forEach((line, i) => {
    const re = /(?:^|[\s;{])(--[A-Za-z0-9_-]+|\$[A-Za-z0-9_-]+|@(?!media|import|use|forward|theme|layer|apply|tailwind|font-face|keyframes|supports|plugin|config|source|utility|variant|custom-variant|charset|container|page)[A-Za-z][A-Za-z0-9_-]*)\s*:\s*([^;{}]+?)\s*(?:!default\s*)?(?:;|$)/g;
    for (const m of line.matchAll(re)) {
      const name = m[1].startsWith("--") ? m[1] : m[1].slice(1);
      const value = m[2].trim();
      if (!value || seen.has(name)) continue;
      seen.add(name);
      out.push({ name, value, group: tokenGroup(name, value), file: path, line: i + 1, screens: null });
    }
  });
  return out;
}

/** Comments out, line breaks kept (so line numbers stay right). */
function stripCssComments(text: string): string {
  return text.replace(/\/\*[\s\S]*?\*\//g, (c) => c.replace(/[^\n]/g, " ")).replace(/(^|[^:"'])\/\/[^\n]*/g, "$1");
}

/** W3C design tokens (`$value`, `$type`), Style Dictionary (`value`) and plain nested objects, flattened with "-". */
export function parseJsonTokens(path: string, text: string): DesignToken[] {
  let data: unknown;
  try {
    data = JSON.parse(text);
  } catch {
    return [];
  }
  const lines = text.split("\n");
  const lineOf = (key: string): number => {
    const i = lines.findIndex((l) => l.includes(`"${key}"`));
    return i < 0 ? 1 : i + 1;
  };
  const out: DesignToken[] = [];
  const walk = (node: unknown, trail: string[], hint: string | null) => {
    if (out.length >= MAX_TOKENS || !node || typeof node !== "object" || Array.isArray(node)) return;
    const obj = node as Record<string, unknown>;
    const type = typeof obj.$type === "string" ? obj.$type : typeof obj.type === "string" && "value" in obj ? obj.type : hint;
    const leaf = "$value" in obj ? obj.$value : "value" in obj && (typeof obj.value === "string" || typeof obj.value === "number") ? obj.value : undefined;
    if (leaf !== undefined && trail.length) {
      if (typeof leaf === "string" || typeof leaf === "number") {
        const name = trail.join("-");
        out.push({ name, value: String(leaf), group: tokenGroup(name, String(leaf), groupOfHint(type)), file: path, line: lineOf(trail[trail.length - 1]), screens: null });
      }
      return;
    }
    for (const [key, value] of Object.entries(obj)) {
      if (key.startsWith("$")) continue;
      if (typeof value === "string" || typeof value === "number") {
        const name = [...trail, key].join("-");
        out.push({ name, value: String(value), group: tokenGroup(name, String(value), groupOfHint(type)), file: path, line: lineOf(key), screens: null });
      } else walk(value, [...trail, key], type);
    }
  };
  walk(data, [], null);
  // A package.json, tsconfig and the like are not tokens: keep only the design values.
  return out.filter((t) => t.group !== "other");
}

/** Category keys of theme objects (Tailwind's included) and the group their leaves are in. */
const CATEGORY_GROUPS: Record<string, DesignTokenGroup> = {
  colors: "color",
  color: "color",
  colours: "color",
  palette: "color",
  backgroundColor: "color",
  textColor: "color",
  borderColor: "color",
  spacing: "spacing",
  space: "spacing",
  fontSize: "type",
  fontSizes: "type",
  fontFamily: "type",
  fonts: "type",
  fontWeight: "type",
  fontWeights: "type",
  lineHeight: "type",
  lineHeights: "type",
  letterSpacing: "type",
  typography: "type",
  borderRadius: "radius",
  radii: "radius",
  radius: "radius",
  boxShadow: "shadow",
  shadows: "shadow",
};
/** Wrapper keys left out of token names. */
const WRAPPERS = new Set(["theme", "extend", "tokens", "default", "DEFAULT", "module", "exports"]);

/**
 * `key: "value"`, `key: 12` and `key: ["Inter", "sans-serif"]` pairs nested by braces (a heuristic: no evaluation, no
 * imports followed). Only design values are kept: those under a known category key, and others that group as one.
 */
export function parseJsTokens(path: string, text: string): DesignToken[] {
  const out: DesignToken[] = [];
  const stack: (string | null)[] = [];
  const lines = text.replace(/\/\*[\s\S]*?\*\//g, (c) => c.replace(/[^\n]/g, " ")).split("\n");
  const key = String.raw`(?:"([^"\n]+)"|'([^'\n]+)'|([A-Za-z_$][\w$]*|\d+(?:\.\d+)?))`;
  const value = String.raw`("[^"\n]*"|'[^'\n]*'|\x60[^\x60$\n]*\x60|-?\d+(?:\.\d+)?(?:px|rem|em|%)?(?![\w.])|\[[^\]\n]*\]|\{|\()`;
  const re = new RegExp(String.raw`${key}\s*:\s*${value}|(\{)|(\})`, "g");
  lines.forEach((raw, i) => {
    const line = raw.replace(/(^|[^:"'\\])\/\/.*$/, "$1");
    for (const m of line.matchAll(re)) {
      if (m[5]) {
        stack.push(null);
        continue;
      }
      if (m[6]) {
        stack.pop();
        continue;
      }
      const k = m[1] ?? m[2] ?? m[3];
      const v = m[4];
      if (v === "{") {
        stack.push(k);
        continue;
      }
      if (v === "(") continue;
      const trail = [...stack, k].filter((s): s is string => !!s && !WRAPPERS.has(s));
      if (!trail.length) continue;
      const category = [...stack, k].reverse().find((s) => s && CATEGORY_GROUPS[s]);
      const hint = category ? CATEGORY_GROUPS[category] : null;
      const val = v.startsWith("[") ? arrayValue(v) : v.replace(/^["'\x60]|["'\x60]$/g, "");
      if (!val) continue;
      const name = trail.join("-");
      const group = tokenGroup(name, val, hint);
      if (!hint && group === "other") continue;
      if (!hint && !looksLikeDesignValue(val)) continue;
      out.push({ name, value: val, group, file: path, line: i + 1, screens: null });
      if (out.length >= MAX_TOKENS) return;
    }
  });
  return out;
}

const arrayValue = (v: string): string =>
  [...v.matchAll(/"([^"]*)"|'([^']*)'|(-?\d+(?:\.\d+)?(?:px|rem|em|%)?)/g)]
    .map((m) => m[1] ?? m[2] ?? m[3])
    .filter(Boolean)
    .join(", ");

function looksLikeDesignValue(v: string): boolean {
  return !!normalizeColor(v) || lengthPx(v) !== null || /^\d+(\.\d+)?$/.test(v);
}

function groupOfHint(type: string | null): DesignTokenGroup | null {
  if (!type) return null;
  const t = type.toLowerCase();
  if (t === "color") return "color";
  if (/^(dimension|spacing|sizing|size)$/.test(t)) return "spacing";
  if (/font|typography|lineheight|letterspacing/.test(t)) return "type";
  if (/radius/.test(t)) return "radius";
  if (/shadow/.test(t)) return "shadow";
  return CATEGORY_GROUPS[type] ?? null;
}

/** The group of a token from a hint (its category), its name and its value. */
export function tokenGroup(name: string, value: string, hint: DesignTokenGroup | null = null): DesignTokenGroup {
  if (hint) return hint;
  const n = name.toLowerCase();
  if (/shadow|elevation/.test(n)) return "shadow";
  if (/radius|rounded|corner/.test(n)) return "radius";
  if (normalizeColor(value) && !/font|family/.test(n)) return "color";
  if (/font|typography|leading|line-?height|tracking|letter-?spacing|weight|(^|[-_])(text|type)([-_]|$)/.test(n) && !/colou?r/.test(n)) return "type";
  if (/colou?r|(^|[-_])(bg|fg)([-_]|$)|background|foreground|border|ring|primary|secondary|accent|muted|destructive|surface|brand|success|warning|danger|error|info/.test(n) && lengthPx(value) === null && !/^-?\d/.test(value)) return "color";
  if (/space|spacing|gap|gutter|padding|margin|inset|size|width|height|breakpoint|screen/.test(n) || lengthPx(value) !== null) return "spacing";
  return "other";
}

/** `var(--x)` (and `var(--x, fallback)`) aliases resolved for grouping and matching, up to 4 deep; values kept as written. */
function resolveAliases(tokens: DesignToken[]): DesignToken[] {
  const byName = new Map(tokens.map((t) => [t.name, t]));
  return tokens.map((t) => {
    let v = t.value;
    for (let i = 0; i < 4; i++) {
      const m = /^var\(\s*(--[\w-]+)\s*(?:,[^)]*)?\)$/.exec(v);
      const next = m ? byName.get(m[1]) : undefined;
      if (!next) break;
      v = next.value;
    }
    if (v === t.value) return t;
    const group = t.group === "other" || t.group === "spacing" ? tokenGroup(t.name, v) : t.group;
    return { ...t, group, resolved: v } as DesignToken;
  });
}

/** What a token's value is for matching: its resolved alias when it has one. */
const valueOf = (t: DesignToken): string => (t as DesignToken & { resolved?: string }).resolved ?? t.value;

// ---------------------------------------------------------------- values

const NAMED: Record<string, string> = { white: "rgb(255, 255, 255)", black: "rgb(0, 0, 0)", transparent: "rgba(0, 0, 0, 0)" };

/** A colour as computed styles write it ("rgb(r, g, b)" / "rgba(r, g, b, a)"); oklch/lab kept in one spacing; null when not a colour. */
export function normalizeColor(raw: string): string | null {
  const v = raw.trim().toLowerCase();
  if (NAMED[v]) return NAMED[v];
  let m = /^#([0-9a-f]{3,4}|[0-9a-f]{6}|[0-9a-f]{8})$/.exec(v);
  if (m) {
    let h = m[1];
    if (h.length <= 4) h = [...h].map((c) => c + c).join("");
    const [r, g, b] = [0, 2, 4].map((i) => parseInt(h.slice(i, i + 2), 16));
    const a = h.length === 8 ? Math.round((parseInt(h.slice(6, 8), 16) / 255) * 1000) / 1000 : 1;
    return rgbString(r, g, b, a);
  }
  m = /^rgba?\(\s*([\d.]+)[\s,]+([\d.]+)[\s,]+([\d.]+)(?:\s*[,/]\s*([\d.]+%?))?\s*\)$/.exec(v);
  if (m) return rgbString(Number(m[1]), Number(m[2]), Number(m[3]), alpha(m[4]));
  m = /^(?:hsla?\(\s*)?(-?[\d.]+)(?:deg)?[\s,]+([\d.]+)%[\s,]+([\d.]+)%(?:\s*[,/]\s*([\d.]+%?))?\s*\)?$/.exec(v);
  if (m && (v.startsWith("hsl") || !v.includes("("))) {
    const [r, g, b] = hslToRgb(Number(m[1]), Number(m[2]) / 100, Number(m[3]) / 100);
    return rgbString(r, g, b, alpha(m[4]));
  }
  m = /^(oklch|oklab|lab|lch|hwb|color)\((.*)\)$/.exec(v);
  if (m) return `${m[1]}(${m[2].trim().replace(/\s+/g, " ")})`;
  return null;
}

const alpha = (a: string | undefined): number => (a === undefined ? 1 : a.endsWith("%") ? Number(a.slice(0, -1)) / 100 : Number(a));

function rgbString(r: number, g: number, b: number, a: number): string {
  const c = (n: number) => Math.max(0, Math.min(255, Math.round(n)));
  return a >= 1 ? `rgb(${c(r)}, ${c(g)}, ${c(b)})` : `rgba(${c(r)}, ${c(g)}, ${c(b)}, ${Math.round(a * 1000) / 1000})`;
}

function hslToRgb(h: number, s: number, l: number): [number, number, number] {
  const k = (n: number) => (n + h / 30) % 12;
  const a = s * Math.min(l, 1 - l);
  const f = (n: number) => l - a * Math.max(-1, Math.min(k(n) - 3, Math.min(9 - k(n), 1)));
  return [f(0) * 255, f(8) * 255, f(4) * 255];
}

/** A length in px ("16px", "1rem" = 16, "0.875rem" = 14, "0" = 0); null for anything else. */
export function lengthPx(raw: string): number | null {
  const m = /^(-?\d*\.?\d+)(px|rem|em)?$/.exec(raw.trim());
  if (!m || (!m[2] && Number(m[1]) !== 0)) return null;
  const n = Number(m[1]) * (m[2] === "rem" || m[2] === "em" ? 16 : 1);
  return Math.round(n * 100) / 100;
}

const GENERIC_FAMILIES = new Set(["sans-serif", "serif", "monospace", "system-ui", "ui-sans-serif", "ui-serif", "ui-monospace", "cursive", "fantasy", "inherit", "initial"]);

/** The first named family of a font stack, lower-cased ("Inter", sans-serif → inter); null for a generic one. */
export function firstFamily(raw: string): string | null {
  const first = raw.split(",")[0]?.trim().replace(/^["']|["']$/g, "").toLowerCase();
  if (!first || GENERIC_FAMILIES.has(first) || /^var\(|^\d/.test(first)) return null;
  return first;
}

// ---------------------------------------------------------------- usage on screens

/** What one element map shows: its colours, font sizes and families, and the app components (names and files). */
export interface MapFingerprint {
  colors: Set<string>;
  fontSizes: Set<number>;
  families: Set<string>;
  files: Set<string>;
  names: Set<string>;
}

export function mapFingerprint(map: Partial<ElementMap> | null, root: string): MapFingerprint {
  const fp: MapFingerprint = { colors: new Set(), fontSizes: new Set(), families: new Set(), files: new Set(), names: new Set() };
  if (!map) return fp;
  for (const style of Array.isArray(map.styles) ? map.styles : []) {
    if (!style || typeof style !== "object") continue;
    for (const prop of ["color", "background-color", "border", "box-shadow"]) {
      const v = style[prop];
      if (typeof v !== "string") continue;
      for (const m of v.matchAll(/(?:rgba?|oklch|oklab|lab|lch|hwb|color)\([^)]*\)/g)) {
        const c = normalizeColor(m[0]);
        if (c) fp.colors.add(c);
      }
    }
    const size = typeof style["font-size"] === "string" ? lengthPx(style["font-size"]) : null;
    if (size !== null) fp.fontSizes.add(size);
    const family = typeof style["font-family"] === "string" ? firstFamily(style["font-family"]) : null;
    if (family) fp.families.add(family);
  }
  const addFile = (site: unknown) => {
    const f = typeof site === "string" && site ? sourceFile(site, root) : null;
    if (f && !f.includes("node_modules/")) fp.files.add(f);
  };
  for (const c of Array.isArray(map.components) ? map.components : []) {
    if (!c || c.lib) continue;
    if (typeof c.name === "string" && c.name) fp.names.add(c.name);
    addFile(c.at);
  }
  for (const e of Array.isArray(map.elements) ? map.elements : []) {
    addFile(e?.source);
    if (!map.components?.length) for (const name of Array.isArray(e?.component) ? e.component : []) if (typeof name === "string") fp.names.add(name);
  }
  return fp;
}

/** Whether a screen's fingerprints use a component file (its file, or its name when the maps carry no file for it). */
export function usesComponent(fps: readonly MapFingerprint[], component: Pick<DesignComponent, "name" | "file">): boolean {
  return fps.some((fp) => [...fp.files].some((f) => sameFile(f, component.file)) || fp.names.has(component.name));
}

/** Whether a screen's fingerprints show a token: colours by value, font sizes by px, families by the first family; null when not matched for it. */
export function showsToken(fps: readonly MapFingerprint[], token: DesignToken): boolean | null {
  const value = valueOf(token);
  if (token.group === "color") {
    const c = normalizeColor(value);
    return c ? fps.some((fp) => fp.colors.has(c)) : null;
  }
  if (token.group === "type") {
    const px = lengthPx(value);
    if (px !== null) return fps.some((fp) => fp.fontSizes.has(px));
    const family = /font|family/i.test(token.name) ? firstFamily(value) : null;
    return family ? fps.some((fp) => fp.families.has(family)) : null;
  }
  return null;
}

/** Fills tokens' and components' `screens` from each screen's fingerprints (screens in the order given). */
export function withUsage<T extends { tokens: DesignToken[]; components: DesignComponent[] }>(ds: T, screens: ReadonlyMap<string, readonly MapFingerprint[]>): T {
  const tokens = ds.tokens.map((t) => {
    let matched = false;
    const on: string[] = [];
    for (const [id, fps] of screens) {
      const hit = showsToken(fps, t);
      if (hit === null) continue;
      matched = true;
      if (hit) on.push(id);
    }
    const { resolved: _resolved, ...plain } = t as DesignToken & { resolved?: string };
    // No screen has an element map yet: usage is unknown, not "unused".
    return { ...plain, screens: screens.size === 0 ? null : matched ? on : showsToken([], t) === null ? null : [] };
  });
  const components = ds.components.map((c) => ({ ...c, screens: [...screens].filter(([, fps]) => usesComponent(fps, c)).map(([id]) => id) }));
  return { ...ds, tokens, components };
}
