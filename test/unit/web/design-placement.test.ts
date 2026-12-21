// Where the design canvas puts new things when the person does not say (web/src/design/placement.ts): a new frame
// continues the row of the rightmost frame, and a UI kit piece dropped into an auto layout screen lands after the
// selected element or above the tab bar, never under it.
import assert from "node:assert/strict";
import { test } from "node:test";
import type { DesignNode } from "../../../src/shared/design.ts";
import { FRAME_GAP, flowInsertIndex, framePositionAfter } from "../../../web/src/design/placement.ts";

const node = (id: string, name: string, extra: Partial<DesignNode> = {}): DesignNode => ({ id, type: "box", name, tag: "div", style: {}, ...extra });

const screen = (children: DesignNode[]): DesignNode => node("frm_screen0001", "Screen", { style: { display: "flex", flexDirection: "column" }, children });

test("the first frame goes at the origin", () => {
  assert.deepEqual(framePositionAfter([]), { x: 0, y: 0 });
});

test("a new frame goes right of the rightmost frame, top-aligned with it, even when another frame sits higher", () => {
  const frames = [
    { x: 0, y: 0, width: 402 },
    { x: 522, y: -293, width: 300 },
    { x: 942, y: 40, width: 1280 },
  ];
  assert.deepEqual(framePositionAfter(frames), { x: 942 + 1280 + FRAME_GAP, y: 40 });
});

test("nodes inserted into an auto layout box go right after the selected child", () => {
  const parent = screen([node("n_header00001", "Header"), node("n_list0000001", "List"), node("n_tabbar00001", "Tab bar")]);
  assert.equal(flowInsertIndex(parent, ["n_header00001"]), 1);
  assert.equal(flowInsertIndex(parent, ["n_tabbar00001"]), 3);
});

test("with the box itself selected, new nodes go above a trailing tab bar, nav or footer", () => {
  assert.equal(flowInsertIndex(screen([node("n_header00001", "Header"), node("n_tabbar00001", "Tab bar")]), ["frm_screen0001"]), 1);
  assert.equal(flowInsertIndex(screen([node("n_header00001", "Header"), node("n_nav00000001", "Links", { tag: "nav" })]), []), 1);
  assert.equal(flowInsertIndex(screen([node("n_header00001", "Header"), node("n_footer00001", "Site footer")]), []), 1);
  assert.equal(flowInsertIndex(screen([node("n_header00001", "Header"), node("n_bottom00001", "Bottom navigation")]), []), 1);
});

test("absolute and hidden children do not hide a tab bar before them, and a box without one appends", () => {
  const fab = node("n_fab00000001", "Add button", { style: { position: "absolute", right: "16px", bottom: "96px" } });
  const hidden = node("n_toast000001", "Toast", { hidden: true });
  assert.equal(flowInsertIndex(screen([node("n_list0000001", "List"), node("n_tabbar00001", "Tab bar"), fab, hidden]), []), 1);
  assert.equal(flowInsertIndex(screen([node("n_header00001", "Header"), node("n_list0000001", "List")]), []), -1);
  assert.equal(flowInsertIndex(screen([]), []), -1);
});
