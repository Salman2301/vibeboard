// PNG and pixel work in one thread, synchronously: decode, encode, compare, scale. The heavy loops are Rust compiled to
// WebAssembly (pixels.wasm, sources in native/pixels); inflate and deflate are Node's own zlib. A PNG the fast path does
// not read (palette, grey, 16 bits, interlaced) goes through pngjs. Used by the pixel worker (pixel-worker.ts), so none
// of it blocks the daemon.
import { readFileSync } from "node:fs";
import { totalmem } from "node:os";
import { crc32, deflateSync, inflateSync } from "node:zlib";
import { PNG } from "pngjs";

export interface Decoded {
  width: number;
  height: number;
  /** RGBA, 8 bits per channel. */
  data: Buffer;
}

export interface MaskRect {
  /** All in % of the image. */
  x: number;
  y: number;
  w: number;
  h: number;
}

const SIGNATURE = Buffer.from([137, 80, 78, 71, 13, 10, 26, 10]);
/** Past this the module's memory is let go after a job (WebAssembly memory never shrinks). */
const KEEP_MEMORY_BYTES = Math.min(256, Math.max(192, Math.floor(totalmem() / 16 / (1024 * 1024)))) * 1024 * 1024;
const CBRT_STEPS = 4096;

interface Exports {
  memory: { buffer: ArrayBuffer };
  take(size: number): number;
  give(ptr: number, size: number): void;
  lin_table(): number;
  cbrt_table(): number;
  unfilter(raw: number, width: number, height: number, channels: number, out: number): number;
  opaque(img: number, pixels: number): number;
  filter(img: number, width: number, height: number, channels: number, out: number): void;
  downscale(img: number, width: number, height: number, factor: number, out: number): void;
  diff(a: number, b: number, mask: number, out: number, width: number, height: number, threshold: number, alpha: number): number;
}

/** The part of the engine's WebAssembly used here (@types/node declares none of it without the DOM's types). */
declare const WebAssembly: {
  Module: new (bytes: Uint8Array) => object;
  Instance: new (module: object, imports: Record<string, Record<string, unknown>>) => { exports: unknown };
};

let compiled: object | null = null;
let live: Exports | null = null;

function core(): Exports {
  if (live) return live;
  compiled ??= new WebAssembly.Module(readFileSync(new URL("./pixels.wasm", import.meta.url)));
  const wasm = new WebAssembly.Instance(compiled, { env: { cbrt: Math.cbrt } }).exports as Exports;
  // The colour tables come from this engine's Math, so a comparison equals pixelmatch's to the last bit.
  const lin = new Float64Array(wasm.memory.buffer, wasm.lin_table(), 257);
  for (let i = 0; i < 256; i++) {
    const c = i / 255;
    lin[i] = c <= 0.04045 ? c / 12.92 : ((c + 0.055) / 1.055) ** 2.4;
  }
  lin[256] = lin[255];
  const roots = new Float64Array(wasm.memory.buffer, wasm.cbrt_table(), CBRT_STEPS + 2);
  for (let i = 0; i < roots.length; i++) roots[i] = Math.cbrt(i / CBRT_STEPS);
  return (live = wasm);
}

/** Run `fn` with buffers in the module's memory; they are given back after it. */
function withMemory<T>(fn: (wasm: Exports, room: (size: number, from?: Uint8Array) => number) => T): T {
  const wasm = core();
  const taken: [number, number][] = [];
  const room = (size: number, from?: Uint8Array): number => {
    const ptr = wasm.take(size) >>> 0;
    if (ptr === 0) throw new Error(`out of memory for an image of ${size} bytes`);
    taken.push([ptr, size]);
    if (from) new Uint8Array(wasm.memory.buffer, ptr, size).set(from);
    return ptr;
  };
  try {
    return fn(wasm, room);
  } catch (err) {
    live = null; // whatever state it is in, the next job starts clean
    throw err;
  } finally {
    if (live && wasm.memory.buffer.byteLength > KEEP_MEMORY_BYTES) live = null;
    else if (live) for (const [ptr, size] of taken) wasm.give(ptr, size);
  }
}

/** A copy of the module's bytes: its memory is reused by the next job. */
const copyOut = (wasm: Exports, ptr: number, size: number): Buffer => Buffer.from(new Uint8Array(wasm.memory.buffer, ptr, size));

/** Width and height from the IHDR chunk; throws when the bytes are not a PNG. */
export function pngSize(png: Buffer): { width: number; height: number } {
  if (png.length < 24 || !png.subarray(0, 8).equals(SIGNATURE) || png.toString("latin1", 12, 16) !== "IHDR") throw new Error("not a PNG image");
  return { width: png.readUInt32BE(16), height: png.readUInt32BE(20) };
}

/** The compressed rows of an 8-bit RGB or RGBA PNG; null for any other kind, or one that is damaged. */
function plainPng(png: Buffer): { width: number; height: number; channels: 3 | 4; idat: Buffer } | null {
  const { width, height } = pngSize(png);
  const [depth, colour, , , interlace] = png.subarray(24, 29);
  if (depth !== 8 || (colour !== 2 && colour !== 6) || interlace !== 0 || width === 0 || height === 0) return null;
  const idat: Buffer[] = [];
  let at = 8;
  while (at + 12 <= png.length) {
    const size = png.readUInt32BE(at);
    const end = at + 8 + size;
    if (end + 4 > png.length || crc32(png.subarray(at + 4, end)) !== png.readUInt32BE(end)) return null;
    const type = png.toString("latin1", at + 4, at + 8);
    if (type === "tRNS") return null;
    if (type === "IDAT") idat.push(png.subarray(at + 8, end));
    if (type === "IEND") return idat.length > 0 ? { width, height, channels: colour === 6 ? 4 : 3, idat: idat.length === 1 ? idat[0] : Buffer.concat(idat) } : null;
    at = end + 4;
  }
  return null;
}

/** A PNG's pixels. Throws when the bytes are not a readable PNG. */
export function decode(png: Buffer): Decoded {
  const plain = plainPng(png);
  if (plain) {
    const { width, height, channels, idat } = plain;
    const size = (width * channels + 1) * height;
    let rows: Buffer | null = null;
    try {
      rows = inflateSync(idat, { maxOutputLength: size, chunkSize: Math.max(64, size) });
    } catch {
      rows = null;
    }
    if (rows?.length === size) {
      const data = withMemory((wasm, room) => {
        const raw = room(size, rows);
        const out = room(width * height * 4);
        return wasm.unfilter(raw, width, height, channels, out) === 1 ? copyOut(wasm, out, width * height * 4) : null;
      });
      if (data) return { width, height, data };
    }
  }
  const img = PNG.sync.read(png);
  return { width: img.width, height: img.height, data: img.data };
}

function chunk(type: string, data: Buffer): Buffer {
  const out = Buffer.alloc(data.length + 12);
  out.writeUInt32BE(data.length, 0);
  out.write(type, 4, "latin1");
  data.copy(out, 8);
  out.writeUInt32BE(crc32(out.subarray(4, data.length + 8)), data.length + 8);
  return out;
}

/** The pixels as a PNG (without an alpha channel when every pixel is opaque). */
export function encode(img: Decoded): Buffer {
  const { width, height } = img;
  const { rows, channels } = withMemory((wasm, room) => {
    const src = room(width * height * 4, img.data);
    const channels = wasm.opaque(src, width * height) === 1 ? 3 : 4;
    const size = (width * channels + 1) * height;
    const out = room(size);
    wasm.filter(src, width, height, channels, out);
    return { rows: copyOut(wasm, out, size), channels };
  });
  const head = Buffer.alloc(13);
  head.writeUInt32BE(width, 0);
  head.writeUInt32BE(height, 4);
  head[8] = 8;
  head[9] = channels === 4 ? 6 : 2;
  return Buffer.concat([SIGNATURE, chunk("IHDR", head), chunk("IDAT", deflateSync(rows, { level: 6, memLevel: 9 })), chunk("IEND", Buffer.alloc(0))]);
}

/** Box-filtered down by a whole factor. */
export function downscale(img: Decoded, factor: number): Decoded {
  const width = Math.max(1, Math.floor(img.width / factor));
  const height = Math.max(1, Math.floor(img.height / factor));
  const data = withMemory((wasm, room) => {
    const src = room(img.data.length, img.data);
    const out = room(width * height * 4);
    wasm.downscale(src, img.width, img.height, factor, out);
    return copyOut(wasm, out, width * height * 4);
  });
  return { width, height, data };
}

/**
 * How many pixels differ between two images of one size (pixelmatch's count, anti-aliasing left out), and the diff
 * picture when `picture` gives the opacity of the unchanged part.
 */
export function compare(a: Decoded, b: Decoded, opts: { threshold: number; mask?: Uint8Array; picture?: number }): { count: number; picture: Buffer | null } {
  const { width, height } = a;
  if (b.width !== width || b.height !== height) throw new Error(`images of different sizes: ${width}x${height} and ${b.width}x${b.height}`);
  if (opts.picture === undefined && a.data.equals(b.data)) return { count: 0, picture: null };
  return withMemory((wasm, room) => {
    const size = width * height * 4;
    const one = room(size, a.data);
    const two = room(size, b.data);
    const mask = opts.mask ? room(width * height, opts.mask) : 0;
    const out = opts.picture === undefined ? 0 : room(size);
    const count = wasm.diff(one, two, mask, out, width, height, opts.threshold, opts.picture ?? 0) >>> 0;
    return { count, picture: out ? copyOut(wasm, out, size) : null };
  });
}
