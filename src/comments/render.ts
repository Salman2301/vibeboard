// Draws a comment's annotations and pin onto a screenshot (RGBA pixels from pngjs), so
// the agent gets the same marks the person drew on the board.
import { PNG } from "pngjs";
import type { Annotation } from "../shared/types.ts";

export type Rgba = readonly [number, number, number, number];

export interface Raster {
  width: number;
  height: number;
  /** RGBA, 4 bytes per pixel, row-major. */
  data: Buffer;
}

const NAMED_COLORS: Record<string, string> = {
  red: "#ff3b30",
  orange: "#ff9500",
  yellow: "#ffcc00",
  green: "#34c759",
  lime: "#c6f432",
  blue: "#007aff",
  indigo: "#5b5bd6",
  purple: "#af52de",
  pink: "#ff2d55",
  magenta: "#ff00ff",
  cyan: "#32ade6",
  black: "#000000",
  white: "#ffffff",
};

export const DEFAULT_ANNOTATION_COLOR = "#ff2d55";
const PIN_FILL: Rgba = [0xc6, 0xf4, 0x32, 255];
const PIN_RING: Rgba = [255, 255, 255, 255];
const PIN_OUTLINE: Rgba = [0x16, 0x16, 0x1a, 255];

/** "#rgb", "#rgba", "#rrggbb", "#rrggbbaa", "rgb(…)", "rgba(…)" or a basic colour name; null when unreadable. */
export function parseColor(input: string): Rgba | null {
  const text = input.trim().toLowerCase();
  if (NAMED_COLORS[text]) return parseColor(NAMED_COLORS[text]);
  const hex = /^#([0-9a-f]{3,4}|[0-9a-f]{6}|[0-9a-f]{8})$/.exec(text);
  if (hex) {
    let digits = hex[1];
    if (digits.length <= 4) digits = [...digits].map((d) => d + d).join("");
    const n = (i: number) => parseInt(digits.slice(i, i + 2), 16);
    return [n(0), n(2), n(4), digits.length === 8 ? n(6) : 255];
  }
  const fn = /^rgba?\(\s*([\d.]+)\s*,\s*([\d.]+)\s*,\s*([\d.]+)\s*(?:,\s*([\d.]+%?)\s*)?\)$/.exec(text);
  if (fn) {
    const channel = (v: string) => Math.max(0, Math.min(255, Math.round(Number(v))));
    let alpha = 255;
    if (fn[4] !== undefined) {
      const a = fn[4].endsWith("%") ? Number(fn[4].slice(0, -1)) / 100 : Number(fn[4]);
      alpha = Math.max(0, Math.min(255, Math.round(a * 255)));
    }
    const rgb = [channel(fn[1]), channel(fn[2]), channel(fn[3])];
    if (rgb.some((c) => Number.isNaN(c)) || Number.isNaN(alpha)) return null;
    return [rgb[0], rgb[1], rgb[2], alpha];
  }
  return null;
}

/** A coverage mask: shapes are rasterised into it, then composited once so overlaps don't double-blend. */
class Mask {
  readonly width: number;
  readonly height: number;
  readonly bits: Uint8Array;
  #minX = Infinity;
  #minY = Infinity;
  #maxX = -1;
  #maxY = -1;

  constructor(width: number, height: number) {
    this.width = width;
    this.height = height;
    this.bits = new Uint8Array(width * height);
  }

  set(x: number, y: number): void {
    if (x < 0 || y < 0 || x >= this.width || y >= this.height) return;
    this.bits[y * this.width + x] = 1;
    if (x < this.#minX) this.#minX = x;
    if (x > this.#maxX) this.#maxX = x;
    if (y < this.#minY) this.#minY = y;
    if (y > this.#maxY) this.#maxY = y;
  }

  fillRect(x0: number, y0: number, x1: number, y1: number): void {
    const left = Math.max(0, Math.min(x0, x1));
    const right = Math.min(this.width - 1, Math.max(x0, x1));
    const top = Math.max(0, Math.min(y0, y1));
    const bottom = Math.min(this.height - 1, Math.max(y0, y1));
    for (let y = top; y <= bottom; y++) for (let x = left; x <= right; x++) this.set(x, y);
  }

  /** A round brush `size` pixels across, centred on (cx, cy). */
  stamp(cx: number, cy: number, size: number): void {
    if (size <= 1) return this.set(cx, cy);
    const lo = -Math.floor(size / 2);
    const hi = Math.ceil(size / 2) - 1;
    const centre = size % 2 === 0 ? -0.5 : 0;
    const r2 = (size / 2) * (size / 2);
    for (let dy = lo; dy <= hi; dy++) {
      for (let dx = lo; dx <= hi; dx++) {
        if ((dx - centre) ** 2 + (dy - centre) ** 2 <= r2) this.set(cx + dx, cy + dy);
      }
    }
  }

  /** Bresenham, stamping the brush at every step for thickness. */
  line(x0: number, y0: number, x1: number, y1: number, size: number): void {
    const dx = Math.abs(x1 - x0);
    const dy = -Math.abs(y1 - y0);
    const sx = x0 < x1 ? 1 : -1;
    const sy = y0 < y1 ? 1 : -1;
    let err = dx + dy;
    let x = x0;
    let y = y0;
    for (;;) {
      this.stamp(x, y, size);
      if (x === x1 && y === y1) return;
      const e2 = 2 * err;
      if (e2 >= dy) {
        err += dy;
        x += sx;
      }
      if (e2 <= dx) {
        err += dx;
        y += sy;
      }
    }
  }

  disc(cx: number, cy: number, radius: number): void {
    const r = Math.ceil(radius);
    for (let dy = -r; dy <= r; dy++) {
      for (let dx = -r; dx <= r; dx++) {
        if (dx * dx + dy * dy <= radius * radius) this.set(Math.round(cx) + dx, Math.round(cy) + dy);
      }
    }
  }

  triangle(a: Point, b: Point, c: Point): void {
    const minX = Math.max(0, Math.floor(Math.min(a[0], b[0], c[0])));
    const maxX = Math.min(this.width - 1, Math.ceil(Math.max(a[0], b[0], c[0])));
    const minY = Math.max(0, Math.floor(Math.min(a[1], b[1], c[1])));
    const maxY = Math.min(this.height - 1, Math.ceil(Math.max(a[1], b[1], c[1])));
    const edge = (p: Point, q: Point, x: number, y: number) => (q[0] - p[0]) * (y - p[1]) - (q[1] - p[1]) * (x - p[0]);
    for (let y = minY; y <= maxY; y++) {
      for (let x = minX; x <= maxX; x++) {
        const e1 = edge(a, b, x, y);
        const e2 = edge(b, c, x, y);
        const e3 = edge(c, a, x, y);
        if ((e1 >= 0 && e2 >= 0 && e3 >= 0) || (e1 <= 0 && e2 <= 0 && e3 <= 0)) this.set(x, y);
      }
    }
  }

  /** Blend `color` onto the raster wherever the mask is set, then clear the mask. */
  paint(raster: Raster, color: Rgba): void {
    const alpha = color[3] / 255;
    for (let y = this.#minY; y <= this.#maxY; y++) {
      for (let x = this.#minX; x <= this.#maxX; x++) {
        const i = y * this.width + x;
        if (!this.bits[i]) continue;
        this.bits[i] = 0;
        const p = i * 4;
        const d = raster.data;
        d[p] = Math.round(color[0] * alpha + d[p] * (1 - alpha));
        d[p + 1] = Math.round(color[1] * alpha + d[p + 1] * (1 - alpha));
        d[p + 2] = Math.round(color[2] * alpha + d[p + 2] * (1 - alpha));
        d[p + 3] = Math.round(255 * (alpha + (d[p + 3] / 255) * (1 - alpha)));
      }
    }
    this.#minX = Infinity;
    this.#minY = Infinity;
    this.#maxX = -1;
    this.#maxY = -1;
  }
}

type Point = [number, number];

/** Stroke widths are given for a ~400 px wide screenshot (as drawn on the board) and scale with the image. */
export function strokeUnit(width: number): number {
  return Math.max(1, width / 400);
}

const toPx = (percent: number, size: number): number => Math.max(0, Math.min(size - 1, Math.round((percent / 100) * size)));

function drawBox(mask: Mask, a: Point, b: Point, stroke: number): void {
  const [x0, x1] = [Math.min(a[0], b[0]), Math.max(a[0], b[0])];
  const [y0, y1] = [Math.min(a[1], b[1]), Math.max(a[1], b[1])];
  mask.fillRect(x0, y0, x1, y0 + stroke - 1);
  mask.fillRect(x0, y1 - stroke + 1, x1, y1);
  mask.fillRect(x0, y0, x0 + stroke - 1, y1);
  mask.fillRect(x1 - stroke + 1, y0, x1, y1);
}

function drawArrow(mask: Mask, from: Point, to: Point, stroke: number): void {
  const dx = to[0] - from[0];
  const dy = to[1] - from[1];
  const length = Math.hypot(dx, dy);
  if (length < 1) return mask.stamp(from[0], from[1], stroke);
  const head = Math.min(length, Math.max(4 * stroke, 12));
  const halfWidth = head * 0.55;
  const ux = dx / length;
  const uy = dy / length;
  const base: Point = [to[0] - ux * head, to[1] - uy * head];
  // The shaft stops inside the head so its round cap never pokes past the tip.
  const shaftEnd: Point = [Math.round(base[0] + ux * head * 0.3), Math.round(base[1] + uy * head * 0.3)];
  mask.line(from[0], from[1], shaftEnd[0], shaftEnd[1], stroke);
  mask.triangle(to, [base[0] - uy * halfWidth, base[1] + ux * halfWidth], [base[0] + uy * halfWidth, base[1] - ux * halfWidth]);
}

function drawEllipse(mask: Mask, a: Point, b: Point, stroke: number): void {
  const cx = (a[0] + b[0]) / 2;
  const cy = (a[1] + b[1]) / 2;
  const rx = Math.abs(b[0] - a[0]) / 2;
  const ry = Math.abs(b[1] - a[1]) / 2;
  if (rx < 1 && ry < 1) return mask.stamp(Math.round(cx), Math.round(cy), stroke);
  // Ramanujan's perimeter, sampled about every 2 px and joined with the brush.
  const perimeter = Math.PI * (3 * (rx + ry) - Math.sqrt((3 * rx + ry) * (rx + 3 * ry)));
  const steps = Math.max(16, Math.ceil(perimeter / 2));
  let prev: Point = [Math.round(cx + rx), Math.round(cy)];
  for (let i = 1; i <= steps; i++) {
    const t = (i / steps) * Math.PI * 2;
    const next: Point = [Math.round(cx + rx * Math.cos(t)), Math.round(cy + ry * Math.sin(t))];
    mask.line(prev[0], prev[1], next[0], next[1], stroke);
    prev = next;
  }
}

/** The stroke size's scale against the medium default (1 thin, 2 medium, 3 thick). */
export function strokeScale(stroke: Annotation["stroke"]): number {
  return stroke === 1 ? 0.5 : stroke === 3 ? 1.75 : 1;
}

function drawPen(mask: Mask, points: Point[], stroke: number): void {
  if (points.length === 1) return mask.stamp(points[0][0], points[0][1], stroke);
  for (let i = 1; i < points.length; i++) mask.line(points[i - 1][0], points[i - 1][1], points[i][0], points[i][1], stroke);
}

/** Draws every annotation, then the pin on top (x, y in percent), in place. */
export function drawComment(raster: Raster, annotations: Annotation[], pin: { x: number; y: number } | null): void {
  const mask = new Mask(raster.width, raster.height);
  const unit = strokeUnit(raster.width);
  for (const annotation of annotations) {
    const color = parseColor(annotation.color) ?? (parseColor(DEFAULT_ANNOTATION_COLOR) as Rgba);
    const points = annotation.points.map(([x, y]): Point => [toPx(x, raster.width), toPx(y, raster.height)]);
    if (points.length === 0) continue;
    const width = (base: number) => Math.max(1, Math.round(base * unit * strokeScale(annotation.stroke)));
    if (annotation.kind === "box" && points.length >= 2) drawBox(mask, points[0], points[1], width(4));
    else if (annotation.kind === "ellipse" && points.length >= 2) drawEllipse(mask, points[0], points[1], width(4));
    else if (annotation.kind === "arrow" && points.length >= 2) drawArrow(mask, points[0], points[1], width(6));
    else if (annotation.kind === "line" && points.length >= 2) mask.line(points[0][0], points[0][1], points[1][0], points[1][1], width(4));
    else drawPen(mask, points, width(4));
    mask.paint(raster, color);
  }
  if (pin) {
    const cx = toPx(pin.x, raster.width);
    const cy = toPx(pin.y, raster.height);
    const radius = 9 * unit;
    const ring = 3 * unit;
    mask.disc(cx, cy, radius + ring + Math.max(1, 1.5 * unit));
    mask.paint(raster, PIN_OUTLINE);
    mask.disc(cx, cy, radius + ring);
    mask.paint(raster, PIN_RING);
    mask.disc(cx, cy, radius);
    mask.paint(raster, PIN_FILL);
  }
}

export function decodePng(bytes: Buffer): Promise<PNG> {
  return new Promise((resolve, reject) => {
    let settled = false;
    new PNG().parse(bytes, (error, png) => {
      if (settled) return;
      settled = true;
      if (error) reject(error);
      else resolve(png);
    });
  });
}

export function encodePng(raster: Raster): Promise<Buffer> {
  const png = new PNG({ width: raster.width, height: raster.height });
  raster.data.copy(png.data);
  return new Promise((resolve, reject) => {
    const chunks: Buffer[] = [];
    png
      .pack()
      .on("data", (chunk: Buffer) => chunks.push(chunk))
      .on("end", () => resolve(Buffer.concat(chunks)))
      .on("error", reject);
  });
}
