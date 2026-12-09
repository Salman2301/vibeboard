// Picking an element of a shot's element map: what is under the pointer, how it is labelled, and the
// client's copy of its target (for display only: the server builds the stored one from its own map).
// Pure (no DOM, no React), so the unit tests run it under node.
import type { ElementMap, ElementTarget, MapElement } from "../../../src/shared/types.ts";

/** Roles a user acts on (the shot runtime's list): a click on their icon or label means them. */
const INTERACTIVE_ROLES = new Set([
  "button", "link", "textbox", "searchbox", "checkbox", "radio", "combobox", "listbox", "option", "menuitem", "menuitemcheckbox",
  "menuitemradio", "tab", "switch", "slider", "spinbutton", "treeitem",
]);
const INTERACTIVE_TAGS = new Set(["a", "button", "input", "select", "textarea", "summary"]);
/**
 * An interactive element wins over the smaller element under the pointer only up to this area (CSS px²,
 * about a full-width list row): a link that wraps a whole card should give way to the heading inside it.
 */
const INTERACTIVE_MAX_AREA = 60_000;
/** Containers this much of the viewport or more are layout, not something to comment on. */
const HUGE_SHARE = 0.5;

export function isInteractive(el: Pick<MapElement, "tag" | "role">): boolean {
  return INTERACTIVE_ROLES.has(el.role ?? "") || INTERACTIVE_TAGS.has(el.tag);
}

const area = (el: MapElement): number => el.box[2] * el.box[3];

function contains(el: MapElement, x: number, y: number): boolean {
  const [bx, by, bw, bh] = el.box;
  return bw > 0 && bh > 0 && x >= bx && x <= bx + bw && y >= by && y <= by + bh;
}

/**
 * The element at x, y (document CSS px): the smallest box that contains the point, or the smallest
 * interactive one when it is not too big (the button rather than its icon), never the page-sized
 * containers (html, body, app roots). null when only those are there.
 */
export function hitTest(map: ElementMap, x: number, y: number): number | null {
  const huge = Math.max(1, map.viewport.w * map.viewport.h) * HUGE_SHARE;
  let smallest: MapElement | null = null;
  let control: MapElement | null = null;
  for (const el of map.elements) {
    if (el.tag === "html" || el.tag === "body" || !contains(el, x, y)) continue;
    const a = area(el);
    if (a >= huge) continue;
    // Later elements are deeper (the map is in document order): on a tie the inner one wins.
    if (!smallest || a <= area(smallest)) smallest = el;
    if (isInteractive(el) && a <= INTERACTIVE_MAX_AREA && (!control || a <= area(control))) control = el;
  }
  return (control ?? smallest)?.i ?? null;
}

/** "Button · Save changes": the innermost component (or the tag) and the element's name or text. */
export function elementLabel(el: Pick<MapElement, "tag" | "name" | "text" | "testId" | "component">, max = 40): string {
  const what = el.component[0] ?? el.tag;
  const name = (el.name ?? el.text ?? el.testId ?? "").replace(/\s+/g, " ").trim();
  if (!name) return what;
  return `${what} · ${name.length > max ? `${name.slice(0, max - 1)}…` : name}`;
}

/** An element's box as % of the page, the way pins and ElementTarget measure. */
export function boxPercent(map: ElementMap, el: MapElement): { x: number; y: number; w: number; h: number } {
  const [x, y, w, h] = el.box;
  const pw = Math.max(1, map.page.w);
  const ph = Math.max(1, map.page.h);
  const pct = (n: number, of: number) => Math.round(Math.max(0, Math.min(100, (n / of) * 100)) * 100) / 100;
  return { x: pct(x, pw), y: pct(y, ph), w: pct(w, pw), h: pct(h, ph) };
}

/** The client's view of an element as a comment target (what the overlay hands to onPick). */
export function targetOf(map: ElementMap, el: MapElement): ElementTarget {
  return {
    selector: el.selector,
    tag: el.tag,
    role: el.role,
    name: el.name,
    text: el.text,
    testId: el.testId,
    component: el.component,
    source: el.source,
    box: boxPercent(map, el),
    styles: el.style === null ? {} : (map.styles[el.style] ?? {}),
  };
}

/** The element's ancestors in the map, nearest first (for walking up to a container). */
export function ancestors(map: ElementMap, index: number): MapElement[] {
  const out: MapElement[] = [];
  let p = map.elements[index]?.parent ?? null;
  while (p !== null && out.length < 64) {
    const el = map.elements[p];
    if (!el) break;
    out.push(el);
    p = el.parent;
  }
  return out;
}

/**
 * The CSS form of an element for "Hide in captures" (the map's selectors are Playwright locators): its test id as
 * `[data-testid="…"]`, else the CSS path the capture recorded. null for locators by role and name, which CSS can't say.
 */
export function cssSelectorOf(el: Pick<MapElement, "testId" | "selector">): string | null {
  if (el.testId && !el.testId.includes("•")) return `[data-testid=${JSON.stringify(el.testId)}]`;
  const s = el.selector.trim();
  return s && !/^getBy[A-Z]/.test(s) && !s.includes("•") ? s : null;
}

/**
 * What "Hide in captures" hides for a picked element: the element when CSS can name it, else its nearest ancestor
 * that can, never a page-sized container (html, body, app roots). null when there is none.
 */
export function hideTarget(map: ElementMap, index: number): { element: MapElement; selector: string } | null {
  const huge = Math.max(1, map.viewport.w * map.viewport.h) * HUGE_SHARE;
  const el = map.elements[index];
  if (!el) return null;
  for (const cand of [el, ...ancestors(map, index)]) {
    if (cand.tag === "html" || cand.tag === "body" || area(cand) >= huge) return null;
    const selector = cssSelectorOf(cand);
    if (selector) return { element: cand, selector };
  }
  return null;
}

// ---------------------------------------------------------------- breadcrumbs (the composer's target)

/** Page roots a crumb never names (every element is inside them). */
const isRoot = (el: Pick<MapElement, "tag">): boolean => el.tag === "html" || el.tag === "body";

/**
 * The picked element's path for the breadcrumbs, outermost first and the element last, without html and body. Long
 * paths keep the `max` innermost crumbs (`cut` says the start was dropped).
 */
export function crumbPath(map: ElementMap, index: number, max = 6): { items: MapElement[]; cut: boolean } {
  const el = map.elements[index];
  if (!el) return { items: [], cut: false };
  const all = [...ancestors(map, index).filter((a) => !isRoot(a)).reverse(), el];
  return all.length > max ? { items: all.slice(-max), cut: true } : { items: all, cut: false };
}

/** A crumb's text: its innermost component or tag, and for the picked element its name too (`button "Save"`). */
export function crumbLabel(el: Pick<MapElement, "tag" | "name" | "text" | "testId" | "component">, withName = false, max = 24): string {
  const what = el.component[0] ?? el.tag;
  if (!withName) return what;
  const name = (el.name ?? el.text ?? el.testId ?? "").replace(/\s+/g, " ").trim();
  if (!name) return what;
  return `${what} "${name.length > max ? `${name.slice(0, max - 1)}…` : name}"`;
}

/** The element one step up (`[`): its nearest ancestor below body, null at the top. */
export function parentStep(map: ElementMap, index: number): number | null {
  const up = ancestors(map, index)[0];
  return up && !isRoot(up) ? up.i : null;
}

/** The element one step down (`]`): its first child with a visible box, null for a leaf. */
export function childStep(map: ElementMap, index: number): number | null {
  for (const el of map.elements) if (el.parent === index && el.box[2] > 0 && el.box[3] > 0) return el.i;
  return null;
}

/** The centre of an element's box in % of the page: where the pin goes when the target moves to it. */
export function boxCentre(map: ElementMap, el: MapElement): { x: number; y: number } {
  const b = boxPercent(map, el);
  const r = (n: number) => Math.round(n * 10) / 10;
  return { x: r(b.x + b.w / 2), y: r(b.y + b.h / 2) };
}
