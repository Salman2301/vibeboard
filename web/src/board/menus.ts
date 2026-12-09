// What the board's right-click menus offer (docs/plans/design-system-and-menus.md, decisions 6 and 7), as pure lists
// the menus render: the screen menu for the owner and for guests (only what is safe for them: nothing about code,
// paths or components), and the board menu. Also the links they copy and the size of a pasted note. Pure: unit-tested.
import type { BoardItem, BoardItemKind } from "../../../src/shared/types.ts";

export type ScreenAction =
  | "open"
  | "url"
  | "copy-route"
  | "share"
  | "copy-link"
  | "copy-image"
  | "full-size"
  | "comment"
  | "compare"
  | "code"
  | "components"
  | "recapture"
  | "roles"
  | "hide";

export interface ScreenMenuAccess {
  owner: boolean;
  /** The viewer may comment (an owner, or a guest link with comments). */
  canComment: boolean;
  /** Time travel: no comments, captures or edits. */
  readOnly: boolean;
  /** The menu is on a board (not the version viewer's "…"). */
  onBoard: boolean;
  /** The card shows a shot (else nothing to copy, open or inspect). */
  hasShot: boolean;
  /** The shot has an element map (web shots): code and components. */
  hasMap: boolean;
  /** Captures can run for this page. */
  canCapture: boolean;
  /** The screen has role variants (its owner flow signs in as one role): Roles… edits which roles it is captured as. */
  variants?: boolean;
}

/** The screen menu's actions, in menu order, grouped by "|" separators. */
export function screenActions(a: ScreenMenuAccess): (ScreenAction | "|")[] {
  const out: (ScreenAction | "|")[] = [];
  const group = (items: (ScreenAction | false)[]) => {
    const kept = items.filter((i): i is ScreenAction => !!i);
    if (!kept.length) return;
    if (out.length) out.push("|");
    out.push(...kept);
  };
  if (a.owner) group(["open", "url", "copy-route"]);
  group([a.owner && !a.readOnly && "share", "copy-link", a.hasShot && "copy-image", a.hasShot && "full-size"]);
  group([a.onBoard && a.canComment && !a.readOnly && "comment", a.onBoard && "compare"]);
  if (a.owner) group([a.hasMap && "code", a.hasMap && a.onBoard && "components"]);
  if (a.owner) group([a.onBoard && a.canCapture && !a.readOnly && "recapture", a.onBoard && !a.readOnly && !!a.variants && "roles", a.onBoard && !a.readOnly && a.hasMap && "hide"]);
  return out;
}

export type BoardAction = "image" | "text" | "sticky" | "label" | "paste" | "annotate" | "note" | "recapture-all" | "fit";

export interface BoardMenuAccess {
  owner: boolean;
  canComment: boolean;
  readOnly: boolean;
  /** Work pages: no board items or notes (their layout is narrowed). */
  work: boolean;
  canCapture: boolean;
}

/** The board menu's actions, in menu order, grouped by "|" separators. */
export function boardActions(a: BoardMenuAccess): (BoardAction | "|")[] {
  const out: (BoardAction | "|")[] = [];
  const edit = a.owner && !a.readOnly && !a.work;
  if (edit) out.push("image", "text", "sticky", "label", "paste", "|", "annotate");
  if (a.canComment && !a.readOnly && !a.work) out.push(...(out.length ? (["|"] as const) : []), "note");
  if (a.owner && a.canCapture && !a.readOnly) out.push(...(out.length ? (["|"] as const) : []), "recapture-all");
  out.push(...(out.length ? (["|"] as const) : []), "fit");
  return out;
}

/** A board path with the screen to fly to (the base page's board, or a page's). */
export function screenPath(slug: string, page: { kind: string; slug: string; base?: boolean } | null, screenId: string): string {
  const q = `?screen=${encodeURIComponent(screenId)}`;
  const project = encodeURIComponent(slug);
  return !page || page.base ? `/p/${project}/board${q}` : `/p/${project}/${page.kind}/${encodeURIComponent(page.slug)}${q}`;
}

/** A guest link that lands on a screen: the daemon follows `to` only to a board of a project the link covers. */
export function shareUrl(guestUrl: string, path: string): string {
  return `${guestUrl}${guestUrl.includes("?") ? "&" : "?"}to=${encodeURIComponent(path)}`;
}

/** A new item's size for pasted or typed text (board px): wider for long lines, taller for more lines. */
export function textItemSize(kind: Extract<BoardItemKind, "text" | "sticky" | "label">, text: string): { w: number; h: number } {
  if (kind === "sticky") return { w: 220, h: 220 };
  const lines = text.split("\n");
  const longest = Math.max(1, ...lines.map((l) => l.length));
  if (kind === "label") return { w: Math.min(1200, Math.max(240, longest * 22)), h: 80 };
  return { w: Math.min(640, Math.max(200, longest * 9 + 32)), h: Math.min(800, Math.max(80, lines.length * 22 + 32)) };
}

/** An image item's size: the image at its own size, scaled down to fit `max` board px on its longer side. */
export function imageItemSize(width: number | null, height: number | null, max = 640): { w: number; h: number } {
  if (!width || !height) return { w: 480, h: 320 };
  const scale = Math.min(1, max / Math.max(width, height));
  return { w: Math.max(40, Math.round(width * scale)), h: Math.max(40, Math.round(height * scale)) };
}

/** Centre an item of size `size` on a board point. */
export function centredAt(p: { x: number; y: number }, size: { w: number; h: number }): { x: number; y: number } {
  return { x: Math.round(p.x - size.w / 2), y: Math.round(p.y - size.h / 2) };
}

/** An image item's new size when dragged from its corner: the image's aspect ratio kept, at least 40 px. */
export function resizeKeepingRatio(item: Pick<BoardItem, "w" | "h">, dw: number): { w: number; h: number } {
  const ratio = item.h / item.w || 1;
  const w = Math.max(40, Math.round(item.w + dw));
  return { w, h: Math.max(40, Math.round(w * ratio)) };
}
