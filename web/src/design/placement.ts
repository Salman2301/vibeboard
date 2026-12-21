// Where new things go on the design canvas when the person does not say: the next frame's position, and the index
// of nodes inserted into an auto layout box. Pure (no store, no DOM), so the unit tests can import it.
import { isAbsolute, type DesignFrame, type DesignNode } from "../../../src/shared/design.ts";

/** Space between a new frame and the rightmost frame (the daemon's DesignStore.placeRight uses the same). */
export const FRAME_GAP = 120;

/**
 * Where a new frame goes: FRAME_GAP right of the rightmost frame and top-aligned with it, so it continues that row;
 * the origin on an empty canvas.
 */
export function framePositionAfter(frames: readonly Pick<DesignFrame, "x" | "y" | "width">[]): { x: number; y: number } {
  let last: Pick<DesignFrame, "x" | "y" | "width"> | null = null;
  for (const f of frames) if (!last || f.x + f.width > last.x + last.width) last = f;
  return last ? { x: last.x + last.width + FRAME_GAP, y: last.y } : { x: 0, y: 0 };
}

const TRAILING_BAR = /\b(tab ?bar|bottom ?(nav|bar|navigation)|nav ?bar|footer|home indicator)\b/i;

/**
 * Where new children of an auto layout box go: right after the selected child, else before a trailing tab bar or
 * footer (it stays last, as on a real screen), else at the end (-1). Absolute and hidden children do not count as
 * trailing.
 */
export function flowInsertIndex(parent: DesignNode, selection: readonly string[]): number {
  const kids = parent.children ?? [];
  if (selection.length === 1) {
    const i = kids.findIndex((k) => k.id === selection[0]);
    if (i >= 0) return i + 1;
  }
  for (let i = kids.length - 1; i >= 0; i--) {
    const k = kids[i]!;
    if (isAbsolute(k) || k.hidden) continue;
    return k.tag === "nav" || k.tag === "footer" || TRAILING_BAR.test(k.name) ? i : -1;
  }
  return -1;
}
