// Content-addressed PNG storage and perceptual diffs (pixelmatch) between screenshots.
import { mkdir, open, readFile, rename, stat, writeFile } from "node:fs/promises";
import { dirname, join } from "node:path";
import pixelmatch from "pixelmatch";
import { PNG } from "pngjs";
import { sha256 } from "../core/util.ts";

const SIGNATURE = Buffer.from([137, 80, 78, 71, 13, 10, 26, 10]);

export interface MaskRect {
  x: number;
  y: number;
  w: number;
  h: number;
}

export interface Decoded {
  width: number;
  height: number;
  data: Buffer;
}

export const isHash = (s: string): boolean => /^[0-9a-f]{64}$/.test(s);

/**
 * Decoded RGBA kept in memory, in bytes: a full-page capture decodes to hundreds of MB (2880 x 18000 px is
 * 207 MB), so the cache is bounded by size, not by count.
 */
export const DECODE_CACHE_BYTES = 512 * 1024 * 1024;

/** The widest and tallest an image route variant may ask for (?w=, ?fold=). */
export const MAX_VARIANT_WIDTH = 4096;
export const MAX_VARIANT_FOLD = 100_000;

export interface ImageStoreOptions {
  /** Bound of the decoded-image cache (DECODE_CACHE_BYTES). */
  decodeCacheBytes?: number;
}

/** Width and height from the IHDR chunk; throws when the bytes are not a PNG. */
export function pngSize(png: Buffer): { width: number; height: number } {
  if (png.length < 24 || !png.subarray(0, 8).equals(SIGNATURE) || png.toString("latin1", 12, 16) !== "IHDR") throw new Error("not a PNG image");
  return { width: png.readUInt32BE(16), height: png.readUInt32BE(20) };
}

/** pngSize of a file, reading only its header. */
async function pngFileSize(path: string): Promise<{ width: number; height: number }> {
  const file = await open(path, "r");
  try {
    const head = Buffer.alloc(24);
    await file.read(head, 0, 24, 0);
    return pngSize(head);
  } finally {
    await file.close();
  }
}

export function decodePng(png: Buffer): Promise<Decoded> {
  return new Promise((resolve, reject) => {
    new PNG().parse(png, (err, img) => (err ? reject(err) : resolve({ width: img.width, height: img.height, data: img.data })));
  });
}

export function encodePng(img: Decoded): Promise<Buffer> {
  return new Promise((resolve, reject) => {
    const png = new PNG({ width: img.width, height: img.height });
    img.data.copy(png.data);
    const chunks: Buffer[] = [];
    png
      .pack()
      .on("data", (c: Buffer) => chunks.push(c))
      .on("end", () => resolve(Buffer.concat(chunks)))
      .on("error", reject);
  });
}

async function writeAtomic(path: string, bytes: Buffer): Promise<void> {
  await mkdir(dirname(path), { recursive: true });
  const tmp = `${path}.${process.pid}.${Date.now()}.tmp`;
  await writeFile(tmp, bytes);
  await rename(tmp, path);
}

export class ImageStore {
  private home: string;
  /** Oldest use first; `bytes` is 0 while decoding. */
  private decoded = new Map<string, { image: Promise<Decoded>; bytes: number }>();
  private decodedBytes = 0;
  private decodeCacheBytes: number;
  private percents = new Map<string, number>();

  constructor(home: string, opts: ImageStoreOptions = {}) {
    this.home = home;
    this.decodeCacheBytes = opts.decodeCacheBytes ?? DECODE_CACHE_BYTES;
  }

  projectDir(projectId: string): string {
    return join(this.home, "projects", projectId);
  }

  imagePath(projectId: string, hash: string): string {
    if (!isHash(hash)) throw new Error(`invalid image hash: ${hash}`);
    return join(this.projectDir(projectId), "images", `${hash}.png`);
  }

  diffPath(projectId: string, name: string): string {
    if (!/^[A-Za-z0-9_-]+-[A-Za-z0-9_-]+$/.test(name)) throw new Error(`invalid diff name: ${name}`);
    return join(this.projectDir(projectId), "diffs", `${name}.png`);
  }

  async store(projectId: string, png: Buffer): Promise<{ hash: string; width: number; height: number }> {
    const { width, height } = pngSize(png);
    const hash = sha256(png);
    const path = this.imagePath(projectId, hash);
    const exists = await stat(path).then(() => true, () => false);
    if (!exists) await writeAtomic(path, png);
    return { hash, width, height };
  }

  /**
   * Decoded RGBA, memoised for the most recently used images up to the cache's byte bound (a run compares each
   * capture against its previous version, and the image route cuts variants from them).
   */
  decode(projectId: string, hash: string): Promise<Decoded> {
    const key = `${projectId}/${hash}`;
    const hit = this.decoded.get(key);
    if (hit) {
      this.decoded.delete(key);
      this.decoded.set(key, hit);
      return hit.image;
    }
    const entry = { image: readFile(this.imagePath(projectId, hash)).then(decodePng), bytes: 0 };
    this.decoded.set(key, entry);
    entry.image.then(
      (img) => {
        if (this.decoded.get(key) !== entry) return;
        entry.bytes = img.data.length;
        this.decodedBytes += entry.bytes;
        this.trimDecoded(key);
      },
      () => {
        if (this.decoded.get(key) === entry) this.decoded.delete(key);
      },
    );
    return entry.image;
  }

  /** Bytes of decoded images held now (tests, diagnostics). */
  get decodedCacheBytes(): number {
    return this.decodedBytes;
  }

  /** Drops the least recently used decoded images until the cache fits; `keep` (just decoded) goes last. */
  private trimDecoded(keep: string): void {
    for (const [key, entry] of this.decoded) {
      if (this.decodedBytes <= this.decodeCacheBytes) return;
      if (key === keep || entry.bytes === 0) continue;
      this.decoded.delete(key);
      this.decodedBytes -= entry.bytes;
    }
    const kept = this.decoded.get(keep);
    if (this.decodedBytes > this.decodeCacheBytes && kept && kept.bytes > 0) {
      // Alone over the bound: whoever asked has it, nobody keeps it.
      this.decoded.delete(keep);
      this.decodedBytes -= kept.bytes;
    }
  }

  /** % of pixels that differ (masked rects ignored); 100 when the sizes differ. */
  async diffPercent(projectId: string, a: string, b: string, opts: { threshold: number; masks?: MaskRect[] }): Promise<number> {
    if (a === b) return 0;
    const key = `${a}|${b}|${opts.threshold}|${JSON.stringify(opts.masks ?? [])}`;
    const cached = this.percents.get(key);
    if (cached !== undefined) return cached;
    const [ia, ib] = await Promise.all([this.decode(projectId, a), this.decode(projectId, b)]);
    let percent = 100;
    if (ia.width === ib.width && ia.height === ib.height) {
      const mask = buildMask(ia.width, ia.height, opts.masks ?? []);
      const differing = pixelmatch(ia.data, ib.data, null, ia.width, ia.height, { threshold: opts.threshold, ignoreMask: mask.mask });
      const counted = ia.width * ia.height - mask.masked;
      percent = counted > 0 ? (differing / counted) * 100 : 0;
    }
    this.percents.set(key, percent);
    if (this.percents.size > 2000) this.percents.delete(this.percents.keys().next().value as string);
    return percent;
  }

  /**
   * A diff image of two stored PNGs (cached on disk as diffs/<name>.png with a JSON sidecar).
   * Different sizes are compared on a canvas of the larger size; the uncovered area counts as changed.
   */
  async diffImage(projectId: string, name: string, a: string, b: string, opts: { threshold: number; masks?: MaskRect[] }): Promise<{ percent: number; width: number; height: number }> {
    const path = this.diffPath(projectId, name);
    const meta = `${path.slice(0, -4)}.json`;
    const cached = await readFile(meta, "utf8").then((t) => JSON.parse(t) as { percent: number; width: number; height: number }, () => null);
    if (cached && (await stat(path).then(() => true, () => false))) return cached;
    const [ia, ib] = await Promise.all([this.decode(projectId, a), this.decode(projectId, b)]);
    const width = Math.max(ia.width, ib.width);
    const height = Math.max(ia.height, ib.height);
    const pa = padTo(ia, width, height);
    const pb = padTo(ib, width, height);
    const out = Buffer.alloc(width * height * 4);
    const mask = buildMask(width, height, ia.width === ib.width && ia.height === ib.height ? (opts.masks ?? []) : []);
    const differing = pixelmatch(pa.data, pb.data, out, width, height, { threshold: opts.threshold, ignoreMask: mask.mask, alpha: 0.2 });
    const counted = width * height - mask.masked;
    const result = { percent: counted > 0 ? round((differing / counted) * 100) : 0, width, height };
    await writeAtomic(path, await encodePng({ width, height, data: out }));
    await writeFile(meta, JSON.stringify(result));
    return result;
  }

  /** A copy no larger than `maxSide` px on its longest side (box-filtered), cached next to the images. */
  async scaled(projectId: string, hash: string, maxSide: number): Promise<Buffer> {
    const original = this.imagePath(projectId, hash);
    const { width, height } = pngSize(await readFile(original));
    const factor = Math.ceil(Math.max(width, height) / maxSide);
    if (factor <= 1) return readFile(original);
    const path = join(this.projectDir(projectId), "scaled", `${hash}-${maxSide}.png`);
    const cached = await readFile(path).catch(() => null);
    if (cached) return cached;
    const img = await this.decode(projectId, hash);
    const png = await encodePng(downscale(img, factor));
    await writeAtomic(path, png);
    return png;
  }

  /**
   * The image route's variant: the top `fold` rows of the image (all of it when absent or taller), box-filtered
   * down by a whole factor to no wider than `width` px (never up). Returns the PNG's path: the original when
   * nothing changes, else a copy cached next to the images (named by factor and rows, so many asked widths share
   * a file).
   */
  async variant(projectId: string, hash: string, opts: { width?: number | null; fold?: number | null }): Promise<string> {
    const original = this.imagePath(projectId, hash);
    const { width, height } = await pngFileSize(original);
    const factor = opts.width ? Math.max(1, Math.ceil(width / opts.width)) : 1;
    const rows = opts.fold ? Math.max(1, Math.min(height, Math.floor(opts.fold))) : height;
    if (factor === 1 && rows === height) return original;
    const path = join(this.projectDir(projectId), "scaled", `${hash}-x${factor}-h${rows}.png`);
    if (await stat(path).then(() => true, () => false)) return path;
    const img = await this.decode(projectId, hash);
    const top = rows === height ? img : { width, height: rows, data: img.data.subarray(0, width * rows * 4) };
    await writeAtomic(path, await encodePng(factor > 1 ? downscale(top, factor) : top));
    return path;
  }
}

const round = (n: number): number => Math.round(n * 1000) / 1000;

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

function downscale(img: Decoded, factor: number): Decoded {
  const width = Math.max(1, Math.floor(img.width / factor));
  const height = Math.max(1, Math.floor(img.height / factor));
  const data = Buffer.alloc(width * height * 4);
  const n = factor * factor;
  for (let y = 0; y < height; y++) {
    for (let x = 0; x < width; x++) {
      let r = 0;
      let g = 0;
      let b = 0;
      let a = 0;
      for (let dy = 0; dy < factor; dy++) {
        const row = (y * factor + dy) * img.width;
        for (let dx = 0; dx < factor; dx++) {
          const i = (row + x * factor + dx) * 4;
          r += img.data[i];
          g += img.data[i + 1];
          b += img.data[i + 2];
          a += img.data[i + 3];
        }
      }
      const o = (y * width + x) * 4;
      data[o] = Math.round(r / n);
      data[o + 1] = Math.round(g / n);
      data[o + 2] = Math.round(b / n);
      data[o + 3] = Math.round(a / n);
    }
  }
  return { width, height, data };
}
