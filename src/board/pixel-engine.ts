// The image jobs of the board, as they run in a pixel worker: compare two stored PNGs, cut or scale one, draw a diff.
// Everything is by file path, so no pixels cross between threads. Decoded images stay in memory (bounded in bytes): a
// run compares each capture with its previous version, then cuts its thumbnails.
import { mkdirSync, readFileSync, renameSync, writeFileSync } from "node:fs";
import { dirname } from "node:path";
import { threadId } from "node:worker_threads";
import { compare, decode, downscale, encode, type Decoded, type MaskRect } from "./pixels.ts";

/**
 * Decoded RGBA kept in memory, in bytes: a full-page capture decodes to hundreds of MB (2880 x 18000 px is 207 MB), so
 * the cache is bounded by size, not by count. Per worker.
 */
export const DECODE_CACHE_BYTES = 256 * 1024 * 1024;

export type PixelJob =
  /** % of the pixels that differ (masked parts ignored), 100 when the sizes differ. */
  | { op: "percent"; a: string; b: string; threshold: number; masks: MaskRect[] }
  /** Write the diff picture; sizes that differ are compared on a canvas of the larger one. */
  | { op: "picture"; a: string; b: string; out: string; threshold: number; masks: MaskRect[] }
  /** Write the top `rows` rows of an image, scaled down by `factor`. */
  | { op: "variant"; src: string; out: string; factor: number; rows: number | null };

export interface PixelResult {
  percent: number;
  width: number;
  height: number;
}

let writes = 0;

function writeAtomic(path: string, bytes: Buffer): void {
  mkdirSync(dirname(path), { recursive: true });
  const tmp = `${path}.${process.pid}.${threadId}.${++writes}.tmp`;
  writeFileSync(tmp, bytes);
  renameSync(tmp, path);
}

const round = (n: number): number => Math.round(n * 1000) / 1000;

export class PixelEngine {
  /** Oldest use first. Stored images are content-addressed, so a path always means the same pixels. */
  private decoded = new Map<string, Decoded>();
  private bytes = 0;
  private limit: number;

  constructor(opts: { decodeCacheBytes?: number } = {}) {
    this.limit = opts.decodeCacheBytes ?? DECODE_CACHE_BYTES;
  }

  /** Bytes of decoded images held now. */
  get cacheBytes(): number {
    return this.bytes;
  }

  /** The pixels of a stored PNG, kept for the next job while they fit. */
  decode(path: string): Decoded {
    const hit = this.decoded.get(path);
    if (hit) {
      this.decoded.delete(path);
      this.decoded.set(path, hit);
      return hit;
    }
    const img = decode(readFileSync(path));
    if (img.data.length > this.limit) return img; // alone over the bound: whoever asked has it, nobody keeps it
    this.decoded.set(path, img);
    this.bytes += img.data.length;
    for (const [key, old] of this.decoded) {
      if (this.bytes <= this.limit) break;
      this.decoded.delete(key);
      this.bytes -= old.data.length;
    }
    return img;
  }

  run(job: PixelJob): PixelResult {
    if (job.op === "variant") {
      const img = this.decode(job.src);
      const height = Math.min(img.height, job.rows ?? img.height);
      const top = height === img.height ? img : { width: img.width, height, data: img.data.subarray(0, img.width * height * 4) };
      const out = job.factor > 1 ? downscale(top, job.factor) : top;
      writeAtomic(job.out, encode(out));
      return { percent: 0, width: out.width, height: out.height };
    }
    const a = this.decode(job.a);
    const b = this.decode(job.b);
    const sameSize = a.width === b.width && a.height === b.height;
    if (job.op === "percent") {
      if (!sameSize) return { percent: 100, width: a.width, height: a.height };
      const { mask, masked } = buildMask(a.width, a.height, job.masks);
      const counted = a.width * a.height - masked;
      const { count } = compare(a, b, { threshold: job.threshold, mask });
      return { percent: counted > 0 ? (count / counted) * 100 : 0, width: a.width, height: a.height };
    }
    const width = Math.max(a.width, b.width);
    const height = Math.max(a.height, b.height);
    const { mask, masked } = buildMask(width, height, sameSize ? job.masks : []);
    const { count, picture } = compare(padTo(a, width, height), padTo(b, width, height), { threshold: job.threshold, mask, picture: 0.2 });
    const counted = width * height - masked;
    writeAtomic(job.out, encode({ width, height, data: picture as Buffer }));
    return { percent: counted > 0 ? round((count / counted) * 100) : 0, width, height };
  }
}

function buildMask(width: number, height: number, rects: MaskRect[]): { mask: Uint8Array | undefined; masked: number } {
  if (rects.length === 0) return { mask: undefined, masked: 0 };
  const mask = new Uint8Array(width * height);
  for (const r of rects) {
    const x0 = Math.max(0, Math.floor((r.x / 100) * width));
    const y0 = Math.max(0, Math.floor((r.y / 100) * height));
    const x1 = Math.min(width, Math.ceil(((r.x + r.w) / 100) * width));
    const y1 = Math.min(height, Math.ceil(((r.y + r.h) / 100) * height));
    for (let y = y0; y < y1; y++) mask.fill(1, y * width + x0, y * width + x1);
  }
  let masked = 0;
  for (const v of mask) masked += v;
  return { mask, masked };
}

function padTo(img: Decoded, width: number, height: number): Decoded {
  if (img.width === width && img.height === height) return img;
  const data = Buffer.alloc(width * height * 4);
  for (let y = 0; y < img.height; y++) img.data.copy(data, y * width * 4, y * img.width * 4, (y + 1) * img.width * 4);
  return { width, height, data };
}
