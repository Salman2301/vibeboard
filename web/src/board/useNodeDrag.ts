// Dragging a board node (owner): screens by their header, notes and board items by themselves. Moves the node live
// through ctx.moveNode and saves on release; a press without a move is a click.
import type { PointerEvent as ReactPointerEvent } from "react";
import { useStoreApi } from "@xyflow/react";
import { useBoardCtx } from "./context";

export function useNodeDrag(id: string, enabled: boolean, onClick?: () => void) {
  const store = useStoreApi();
  const ctx = useBoardCtx();
  return (e: ReactPointerEvent) => {
    if (e.button !== 0) return;
    if ((e.target as HTMLElement).closest("button, a, input, textarea, select")) return;
    if (!enabled) return;
    const node = store.getState().nodeLookup.get(id);
    if (!node) return;
    e.stopPropagation();
    const start = { x: e.clientX, y: e.clientY };
    const origin = { ...node.position };
    const zoom = store.getState().transform[2];
    let moved = false;
    let last = origin;
    const move = (ev: PointerEvent) => {
      if (!moved && Math.hypot(ev.clientX - start.x, ev.clientY - start.y) < 4) return;
      moved = true;
      last = { x: Math.round(origin.x + (ev.clientX - start.x) / zoom), y: Math.round(origin.y + (ev.clientY - start.y) / zoom) };
      ctx.moveNode(id, last, false);
    };
    const up = () => {
      window.removeEventListener("pointermove", move);
      window.removeEventListener("pointerup", up);
      window.removeEventListener("pointercancel", up);
      document.body.classList.remove("is-dragging-node");
      if (moved) ctx.moveNode(id, last, true);
      else onClick?.();
    };
    document.body.classList.add("is-dragging-node");
    window.addEventListener("pointermove", move);
    window.addEventListener("pointerup", up);
    window.addEventListener("pointercancel", up);
  };
}
