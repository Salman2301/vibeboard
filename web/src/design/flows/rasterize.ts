// Renders a design frame to a PNG in the browser (Build's attachments, and the snapshots agents see through
// design_read_frame): the frame's exported HTML (frameToHtml, the same markup Build receives) inside an SVG
// foreignObject with the export's CSS reset inlined, drawn on a canvas at 2x. An SVG image cannot load anything, so
// images and fonts are inlined as data URLs first; an image that cannot be fetched (no CORS, offline) is left out
// rather than tainting the canvas, and fonts fall back to the system's when Google Fonts cannot be reached.
//
//   const png = await rasterizeFrame(frame);           // Blob (image/png)
//   const png = await rasterizeFrame(frame, { scale: 1 });
import { DESIGN_RESET_CSS, fontFamiliesOf, frameToHtml, googleFontsHref } from "../../../../src/shared/design-html";
import type { DesignFrame } from "../../../../src/shared/design";

export interface RasterOptions {
  /** Image px per frame px (default 2; lowered for huge frames so the canvas stays within browser limits). */
  scale?: number;
}

/** The biggest canvas we ask for: 16 M px and 8192 px a side work in every current browser. */
const MAX_AREA = 16_000_000;
const MAX_SIDE = 8192;
/** One inlined image at most (bigger ones are left out). */
const MAX_IMAGE_BYTES = 6_000_000;
const FETCH_TIMEOUT = 6000;

/** fetch with a timeout; never throws (null on any failure). */
async function fetchOk(url: string, init: RequestInit = {}): Promise<Response | null> {
  const ctrl = new AbortController();
  const t = setTimeout(() => ctrl.abort(), FETCH_TIMEOUT);
  try {
    const res = await fetch(url, { ...init, signal: ctrl.signal });
    return res.ok ? res : null;
  } catch {
    return null;
  } finally {
    clearTimeout(t);
  }
}

function blobToDataUrl(blob: Blob): Promise<string> {
  return new Promise((resolve, reject) => {
    const r = new FileReader();
    r.onload = () => resolve(String(r.result));
    r.onerror = () => reject(r.error ?? new Error("read failed"));
    r.readAsDataURL(blob);
  });
}

const sameOrigin = (url: string): boolean => {
  try {
    return new URL(url, location.href).origin === location.origin;
  } catch {
    return false;
  }
};

const imageCache = new Map<string, Promise<string | null>>();

/** An image URL as a data URL, or null when it cannot be read without tainting (no CORS, too big, offline). */
function inlineImage(url: string): Promise<string | null> {
  if (url.startsWith("data:image/")) return Promise.resolve(url);
  if (!/^(https?:|\/)/i.test(url)) return Promise.resolve(null);
  let p = imageCache.get(url);
  if (!p) {
    p = (async () => {
      const res = await fetchOk(url, { mode: "cors", credentials: sameOrigin(url) ? "same-origin" : "omit" });
      if (!res) return null;
      const blob = await res.blob().catch(() => null);
      if (!blob || blob.size > MAX_IMAGE_BYTES || !/^image\//.test(blob.type)) return null;
      return blobToDataUrl(blob).catch(() => null);
    })();
    imageCache.set(url, p);
    // A failure is not remembered for long: the network may come back.
    void p.then((v) => {
      if (v === null) setTimeout(() => imageCache.delete(url), 30_000);
    });
  }
  return p;
}

const fontCache = new Map<string, Promise<string>>();

/**
 * The @font-face rules of the Google Fonts families (latin subset), with the font files inlined. "" when Google
 * Fonts cannot be reached: the render then uses the system fonts.
 */
function inlineFonts(families: string[]): Promise<string> {
  const href = googleFontsHref(families);
  if (!href) return Promise.resolve("");
  let p = fontCache.get(href);
  if (!p) {
    p = (async () => {
      const res = await fetchOk(href, { mode: "cors", credentials: "omit" });
      if (!res) return "";
      const css = await res.text().catch(() => "");
      // Blocks come as "/* latin */ @font-face { … }"; keep the latin ones (all of them when unlabelled).
      const blocks: { label: string; body: string }[] = [];
      const re = /(?:\/\*\s*([\w-]+)\s*\*\/\s*)?@font-face\s*\{[^}]*\}/g;
      for (let m = re.exec(css); m; m = re.exec(css)) blocks.push({ label: m[1] ?? "", body: m[0].replace(/^\/\*[^*]*\*\/\s*/, "") });
      const labelled = blocks.some((b) => b.label);
      const keep = blocks.filter((b) => !labelled || b.label === "latin");
      const urls = new Set<string>();
      for (const b of keep) for (const m of b.body.matchAll(/url\(([^)]+)\)/g)) urls.add(m[1]!.replace(/^['"]|['"]$/g, ""));
      const data = new Map<string, string>();
      await Promise.all(
        [...urls].map(async (u) => {
          const r = await fetchOk(u, { mode: "cors", credentials: "omit" });
          const blob = r ? await r.blob().catch(() => null) : null;
          if (blob) data.set(u, await blobToDataUrl(blob).catch(() => ""));
        }),
      );
      return keep
        .map((b) => b.body.replace(/url\(([^)]+)\)/g, (all, raw: string) => {
          const u = raw.replace(/^['"]|['"]$/g, "");
          const d = data.get(u);
          return d ? `url(${d})` : all;
        }))
        .filter((b) => !/url\(https?:/.test(b))
        .join("\n");
    })();
    fontCache.set(href, p);
    void p.then((v) => {
      if (!v) setTimeout(() => fontCache.delete(href), 30_000);
    });
  }
  return p;
}

const URL_IN_CSS = /url\(\s*(['"]?)([^'")]+)\1\s*\)/g;

/** Inline every image of the element tree (img src and css url()); what cannot be inlined is removed. */
async function inlineResources(root: Element): Promise<void> {
  const jobs: Promise<void>[] = [];
  for (const img of root.querySelectorAll("img")) {
    const src = img.getAttribute("src");
    if (!src) continue;
    jobs.push(
      inlineImage(src).then((d) => {
        if (d) img.setAttribute("src", d);
        else {
          img.removeAttribute("src");
          img.setAttribute("style", `${img.getAttribute("style") ?? ""};background:repeating-linear-gradient(45deg,#ececec 0 8px,#f6f6f6 8px 16px)`);
        }
      }),
    );
  }
  for (const el of [root, ...root.querySelectorAll("[style]")]) {
    const style = el.getAttribute("style");
    if (!style || !style.includes("url(")) continue;
    const urls = [...style.matchAll(URL_IN_CSS)].map((m) => m[2]!).filter((u) => !u.startsWith("data:") && !u.startsWith("#"));
    if (!urls.length) continue;
    jobs.push(
      Promise.all(urls.map((u) => inlineImage(u).then((d) => [u, d] as const))).then((pairs) => {
        const map = new Map(pairs);
        el.setAttribute(
          "style",
          style.replace(URL_IN_CSS, (all, _q: string, u: string) => {
            if (u.startsWith("data:") || u.startsWith("#")) return all;
            const d = map.get(u);
            return d ? `url("${d}")` : "none";
          }),
        );
      }),
    );
  }
  await Promise.all(jobs);
}

function loadImage(url: string): Promise<HTMLImageElement> {
  return new Promise((resolve, reject) => {
    const img = new Image();
    img.decoding = "async";
    img.onload = () => resolve(img);
    img.onerror = () => reject(new Error("The frame could not be drawn."));
    img.src = url;
  });
}

/** The scale actually used for a frame (the asked one, lowered to fit the canvas limits). */
export function rasterScale(width: number, height: number, asked = 2): number {
  const byArea = Math.sqrt(MAX_AREA / Math.max(1, width * height));
  const bySide = MAX_SIDE / Math.max(1, width, height);
  return Math.max(0.05, Math.min(asked, byArea, bySide));
}

/** The frame as a standalone SVG document (foreignObject with the HTML, fonts and images inlined). */
export async function frameSvg(frame: DesignFrame): Promise<string> {
  const w = Math.max(1, Math.round(frame.width));
  const h = Math.max(1, Math.round(frame.height));
  const doc = document.implementation.createHTMLDocument("");
  const holder = doc.createElement("div");
  holder.innerHTML = frameToHtml(frame, { pretty: false });
  const el = holder.firstElementChild;
  if (!el) throw new Error("The frame has nothing to draw.");
  const families = [...new Set(["Inter", ...fontFamiliesOf(frame.root)])];
  const [fonts] = await Promise.all([inlineFonts(families), inlineResources(el)]);
  const xhtml = new XMLSerializer().serializeToString(el);
  const css = `${fonts}\n${DESIGN_RESET_CSS}`.replace(/\]\]>/g, "");
  const wrapper = `width:${w}px;height:${h}px;overflow:hidden;font-family:Inter,system-ui,sans-serif;font-size:16px;line-height:1.4;color:#000;-webkit-font-smoothing:antialiased`;
  return (
    `<svg xmlns="http://www.w3.org/2000/svg" width="${w}" height="${h}" viewBox="0 0 ${w} ${h}">` +
    `<foreignObject x="0" y="0" width="${w}" height="${h}">` +
    `<div xmlns="http://www.w3.org/1999/xhtml" style="${wrapper}"><style><![CDATA[\n${css}\n]]></style>${xhtml}</div>` +
    `</foreignObject></svg>`
  );
}

/** The frame as a PNG (Blob). Throws when the browser refuses to draw it. */
export async function rasterizeFrame(frame: DesignFrame, opts: RasterOptions = {}): Promise<Blob> {
  const svg = await frameSvg(frame);
  const scale = rasterScale(frame.width, frame.height, opts.scale ?? 2);
  const img = await loadImage(`data:image/svg+xml;charset=utf-8,${encodeURIComponent(svg)}`);
  // Fonts inside an SVG image can apply a moment after load: give them a frame.
  await img.decode?.().catch(() => undefined);
  await new Promise((r) => requestAnimationFrame(() => r(null)));
  const canvas = document.createElement("canvas");
  canvas.width = Math.max(1, Math.round(frame.width * scale));
  canvas.height = Math.max(1, Math.round(frame.height * scale));
  const ctx = canvas.getContext("2d");
  if (!ctx) throw new Error("No canvas to draw on.");
  ctx.drawImage(img, 0, 0, canvas.width, canvas.height);
  return new Promise<Blob>((resolve, reject) => {
    try {
      canvas.toBlob((b) => (b ? resolve(b) : reject(new Error("The browser did not make a PNG."))), "image/png");
    } catch (e) {
      // A tainted canvas (a browser that treats foreignObject as foreign).
      reject(e instanceof Error ? e : new Error(String(e)));
    }
  });
}
