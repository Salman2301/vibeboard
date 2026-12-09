// What the owner can do to one board item (BoardItems.tsx): the item's right-click menu, the delete confirmation's
// wording, and keeping a deleted item gone while the list is refetched (a list fetched before the delete landed
// must not bring it back). Pure: unit-tested in test/unit/web/item-actions.test.ts.
import type { BoardItem, BoardItemKind } from "../../../src/shared/types.ts";

export type ItemAction = "edit" | "full-size" | "delete";

/** What the item is called in menus and dialogs. */
export function itemNoun(kind: BoardItemKind): string {
  return kind === "image" ? "image" : kind === "sticky" ? "sticky" : kind === "label" ? "label" : "text";
}

/** The delete confirmation's title. */
export function deleteItemTitle(kind: BoardItemKind): string {
  return kind === "image" ? "Delete this image from the board?" : `Delete this ${itemNoun(kind)}?`;
}

/** The item menu's actions, in order, grouped by "|"; nothing when the viewer may not change the board. */
export function itemActions(a: { kind: BoardItemKind; editable: boolean; hasImage: boolean }): (ItemAction | "|")[] {
  if (!a.editable) return [];
  const first: ItemAction[] = a.kind === "image" ? (a.hasImage ? ["full-size"] : []) : ["edit"];
  return [...first, ...(first.length ? (["|"] as const) : []), "delete"];
}

/** A fetched list without the items deleted here (until the server's list stops having them). */
export function withoutRemoved(list: readonly BoardItem[], removed: ReadonlySet<string>): BoardItem[] {
  return removed.size ? list.filter((i) => !removed.has(i.id)) : [...list];
}
