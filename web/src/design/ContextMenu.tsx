// The design canvas's right-click menu: the editing actions on the selection (with their shortcuts), and the
// requests other parts handle: Build this frame, Ask AI to change this, Play from here, Copy as HTML, View code
// (uiStore). On empty canvas: paste, select all, zoom to fit.
import { useEffect, useState } from "react";
import { isAutoLayout } from "../../../src/shared/design";
import { MenuList, PopoverPanel, type MenuItem } from "../ui";
import { copyAsHtml, copySelection, pasteFromMenu } from "./clipboard";
import {
  addAutoLayout,
  deleteSelection,
  duplicate,
  frameOf,
  frameSelection,
  group,
  isFrameId,
  nodeById,
  removeAutoLayout,
  selectAll,
  selectionFrameIds,
  toggleHidden,
  toggleLocked,
  ungroup,
  zOrder,
  zoomToFit,
} from "./ops";
import { getDesign, useDesign } from "./store";
import { closeMenu, focusAi, openOverlay, startRename, useDesignUi } from "./uiStore";

export function ContextMenu() {
  const menu = useDesignUi((s) => s.menu);
  const selection = useDesign((s) => s.selection);
  const readOnly = useDesign((s) => s.readOnly);
  const [anchor, setAnchor] = useState<HTMLElement | null>(null);
  useEffect(() => {
    if (!menu) setAnchor(null);
  }, [menu]);
  if (!menu) return null;
  const items = menuItems(selection, readOnly);
  return (
    <>
      <span ref={setAnchor} className="dz-menu-anchor" style={{ left: menu.x, top: menu.y }} aria-hidden="true" />
      {anchor && (
        <PopoverPanel open anchor={anchor} onClose={closeMenu} placement="bottom-start" role="menu" id="dz-context-menu" title="Canvas actions" width={248} maxHeight="calc(100vh - 16px)" autoFocus className="menu dz-context-menu">
          <MenuList items={items} onDone={closeMenu} label="Canvas actions" />
        </PopoverPanel>
      )}
    </>
  );
}

function menuItems(selection: string[], readOnly: boolean): MenuItem[] {
  if (!selection.length) {
    return [
      ...(readOnly ? [] : ([{ id: "paste", label: "Paste", icon: "copy", shortcut: "mod+v", onSelect: () => void pasteFromMenu() }] as MenuItem[])),
      { id: "all", label: "Select all", shortcut: "mod+a", onSelect: selectAll },
      { id: "fit", label: "Zoom to fit", icon: "maximize", shortcut: "shift+1", onSelect: zoomToFit },
    ];
  }
  const nodes = selection.map(nodeById);
  const frames = selection.filter(isFrameId);
  const onlyNodes = frames.length === 0;
  const single = selection.length === 1 ? nodes[0] : null;
  const auto = single ? isAutoLayout(single) : false;
  const hidden = onlyNodes && nodes.every((n) => n?.hidden);
  const locked = onlyNodes && nodes.every((n) => n?.locked);
  const frameIds = selectionFrameIds();
  const firstFrame = frameIds[0] ?? frameOf(selection[0]!)?.id ?? null;
  const items: MenuItem[] = [];
  if (!readOnly) {
    items.push(
      { id: "copy", label: "Copy", icon: "copy", shortcut: "mod+c", onSelect: () => copySelection() },
      { id: "cut", label: "Cut", shortcut: "mod+x", onSelect: () => copySelection() && deleteSelection() },
      { id: "paste", label: "Paste", shortcut: "mod+v", onSelect: () => void pasteFromMenu() },
      { id: "dup", label: "Duplicate", shortcut: "mod+d", onSelect: () => void duplicate() },
      { id: "del", label: "Delete", icon: "trash", shortcut: "backspace", danger: true, onSelect: deleteSelection },
      { type: "separator" },
    );
    if (onlyNodes) {
      items.push(
        { id: "group", label: "Group", icon: "group", shortcut: "mod+g", onSelect: () => void group() },
        ...(single?.type === "box" && single.children?.length ? ([{ id: "ungroup", label: "Ungroup", shortcut: "mod+shift+g", onSelect: () => ungroup() }] as MenuItem[]) : []),
        { id: "frame", label: "Frame selection", icon: "frame", shortcut: "mod+alt+g", onSelect: () => void frameSelection() },
      );
    }
    items.push(
      auto
        ? { id: "al", label: "Remove auto layout", icon: "auto-layout", shortcut: "shift+a", onSelect: () => removeAutoLayout() }
        : { id: "al", label: "Add auto layout", icon: "auto-layout", shortcut: "shift+a", onSelect: () => addAutoLayout() },
      { type: "separator" },
      { id: "front", label: "Bring to front", shortcut: "mod+alt+]", onSelect: () => zOrder(undefined, "front") },
      { id: "back", label: "Send to back", shortcut: "mod+alt+[", onSelect: () => zOrder(undefined, "back") },
      { type: "separator" },
    );
    if (onlyNodes)
      items.push(
        { id: "hide", label: hidden ? "Show" : "Hide", icon: hidden ? "eye" : "eye-off", shortcut: "mod+shift+h", onSelect: () => toggleHidden() },
        { id: "lock", label: locked ? "Unlock" : "Lock", icon: locked ? "unlock" : "lock", shortcut: "mod+shift+l", onSelect: () => toggleLocked() },
      );
    if (selection.length === 1) items.push({ id: "rename", label: "Rename", icon: "pen", shortcut: "mod+r", onSelect: () => startRename(selection[0]!) });
    items.push({ type: "separator" });
    if (frameIds.length)
      items.push(
        { id: "build", label: frameIds.length > 1 ? `Build these ${frameIds.length} frames` : "Build this frame", icon: "zap", shortcut: "mod+enter", onSelect: () => openOverlay({ kind: "build", frameIds }) },
        { id: "ai", label: "Ask AI to change this", icon: "sparkle", onSelect: () => focusAi(frameIds) },
      );
  }
  if (firstFrame) items.push({ id: "play", label: "Play from here", icon: "play", shortcut: "p", onSelect: () => openOverlay({ kind: "play", frameId: firstFrame }) });
  if (firstFrame && getDesign().frames[firstFrame]?.kind === "screen")
    items.push({ id: "compare", label: "Compare with the built screen", icon: "split-view", onSelect: () => openOverlay({ kind: "compare", frameId: firstFrame }) });
  items.push(
    { id: "code", label: "View code", icon: "code", onSelect: () => openOverlay({ kind: "code", nodeId: selection[0]! }) },
    { id: "html", label: "Copy as HTML", onSelect: () => void copyAsHtml(selection) },
  );
  // No separator at the end or twice in a row.
  return items.filter((it, i, all) => it.type !== "separator" || (i > 0 && i < all.length - 1 && all[i - 1]?.type !== "separator"));
}
