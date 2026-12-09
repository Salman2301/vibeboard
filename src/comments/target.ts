// Comment targets: the element of a shot's element map a pin was put on, and optionally the React component it is
// about (an instance of the map's component table on the element's chain, or a depth in its component names on
// older maps). The client only names them ({mapHash, element, component | depth, scope}); the target is built here
// from the stored map, so what reaches agents is what the capture saw, never what a browser sent. Guests get the
// element only (guestTarget is an allow-list).
import { HttpError } from "../core/context.ts";
import type { ComponentScope, ComponentTarget, ElementMap, ElementTarget, MapElement, TargetRef } from "../shared/types.ts";

const round = (n: number): number => Math.round(n * 100) / 100;
const percent = (n: number, of: number): number => round(Math.max(0, Math.min(100, (n / of) * 100)));

/**
 * The shot's size in CSS px: the image over the map's device pixel ratio, or the map's page size when
 * they disagree (a screenshot taken at another scale).
 */
function cssSize(map: ElementMap, shot: { width: number; height: number }): { w: number; h: number } {
  const w = shot.width / map.dpr;
  const h = shot.height / map.dpr;
  const close = (a: number, b: number) => Math.abs(a - b) <= Math.max(2, b * 0.05);
  return close(w, map.page.w) && close(h, map.page.h) ? { w, h } : map.page;
}

/** Element `index` of `map` as a comment target, its box in % of the shot. null when the map has no such element. */
export function elementTarget(map: ElementMap, index: number, shot: { width: number; height: number }): ElementTarget | null {
  const el = map.elements[index];
  if (!el) return null;
  const size = cssSize(map, shot);
  const [x, y, w, h] = el.box;
  return {
    selector: el.selector,
    tag: el.tag,
    role: el.role,
    name: el.name,
    text: el.text,
    testId: el.testId,
    component: el.component,
    source: el.source,
    box: { x: percent(x, size.w), y: percent(y, size.h), w: percent(w, size.w), h: percent(h, size.h) },
    styles: el.style === null ? {} : (map.styles[el.style] ?? {}),
  };
}

/** Instances shown with a component target at most (instanceCount says how many there are). */
export const MAX_INSTANCES = 20;
/** Chain hops followed at most (the store keeps owner < i and parent < i: a guard, not a limit). */
const MAX_HOPS = 400;

const inBox = (box: { x: number; y: number; w: number; h: number }, x: number, y: number): boolean => x >= box.x && x <= box.x + box.w && y >= box.y && y <= box.y + box.h;

/** Whether a pin at x, y (% of the shot) is still on the target's element, or on one of its component's elements. */
export function pinOnTarget(target: ElementTarget, x: number, y: number): boolean {
  if (inBox(target.box, x, y)) return true;
  return !!target.about?.instances.some((i) => inBox(i.box, x, y));
}

/** What guests see of a target: the element, not the code behind it (an allow-list, as with element maps). */
export function guestTarget(target: ElementTarget): ElementTarget {
  return { selector: target.selector, tag: target.tag, role: target.role, name: target.name, text: target.text, testId: target.testId, component: [], source: null, box: target.box, styles: {} };
}

/** Instance indices from `start` outward along `via`, innermost first. */
function walk(map: ElementMap, start: number | null | undefined, via: "owner" | "parent"): number[] {
  const table = map.components ?? [];
  const out: number[] = [];
  let i = start ?? null;
  while (i !== null && Number.isInteger(i) && i >= 0 && i < table.length && !out.includes(i) && out.length < MAX_HOPS) {
    out.push(i);
    i = table[i][via];
  }
  return out;
}

/** The instances an element is inside (its enclosing chain), else the ones that rendered it (owner chain). */
const insideOf = (map: ElementMap, el: MapElement): number[] => (el.p !== undefined && el.p !== null ? walk(map, el.p, "parent") : walk(map, el.c, "owner"));
const fileOf = (site: string | null | undefined): string | null => (site ? site.replace(/(?::\d+){1,2}$/, "") || null : null);

/**
 * The component a comment is about: `pick.component` (an instance on the element's owner or enclosing chain) or
 * `pick.depth` (older maps: the element's component names from that depth). Its instances are the elements inside
 * it ("instance") or inside any instance of its type, the same name written in the same file ("type"). null when
 * the pick names no component; 400 when it names one the element is not part of.
 */
export function componentTarget(map: ElementMap, index: number, pick: TargetRef, shot: { width: number; height: number }): ComponentTarget | null {
  const el = map.elements[index];
  if (!el) return null;
  const scope: ComponentScope = pick.scope ?? "instance";
  const size = cssSize(map, shot);
  const boxOf = (e: MapElement) => {
    const [x, y, w, h] = e.box;
    return { x: percent(x, size.w), y: percent(y, size.h), w: percent(w, size.w), h: percent(h, size.h) };
  };
  let name: string;
  let source: string | null;
  let chain: ComponentTarget["chain"];
  let members: MapElement[];
  if (pick.component !== undefined && pick.component !== null) {
    const table = map.components ?? [];
    const at = pick.component;
    if (!table[at]) throw new HttpError(400, "That component is not in this screenshot's element map: pick it again", "invalid_target");
    if (!walk(map, el.c, "owner").includes(at) && !insideOf(map, el).includes(at)) throw new HttpError(400, `${table[at].name} does not render that element: pick the component from the element's chain`, "invalid_target");
    const self = table[at];
    name = self.name;
    source = self.at ?? null;
    chain = walk(map, at, "owner").map((i) => ({ name: table[i].name, source: table[i].at ?? table[i].usedAt ?? null }));
    const instances = scope === "type" ? table.flatMap((c, i) => (c.name === self.name && fileOf(c.at) === fileOf(self.at) ? [i] : [])) : [at];
    members = map.elements.filter((e) => insideOf(map, e).some((i) => instances.includes(i)));
  } else if (pick.depth !== undefined && pick.depth !== null) {
    const depth = pick.depth;
    if (depth >= el.component.length) throw new HttpError(400, "The element has no component at that depth: pick it again", "invalid_target");
    name = el.component[depth];
    source = depth === 0 ? el.source : null;
    chain = el.component.slice(depth).map((n, k) => ({ name: n, source: k === 0 ? source : null }));
    const want = el.component.slice(depth);
    // Without a table instances cannot be told apart: the same chain from this component out, or (type) the name anywhere.
    members = map.elements.filter((e) =>
      scope === "type" ? e.component.includes(name) : e.component.some((_, d) => e.component.length - d === want.length && e.component.slice(d).every((n, k) => n === want[k])),
    );
  } else return null;
  if (!members.some((e) => e.i === el.i)) members = [el, ...members];
  return {
    name,
    source,
    chain,
    instances: members.slice(0, MAX_INSTANCES).map((e) => ({ element: e.i, selector: e.selector, box: boxOf(e) })),
    instanceCount: members.length,
    scope,
  };
}
