// Board items (docs/plans/design-system-and-menus.md, C3): images, text blocks, stickies and labels the owner puts on
// the whiteboard, in board px, project-wide like board notes. Owner-created, moved, edited and deleted; every viewer of
// the project reads them (guests get copies without the author). No HTML or CSS from the client: text is text, colours
// come from a palette, images are attachments of the project (uploaded like comment attachments, type sniffed from the
// bytes). Each change emits board.items.changed, which carries no content.
// Annotations (drawings and shapes) are items too: their geometry is BoardItemData JSON in board_items.data, points in
// 0..1 of the item's box, checked here (bounded, finite, a known shape, a stroke width in range, an ink colour).
import type { DatabaseSync } from "node:sqlite";
import { HttpError, type Ctx, type RequestCtx, type Router } from "../core/context.ts";
import { newId, now, parseJson, toJson } from "../core/util.ts";
import { ANNOTATION_KINDS, BOARD_INK_COLORS, BOARD_ITEM_COLORS, BOARD_ITEM_KINDS, BOARD_SHAPES, type Attachment, type Author, type BoardItem, type BoardItemColor, type BoardItemData, type BoardItemKind, type BoardShape, type Id } from "../shared/types.ts";
import { attachmentUrl } from "../comments/store.ts";
import { all, get } from "./rows.ts";

export const MAX_BOARD_ITEMS = 500;
export const MAX_ITEM_TEXT = 4000;
export const MIN_ITEM_SIZE = 40;
export const MAX_ITEM_SIZE = 4000;
/** Annotations count apart from the other items, and may be drawn larger (zoomed far out). */
export const MAX_ANNOTATIONS = 1000;
export const MAX_ANNOTATION_SIZE = 100_000;
/** A pen stroke's points at most (the board simplifies a stroke before saving it). */
export const MAX_POINTS = 2000;
export const MIN_STROKE = 0.5;
export const MAX_STROKE = 500;
/** Board coordinates stay within this many px of the origin. */
const MAX_COORD = 1_000_000;

/** A new item's size when none is given, by kind. */
const DEFAULT_SIZE: Record<BoardItemKind, { w: number; h: number }> = {
  image: { w: 480, h: 320 },
  text: { w: 320, h: 120 },
  sticky: { w: 220, h: 220 },
  label: { w: 480, h: 80 },
  drawing: { w: 200, h: 200 },
  shape: { w: 200, h: 200 },
};

interface ItemRow {
  id: string;
  project_id: string;
  kind: string;
  x: number;
  y: number;
  w: number;
  h: number;
  text: string;
  color: string;
  attachment_id: string | null;
  data: string | null;
  created_by: string;
  created_at: string;
  updated_at: string;
  deleted_at: string | null;
}

export interface BoardItemInput {
  kind: BoardItemKind;
  x: number;
  y: number;
  w?: number;
  h?: number;
  text?: string;
  color?: BoardItemColor;
  attachmentId?: Id | null;
  /** Drawing and shape items (required for them, refused for the others). */
  data?: BoardItemData | null;
}

export type BoardItemPatch = Partial<Pick<BoardItem, "x" | "y" | "w" | "h" | "text" | "color" | "data">>;

export const isAnnotationKind = (kind: string): boolean => ANNOTATION_KINDS.includes(kind as BoardItemKind);

export class BoardItems {
  private ctx: Ctx;

  constructor(ctx: Ctx) {
    this.ctx = ctx;
  }

  private get db(): DatabaseSync {
    return this.ctx.db;
  }

  list(projectId: Id): BoardItem[] {
    const rows = all<
      ItemRow & {
        att_id: string | null;
        att_name: string | null;
        att_mime: string | null;
        att_hash: string | null;
        att_width: number | null;
        att_height: number | null;
      }
    >(
      this.db,
      `SELECT bi.*, a.id AS att_id, a.name AS att_name, a.mime AS att_mime, a.hash AS att_hash, a.width AS att_width, a.height AS att_height
       FROM board_items bi
       LEFT JOIN attachments a ON a.id = bi.attachment_id AND a.project_id = bi.project_id
       WHERE bi.project_id = ? AND bi.deleted_at IS NULL
       ORDER BY bi.created_at, bi.rowid`,
      projectId,
    );
    return rows.map((r) => {
      const attachment: Attachment | null = r.att_id
        ? { id: r.att_id, name: r.att_name ?? "", mime: r.att_mime ?? "", hash: r.att_hash ?? "", width: r.att_width, height: r.att_height, url: attachmentUrl(projectId, r.att_id) }
        : null;
      return this.toItem(r, attachment);
    });
  }

  create(projectId: Id, input: BoardItemInput, by: Author): BoardItem {
    const kind = checkKind(input.kind);
    const annotation = isAnnotationKind(kind);
    const count = (get<{ n: number }>(this.db, `SELECT COUNT(*) AS n FROM board_items WHERE project_id = ? AND deleted_at IS NULL AND kind ${annotation ? "" : "NOT "}IN ('drawing', 'shape')`, projectId)?.n ?? 0) as number;
    if (annotation && count >= MAX_ANNOTATIONS) throw new HttpError(409, `A board holds at most ${MAX_ANNOTATIONS} annotations: delete some first.`, "too_many_items");
    if (!annotation && count >= MAX_BOARD_ITEMS) throw new HttpError(409, `A board holds at most ${MAX_BOARD_ITEMS} items: delete some first.`, "too_many_items");
    const data = annotation ? annotationData(kind, input.data) : null;
    if (!annotation && input.data != null) throw new HttpError(400, "Only drawings and shapes take data.", "invalid_body");
    let attachmentId: Id | null = null;
    if (kind === "image") {
      if (typeof input.attachmentId !== "string" || !input.attachmentId) throw new HttpError(400, "An image item needs attachmentId: upload the image first.", "invalid_body");
      const att = this.attachment(projectId, input.attachmentId);
      if (!att) throw new HttpError(400, "Unknown attachment.", "invalid_attachment");
      if (!att.mime.startsWith("image/")) throw new HttpError(400, "An image item takes a PNG, JPEG, WebP or GIF image.", "invalid_attachment");
      attachmentId = att.id;
    } else if (input.attachmentId) throw new HttpError(400, "Only image items take an attachment.", "invalid_body");
    const size = DEFAULT_SIZE[kind];
    const at = now();
    const row: ItemRow = {
      id: newId("bit"),
      project_id: projectId,
      kind,
      x: coord(input.x, "x"),
      y: coord(input.y, "y"),
      w: input.w === undefined ? size.w : dim(input.w, "w", annotation),
      h: input.h === undefined ? size.h : dim(input.h, "h", annotation),
      text: input.text === undefined || annotation ? "" : text(input.text),
      color: input.color === undefined ? (annotation ? "red" : "yellow") : checkColor(input.color, kind),
      attachment_id: attachmentId,
      data: data ? toJson(data) : null,
      created_by: toJson(by),
      created_at: at,
      updated_at: at,
      deleted_at: null,
    };
    this.db
      .prepare("INSERT INTO board_items (id, project_id, kind, x, y, w, h, text, color, attachment_id, data, created_by, created_at, updated_at) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)")
      .run(row.id, row.project_id, row.kind, row.x, row.y, row.w, row.h, row.text, row.color, row.attachment_id, row.data, row.created_by, row.created_at, row.updated_at);
    this.changed(projectId);
    return this.toItem(row);
  }

  update(projectId: Id, id: Id, patch: BoardItemPatch): BoardItem {
    const row = this.row(projectId, id);
    const next: ItemRow = { ...row };
    const annotation = isAnnotationKind(row.kind);
    if (patch.x !== undefined) next.x = coord(patch.x, "x");
    if (patch.y !== undefined) next.y = coord(patch.y, "y");
    if (patch.w !== undefined) next.w = dim(patch.w, "w", annotation);
    if (patch.h !== undefined) next.h = dim(patch.h, "h", annotation);
    if (patch.text !== undefined && !annotation) next.text = text(patch.text);
    if (patch.color !== undefined) next.color = checkColor(patch.color, row.kind as BoardItemKind);
    if (patch.data !== undefined) {
      if (!annotation) throw new HttpError(400, "Only drawings and shapes take data.", "invalid_body");
      next.data = toJson(annotationData(row.kind as BoardItemKind, patch.data));
    }
    next.updated_at = now();
    this.db.prepare("UPDATE board_items SET x = ?, y = ?, w = ?, h = ?, text = ?, color = ?, data = ?, updated_at = ? WHERE id = ?").run(next.x, next.y, next.w, next.h, next.text, next.color, next.data, next.updated_at, id);
    this.changed(projectId);
    return this.toItem(next);
  }

  remove(projectId: Id, id: Id): void {
    this.row(projectId, id);
    this.db.prepare("UPDATE board_items SET deleted_at = ? WHERE id = ?").run(now(), id);
    this.changed(projectId);
  }

  /** Clear all: every drawing and shape of the project goes (the other items stay); returns how many. */
  clearAnnotations(projectId: Id): number {
    const r = this.db.prepare("UPDATE board_items SET deleted_at = ? WHERE project_id = ? AND deleted_at IS NULL AND kind IN ('drawing', 'shape')").run(now(), projectId);
    const n = Number(r.changes);
    if (n) this.changed(projectId);
    return n;
  }

  private row(projectId: Id, id: Id): ItemRow {
    const row = get<ItemRow>(this.db, "SELECT * FROM board_items WHERE id = ? AND project_id = ? AND deleted_at IS NULL", id, projectId);
    if (!row) throw new HttpError(404, "No such board item.", "item_not_found");
    return row;
  }

  private attachment(projectId: Id, id: Id): Attachment | null {
    const r = get<{ id: string; name: string; mime: string; hash: string; width: number | null; height: number | null }>(
      this.db,
      "SELECT id, name, mime, hash, width, height FROM attachments WHERE id = ? AND project_id = ?",
      id,
      projectId,
    );
    return r ? { id: r.id, name: r.name, mime: r.mime, hash: r.hash, width: r.width, height: r.height, url: attachmentUrl(projectId, r.id) } : null;
  }

  private toItem(r: ItemRow, prefetched?: Attachment | null): BoardItem {
    return {
      id: r.id,
      kind: r.kind as BoardItemKind,
      x: r.x,
      y: r.y,
      w: r.w,
      h: r.h,
      text: r.text,
      color: r.color as BoardItemColor,
      attachment: prefetched !== undefined ? prefetched : r.attachment_id ? this.attachment(r.project_id, r.attachment_id) : null,
      data: r.data ? parseJson<BoardItemData | null>(r.data, null) : null,
      createdAt: r.created_at,
      updatedAt: r.updated_at,
    };
  }

  private changed(projectId: Id): void {
    this.ctx.bus.emit({ type: "board.items.changed", projectId });
  }
}

function checkKind(kind: unknown): BoardItemKind {
  if (!BOARD_ITEM_KINDS.includes(kind as BoardItemKind)) throw new HttpError(400, `kind must be one of ${BOARD_ITEM_KINDS.join(", ")}.`, "invalid_body");
  return kind as BoardItemKind;
}

/** A colour of the item's palette: the ink for annotations, the sticky palette for the others. */
function checkColor(color: unknown, kind: BoardItemKind): BoardItemColor {
  const palette = isAnnotationKind(kind) ? BOARD_INK_COLORS : BOARD_ITEM_COLORS;
  if (!palette.includes(color as BoardItemColor)) throw new HttpError(400, `color must be one of ${palette.join(", ")}.`, "invalid_body");
  return color as BoardItemColor;
}

/**
 * An annotation's data, checked and normalised: a stroke width in board px (rounded to 0.01), and points in 0..1 of the
 * item's box (finite, clamped, rounded to 0.0001). Drawings: 2 to MAX_POINTS points, no shape; shapes: a known shape
 * and exactly two points. Anything else in the object is dropped.
 */
export function annotationData(kind: BoardItemKind, raw: unknown): BoardItemData {
  if (!raw || typeof raw !== "object" || Array.isArray(raw)) throw new HttpError(400, "A drawing or shape needs data: { stroke, points } (and shape for shapes).", "invalid_body");
  const d = raw as Record<string, unknown>;
  if (typeof d.stroke !== "number" || !Number.isFinite(d.stroke) || d.stroke < MIN_STROKE || d.stroke > MAX_STROKE) throw new HttpError(400, `data.stroke must be a width in board px (${MIN_STROKE} to ${MAX_STROKE}).`, "invalid_body");
  const stroke = Math.round(d.stroke * 100) / 100;
  if (!Array.isArray(d.points)) throw new HttpError(400, "data.points must be a list of [x, y] in 0..1 of the item's box.", "invalid_body");
  if (d.points.length > MAX_POINTS) throw new HttpError(400, `A drawing has at most ${MAX_POINTS} points.`, "invalid_body");
  const points = d.points.map((p): [number, number] => {
    if (!Array.isArray(p) || p.length !== 2 || !p.every((v) => typeof v === "number" && Number.isFinite(v))) throw new HttpError(400, "data.points must be a list of [x, y] in 0..1 of the item's box.", "invalid_body");
    return [unit(p[0] as number), unit(p[1] as number)];
  });
  if (kind === "drawing") {
    if (d.shape !== undefined && d.shape !== null) throw new HttpError(400, "A drawing has no shape: use a shape item.", "invalid_body");
    if (points.length < 2) throw new HttpError(400, "A drawing needs at least 2 points.", "invalid_body");
    return { stroke, points };
  }
  if (!BOARD_SHAPES.includes(d.shape as BoardShape)) throw new HttpError(400, `data.shape must be one of ${BOARD_SHAPES.join(", ")}.`, "invalid_body");
  if (points.length !== 2) throw new HttpError(400, "A shape takes exactly 2 points.", "invalid_body");
  return { stroke, shape: d.shape as BoardShape, points };
}

/** A coordinate in 0..1 of the box, clamped and rounded to 0.0001. */
function unit(v: number): number {
  return Math.round(Math.max(0, Math.min(1, v)) * 10_000) / 10_000;
}

function coord(v: unknown, key: string): number {
  if (typeof v !== "number" || !Number.isFinite(v) || Math.abs(v) > MAX_COORD) throw new HttpError(400, `${key} must be a board position in px.`, "invalid_body");
  return Math.round(v);
}

function dim(v: unknown, key: string, annotation = false): number {
  if (typeof v !== "number" || !Number.isFinite(v)) throw new HttpError(400, `${key} must be a size in px.`, "invalid_body");
  // An annotation's points are in 0..1 of the box the board measured: a clamped box would squash the mark, so refuse.
  if (annotation && (v < MIN_ITEM_SIZE || v > MAX_ANNOTATION_SIZE)) throw new HttpError(400, `An annotation is ${MIN_ITEM_SIZE} to ${MAX_ANNOTATION_SIZE} px across: draw a smaller one.`, "invalid_body");
  return Math.round(Math.max(MIN_ITEM_SIZE, Math.min(annotation ? MAX_ANNOTATION_SIZE : MAX_ITEM_SIZE, v)));
}

function text(v: unknown): string {
  if (typeof v !== "string") throw new HttpError(400, "text must be a string.", "invalid_body");
  if (v.length > MAX_ITEM_TEXT) throw new HttpError(400, `text holds at most ${MAX_ITEM_TEXT} characters.`, "invalid_body");
  return v;
}

function body(raw: unknown): Record<string, unknown> {
  if (raw === undefined || raw === null) return {};
  if (typeof raw !== "object" || Array.isArray(raw)) throw new HttpError(400, "The request body must be a JSON object.", "invalid_body");
  return raw as Record<string, unknown>;
}

const ownerAuthor = (rc: RequestCtx): Author => ({ kind: "owner", name: rc.viewer.name || "Owner" });

/** GET (viewer), POST, PATCH, DELETE (owner) of /api/p/:project/board-items; POST …/clear-annotations (owner, confirm: true). */
export function registerBoardItemRoutes(router: Router, items: BoardItems): void {
  const base = "/api/p/:project/board-items";
  // The same list for every viewer: an item carries no author, path or internal (the author stays in the database).
  router.get(base, (rc) => items.list(rc.project().id), { access: "viewer" });
  router.post(base, async (rc) => {
    const b = body(await rc.body());
    return items.create(rc.project().id, { kind: b.kind as BoardItemKind, x: b.x as number, y: b.y as number, w: b.w as number | undefined, h: b.h as number | undefined, text: b.text as string | undefined, color: b.color as BoardItemColor | undefined, attachmentId: (b.attachmentId as string | null | undefined) ?? null, data: b.data as BoardItemData | null | undefined }, ownerAuthor(rc));
  });
  // Clear all annotations: drawings and shapes only. Destructive for everyone who sees the board: the board asks first.
  router.post(`${base}/clear-annotations`, async (rc) => {
    const b = body(await rc.body());
    if (b.confirm !== true) throw new HttpError(400, "Clearing every drawing and shape of the board loses them: send confirm: true (the board asks first).", "confirm_required");
    return { ok: true, removed: items.clearAnnotations(rc.project().id) };
  });
  router.patch(`${base}/:id`, async (rc) => {
    const b = body(await rc.body());
    const patch: BoardItemPatch = {};
    for (const key of ["x", "y", "w", "h", "text", "color", "data"] as const) if (b[key] !== undefined) (patch as Record<string, unknown>)[key] = b[key];
    return items.update(rc.project().id, rc.params.id, patch);
  });
  router.delete(`${base}/:id`, (rc) => {
    items.remove(rc.project().id, rc.params.id);
    return { ok: true };
  });
}
