// Keyboard shortcuts of the design canvas (docs/plans/design-canvas.md, "Tools", "Editing", "Canvas"). One capture
// listener on window while the design page is mounted: it runs before the app's global shortcuts
// (web/src/shell/shortcuts.ts) and marks what it handles with preventDefault, so those skip it. Ignored while typing
// in a field or a text being edited, and while a dialog or menu is open. The shortcuts are also listed in the "?"
// dialog (group "Design"), and ⌘/ opens it.
import { useEffect } from "react";
import { registerShortcut } from "../shell/shortcuts";
import { openShortcuts } from "../shell/shellStore";
import { hasOpenLayer } from "../ui/layers";
import { isEditableTarget, isMac } from "../ui/util";
import { cancelGesture, gestureActive } from "./canvas/interactions";
import {
  addAutoLayout,
  clearSelection,
  deleteSelection,
  duplicate,
  frameOf,
  frameSelection,
  group,
  isFrameId,
  nodeById,
  nudge,
  removeAutoLayout,
  selectAll,
  selectChildren,
  selectParent,
  selectionFrameIds,
  setTool,
  toggleHidden,
  toggleLocked,
  ungroup,
  zOrder,
  zoomBy,
  zoomTo,
  zoomToFit,
  zoomToSelection,
} from "./ops";
import { framesInOrder, getDesign, redo, setDesign, undo, type Tool } from "./store";
import { startEditing } from "./text";
import { openOverlay, startRename, useDesignUi } from "./uiStore";
import { pickImage } from "./images";

const TOOL_KEYS: Record<string, Tool> = { v: "move", h: "hand", f: "frame", r: "rect", o: "ellipse", l: "line", t: "text" };

/** The shortcuts, for the "?" dialog. Handlers live in onKey. */
const LIST: [string, string][] = [
  ["v", "Move"],
  ["h", "Hand (or hold Space)"],
  ["f", "Frame"],
  ["r", "Rectangle"],
  ["o", "Ellipse"],
  ["l", "Line"],
  ["t", "Text"],
  ["i", "Image"],
  ["p", "Play the prototype from the selected frame"],
  ["mod+enter", "Build the selected frames"],
  ["shift+1", "Zoom to fit"],
  ["shift+2", "Zoom to selection"],
  ["mod+0", "Zoom to 100%"],
  ["mod+=", "Zoom in"],
  ["mod+-", "Zoom out"],
  ["mod+z", "Undo"],
  ["mod+shift+z", "Redo"],
  ["mod+d", "Duplicate"],
  ["backspace", "Delete"],
  ["mod+g", "Group"],
  ["mod+shift+g", "Ungroup"],
  ["mod+alt+g", "Frame the selection"],
  ["shift+a", "Add auto layout"],
  ["mod+]", "Bring forward"],
  ["mod+[", "Send backward"],
  ["mod+alt+]", "Bring to front"],
  ["mod+alt+[", "Send to back"],
  ["mod+shift+h", "Hide or show"],
  ["mod+shift+l", "Lock or unlock"],
  ["mod+r", "Rename"],
  ["mod+a", "Select all siblings"],
  ["enter", "Select children, or edit text"],
  ["shift+enter", "Select parent"],
  ["esc", "Select parent, or deselect"],
  ["mod+/", "Keyboard shortcuts"],
];

function onKey(e: KeyboardEvent): void {
  if (e.defaultPrevented || e.isComposing) return;
  if (isEditableTarget(e.target) || hasOpenLayer() || useDesignUi.getState().overlay) return;
  const s = getDesign();
  const mod = isMac ? e.metaKey : e.ctrlKey;
  const key = e.key.length === 1 ? e.key.toLowerCase() : e.key;
  const code = e.code;
  const handled = (fn: () => void) => {
    e.preventDefault();
    e.stopPropagation();
    fn();
  };
  const ro = s.readOnly;

  if (key === " " && !mod) {
    if (!s.spaceDown) setDesign({ spaceDown: true });
    e.preventDefault();
    return;
  }
  if (key === "Alt" && !s.altDown) setDesign({ altDown: true });

  // Global sequences ("g h", "g b"…) would fire on design keys: swallow their first key here.
  if (key === "g" && !mod && !e.altKey && !e.shiftKey) return handled(() => {});

  if (mod) {
    if (key === "z" && !e.shiftKey) return handled(() => (gestureActive() ? undefined : undo()));
    if ((key === "z" && e.shiftKey) || key === "y") return handled(() => (gestureActive() ? undefined : redo()));
    if (key === "0") return handled(() => zoomTo(1));
    if (key === "=" || key === "+") return handled(() => zoomBy(1.25));
    if (key === "-") return handled(() => zoomBy(0.8));
    if (key === "/" || code === "Slash") return handled(() => openShortcuts());
    if (key === "a") return handled(selectAll);
    if (ro) return;
    if (key === "d") return handled(() => void duplicate());
    if (code === "KeyG" && e.altKey) return handled(() => void frameSelection());
    if (code === "KeyG" && e.shiftKey) return handled(() => ungroup());
    if (code === "KeyG") return handled(() => void group());
    if (code === "BracketRight") return handled(() => zOrder(undefined, e.altKey ? "front" : "forward"));
    if (code === "BracketLeft") return handled(() => zOrder(undefined, e.altKey ? "back" : "backward"));
    if (code === "KeyH" && e.shiftKey) return handled(() => toggleHidden());
    if (code === "KeyL" && e.shiftKey) return handled(() => toggleLocked());
    if (code === "KeyR" && !e.shiftKey) {
      // Not a page reload.
      return handled(() => s.selection.length === 1 && startRename(s.selection[0]!));
    }
    if (key === "Enter" && s.selection.length) return handled(() => openOverlay({ kind: "build", frameIds: selectionFrameIds() }));
    return;
  }

  if (e.shiftKey && (code === "Digit1" || key === "!")) return handled(zoomToFit);
  if (e.shiftKey && (code === "Digit2" || key === "@")) return handled(zoomToSelection);
  if (e.shiftKey && code === "KeyA" && !ro) return handled(() => {
    const only = s.selection.length === 1 ? nodeById(s.selection[0]!) : null;
    if (only && only.type === "box" && (only.style.display === "flex" || only.style.display === "inline-flex")) removeAutoLayout();
    else addAutoLayout();
  });
  if (key === "0" && !e.shiftKey) return handled(() => zoomTo(1));
  if ((key === "=" || key === "+") && !e.altKey) return handled(() => zoomBy(1.25));
  if (key === "-" && !e.altKey) return handled(() => zoomBy(0.8));

  if (key === "Escape") {
    if (gestureActive()) return handled(cancelGesture);
    if (s.tool !== "move") return handled(() => setTool("move"));
    if (s.selection.length) return handled(() => (s.selection.some(isFrameId) ? clearSelection() : selectParent()));
    return;
  }
  if (key === "Enter") {
    if (e.shiftKey) return handled(selectParent);
    const only = s.selection.length === 1 ? nodeById(s.selection[0]!) : null;
    if (only && !ro && (only.type === "text" || (only.type === "box" && !only.children?.length && typeof only.text === "string"))) return handled(() => startEditing(only.id));
    return handled(selectChildren);
  }
  if ((key === "Backspace" || key === "Delete") && !ro) return handled(deleteSelection);
  if (key.startsWith("Arrow") && !ro && s.selection.length) {
    const step = e.shiftKey ? 10 : 1;
    const d = { ArrowLeft: [-step, 0], ArrowRight: [step, 0], ArrowUp: [0, -step], ArrowDown: [0, step] }[key];
    if (d) return handled(() => nudge(d[0]!, d[1]!));
  }
  if (!e.shiftKey && !e.altKey) {
    const tool = TOOL_KEYS[key];
    if (tool) return handled(() => setTool(ro && tool !== "hand" && tool !== "move" ? "move" : tool));
    if (key === "i" && !ro) return handled(() => pickImage());
    if (key === "p") return handled(() => {
      const id = playFrom();
      if (id) openOverlay({ kind: "play", frameId: id });
    });
  }
}

/** The frame Play starts from: the selection's frame, else the flow's start screen, else the first screen. */
function playFrom(): string | null {
  const s = getDesign();
  const selected = s.selection[0] ? frameOf(s.selection[0]) : null;
  if (selected) return selected.id;
  const frames = framesInOrder(s).filter((f) => f.kind === "screen");
  return (frames.find((f) => f.start) ?? frames[0])?.id ?? null;
}

function onKeyUp(e: KeyboardEvent): void {
  if (e.key === " ") setDesign({ spaceDown: false });
  if (e.key === "Alt") setDesign({ altDown: false });
}

function onBlur(): void {
  setDesign({ spaceDown: false, altDown: false });
}

/** Mount the design shortcuts while the page is open. */
export function useDesignKeys(): void {
  useEffect(() => {
    window.addEventListener("keydown", onKey, true);
    window.addEventListener("keyup", onKeyUp, true);
    window.addEventListener("blur", onBlur);
    const unregister = LIST.map(([keys, description]) => registerShortcut(keys, () => {}, { description, group: "Design" }));
    return () => {
      window.removeEventListener("keydown", onKey, true);
      window.removeEventListener("keyup", onKeyUp, true);
      window.removeEventListener("blur", onBlur);
      for (const u of unregister) u();
      setDesign({ spaceDown: false, altDown: false });
    };
  }, []);
}
