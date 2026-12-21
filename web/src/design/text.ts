// Text editing in place on the design canvas: which text node is being edited (store.editing), committing what was
// typed (spans collapse to plain text), and the "fresh" text a click with the text tool just made, which is one undo
// step together with its first edit and disappears when left empty.
//
//   startEditing(id);  commitText(id, el.innerText);  cancelEditing();
import { beginTx, endTx, getDesign, setDesign } from "./store";
import { deleteNodes, nodeById, updateNodes } from "./ops";

const fresh = new Set<string>();

/** A text node the text tool just created: its creation and first edit are one undo step. */
export function startFreshText(): void {
  beginTx();
}

export function markFresh(id: string): void {
  fresh.add(id);
}

export function startEditing(id: string): void {
  const n = nodeById(id);
  if (!n || getDesign().readOnly) return;
  if (n.type !== "text" && !(n.type === "box" && !n.children?.length && typeof n.text === "string")) return;
  setDesign({ editing: id, selection: [id], hover: null });
}

/** Save what was typed into the node and stop editing. */
export function commitText(id: string, typed: string): void {
  const text = typed.replace(/\r/g, "").replace(/\n$/, "");
  const wasFresh = fresh.delete(id);
  if (getDesign().editing === id) setDesign({ editing: null });
  const n = nodeById(id);
  if (n) {
    // Empty text is gone (like other design tools): nothing to select or see.
    if (!text.trim() && n.type === "text") deleteNodes([id]);
    else if (text !== (n.spans ? n.spans.map((s) => s.text).join("") : (n.text ?? "")) || n.spans)
      updateNodes([id], (copy) => {
        copy.text = text;
        delete copy.spans;
      });
  }
  if (wasFresh) endTx();
}

/** The editor went away without a commit (the node vanished): close a fresh text's transaction. */
export function abandonEditing(id: string): void {
  if (fresh.delete(id)) {
    const n = nodeById(id);
    if (n && !(n.text ?? "").trim()) deleteNodes([id]);
    endTx();
  }
  if (getDesign().editing === id) setDesign({ editing: null });
}
