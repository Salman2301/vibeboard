// Serves the built web app (web/dist) with an SPA fallback to index.html.
import { createReadStream } from "node:fs";
import { readFile, stat } from "node:fs/promises";
import type { IncomingMessage, ServerResponse } from "node:http";
import { extname, join, resolve, sep } from "node:path";
import { fileURLToPath } from "node:url";
import { promisify } from "node:util";
import { brotliCompress, constants, gzip } from "node:zlib";
import { isDirectLocal } from "./viewer.ts";

const brotli = promisify(brotliCompress);
const gzipAsync = promisify(gzip);

export const DEFAULT_WEB_ROOT = fileURLToPath(new URL("../../web/dist", import.meta.url));

const CONTENT_TYPES: Record<string, string> = {
  ".html": "text/html; charset=utf-8",
  ".js": "text/javascript; charset=utf-8",
  ".mjs": "text/javascript; charset=utf-8",
  ".css": "text/css; charset=utf-8",
  ".json": "application/json; charset=utf-8",
  ".map": "application/json; charset=utf-8",
  ".webmanifest": "application/manifest+json; charset=utf-8",
  ".txt": "text/plain; charset=utf-8",
  ".svg": "image/svg+xml",
  ".png": "image/png",
  ".jpg": "image/jpeg",
  ".jpeg": "image/jpeg",
  ".gif": "image/gif",
  ".webp": "image/webp",
  ".avif": "image/avif",
  ".ico": "image/x-icon",
  ".woff": "font/woff",
  ".woff2": "font/woff2",
  ".ttf": "font/ttf",
  ".otf": "font/otf",
  ".wasm": "application/wasm",
};

export function contentType(path: string): string {
  return CONTENT_TYPES[extname(path).toLowerCase()] ?? "application/octet-stream";
}

/** Vite puts content-hashed files under /assets/: those never change. */
function cacheControl(urlPath: string): string {
  return urlPath.startsWith("/assets/") ? "public, max-age=31536000, immutable" : "no-cache";
}

/** Smaller answers go as they are: compressing them saves no packet. */
export const MIN_COMPRESSED = 1400;
const COMPRESSED = /\.(?:js|mjs|css|html|json|map|svg|txt|webmanifest)$/;
/** Compressed copies of the built files, by path and etag: made once, on the first request through a tunnel. */
const copies = new Map<string, Promise<Buffer>>();

/** A client past a tunnel or on another machine that takes `encoding`. On this machine the bytes cost less than unpacking them. */
export function wantsCompressed(req: IncomingMessage, encoding: "br" | "gzip"): boolean {
  if (isDirectLocal(req)) return false;
  return String(req.headers["accept-encoding"] ?? "").split(",").some((part) => {
    const [name, q] = part.trim().split(";");
    return name === encoding && !/^\s*q=0(?:\.0*)?$/.test(q ?? "");
  });
}

function compressedCopy(path: string, etag: string, encoding: "br" | "gzip"): Promise<Buffer> {
  const key = `${encoding} ${path} ${etag}`;
  let copy = copies.get(key);
  if (!copy) {
    copy = readFile(path).then((bytes) =>
      encoding === "br"
        ? brotli(bytes, { params: { [constants.BROTLI_PARAM_QUALITY]: 9, [constants.BROTLI_PARAM_SIZE_HINT]: bytes.length } })
        : gzipAsync(bytes, { level: 6 }),
    );
    copies.set(key, copy);
    if (copies.size > 200) copies.delete(copies.keys().next().value as string);
    copy.catch(() => copies.delete(key));
  }
  return copy;
}

function matchesIfNoneMatch(header: string | undefined, etag: string): boolean {
  if (!header) return false;
  return header.split(",").some((part) => {
    const tag = part.trim();
    return tag === "*" || tag === etag || tag.replace(/^W\//, "") === etag.replace(/^W\//, "");
  });
}

/** Serves a file from `root`, the SPA shell for app routes, or 404 for missing files. */
export async function serveStatic(req: IncomingMessage, res: ServerResponse, root: string, pathname: string): Promise<void> {
  const base = resolve(root);
  let urlPath: string;
  try {
    urlPath = decodeURIComponent(pathname);
  } catch {
    return sendText(res, 400, "Bad path");
  }
  if (urlPath.includes("\0")) return sendText(res, 400, "Bad path");

  const file = resolve(base, `.${urlPath}`);
  const inside = file === base || file.startsWith(base + sep);
  if (inside && file !== base) {
    const info = await stat(file).catch(() => null);
    if (info?.isFile()) return sendFile(req, res, file, info.size, info.mtimeMs, cacheControl(urlPath));
  }
  // A missing file with an extension is a real 404; anything else is an app route.
  if (extname(urlPath) && !urlPath.endsWith(".html")) return sendText(res, 404, "Not found");
  const index = join(base, "index.html");
  const info = await stat(index).catch(() => null);
  if (!info?.isFile()) {
    return sendText(res, 503, "The vibeboard web app is not built. Run `pnpm build` (or start with --dev and open the Vite URL).");
  }
  return sendFile(req, res, index, info.size, info.mtimeMs, "no-cache");
}

async function sendFile(req: IncomingMessage, res: ServerResponse, path: string, size: number, mtimeMs: number, cache: string): Promise<void> {
  const etag = `W/"${size.toString(16)}-${Math.floor(mtimeMs).toString(16)}"`;
  res.setHeader("cache-control", cache);
  res.setHeader("etag", etag);
  res.setHeader("x-content-type-options", "nosniff");
  if (path.endsWith(".html")) {
    res.setHeader("referrer-policy", "no-referrer");
    res.setHeader("x-frame-options", "DENY");
    res.setHeader(
      "content-security-policy",
      "default-src 'self'; script-src 'self' 'sha256-NUJLokX3DiK4rtjAHx5zELKQP1/ksGaOpFurJykhxks='; style-src 'self' 'unsafe-inline'; img-src 'self' data: blob:; font-src 'self' data:; connect-src 'self'; frame-src 'self' blob: http://127.0.0.1:* http://localhost:*; object-src 'none'; base-uri 'none'; frame-ancestors 'none'",
    );
  }
  if (matchesIfNoneMatch(req.headers["if-none-match"], etag)) {
    res.writeHead(304);
    res.end();
    return;
  }
  if (COMPRESSED.test(path) && size >= MIN_COMPRESSED) {
    res.setHeader("vary", "accept-encoding");
    const encoding: "br" | "gzip" | null = wantsCompressed(req, "br") ? "br" : wantsCompressed(req, "gzip") ? "gzip" : null;
    const copy = encoding ? await compressedCopy(path, etag, encoding).catch(() => null) : null;
    if (copy && encoding) {
      res.writeHead(200, { "content-type": contentType(path), "content-encoding": encoding, "content-length": copy.length });
      res.end(req.method === "HEAD" ? undefined : copy);
      return;
    }
  }
  res.writeHead(200, { "content-type": contentType(path), "content-length": size });
  if (req.method === "HEAD") {
    res.end();
    return;
  }
  const stream = createReadStream(path);
  stream.on("error", () => res.destroy());
  stream.pipe(res);
}

export function sendText(res: ServerResponse, status: number, text: string): void {
  if (res.headersSent) {
    res.end();
    return;
  }
  res.writeHead(status, { "content-type": "text/plain; charset=utf-8", "cache-control": "no-store", "x-content-type-options": "nosniff" });
  res.end(text);
}
