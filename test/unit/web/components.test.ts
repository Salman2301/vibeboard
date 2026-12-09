// A shot's React components from its element map (web/src/board/components.ts): chains, the tree, a component's
// elements (instance and type), the code breadcrumb and target, the composer's choices, older maps by name.
import assert from "node:assert/strict";
import { test } from "node:test";
import type { ElementMap, MapElement } from "../../../src/shared/types.ts";
import {
  chainOf,
  codeTarget,
  codeTrail,
  componentChoices,
  componentTree,
  elementsByNames,
  elementsOf,
  elementsOfType,
  instancesOfType,
  mapComponents,
  ownersOf,
  siteFile,
} from "../../../web/src/board/components.ts";

function el(i: number, tag: string, more: Partial<MapElement> = {}): MapElement {
  return { i, tag, role: null, name: null, text: null, testId: null, selector: tag, box: [0, 0, 10, 10], parent: i ? 0 : null, component: [], source: null, style: null, ...more };
}

// App > Results > (Card #2 > Button #4, Card #3 > Button #5); Card #2's button is a library component (lib).
// Page writes <Card><Button/></Card>: the buttons are rendered by Results (owner) but inside the cards (parent).
const MAP: ElementMap = {
  v: 2,
  url: "/",
  title: "Results",
  viewport: { w: 100, h: 100 },
  page: { w: 100, h: 100 },
  dpr: 1,
  elements: [
    el(0, "body"),
    el(1, "h1", { component: ["Results", "App"], source: "src/Results.tsx:4", c: 1, p: 1 }),
    el(2, "button", { component: ["Button", "Results", "App"], source: "src/Results.tsx:9", c: 4, p: 4 }),
    el(3, "button", { component: ["Button", "Results", "App"], source: "src/Results.tsx:9", c: 5, p: 5 }),
    el(4, "div", { component: ["Card", "Results", "App"], source: "src/Card.tsx:3", c: 2, p: 2 }),
  ],
  styles: [],
  links: [],
  aria: null,
  react: { dev: true, version: 19 },
  components: [
    { name: "App", owner: null, parent: null, at: "src/App.tsx:3:5", usedAt: null },
    { name: "Results", owner: 0, parent: 0, at: "src/Results.tsx:4:3", usedAt: "src/App.tsx:3:5" },
    { name: "Card", owner: 1, parent: 1, at: "src/Card.tsx:3:5", usedAt: "src/Results.tsx:8:7" },
    { name: "Card", owner: 1, parent: 1, at: "src/Card.tsx:3:5", usedAt: "src/Results.tsx:8:7" },
    { name: "Button", owner: 1, parent: 2, at: "node_modules/ui/Button.js:10:3", usedAt: "src/Results.tsx:9:9", lib: true },
    { name: "Button", owner: 1, parent: 3, at: "node_modules/ui/Button.js:10:3", usedAt: "src/Results.tsx:9:9", lib: true },
  ],
};

test("mapComponents tells a table, names only, a production build and nothing apart", () => {
  assert.equal(mapComponents(MAP), "table");
  const names: ElementMap = { ...MAP, components: undefined, react: undefined };
  assert.equal(mapComponents(names), "names");
  assert.equal(mapComponents({ ...MAP, components: [], react: { dev: false, version: null } }), "production");
  assert.equal(mapComponents({ ...names, elements: [el(0, "body")] }), "none");
});

test("an element's owner chain (who rendered it) and enclosing chain (what it is inside) differ for children passed as props", () => {
  assert.deepEqual(chainOf(MAP, 2, "c"), [4, 1, 0]);
  assert.deepEqual(chainOf(MAP, 2, "p"), [4, 2, 1, 0]);
  assert.deepEqual(ownersOf(MAP, 4), [4, 1, 0]);
  assert.deepEqual(chainOf(MAP, 99), []);
});

test("componentTree nests instances by what they are inside, with the elements inside each", () => {
  const roots = componentTree(MAP);
  assert.equal(roots.length, 1);
  const app = roots[0];
  assert.equal(app.name, "App");
  assert.deepEqual(app.elements, [1, 2, 3, 4]);
  const results = app.children[0];
  assert.deepEqual(results.children.map((c) => [c.name, c.instance, c.elements]), [
    ["Card", 2, [2, 4]],
    ["Card", 3, [3]],
  ]);
  assert.equal(results.children[0].children[0].lib, true);
});

test("a component's elements: inside one instance, rendered by it, or every instance of its type", () => {
  assert.deepEqual(elementsOf(MAP, 2), [2, 4]);
  assert.deepEqual(elementsOf(MAP, 1, "rendered"), [1, 2, 3, 4]);
  assert.deepEqual(elementsOf(MAP, 2, "rendered"), [4], "the card renders its div; the button inside it was rendered by Results");
  assert.deepEqual(instancesOfType(MAP, 2), [2, 3]);
  assert.deepEqual(elementsOfType(MAP, 2), [2, 3, 4]);
  assert.equal(siteFile("src/Card.tsx:3:5"), "src/Card.tsx");
  assert.equal(siteFile(null), null);
});

test("the code breadcrumb runs outermost first and Code opens the innermost app component, not the library one", () => {
  const trail = codeTrail(MAP, 2);
  assert.deepEqual(trail.map((c) => c.name), ["App", "Results", "Button"]);
  assert.deepEqual(codeTarget(trail, MAP.elements[2]), { name: "Results", site: "src/Results.tsx:4:3", approx: false });
  // Without a table: names, with the element's own source on the innermost one.
  const legacy = codeTrail({ ...MAP, components: undefined }, 2);
  assert.deepEqual(legacy.map((c) => [c.name, c.site]), [
    ["App", null],
    ["Results", null],
    ["Button", "src/Results.tsx:9"],
  ]);
  assert.deepEqual(codeTarget(legacy, MAP.elements[2]), { name: "Button", site: "src/Results.tsx:9", approx: true });
});

test("the composer offers the element's components innermost first, and 'every Card' where there are several", () => {
  const choices = componentChoices(MAP, 4);
  assert.deepEqual(choices.map((c) => [c.name, c.pick, c.count]), [
    ["Card", { component: 2, scope: "instance" }, 2],
    ["Card", { component: 2, scope: "type" }, 3],
    ["Results", { component: 1, scope: "instance" }, 4],
    ["App", { component: 0, scope: "instance" }, 4],
  ]);
  const legacy = componentChoices({ ...MAP, components: undefined }, 2);
  assert.deepEqual(legacy.map((c) => [c.name, c.pick, c.count]), [
    ["Button", { depth: 0, scope: "instance" }, 2],
    ["Results", { depth: 1, scope: "instance" }, 4],
    ["App", { depth: 2, scope: "instance" }, 4],
  ]);
});

test("older maps match a component by the element's names from that depth out", () => {
  const legacy: ElementMap = { ...MAP, components: undefined };
  assert.deepEqual(elementsByNames(legacy, 2, 0), [2, 3]);
  assert.deepEqual(elementsByNames(legacy, 2, 1), [1, 2, 3, 4]);
  assert.deepEqual(elementsByNames(legacy, 2, 9), []);
});
