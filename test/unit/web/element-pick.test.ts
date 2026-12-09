// Picking on a shot's element map (web/src/board/elementPick.ts): the smallest box under the pointer,
// the control rather than its icon, the heading rather than a card-sized link, never page-sized layout.
import assert from "node:assert/strict";
import { test } from "node:test";
import type { ElementMap, MapElement } from "../../../src/shared/types.ts";
import { ancestors, boxPercent, elementLabel, hitTest, targetOf } from "../../../web/src/board/elementPick.ts";

function el(i: number, tag: string, box: [number, number, number, number], parent: number | null, more: Partial<MapElement> = {}): MapElement {
  return { i, tag, role: null, name: null, text: null, testId: null, selector: tag, box, parent, component: [], source: null, style: null, ...more };
}

const MAP: ElementMap = {
  v: 1,
  url: "/settings",
  title: "Settings",
  viewport: { w: 1000, h: 800 },
  page: { w: 1000, h: 1600 },
  dpr: 1,
  elements: [
    el(0, "body", [0, 0, 1000, 1600], null),
    el(1, "main", [0, 0, 1000, 1600], 0),
    el(2, "section", [100, 100, 600, 300], 1),
    el(3, "button", [120, 120, 120, 40], 2, { role: "button", name: "Save changes", component: ["SaveButton", "SettingsForm"], source: "src/settings.tsx:12", style: 0 }),
    el(4, "svg", [126, 130, 20, 20], 3),
    // A link that wraps a whole card: the heading inside it is the better target.
    el(5, "a", [100, 500, 500, 300], 1, { role: "link", name: "Read the whole post" }),
    el(6, "h2", [120, 520, 300, 30], 5, { role: "heading", text: "Release notes" }),
  ],
  styles: [{ "background-color": "rgb(37, 99, 235)" }],
  links: [],
  aria: null,
};

test("hitTest prefers the control over its icon and the smaller box over its container", () => {
  assert.equal(hitTest(MAP, 135, 140), 3, "the icon of a button picks the button");
  assert.equal(hitTest(MAP, 200, 135), 3);
  assert.equal(hitTest(MAP, 400, 300), 2, "inside the section, off the button");
});

test("hitTest gives a card-sized link's heading, and the link elsewhere on it", () => {
  assert.equal(hitTest(MAP, 150, 530), 6);
  assert.equal(hitTest(MAP, 300, 700), 5);
});

test("hitTest skips html/body and page-sized containers", () => {
  assert.equal(hitTest(MAP, 900, 1500), null);
  assert.equal(hitTest({ ...MAP, elements: [MAP.elements[0]] }, 10, 10), null);
});

test("hitTest ignores empty boxes", () => {
  const map = { ...MAP, elements: [el(0, "div", [0, 0, 400, 400], null), el(1, "span", [10, 10, 0, 0], 0)] };
  assert.equal(hitTest(map, 10, 10), 0);
});

test("labels, boxes in % of the page and the client's target", () => {
  assert.equal(elementLabel(MAP.elements[3]), "SaveButton · Save changes");
  assert.equal(elementLabel(MAP.elements[2]), "section");
  assert.equal(elementLabel(el(9, "p", [0, 0, 1, 1], null, { text: "x".repeat(60) }), 10), `p · ${"x".repeat(9)}…`);
  assert.deepEqual(boxPercent(MAP, MAP.elements[3]), { x: 12, y: 7.5, w: 12, h: 2.5 });
  const target = targetOf(MAP, MAP.elements[3]);
  assert.equal(target.selector, "button");
  assert.deepEqual(target.styles, { "background-color": "rgb(37, 99, 235)" });
  assert.deepEqual(targetOf(MAP, MAP.elements[2]).styles, {});
});

test("ancestors walk up the parent chain, nearest first", () => {
  assert.deepEqual(
    ancestors(MAP, 4).map((e) => e.i),
    [3, 2, 1, 0],
  );
  assert.deepEqual(ancestors(MAP, 0), []);
});

test("Hide in captures names an element in CSS: its test id, its CSS path, else the nearest ancestor that has one", async () => {
  const { cssSelectorOf, hideTarget } = await import("../../../web/src/board/elementPick.ts");
  assert.equal(cssSelectorOf({ testId: "chat-widget", selector: 'getByTestId("chat-widget")' }), '[data-testid="chat-widget"]');
  assert.equal(cssSelectorOf({ testId: null, selector: "main > div:nth-of-type(2)" }), "main > div:nth-of-type(2)");
  assert.equal(cssSelectorOf({ testId: null, selector: 'getByRole("button", { name: "Save" })' }), null);
  const map: ElementMap = {
    ...MAP,
    elements: [
      el(0, "body", [0, 0, 1000, 1600], null),
      el(1, "aside", [700, 600, 280, 180], 0, { selector: "#chat" }),
      el(2, "button", [720, 700, 80, 30], 1, { role: "button", name: "Open chat", selector: 'getByRole("button", { name: "Open chat" })' }),
      el(3, "div", [0, 0, 1000, 1600], 0, { selector: "#root" }),
      el(4, "span", [10, 10, 40, 20], 3, { selector: 'getByRole("status", { name: "x" })' }),
    ],
  };
  assert.deepEqual(hideTarget(map, 1), { element: map.elements[1], selector: "#chat" });
  assert.equal(hideTarget(map, 2)?.selector, "#chat", "the button is named by role: its container is hidden");
  assert.equal(hideTarget(map, 4), null, "never a page-sized container");
  assert.equal(hideTarget(map, 99), null);
});
