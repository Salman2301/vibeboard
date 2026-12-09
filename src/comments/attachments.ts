// Reference files attached to comments: type sniffed from the bytes (never trusted from the
// upload's headers), dimensions read from the image header, stored content-addressed.
import { randomBytes } from "node:crypto";
import { access, mkdir, rename, writeFile } from "node:fs/promises";
import { dirname, join } from "node:path";
import { HttpError } from "../core/context.ts";
import { decodePng } from "./render.ts";

export const MAX_ATTACHMENT_BYTES = 20 * 1024 * 1024;
/** Decoding a PNG this large would take hundreds of MB of RAM for a reference image. */
const MAX_PNG_PIXELS = 50_000_000;

export interface FileKind {
  mime: "image/png" | "image/jpeg" | "image/webp" | "image/gif" | "application/pdf";
  ext: "png" | "jpg" | "webp" | "gif" | "pdf";
}

const KINDS: Record<FileKind["mime"], FileKind> = {
  "image/png": { mime: "image/png", ext: "png" },
  "image/jpeg": { mime: "image/jpeg", ext: "jpg" },
  "image/webp": { mime: "image/webp", ext: "webp" },
  "image/gif": { mime: "image/gif", ext: "gif" },
  "application/pdf": { mime: "application/pdf", ext: "pdf" },
};

export const ACCEPTED_TYPES = "PNG, JPEG, WebP or GIF images, or a PDF";

const startsWith = (bytes: Buffer, signature: number[], offset = 0): boolean =>
  bytes.length >= offset + signature.length && signature.every((b, i) => bytes[offset + i] === b);

const ascii = (bytes: Buffer, start: number, end: number): string => bytes.subarray(start, end).toString("latin1");

/** The file's real type from its magic bytes; null for anything not accepted. */
export function sniffKind(bytes: Buffer): FileKind | null {
  if (startsWith(bytes, [0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a])) return KINDS["image/png"];
  if (startsWith(bytes, [0xff, 0xd8, 0xff])) return KINDS["image/jpeg"];
  if (ascii(bytes, 0, 4) === "RIFF" && ascii(bytes, 8, 12) === "WEBP") return KINDS["image/webp"];
  if (ascii(bytes, 0, 6) === "GIF87a" || ascii(bytes, 0, 6) === "GIF89a") return KINDS["image/gif"];
  if (ascii(bytes, 0, 5) === "%PDF-") return KINDS["application/pdf"];
  return null;
}

export function extForMime(mime: string): string {
  return KINDS[mime as FileKind["mime"]]?.ext ?? "bin";
}

/** Width and height from the first start-of-frame marker. */
export function jpegSize(bytes: Buffer): { width: number; height: number } | null {
  let i = 2;
  while (i + 3 < bytes.length) {
    if (bytes[i] !== 0xff) return null;
    let marker = bytes[i + 1];
    while (marker === 0xff && i + 2 < bytes.length) {
      i += 1;
      marker = bytes[i + 1];
    }
    // Standalone markers carry no length.
    if (marker === 0x01 || (marker >= 0xd0 && marker <= 0xd8)) {
      i += 2;
      continue;
    }
    if (marker === 0xd9 || marker === 0xda) return null;
    if (i + 4 > bytes.length) return null;
    const length = bytes.readUInt16BE(i + 2);
    const isSof = marker >= 0xc0 && marker <= 0xcf && marker !== 0xc4 && marker !== 0xc8 && marker !== 0xcc;
    if (isSof) {
      if (i + 9 > bytes.length) return null;
      return { height: bytes.readUInt16BE(i + 5), width: bytes.readUInt16BE(i + 7) };
    }
    if (length < 2) return null;
    i += 2 + length;
  }
  return null;
}

export function gifSize(bytes: Buffer): { width: number; height: number } | null {
  if (bytes.length < 10) return null;
  return { width: bytes.readUInt16LE(6), height: bytes.readUInt16LE(8) };
}

export function webpSize(bytes: Buffer): { width: number; height: number } | null {
  if (bytes.length < 30) return null;
  const chunk = ascii(bytes, 12, 16);
  if (chunk === "VP8 ") {
    if (!startsWith(bytes, [0x9d, 0x01, 0x2a], 23)) return null;
    return { width: bytes.readUInt16LE(26) & 0x3fff, height: bytes.readUInt16LE(28) & 0x3fff };
  }
  if (chunk === "VP8L") {
    if (bytes[20] !== 0x2f) return null;
    const bits = bytes.readUInt32LE(21);
    return { width: (bits & 0x3fff) + 1, height: ((bits >>> 14) & 0x3fff) + 1 };
  }
  if (chunk === "VP8X") return { width: bytes.readUIntLE(24, 3) + 1, height: bytes.readUIntLE(27, 3) + 1 };
  return null;
}

async function pngSize(bytes: Buffer): Promise<{ width: number; height: number }> {
  if (bytes.length < 24 || ascii(bytes, 12, 16) !== "IHDR") throw new HttpError(400, "That PNG could not be read", "invalid_attachment");
  if (bytes.readUInt32BE(16) * bytes.readUInt32BE(20) > MAX_PNG_PIXELS) {
    throw new HttpError(413, "That PNG is too large (over 50 megapixels)", "attachment_too_large");
  }
  try {
    const png = await decodePng(bytes);
    return { width: png.width, height: png.height };
  } catch {
    throw new HttpError(400, "That PNG could not be read", "invalid_attachment");
  }
}

/** Dimensions of an accepted image (null for PDFs); 400 when the header is unreadable. */
export async function measure(kind: FileKind, bytes: Buffer): Promise<{ width: number | null; height: number | null }> {
  if (kind.mime === "application/pdf") return { width: null, height: null };
  const size = kind.mime === "image/png" ? await pngSize(bytes) : kind.mime === "image/jpeg" ? jpegSize(bytes) : kind.mime === "image/gif" ? gifSize(bytes) : webpSize(bytes);
  if (!size || size.width <= 0 || size.height <= 0) throw new HttpError(400, `That ${kind.ext.toUpperCase()} image could not be read`, "invalid_attachment");
  return size;
}

/** Checks size and type; returns the sniffed kind. */
export function checkUpload(bytes: Buffer): FileKind {
  if (bytes.length === 0) throw new HttpError(400, "The file is empty", "invalid_attachment");
  if (bytes.length > MAX_ATTACHMENT_BYTES) throw new HttpError(413, "Attachments can be at most 20 MB", "attachment_too_large");
  const kind = sniffKind(bytes);
  if (!kind) throw new HttpError(415, `Only ${ACCEPTED_TYPES} can be attached`, "unsupported_attachment");
  return kind;
}

/** A display name without directories or control characters. */
export function cleanFileName(name: string, ext: string): string {
  const base = name.split(/[\\/]/).pop() ?? "";
  const cleaned = base.replace(/[\u0000-\u001f\u007f]/g, "").trim().slice(0, 200);
  return cleaned || `attachment.${ext}`;
}

export function attachmentFile(home: string, projectId: string, hash: string, ext: string): string {
  return join(home, "projects", projectId, "attachments", `${hash}.${ext}`);
}

/** Write via a temp file and rename, so a reader never sees half a file. */
export async function writeFileAtomic(path: string, bytes: Buffer): Promise<void> {
  await mkdir(dirname(path), { recursive: true });
  const temp = `${path}.${randomBytes(4).toString("hex")}.tmp`;
  await writeFile(temp, bytes);
  await rename(temp, path);
}

export async function exists(path: string): Promise<boolean> {
  try {
    await access(path);
    return true;
  } catch {
    return false;
  }
}
