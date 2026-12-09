// Serves the built web app (web/dist) with an SPA fallback to index.html.
import { createReadStream } from "node:fs";
import { stat } from "node:fs/promises";
import type { IncomingMessage, ServerResponse } from "node:http";
import { extname, join, resolve, sep } from "node:path";
import { fileURLToPath } from "node:url";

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

function sendFile(req: IncomingMessage, res: ServerResponse, path: string, size: number, mtimeMs: number, cache: string): void {
  const etag = `W/"${size.toString(16)}-${Math.floor(mtimeMs).toString(16)}"`;
  res.setHeader("cache-control", cache);
  res.setHeader("etag", etag);
  res.setHeader("x-content-type-options", "nosniff");
  if (path.endsWith(".html")) {
    res.setHeader("referrer-policy", "no-referrer");
    res.setHeader("x-frame-options", "DENY");
  }
  if (req.headers["if-none-match"] === etag) {
    res.writeHead(304);
    res.end();
    return;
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
