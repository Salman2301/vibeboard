// Panel widths (web/src/ui/useResizable.ts) and the pages nav's default pin (web/src/shell/shellStore.ts).
import assert from "node:assert/strict";
import { test } from "node:test";

// Loaded by a variable path: the root typecheck has no DOM, so it must not follow the import into the web app.
type PanelKey = "panel" | "nav" | "task-side";
const modPath = "../../../web/src/ui/useResizable.ts";
const { clampWidth, dragWidth } = (await import(modPath)) as {
  clampWidth(key: PanelKey, width: number, viewport: number): number;
  dragWidth(key: PanelKey, start: number, delta: number, viewport: number): number | "collapse";
};

test("the right panel stays between 300 and min(720, 55vw)", () => {
  assert.equal(clampWidth("panel", 200, 1280), 300);
  assert.equal(clampWidth("panel", 900, 1280), 704);
  assert.equal(clampWidth("panel", 900, 1600), 720);
  assert.equal(clampWidth("panel", 360, 1280), 360);
});

test("dragging the panel's edge below 260 collapses it; between 260 and 300 it holds at 300", () => {
  assert.equal(dragWidth("panel", 360, -50, 1280), 310);
  assert.equal(dragWidth("panel", 360, -80, 1280), 300);
  assert.equal(dragWidth("panel", 360, -101, 1280), "collapse");
  assert.equal(dragWidth("panel", 360, 600, 1280), 704);
});

test("the nav collapses below 160, and the thread's column never collapses", () => {
  assert.equal(dragWidth("nav", 248, -60, 1280), 200);
  assert.equal(dragWidth("nav", 248, -100, 1280), "collapse");
  assert.equal(dragWidth("nav", 248, 400, 1280), 360);
  assert.equal(dragWidth("task-side", 420, -500, 1280), 320);
});
