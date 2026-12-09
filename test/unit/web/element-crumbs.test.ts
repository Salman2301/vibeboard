// The composer's element breadcrumbs (web/src/board/elementPick.ts): the path from the page down to the picked
// element, the parent and child steps of [ and ], and where the pin moves when the target does.
import assert from "node:assert/strict";
import { test } from "node:test";
import type { ElementMap, MapElement } from "../../../src/shared/types.ts";
import { boxCentre, childStep, crumbLabel, crumbPath, parentStep } from "../../../web/src/board/elementPick.ts";

function el(i: number, tag: string, box: [number, number, number, number], parent: number | null, more: Partial<MapElement> = {}): MapElement {
  return { i, tag, role: null, name: null, text: null, testId: null, selector: tag, box, parent, component: [], source: null, style: null, ...more };
}

const MAP: ElementMap = {
  v: 1,
  url: "/jobs",
  title: "Jobs",
  viewport: { w: 1000, h: 800 },
  page: { w: 1000, h: 2000 },
  dpr: 1,
  elements: [
    el(0, "html", [0, 0, 1000, 2000], null),
    el(1, "body", [0, 0, 1000, 2000], 0),
    el(2, "main", [0, 0, 1000, 2000], 1),
    el(3, "article", [100, 100, 400, 200], 2, { component: ["StatCard"] }),
    el(4, "div", [120, 240, 200, 40], 3),
    el(5, "button", [120, 240, 100, 40], 4, { role: "button", name: "Save" }),
    el(6, "span", [0, 0, 0, 0], 5),
    el(7, "svg", [130, 250, 20, 20], 5),
  ],
  styles: [],
  links: [],
} as unknown as ElementMap;

test("the path runs from below body down to the picked element", () => {
  const { items, cut } = crumbPath(MAP, 5);
  assert.deepEqual(items.map((e) => e.i), [2, 3, 4, 5]);
  assert.equal(cut, false);
  assert.deepEqual(items.map((e, k) => crumbLabel(e, k === items.length - 1)), ["main", "StatCard", "div", 'button "Save"']);
});

test("a long path keeps the innermost crumbs", () => {
  const { items, cut } = crumbPath(MAP, 7, 3);
  assert.deepEqual(items.map((e) => e.i), [4, 5, 7]);
  assert.equal(cut, true);
});

test("an unknown element has no path", () => {
  assert.deepEqual(crumbPath(MAP, 99), { items: [], cut: false });
});

test("[ goes to the parent and stops below body", () => {
  assert.equal(parentStep(MAP, 5), 4);
  assert.equal(parentStep(MAP, 3), 2);
  assert.equal(parentStep(MAP, 2), null);
});

test("] goes to the first child with a box, null for a leaf", () => {
  assert.equal(childStep(MAP, 4), 5);
  // The span has no box: the svg is the first child that can be seen.
  assert.equal(childStep(MAP, 5), 7);
  assert.equal(childStep(MAP, 7), null);
});

test("the pin moves to the centre of the new target's box", () => {
  // button: x 120..220 of 1000, y 240..280 of 2000.
  assert.deepEqual(boxCentre(MAP, MAP.elements[5]), { x: 17, y: 13 });
});

test("long names are cut in the last crumb", () => {
  const long = el(9, "a", [0, 0, 10, 10], null, { name: "Read the whole release notes for this week" });
  assert.equal(crumbLabel(long, true, 10), 'a "Read the …"');
  assert.equal(crumbLabel(long), "a");
});
