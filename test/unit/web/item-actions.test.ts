// One board item's actions (web/src/board/itemActions.ts): the owner's item menu for every kind (delete always last),
// nothing for guests or time travel, the confirmation's wording, and a deleted item kept out of a refetched list.
import assert from "node:assert/strict";
import { test } from "node:test";
import type { BoardItem } from "../../../src/shared/types.ts";
import { deleteItemTitle, itemActions, itemNoun, withoutRemoved } from "../../../web/src/board/itemActions.ts";

test("every kind of item can be deleted from its menu; images open full size, text kinds are edited", () => {
  assert.deepEqual(itemActions({ kind: "image", editable: true, hasImage: true }), ["full-size", "|", "delete"]);
  // An image whose attachment is gone can still be deleted.
  assert.deepEqual(itemActions({ kind: "image", editable: true, hasImage: false }), ["delete"]);
  for (const kind of ["text", "sticky", "label"] as const) assert.deepEqual(itemActions({ kind, editable: true, hasImage: false }), ["edit", "|", "delete"], kind);
  // Guests and time travel: no item menu (the browser's own).
  for (const kind of ["image", "text", "sticky", "label"] as const) assert.deepEqual(itemActions({ kind, editable: false, hasImage: true }), []);
});

test("the delete confirmation names the item", () => {
  assert.equal(deleteItemTitle("image"), "Delete this image from the board?");
  assert.equal(deleteItemTitle("sticky"), "Delete this sticky?");
  assert.equal(deleteItemTitle("label"), "Delete this label?");
  assert.equal(deleteItemTitle("text"), "Delete this text?");
  assert.equal(itemNoun("image"), "image");
});

test("a list fetched before the delete landed does not bring the item back", () => {
  const item = (id: string): BoardItem => ({ id, kind: "image", x: 0, y: 0, w: 100, h: 100, text: "", color: "yellow", attachment: null, createdAt: "", updatedAt: "" });
  const list = [item("bit_a"), item("bit_b"), item("bit_c")];
  assert.deepEqual(
    withoutRemoved(list, new Set(["bit_b"])).map((i) => i.id),
    ["bit_a", "bit_c"],
  );
  const same = withoutRemoved(list, new Set());
  assert.deepEqual(same, list);
  assert.notEqual(same, list);
});
