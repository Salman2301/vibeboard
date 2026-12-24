// Content-addressed PNG storage and perceptual diffs between screenshots. The pixel work (decode, compare, scale) runs
// on worker threads (pixel-pool.ts, Rust as WebAssembly); this file owns the paths, the caches on disk and the numbers
// already worked out.
import { mkdir, open, readFile, rename, stat, writeFile } from "node:fs/promises";
import { dirname, join } from "node:path";
import { sha256 } from "../core/util.ts";
import { runPixels } from "./pixel-pool.ts";
import { encode, pngSize, type Decoded, type MaskRect } from "./pixels.ts";

export { pngSize, type Decoded, type MaskRect };

export const isHash = (s: string): boolean => /^[0-9a-f]{64}$/.test(s);

/** The widest and tallest an image route variant may ask for (?w=, ?fold=). */
export const MAX_VARIANT_WIDTH = 4096;
export const MAX_VARIANT_FOLD = 100_000;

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

/** The pixels as a PNG. */
export const encodePng = async (img: Decoded): Promise<Buffer> => encode(img);

async function writeAtomic(path: string, bytes: Buffer): Promise<void> {
  await mkdir(dirname(path), { recursive: true });
  const tmp = `${path}.${process.pid}.${Date.now()}.tmp`;
  await writeFile(tmp, bytes);
  await rename(tmp, path);
}

export class ImageStore {
  private home: string;
  private percents = new Map<string, number>();
  /** Files being made now, by path: whoever asks meanwhile waits for the same job. */
  private making = new Map<string, Promise<void>>();
  private diffMaking = new Map<string, Promise<{ percent: number; width: number; height: number }>>();

  constructor(home: string) {
    this.home = home;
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

  /** % of pixels that differ (masked rects ignored); 100 when the sizes differ. */
  async diffPercent(projectId: string, a: string, b: string, opts: { threshold: number; masks?: MaskRect[] }): Promise<number> {
    if (a === b) return 0;
    const key = `${a}|${b}|${opts.threshold}|${JSON.stringify(opts.masks ?? [])}`;
    const cached = this.percents.get(key);
    if (cached !== undefined) return cached;
    const { percent } = await runPixels({ op: "percent", a: this.imagePath(projectId, a), b: this.imagePath(projectId, b), threshold: opts.threshold, masks: opts.masks ?? [] });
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
    const inflight = this.diffMaking.get(path);
    if (inflight) return inflight;
    const work = (async () => {
      const { percent, width, height } = await runPixels({ op: "picture", a: this.imagePath(projectId, a), b: this.imagePath(projectId, b), out: path, threshold: opts.threshold, masks: opts.masks ?? [] });
      const result = { percent, width, height };
      const tmp = `${meta}.${process.pid}.${Date.now()}.tmp`;
      await writeFile(tmp, JSON.stringify(result));
      await rename(tmp, meta);
      return result;
    })();
    this.diffMaking.set(path, work);
    try {
      return await work;
    } finally {
      this.diffMaking.delete(path);
    }
  }

  /** A copy no larger than `maxSide` px on its longest side (box-filtered), cached next to the images. */
  async scaled(projectId: string, hash: string, maxSide: number): Promise<Buffer> {
    const original = this.imagePath(projectId, hash);
    const { width, height } = await pngFileSize(original);
    const factor = Math.ceil(Math.max(width, height) / maxSide);
    if (factor <= 1) return readFile(original);
    const path = join(this.projectDir(projectId), "scaled", `${hash}-${maxSide}.png`);
    await this.make(path, original, factor, null);
    return readFile(path);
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
    await this.make(path, original, factor, rows);
    return path;
  }

  private make(path: string, src: string, factor: number, rows: number | null): Promise<void> {
    const running = this.making.get(path);
    if (running) return running;
    const job = (async () => {
      const there = await stat(path).then(() => true, () => false);
      if (!there) await runPixels({ op: "variant", src, out: path, factor, rows });
    })().finally(() => this.making.delete(path));
    this.making.set(path, job);
    return job;
  }
}
