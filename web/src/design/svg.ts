// Client-side safety for what the canvas puts into the page as markup: svg nodes are sanitized before innerHTML (the
// daemon's sanitizeSvg, then a DOM pass with the same whitelists: only geometric, presentation and filter elements and
// attributes survive, no scripts, event handlers, external references or foreignObject), and image sources are limited to http(s), data:image/* and the project's own attachment URLs.
// The daemon sanitizes on write too (src/shared/design-validate.ts); this is the second fence for the canvas.
//
//   const safe = sanitizeSvgMarkup(node.svg);   // { attrs, inner } of the root <svg>, or null
import { DESIGN_ICONS, isDesignIcon } from "../../../src/shared/design-icons";
import { SVG_ATTRIBUTE_NAMES, SVG_ELEMENT_NAMES, sanitizeSvg } from "../../../src/shared/design-validate";

// The daemon's own whitelists (sanitizeSvg already ran on the markup): this pass re-checks what the DOM parsed.
const ELEMENTS = SVG_ELEMENT_NAMES;
const ATTRS = SVG_ATTRIBUTE_NAMES;

const BAD_VALUE = /javascript:|expression\(|<|data:(?!image\/)|url\((?!\s*['"]?#)/i;

const MAX = 200_000;

/** The root <svg>'s safe attributes and inner markup, or null when nothing safe is left. */
export function sanitizeSvgMarkup(markup: string | undefined): { attrs: Record<string, string>; inner: string } | null {
  if (!markup || markup.length > MAX || typeof DOMParser === "undefined") return null;
  let doc: Document;
  try {
    // The daemon's sanitizer first (canonical, whitelisted markup), then the DOM pass below on what it wrote.
    doc = new DOMParser().parseFromString(sanitizeSvg(markup), "image/svg+xml");
  } catch {
    return null;
  }
  const root = doc.documentElement;
  if (!root || root.nodeName.toLowerCase() !== "svg" || doc.getElementsByTagName("parsererror").length) return null;
  clean(root);
  const attrs: Record<string, string> = {};
  for (const a of [...root.attributes]) attrs[a.name] = a.value;
  return { attrs, inner: root.innerHTML };
}

function clean(el: Element): void {
  // Every child node, not only elements: a comment, CDATA section or processing instruction re-serialized into
  // HTML could close the SVG context and start live markup. Only elements and text stay.
  for (const child of [...el.childNodes]) {
    if (child.nodeType === Node.TEXT_NODE) continue;
    if (child.nodeType !== Node.ELEMENT_NODE || !ELEMENTS.has(child.nodeName.toLowerCase())) child.remove();
    else clean(child as Element);
  }
  for (const a of [...el.attributes]) {
    const name = a.name.toLowerCase();
    // href only to a fragment in the same SVG (gradients, patterns).
    if (!ATTRS.has(name) || BAD_VALUE.test(a.value) || (name === "href" && !a.value.trim().startsWith("#"))) el.removeAttribute(a.name);
  }
  if (el.nodeName.toLowerCase() === "style") el.remove();
}

/** React props for the root <svg> from sanitized attributes (viewBox and friends keep their case). */
export function svgRootProps(attrs: Record<string, string>): Record<string, string> {
  const out: Record<string, string> = {};
  for (const [k, v] of Object.entries(attrs)) {
    const key = k.toLowerCase();
    // The node's own style sizes and styles the root (a style string here would also break React's style prop).
    if (key === "class" || key === "width" || key === "height" || key === "xmlns" || key === "style") continue;
    if (key === "viewbox") out.viewBox = v;
    else if (key === "preserveaspectratio") out.preserveAspectRatio = v;
    else out[key.replace(/-([a-z])/g, (_, c: string) => c.toUpperCase())] = v;
  }
  return out;
}

/** The inner markup of a design icon (trusted, from the shared icon set), or null for an unknown name. */
export function iconMarkup(name: string | undefined): string | null {
  return name && isDesignIcon(name) ? DESIGN_ICONS[name] : null;
}

/** True for image sources the canvas may load. */
export function safeImageSrc(src: string | undefined): boolean {
  if (!src) return false;
  if (/^https?:\/\//i.test(src)) return true;
  if (/^data:image\/(png|jpe?g|gif|webp|svg\+xml|avif);/i.test(src)) return true;
  return src.startsWith("/api/p/");
}
