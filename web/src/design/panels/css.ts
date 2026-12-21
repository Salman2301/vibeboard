// Pure CSS value helpers for the inspector: read and write the shorthand values a design node's style holds (padding,
// border radius, border, box shadow, filters, linear gradients) and evaluate the arithmetic a number field accepts.
// Nothing here touches the DOM except parseColor, which normalises any CSS colour through a 2D canvas.

/** Split on a separator (space or comma) outside parentheses. Empty parts are dropped. */
export function splitTop(value: string, sep: "," | " "): string[] {
  const out: string[] = [];
  let depth = 0;
  let cur = "";
  for (const ch of value) {
    if (ch === "(") depth++;
    else if (ch === ")") depth = Math.max(0, depth - 1);
    const isSep = sep === " " ? /\s/.test(ch) : ch === sep;
    if (isSep && depth === 0) {
      if (cur.trim()) out.push(cur.trim());
      cur = "";
    } else cur += ch;
  }
  if (cur.trim()) out.push(cur.trim());
  return out;
}

/** "24px" / "24" / "-1.5px" → number; anything else → null. */
export function num(value: string | undefined | null): number | null {
  if (value == null) return null;
  const m = /^\s*(-?\d*\.?\d+)(px)?\s*$/.exec(value);
  return m ? Number(m[1]) : null;
}

export const round2 = (n: number): number => Math.round(n * 100) / 100;
export const pxs = (n: number): string => `${round2(n)}px`;

// ---------------------------------------------------------------- arithmetic

/**
 * Evaluate "16*2", "100 / 3 + 4", "-(8+2)": numbers, + - * / and parentheses. Returns null for anything else (no
 * eval). A leading operator applies to `base` ("+8" → base + 8 when base is given).
 */
export function evalMath(input: string, base?: number): number | null {
  let src = input.trim().replace(/px/g, "").replace(/,/g, ".");
  if (!src) return null;
  if (base !== undefined && /^[*/+]/.test(src)) src = `${base}${src}`;
  let i = 0;
  const peek = () => src[i];
  const skip = () => {
    while (src[i] === " ") i++;
  };
  function factor(): number | null {
    skip();
    if (peek() === "(") {
      i++;
      const v = expr();
      skip();
      if (peek() !== ")") return null;
      i++;
      return v;
    }
    if (peek() === "-") {
      i++;
      const v = factor();
      return v === null ? null : -v;
    }
    if (peek() === "+") {
      i++;
      return factor();
    }
    const m = /^\d*\.?\d+(e[+-]?\d+)?/i.exec(src.slice(i));
    if (!m) return null;
    i += m[0].length;
    return Number(m[0]);
  }
  function term(): number | null {
    let v = factor();
    for (;;) {
      if (v === null) return null;
      skip();
      const op = peek();
      if (op !== "*" && op !== "/") return v;
      i++;
      const r = factor();
      if (r === null) return null;
      v = op === "*" ? v * r : r === 0 ? null : v / r;
    }
  }
  function expr(): number | null {
    let v = term();
    for (;;) {
      if (v === null) return null;
      skip();
      const op = peek();
      if (op !== "+" && op !== "-") return v;
      i++;
      const r = term();
      if (r === null) return null;
      v = op === "+" ? v + r : v - r;
    }
  }
  const v = expr();
  skip();
  return v !== null && i === src.length && Number.isFinite(v) ? v : null;
}

// ---------------------------------------------------------------- boxes (padding, radius)

/** A 1–4 value shorthand as [top, right, bottom, left] (or [tl, tr, br, bl] for radius). Non-px parts → null. */
export function fourSides(value: string | undefined): [number | null, number | null, number | null, number | null] | null {
  if (!value) return null;
  const parts = splitTop(value.split("/")[0]!, " ").map(num);
  if (!parts.length || parts.length > 4) return null;
  const [a, b = a, c = a, d = b] = parts;
  return [a ?? null, b ?? null, c ?? null, d ?? null];
}

/** Four numbers as the shortest shorthand. */
export function fourToCss(v: [number, number, number, number]): string {
  const [a, b, c, d] = v.map(round2) as [number, number, number, number];
  if (a === b && b === c && c === d) return `${a}px`;
  if (a === c && b === d) return `${a}px ${b}px`;
  if (b === d) return `${a}px ${b}px ${c}px`;
  return `${a}px ${b}px ${c}px ${d}px`;
}

// ---------------------------------------------------------------- shadows and filters

export interface Shadow {
  inset: boolean;
  x: number;
  y: number;
  blur: number;
  spread: number;
  color: string;
}

/** box-shadow → shadows (unparseable parts are dropped; "none" → []). */
export function parseShadows(value: string | undefined): Shadow[] {
  if (!value || value.trim() === "none") return [];
  const out: Shadow[] = [];
  for (const part of splitTop(value, ",")) {
    const tokens = splitTop(part, " ");
    let inset = false;
    const nums: number[] = [];
    const color: string[] = [];
    for (const t of tokens) {
      if (t === "inset") inset = true;
      else if (num(t) !== null && color.length === 0) nums.push(num(t)!);
      else color.push(t);
    }
    if (nums.length < 2) continue;
    out.push({ inset, x: nums[0]!, y: nums[1]!, blur: nums[2] ?? 0, spread: nums[3] ?? 0, color: color.join(" ") || "rgba(0, 0, 0, 0.25)" });
  }
  return out;
}

export function shadowsToCss(list: Shadow[]): string {
  return list.map((s) => `${s.inset ? "inset " : ""}${round2(s.x)}px ${round2(s.y)}px ${round2(s.blur)}px${s.spread ? ` ${round2(s.spread)}px` : ""} ${s.color}`).join(", ");
}

/** The px of the blur() in a filter value, or null. */
export function blurOf(filter: string | undefined): number | null {
  const m = /blur\(\s*(-?\d*\.?\d+)px\s*\)/.exec(filter ?? "");
  return m ? Number(m[1]) : null;
}

/** A filter value with its blur set (null removes it), other functions kept. */
export function withBlur(filter: string | undefined, px: number | null): string {
  const rest = (filter ?? "").replace(/blur\([^)]*\)/g, "").trim();
  const parts = [px !== null ? `blur(${round2(px)}px)` : "", rest].filter(Boolean);
  return parts.join(" ");
}

// ---------------------------------------------------------------- border

export interface Border {
  width: number;
  style: string;
  color: string;
}

/** A border shorthand ("1px solid #e5e5e5") → parts; null when it is not one. */
export function parseBorder(value: string | undefined): Border | null {
  if (!value || value === "none" || value === "0") return null;
  const tokens = splitTop(value, " ");
  let width = 1;
  let style = "solid";
  const color: string[] = [];
  for (const t of tokens) {
    if (num(t) !== null) width = num(t)!;
    else if (/^(solid|dashed|dotted|double|none|hidden|groove|ridge|inset|outset)$/.test(t)) style = t;
    else if (/^(thin|medium|thick)$/.test(t)) width = t === "thin" ? 1 : t === "medium" ? 3 : 5;
    else color.push(t);
  }
  return { width, style, color: color.join(" ") || "currentColor" };
}

export const borderToCss = (b: Border): string => `${round2(b.width)}px ${b.style} ${b.color}`;

// ---------------------------------------------------------------- gradients

export interface Gradient {
  angle: number;
  stops: { color: string; at: number }[];
}

/** linear-gradient(…) → angle and stops (positions in %, defaults spread evenly); null when not a linear gradient. */
export function parseGradient(value: string | undefined): Gradient | null {
  const m = /^\s*linear-gradient\((.*)\)\s*$/s.exec(value ?? "");
  if (!m) return null;
  const parts = splitTop(m[1]!, ",");
  let angle = 180;
  const first = parts[0] ?? "";
  const deg = /^(-?\d*\.?\d+)deg$/.exec(first);
  const dirs: Record<string, number> = { "to top": 0, "to right": 90, "to bottom": 180, "to left": 270, "to top right": 45, "to right top": 45, "to bottom right": 135, "to right bottom": 135, "to bottom left": 225, "to left bottom": 225, "to top left": 315, "to left top": 315 };
  if (deg) {
    angle = Number(deg[1]);
    parts.shift();
  } else if (first in dirs) {
    angle = dirs[first]!;
    parts.shift();
  }
  if (parts.length < 2) return null;
  const stops = parts.map((p, i) => {
    const tokens = splitTop(p, " ");
    const pos = tokens.length > 1 ? /^(-?\d*\.?\d+)%$/.exec(tokens[tokens.length - 1]!) : null;
    return { color: pos ? tokens.slice(0, -1).join(" ") : p, at: pos ? Number(pos[1]) : Math.round((i / (parts.length - 1)) * 100) };
  });
  return { angle, stops };
}

export const gradientToCss = (g: Gradient): string => `linear-gradient(${round2(g.angle)}deg, ${g.stops.map((s) => `${s.color} ${round2(s.at)}%`).join(", ")})`;

/** The url of a background-image (http(s), data:image or a project attachment), or null. */
export function urlOf(value: string | undefined): string | null {
  const m = /url\(\s*["']?([^"')]+)["']?\s*\)/.exec(value ?? "");
  return m ? m[1]! : null;
}

// ---------------------------------------------------------------- colour

export interface Rgba {
  r: number;
  g: number;
  b: number;
  a: number;
}

let ctx: CanvasRenderingContext2D | null | undefined;

/** Any CSS colour → rgba (0–255, alpha 0–1); null when the browser does not read it as a colour. */
export function parseColor(value: string | undefined | null): Rgba | null {
  const v = (value ?? "").trim();
  const token = /^var\(\s*--[\w-]+\s*,\s*(.+)\)$/.exec(v);
  if (token) return parseColor(token[1]);
  if (!v || /gradient|url\(|var\(/.test(v)) return null;
  const hex = /^#([0-9a-f]{3,8})$/i.exec(v);
  if (hex) {
    let h = hex[1]!;
    if (h.length === 3 || h.length === 4) h = [...h].map((c) => c + c).join("");
    if (h.length !== 6 && h.length !== 8) return null;
    return { r: parseInt(h.slice(0, 2), 16), g: parseInt(h.slice(2, 4), 16), b: parseInt(h.slice(4, 6), 16), a: h.length === 8 ? round2(parseInt(h.slice(6, 8), 16) / 255) : 1 };
  }
  if (v === "transparent") return { r: 0, g: 0, b: 0, a: 0 };
  if (ctx === undefined) ctx = typeof document !== "undefined" ? document.createElement("canvas").getContext("2d") : null;
  if (!ctx) return null;
  ctx.fillStyle = "#010203";
  ctx.fillStyle = v;
  const out = String(ctx.fillStyle);
  if (out === "#010203" && v.toLowerCase() !== "#010203") return null;
  if (out.startsWith("#")) return parseColor(out);
  const m = /rgba?\(\s*(\d+),\s*(\d+),\s*(\d+)(?:,\s*([\d.]+))?\s*\)/.exec(out);
  return m ? { r: Number(m[1]), g: Number(m[2]), b: Number(m[3]), a: m[4] !== undefined ? Number(m[4]) : 1 } : null;
}

const h2 = (n: number) => Math.max(0, Math.min(255, Math.round(n))).toString(16).padStart(2, "0");

/** "#rrggbb" (no alpha). */
export const toHex = (c: Rgba): string => `#${h2(c.r)}${h2(c.g)}${h2(c.b)}`;

/** The CSS a colour writes: hex when opaque, rgba() otherwise. */
export function formatColor(c: Rgba): string {
  const a = Math.max(0, Math.min(1, round2(c.a)));
  return a >= 1 ? toHex(c) : `rgba(${Math.round(c.r)}, ${Math.round(c.g)}, ${Math.round(c.b)}, ${a})`;
}

export interface Hsv {
  h: number;
  s: number;
  v: number;
}

export function rgbToHsv({ r, g, b }: Rgba): Hsv {
  const R = r / 255;
  const G = g / 255;
  const B = b / 255;
  const max = Math.max(R, G, B);
  const min = Math.min(R, G, B);
  const d = max - min;
  let h = 0;
  if (d) {
    if (max === R) h = ((G - B) / d) % 6;
    else if (max === G) h = (B - R) / d + 2;
    else h = (R - G) / d + 4;
    h *= 60;
    if (h < 0) h += 360;
  }
  return { h, s: max ? d / max : 0, v: max };
}

export function hsvToRgb({ h, s, v }: Hsv, a = 1): Rgba {
  const c = v * s;
  const x = c * (1 - Math.abs(((h / 60) % 2) - 1));
  const m = v - c;
  const [r, g, b] = h < 60 ? [c, x, 0] : h < 120 ? [x, c, 0] : h < 180 ? [0, c, x] : h < 240 ? [0, x, c] : h < 300 ? [x, 0, c] : [c, 0, x];
  return { r: (r + m) * 255, g: (g + m) * 255, b: (b + m) * 255, a };
}
