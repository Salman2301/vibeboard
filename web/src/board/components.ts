// The React components of a shot, from its element map: an element's owner chain ("rendered by") and enclosing
// chain ("inside"), the screen's component tree, every element of a component (that instance, or every
// instance of its type), and what a map can tell at all (a dev build's table, legacy names only, a production
// build). Maps captured before the component table (no `components`) fall back to the per-element `component`
// names, where instances cannot be told apart. Pure (no DOM, no React), so the unit tests run it under node.
import type { ElementMap, MapComponent, MapElement } from "../../../src/shared/types.ts";

/** What a map knows of components: a full table (dev build), names only (an older map), or nothing (production). */
export type MapComponents = "table" | "names" | "production" | "none";

/** Hops followed at most along a chain (the store keeps owner < i, so a chain always ends; this is a guard). */
const MAX_HOPS = 400;

export function mapComponents(map: ElementMap): MapComponents {
  if (map.components && map.components.length > 0) return "table";
  if (map.react && map.react.dev === false) return "production";
  if (map.elements.some((e) => e.component.length > 0)) return "names";
  return "none";
}

/** Instance indices from `start` outward along `owner` or `parent`, innermost first. */
function walk(map: ElementMap, start: number | null | undefined, via: "owner" | "parent"): number[] {
  const table = map.components ?? [];
  const out: number[] = [];
  const seen = new Set<number>();
  let i = start ?? null;
  while (i !== null && i >= 0 && i < table.length && !seen.has(i) && out.length < MAX_HOPS) {
    seen.add(i);
    out.push(i);
    i = table[i][via];
  }
  return out;
}

/** The element's instances, innermost first: "c" its owner chain (who rendered it), "p" what it is inside. */
export function chainOf(map: ElementMap, element: number, via: "c" | "p" = "c"): number[] {
  const el = map.elements[element];
  if (!el) return [];
  return via === "c" ? walk(map, el.c, "owner") : walk(map, el.p, "parent");
}

/** An instance's owner chain from it outward (innermost first), starting with it. */
export function ownersOf(map: ElementMap, instance: number): number[] {
  return walk(map, instance, "owner");
}

export interface ComponentNode {
  instance: number;
  name: string;
  at: string | null;
  usedAt: string | null;
  lib: boolean;
  approx: boolean;
  env: string | null;
  /** Elements of the shot inside it (its own and its children's). */
  elements: number[];
  children: ComponentNode[];
}

/** The screen's component tree by `parent` (what each instance is inside); roots are instances with no parent. */
export function componentTree(map: ElementMap): ComponentNode[] {
  const table = map.components ?? [];
  if (!table.length) return [];
  const inside = elementsInside(map);
  const nodes: ComponentNode[] = table.map((c, i) => ({
    instance: i,
    name: c.name,
    at: c.at,
    usedAt: c.usedAt,
    lib: !!c.lib,
    approx: !!c.approx,
    env: c.env ?? null,
    elements: inside.get(i) ?? [],
    children: [],
  }));
  const roots: ComponentNode[] = [];
  table.forEach((c, i) => {
    const parent = c.parent;
    if (parent !== null && parent >= 0 && parent < i) nodes[parent].children.push(nodes[i]);
    else roots.push(nodes[i]);
  });
  return roots;
}

/** instance → elements whose enclosing chain (`p`, else the owner chain) passes through it. */
function elementsInside(map: ElementMap): Map<number, number[]> {
  const out = new Map<number, number[]>();
  for (const el of map.elements) {
    const chain = el.p !== undefined && el.p !== null ? walk(map, el.p, "parent") : walk(map, el.c, "owner");
    for (const i of chain) {
      const list = out.get(i);
      if (list) list.push(el.i);
      else out.set(i, [el.i]);
    }
  }
  return out;
}

/**
 * The elements of an instance: "inside" (every element within it, its children's too) or "rendered" (the
 * elements on its owner side: what its own JSX and the components it renders produced).
 */
export function elementsOf(map: ElementMap, instance: number, mode: "inside" | "rendered" = "inside"): number[] {
  const out: number[] = [];
  for (const el of map.elements) {
    const chain = mode === "inside" ? (el.p !== undefined && el.p !== null ? walk(map, el.p, "parent") : walk(map, el.c, "owner")) : walk(map, el.c, "owner");
    if (chain.includes(instance)) out.push(el.i);
  }
  return out;
}

/** The file part of a site ("src/x.tsx:12:5" → "src/x.tsx"). */
export function siteFile(site: string | null | undefined): string | null {
  if (!site) return null;
  const m = /^(.*?)(?::\d+)?(?::\d+)?$/.exec(site);
  return m && m[1] ? m[1] : null;
}

/** Every instance of the same component type: the same name, written in the same file. */
export function instancesOfType(map: ElementMap, instance: number): number[] {
  const table = map.components ?? [];
  const self = table[instance];
  if (!self) return [];
  const file = siteFile(self.at);
  return table.flatMap((c, i) => (c.name === self.name && siteFile(c.at) === file ? [i] : []));
}

/** Elements of every instance of the instance's type ("every StatCard"). */
export function elementsOfType(map: ElementMap, instance: number, mode: "inside" | "rendered" = "inside"): number[] {
  const set = new Set<number>();
  for (const i of instancesOfType(map, instance)) for (const e of elementsOf(map, i, mode)) set.add(e);
  return [...set].sort((a, b) => a - b);
}

/** Legacy maps: elements whose `component` names, from `depth` outward, equal the picked element's. */
export function elementsByNames(map: ElementMap, element: number, depth: number): number[] {
  const picked = map.elements[element];
  if (!picked || depth < 0 || depth >= picked.component.length) return [];
  const want = picked.component.slice(depth);
  return map.elements.flatMap((el) => {
    for (let d = 0; d < el.component.length; d++) {
      const tail = el.component.slice(d);
      if (tail.length === want.length && tail.every((n, k) => n === want[k])) return [el.i];
    }
    return [];
  });
}

/** One step of a code breadcrumb: a component and where to open it. */
export interface Crumb {
  name: string;
  /** "src/x.tsx:12:5": where the component renders its JSX (its own file); null when unknown. */
  site: string | null;
  approx: boolean;
  lib: boolean;
  /** Instance index in the map's table; null for a legacy name. */
  instance: number | null;
}

/**
 * The breadcrumb of the element's component chain, outermost first, ending with the innermost component (the one
 * whose file "Code" opens). Legacy maps give names only, with the element's own source on the innermost one.
 */
export function codeTrail(map: ElementMap, element: number): Crumb[] {
  const el = map.elements[element];
  if (!el) return [];
  const table = map.components ?? [];
  const chain = chainOf(map, element, "c");
  if (chain.length) {
    return chain
      .map((i) => crumbOf(table[i], i))
      .reverse();
  }
  return el.component
    .map((name, depth) => ({ name, site: depth === 0 ? el.source : null, approx: true, lib: false, instance: null }))
    .reverse();
}

function crumbOf(c: MapComponent, i: number): Crumb {
  return { name: c.name, site: c.at ?? c.usedAt ?? null, approx: !!c.approx, lib: !!c.lib, instance: i };
}

/** The crumb "Code" opens first: the innermost app (non-library) component with a site, else the innermost one. */
export function codeTarget(trail: Crumb[], el: Pick<MapElement, "source"> | null): { name: string | null; site: string | null; approx: boolean } {
  for (let k = trail.length - 1; k >= 0; k--) {
    const c = trail[k];
    if (c.site && !c.lib) return { name: c.name, site: c.site, approx: c.approx };
  }
  const inner = trail.at(-1) ?? null;
  if (el?.source) return { name: inner?.name ?? null, site: el.source, approx: true };
  return { name: inner?.name ?? null, site: inner?.site ?? null, approx: inner?.approx ?? true };
}

/** One "About <Component>" choice for a comment pinned on an element. */
export interface ComponentChoice {
  name: string;
  /** What the draft sends in its target: an instance of the table (maps with one), else a depth in the element's names. */
  pick: { component?: number; depth?: number; scope: "instance" | "type" };
  /** Elements of the shot the comment then covers. */
  count: number;
  lib: boolean;
}

/** Choices shown at most (the nearest components of the element: what a reviewer means). */
const MAX_CHOICES = 8;

/**
 * The components a comment on `element` can be about, innermost first: each instance on its owner chain, plus
 * "every <Name>" when the shot has several instances of that type. Older maps offer the names, by depth.
 */
export function componentChoices(map: ElementMap, element: number): ComponentChoice[] {
  const el = map.elements[element];
  if (!el) return [];
  const table = map.components ?? [];
  const chain = chainOf(map, element, "c");
  if (chain.length) {
    const out: ComponentChoice[] = [];
    for (const i of chain.slice(0, MAX_CHOICES)) {
      const c = table[i];
      out.push({ name: c.name, pick: { component: i, scope: "instance" }, count: elementsOf(map, i).length, lib: !!c.lib });
      if (instancesOfType(map, i).length > 1) out.push({ name: c.name, pick: { component: i, scope: "type" }, count: elementsOfType(map, i).length, lib: !!c.lib });
    }
    return out;
  }
  return el.component.slice(0, MAX_CHOICES).map((name, depth) => ({ name, pick: { depth, scope: "instance" }, count: elementsByNames(map, element, depth).length, lib: false }));
}
