// Find a project's logo in the repo: an explicit declaration first (an HTML <link rel="icon">, a web
// manifest, Expo's app.json), then the file conventions of the common frameworks (Next app-router icons,
// Expo assets, public/ and static/ favicons of Vite, CRA, Astro, SvelteKit, Nuxt, Remix and Angular), then
// generic logo files. Returns a path relative to the repo root, or null. Pure reads: nothing is written.
import { readFile, realpath, stat } from "node:fs/promises";
import { join, posix, sep } from "node:path";

/** Image types a board can show as a project icon, most vector-first. */
const EXTENSIONS = [".svg", ".png", ".webp", ".jpg", ".jpeg", ".gif", ".ico"];
export const ICON_MIME: Record<string, string> = {
  ".svg": "image/svg+xml",
  ".png": "image/png",
  ".webp": "image/webp",
  ".jpg": "image/jpeg",
  ".jpeg": "image/jpeg",
  ".gif": "image/gif",
  ".ico": "image/x-icon",
};

/** A logo is shown at 36-64 px: anything bigger is a photo or a mistake, not an icon. */
const MAX_BYTES = 2 * 1024 * 1024;

/** Folders that hold static files served at the site root. */
const PUBLIC_DIRS = ["public", "static", "src/static"];
/** Folders that hold a logo next to the source. */
const ASSET_DIRS = ["", "src", "src/assets", "src/assets/images", "src/images", "assets", "assets/images", "images", "public/images", "static/images", "brand"];

/** Conventional names, most specific first. Each is tried with every extension above. */
const CONVENTION_BASES: string[] = [
  // Next.js app router: file-based icons (app/icon.png, app/favicon.ico, app/apple-icon.png).
  "app/icon", "src/app/icon", "app/apple-icon", "src/app/apple-icon", "app/favicon", "src/app/favicon",
  // Expo: the app icon in assets/ (app.json's expo.icon usually points here).
  "assets/icon", "assets/images/icon",
  // Favicons and logos in the public folders (Vite, CRA, Astro, SvelteKit, Nuxt, Remix, Angular).
  ...PUBLIC_DIRS.flatMap((d) => [`${d}/favicon`, `${d}/icon`, `${d}/apple-touch-icon`]),
  ...ASSET_DIRS.flatMap((d) => [join(d, "logo"), join(d, "logo-mark"), join(d, "app-icon")].map(normalizeBase)),
  "src/favicon", "favicon",
];

function normalizeBase(p: string): string {
  return posix.normalize(p).replace(/^\.\//, "");
}

/** The root-relative path of a file under `root`, or null when it is missing, not a file, too big or outside the root. */
async function usable(root: string, rel: string): Promise<string | null> {
  const clean = normalizeBase(rel);
  if (clean.startsWith("../") || clean.startsWith("/") || clean === "..") return null;
  if (!EXTENSIONS.includes(posix.extname(clean).toLowerCase())) return null;
  const abs = join(root, clean);
  const info = await stat(abs).catch(() => null);
  if (!info?.isFile() || info.size === 0 || info.size > MAX_BYTES) return null;
  // A symlink can point out of the repo: the real file has to stay inside it.
  const real = await realpath(abs).catch(() => null);
  const realRoot = await realpath(root).catch(() => root);
  if (!real || !(real === realRoot || real.startsWith(realRoot + sep))) return null;
  return clean;
}

/** An href from a page or manifest, resolved against the repo: "/x.png" is served from a public folder. */
function hrefCandidates(href: string, baseDir: string): string[] {
  const path = href.split(/[?#]/)[0];
  if (!path || /^(https?:|data:|\/\/)/i.test(path)) return [];
  if (path.startsWith("/")) return PUBLIC_DIRS.map((d) => join(d, path));
  return [join(baseDir, path)];
}

/** Icons the project declares itself: <link rel="icon"> in its HTML entry, its web manifest, Expo's app.json. */
async function declaredIcons(root: string): Promise<string[]> {
  const out: string[] = [];

  const htmlEntries = ["index.html", "public/index.html", "static/index.html", "src/app.html", "src/index.html"];
  for (const entry of htmlEntries) {
    const html = await readFile(join(root, entry), "utf8").catch(() => null);
    if (!html) continue;
    const dir = posix.dirname(entry);
    for (const tag of html.match(/<link\b[^>]*>/gi) ?? []) {
      const rel = /\brel\s*=\s*["']([^"']*)["']/i.exec(tag)?.[1] ?? "";
      const href = /\bhref\s*=\s*["']([^"']+)["']/i.exec(tag)?.[1];
      if (!href || !/\bicon\b/i.test(rel)) continue;
      out.push(...hrefCandidates(href, dir));
    }
  }

  for (const manifest of ["public/manifest.json", "public/site.webmanifest", "public/manifest.webmanifest", "static/manifest.json", "static/site.webmanifest"]) {
    const json = await readFile(join(root, manifest), "utf8").then((t) => JSON.parse(t) as { icons?: { src?: string; sizes?: string }[] }, () => null);
    if (!json || !Array.isArray(json.icons)) continue;
    // Largest first: the manifest lists several sizes of the same picture.
    const sized = json.icons
      .filter((i): i is { src: string; sizes?: string } => typeof i?.src === "string")
      .map((i) => ({ src: i.src, side: Math.max(0, ...(i.sizes ?? "").split(/\s+/).map((s) => parseInt(s, 10) || 0)) }))
      .sort((a, b) => b.side - a.side);
    for (const icon of sized) out.push(...hrefCandidates(icon.src, posix.dirname(manifest)));
  }

  const appJson = await readFile(join(root, "app.json"), "utf8").then((t) => JSON.parse(t) as { expo?: { icon?: unknown } }, () => null);
  const expoIcon = appJson?.expo?.icon;
  if (typeof expoIcon === "string") out.push(expoIcon);

  return out;
}

/** The repo-relative path of the project's logo or icon, or null when none of the usual places has one. */
export async function detectProjectIcon(root: string): Promise<string | null> {
  for (const candidate of await declaredIcons(root)) {
    const found = await usable(root, candidate);
    if (found) return found;
  }
  for (const base of CONVENTION_BASES) {
    for (const ext of EXTENSIONS) {
      const found = await usable(root, base + ext);
      if (found) return found;
    }
  }
  return null;
}

/** The absolute path of a project's stored icon (its repo-relative `icon`), or null when it is not an icon file inside the repo. */
export async function iconFile(root: string, rel: string): Promise<string | null> {
  const clean = await usable(root, rel);
  return clean ? join(root, clean) : null;
}

/** Icons this big or more are not inlined into a list: the candidate list is for picking, not for art. */
const MAX_INLINE_BYTES = 256 * 1024;

/** The project's logo as a data URL (for a list of repos not yet on the board), or null when there is none small enough. */
export async function iconDataUrl(root: string): Promise<string | null> {
  const rel = await detectProjectIcon(root);
  if (!rel) return null;
  const file = join(root, rel);
  const info = await stat(file).catch(() => null);
  if (!info?.isFile() || info.size > MAX_INLINE_BYTES) return null;
  return `data:${iconMime(file)};base64,${(await readFile(file)).toString("base64")}`;
}

/** MIME type of an icon file, from its extension. */
export function iconMime(path: string): string {
  return ICON_MIME[posix.extname(path).toLowerCase()] ?? "application/octet-stream";
}
