// SQL for the comments module. Writes only [comments] tables (plus projects.comment_seq);
// reads projects, screens, shots and task_comments/tasks to resolve and join.
import type { DatabaseSync, StatementSync } from "node:sqlite";
import { parseJson, toJson } from "../core/util.ts";
import type { Annotation, Approval, Attachment, Author, Comment, CommentStatus, ElementTarget, Id, Reply } from "../shared/types.ts";
import { extForMime } from "./attachments.ts";
import { cropShare, cropToFull, type PinSpace } from "./pin-space.ts";

type Row = Record<string, unknown>;

interface CommentRow {
  id: string;
  project_id: string;
  number: number;
  screen_id: string | null;
  shot_id: string | null;
  x: number;
  y: number;
  text: string;
  author: string;
  approval: string;
  status: string;
  annotations: string;
  attachment_ids: string;
  created_at: string;
  updated_at: string;
  resolved_at: string | null;
  resolved_by: string | null;
  deleted_at: string | null;
  target: string | null;
  /** PinSpace: what x/y (and annotations) are in % of (pin-space.ts). */
  pin_space: string;
}

interface ReplyRow {
  id: string;
  comment_id: string;
  author: string;
  text: string;
  approval: string;
  created_at: string;
  forwarded_at: string | null;
}

interface AttachmentRow {
  id: string;
  project_id: string;
  name: string;
  mime: string;
  hash: string;
  width: number | null;
  height: number | null;
  created_at: string;
}

export interface ScreenInfo {
  id: string;
  title: string;
  aliases: string[];
  /** Highest version number given (0 before the first) on the app's primary device. */
  versions: number;
  /** The same on each other device it was captured on, by device id. */
  deviceVersions: Record<string, number>;
  app: string;
  removed: boolean;
}

/** A project's screens, resolvable by id or by any alias (renamed screens keep their comments). */
export class ScreenIndex {
  readonly #byId = new Map<string, ScreenInfo>();
  readonly #byAlias = new Map<string, ScreenInfo>();

  constructor(screens: ScreenInfo[]) {
    for (const screen of screens) this.#byId.set(screen.id, screen);
    for (const screen of screens) {
      for (const alias of screen.aliases) if (!this.#byId.has(alias)) this.#byAlias.set(alias, screen);
    }
  }

  resolve(idOrAlias: string): ScreenInfo | null {
    const exact = this.#byId.get(idOrAlias) ?? this.#byAlias.get(idOrAlias);
    if (exact) return exact;
    const lower = idOrAlias.toLowerCase();
    for (const screen of this.#byId.values()) if (screen.id.toLowerCase() === lower) return screen;
    for (const [alias, screen] of this.#byAlias) if (alias.toLowerCase() === lower) return screen;
    return null;
  }

  /** The current id plus every alias, for matching stored comments to a screen. */
  keysFor(idOrAlias: string): string[] {
    const screen = this.resolve(idOrAlias);
    return screen ? [screen.id, ...screen.aliases] : [idOrAlias];
  }
}

export interface CommentQuery {
  status: CommentStatus | "all";
  approval: Approval | "all";
  screenIds: string[] | null;
  /** Only the ones on no screen (board notes). */
  notes?: boolean;
}

export interface NewComment {
  id: Id;
  projectId: Id;
  screenId: string | null;
  shotId: Id | null;
  x: number;
  y: number;
  text: string;
  author: Author;
  approval: Approval;
  annotations: Annotation[];
  attachmentIds: Id[];
  target: ElementTarget | null;
  at: string;
}

export class CommentStore {
  readonly #db: DatabaseSync;
  readonly #statements = new Map<string, StatementSync>();
  #savepoint = 0;

  constructor(db: DatabaseSync) {
    this.#db = db;
  }

  #sql(sql: string): StatementSync {
    let statement = this.#statements.get(sql);
    if (!statement) {
      statement = this.#db.prepare(sql);
      this.#statements.set(sql, statement);
    }
    return statement;
  }

  /** A savepoint, so it nests inside a caller's transaction too. */
  transaction<T>(fn: () => T): T {
    const name = `comments_${++this.#savepoint}`;
    this.#db.exec(`SAVEPOINT ${name}`);
    try {
      const result = fn();
      this.#db.exec(`RELEASE ${name}`);
      return result;
    } catch (error) {
      this.#db.exec(`ROLLBACK TO ${name}`);
      this.#db.exec(`RELEASE ${name}`);
      throw error;
    } finally {
      this.#savepoint -= 1;
    }
  }

  // ---------------------------------------------------------------- reads of other modules' tables

  project(idOrSlug: string): { id: Id; slug: string; name: string } | null {
    const row = this.#sql("SELECT id, slug, name FROM projects WHERE id = ? OR slug = ? ORDER BY id = ? DESC LIMIT 1").get(idOrSlug, idOrSlug, idOrSlug) as Row | undefined;
    return row ? { id: String(row.id), slug: String(row.slug), name: String(row.name) } : null;
  }

  projectIds(): Id[] {
    return (this.#sql("SELECT id FROM projects WHERE archived_at IS NULL ORDER BY created_at").all() as Row[]).map((r) => String(r.id));
  }

  screens(projectId: Id): ScreenIndex {
    const rows = this.#sql("SELECT id, title, app, aliases, version_seq, device_seqs, removed_at FROM screens WHERE project_id = ?").all(projectId) as Row[];
    return new ScreenIndex(
      rows.map((r) => ({
        id: String(r.id),
        title: String(r.title),
        aliases: parseJson<string[]>(r.aliases as string, []),
        versions: Number(r.version_seq ?? 0),
        deviceVersions: parseJson<Record<string, number>>(r.device_seqs as string, {}),
        app: String(r.app ?? ""),
        removed: r.removed_at != null,
      })),
    );
  }

  shot(shotId: Id): { id: Id; projectId: Id; screenId: string; mapHash: string | null; width: number; height: number } | null {
    const row = this.#sql("SELECT id, project_id, screen_id, map_hash, width, height FROM shots WHERE id = ?").get(shotId) as Row | undefined;
    return row
      ? { id: String(row.id), projectId: String(row.project_id), screenId: String(row.screen_id), mapHash: row.map_hash == null ? null : String(row.map_hash), width: Number(row.width), height: Number(row.height) }
      : null;
  }

  /**
   * The screen's current baseline shot on a device ("" = the app's primary device, the one a board card shows by
   * default): the one marked current, else its latest version, else its latest clean shot.
   */
  currentShotId(projectId: Id, screenIds: string[], device = ""): Id | null {
    const keys = toJson(screenIds);
    // Explore pages' own shots (other branches) never count as the screen's current shot.
    const inScreen = "project_id = ? AND screen_id IN (SELECT value FROM json_each(?)) AND device = ? AND page_id IS NULL";
    const row = (this.#sql(`SELECT id FROM shots WHERE ${inScreen} AND state = 'current' AND tainted = 0 ORDER BY created_at DESC LIMIT 1`).get(projectId, keys, device) ??
      this.#sql(`SELECT id FROM shots WHERE ${inScreen} AND version IS NOT NULL ORDER BY version DESC LIMIT 1`).get(projectId, keys, device) ??
      this.#sql(`SELECT id FROM shots WHERE ${inScreen} AND tainted = 0 AND kind = 'baseline' ORDER BY created_at DESC LIMIT 1`).get(projectId, keys, device)) as Row | undefined;
    return row ? String(row.id) : null;
  }

  taskByNumber(projectId: Id, number: number): { id: Id } | null {
    const row = this.#sql("SELECT id FROM tasks WHERE project_id = ? AND number = ?").get(projectId, number) as Row | undefined;
    return row ? { id: String(row.id) } : null;
  }

  // ---------------------------------------------------------------- comments

  /** Next comment number: never reused, even when comments were imported or deleted. */
  nextNumber(projectId: Id): number | null {
    const row = this.#sql(
      `UPDATE projects
          SET comment_seq = max(comment_seq, coalesce((SELECT max(number) FROM comments WHERE project_id = ?1), 0)) + 1
        WHERE id = ?1
        RETURNING comment_seq`,
    ).get(projectId) as Row | undefined;
    return row ? Number(row.comment_seq) : null;
  }

  insertComment(c: NewComment, number: number): void {
    this.#sql(
      `INSERT INTO comments (id, project_id, number, screen_id, shot_id, x, y, target, text, author, approval, status, annotations, attachment_ids, created_at, updated_at)
       VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, 'open', ?, ?, ?, ?)`,
    ).run(c.id, c.projectId, number, c.screenId, c.shotId, c.x, c.y, c.target ? toJson(c.target) : null, c.text, toJson(c.author), c.approval, toJson(c.annotations), toJson(c.attachmentIds), c.at, c.at);
  }

  updateComment(id: Id, patch: { text?: string; annotations?: Annotation[]; x?: number; y?: number; target?: ElementTarget | null; pinSpace?: PinSpace }, at: string): void {
    const sets: string[] = [];
    const values: (string | number | null)[] = [];
    const set = (column: string, value: string | number | null) => {
      sets.push(`${column} = ?`);
      values.push(value);
    };
    if (patch.text !== undefined) set("text", patch.text);
    if (patch.annotations !== undefined) set("annotations", toJson(patch.annotations));
    if (patch.x !== undefined) set("x", patch.x);
    if (patch.y !== undefined) set("y", patch.y);
    if (patch.target !== undefined) set("target", patch.target ? toJson(patch.target) : null);
    if (patch.pinSpace !== undefined) set("pin_space", patch.pinSpace);
    set("updated_at", at);
    this.#db.prepare(`UPDATE comments SET ${sets.join(", ")} WHERE id = ?`).run(...values, id);
  }

  touch(id: Id, at: string): void {
    this.#sql("UPDATE comments SET updated_at = ? WHERE id = ?").run(at, id);
  }

  setApproval(id: Id, approval: Approval, at: string): void {
    this.#sql("UPDATE comments SET approval = ?, updated_at = ? WHERE id = ?").run(approval, at, id);
  }

  setStatus(id: Id, status: CommentStatus, resolvedAt: string | null, resolvedBy: Author | null, at: string): void {
    this.#sql("UPDATE comments SET status = ?, resolved_at = ?, resolved_by = ?, updated_at = ? WHERE id = ?").run(status, resolvedAt, resolvedBy ? toJson(resolvedBy) : null, at, id);
  }

  softDelete(id: Id, at: string): boolean {
    return Number(this.#sql("UPDATE comments SET deleted_at = ?, updated_at = ? WHERE id = ? AND deleted_at IS NULL").run(at, at, id).changes) > 0;
  }

  comment(id: Id): Comment | null {
    const row = this.#sql("SELECT * FROM comments WHERE id = ? AND deleted_at IS NULL").get(id) as CommentRow | undefined;
    return row ? this.#hydrate([row], this.screens(row.project_id))[0] : null;
  }

  commentByNumber(projectId: Id, number: number): Comment | null {
    const row = this.#sql("SELECT * FROM comments WHERE project_id = ? AND number = ? AND deleted_at IS NULL").get(projectId, number) as CommentRow | undefined;
    return row ? this.#hydrate([row], this.screens(projectId))[0] : null;
  }

  comments(projectId: Id, query: CommentQuery): Comment[] {
    const where = ["project_id = ?", "deleted_at IS NULL"];
    const values: string[] = [projectId];
    const filter = (clause: string, value: string) => {
      where.push(clause);
      values.push(value);
    };
    if (query.status !== "all") filter("status = ?", query.status);
    if (query.approval !== "all") filter("approval = ?", query.approval);
    if (query.notes) where.push("screen_id IS NULL");
    if (query.screenIds) filter("screen_id IN (SELECT value FROM json_each(?))", toJson(query.screenIds));
    const rows = this.#db.prepare(`SELECT * FROM comments WHERE ${where.join(" AND ")} ORDER BY number`).all(...values) as unknown as CommentRow[];
    return this.#hydrate(rows, this.screens(projectId));
  }

  /** Ids of the live comments that list this attachment. */
  commentsWithAttachment(projectId: Id, attachmentId: Id): Id[] {
    const rows = this.#sql(
      "SELECT id FROM comments WHERE project_id = ? AND deleted_at IS NULL AND EXISTS (SELECT 1 FROM json_each(comments.attachment_ids) WHERE value = ?)",
    ).all(projectId, attachmentId) as Row[];
    return rows.map((r) => String(r.id));
  }

  /** Attachment referenced by any comment, deleted ones included. */
  attachmentInUse(attachmentId: Id): boolean {
    return !!this.#sql("SELECT 1 FROM comments WHERE EXISTS (SELECT 1 FROM json_each(comments.attachment_ids) WHERE value = ?) LIMIT 1").get(attachmentId);
  }

  #hydrate(rows: CommentRow[], screens: ScreenIndex): Comment[] {
    if (rows.length === 0) return [];
    const ids = toJson(rows.map((r) => r.id));
    const replies = new Map<Id, Reply[]>();
    for (const r of this.#sql("SELECT * FROM replies WHERE comment_id IN (SELECT value FROM json_each(?)) ORDER BY created_at, rowid").all(ids) as unknown as ReplyRow[]) {
      const list = replies.get(r.comment_id) ?? [];
      list.push(toReply(r));
      replies.set(r.comment_id, list);
    }
    const taskIds = new Map<Id, Id[]>();
    const taskRows = this.#sql(
      `SELECT tc.comment_id, tc.task_id FROM task_comments tc LEFT JOIN tasks t ON t.id = tc.task_id
        WHERE tc.comment_id IN (SELECT value FROM json_each(?)) ORDER BY tc.added_at, t.created_at, tc.task_id`,
    ).all(ids) as Row[];
    for (const r of taskRows) {
      const list = taskIds.get(String(r.comment_id)) ?? [];
      list.push(String(r.task_id));
      taskIds.set(String(r.comment_id), list);
    }
    const attachmentIds = [...new Set(rows.flatMap((r) => parseJson<Id[]>(r.attachment_ids, [])))];
    const attachments = new Map<Id, Attachment>();
    if (attachmentIds.length > 0) {
      for (const a of this.#sql("SELECT * FROM attachments WHERE id IN (SELECT value FROM json_each(?))").all(toJson(attachmentIds)) as unknown as AttachmentRow[]) {
        attachments.set(a.id, toAttachment(a));
      }
    }
    const shares = this.#cropShares(rows);
    const devices = this.#shotDevices(rows);
    return rows.map((row) => ({
      id: row.id,
      projectId: row.project_id,
      number: Number(row.number),
      screenId: row.screen_id == null ? null : (screens.resolve(row.screen_id)?.id ?? row.screen_id),
      shotId: row.shot_id,
      // A pin is on its shot's device; with no shot, on the screen as a board card shows it (the primary device).
      device: row.screen_id == null ? null : ((row.shot_id && devices.get(row.shot_id)) ?? ""),
      ...cropToFull(
        { x: row.x, y: row.y, annotations: parseJson<Annotation[]>(row.annotations, []) },
        (row.pin_space === "crop" && row.shot_id && shares.get(row.shot_id)) || 1,
      ),
      target: parseJson<ElementTarget | null>(row.target, null),
      text: row.text,
      author: parseJson<Author>(row.author, { kind: "system", name: "unknown" }),
      approval: row.approval as Approval,
      status: row.status as CommentStatus,
      attachments: parseJson<Id[]>(row.attachment_ids, [])
        .map((id) => attachments.get(id))
        .filter((a): a is Attachment => !!a),
      replies: replies.get(row.id) ?? [],
      taskIds: taskIds.get(row.id) ?? [],
      createdAt: row.created_at,
      updatedAt: row.updated_at,
      resolvedAt: row.resolved_at,
      resolvedBy: row.resolved_by ? parseJson<Author | null>(row.resolved_by, null) : null,
    }));
  }

  /** The device of each pin's shot. */
  #shotDevices(rows: CommentRow[]): Map<Id, string> {
    const shotIds = [...new Set(rows.filter((r) => r.screen_id != null && r.shot_id).map((r) => r.shot_id as Id))];
    if (shotIds.length === 0) return new Map();
    const shots = this.#sql("SELECT id, device FROM shots WHERE id IN (SELECT value FROM json_each(?))").all(toJson(shotIds)) as Row[];
    return new Map(shots.map((s) => [String(s.id), String(s.device ?? "")]));
  }

  /**
   * Per shot of the rows' crop-space pins: the share of its height the board card they were put on showed. The
   * card followed the platform of the shot's app (from its run; imported shots: another run of the app).
   */
  #cropShares(rows: CommentRow[]): Map<Id, number> {
    const shotIds = [...new Set(rows.filter((r) => r.pin_space === "crop" && r.screen_id != null && r.shot_id).map((r) => r.shot_id as Id))];
    const shares = new Map<Id, number>();
    if (shotIds.length === 0) return shares;
    const shots = this.#sql(
      `SELECT s.id, s.width, s.height,
              coalesce(r.platform, (SELECT platform FROM runs WHERE project_id = s.project_id AND app = s.app ORDER BY queued_at DESC LIMIT 1)) AS platform
         FROM shots s LEFT JOIN runs r ON r.id = s.run_id
        WHERE s.id IN (SELECT value FROM json_each(?))`,
    ).all(toJson(shotIds)) as Row[];
    for (const s of shots) shares.set(String(s.id), cropShare({ width: Number(s.width), height: Number(s.height) }, s.platform == null ? null : String(s.platform)));
    return shares;
  }

  // ---------------------------------------------------------------- replies

  insertReply(reply: Reply): void {
    this.#sql("INSERT INTO replies (id, comment_id, author, text, approval, created_at, forwarded_at) VALUES (?, ?, ?, ?, ?, ?, ?)").run(
      reply.id,
      reply.commentId,
      toJson(reply.author),
      reply.text,
      reply.approval,
      reply.createdAt,
      reply.forwardedAt,
    );
  }

  reply(id: Id): Reply | null {
    const row = this.#sql("SELECT * FROM replies WHERE id = ?").get(id) as ReplyRow | undefined;
    return row ? toReply(row) : null;
  }

  setReplyApproval(id: Id, approval: Approval): void {
    this.#sql("UPDATE replies SET approval = ? WHERE id = ?").run(approval, id);
  }

  setForwarded(id: Id, at: string): void {
    this.#sql("UPDATE replies SET forwarded_at = ? WHERE id = ? AND forwarded_at IS NULL").run(at, id);
  }

  // ---------------------------------------------------------------- attachments

  insertAttachment(projectId: Id, a: Omit<Attachment, "url">, at: string): void {
    this.#sql("INSERT INTO attachments (id, project_id, name, mime, hash, width, height, created_at) VALUES (?, ?, ?, ?, ?, ?, ?, ?)").run(
      a.id,
      projectId,
      a.name,
      a.mime,
      a.hash,
      a.width,
      a.height,
      at,
    );
  }

  attachment(id: Id): (Attachment & { projectId: Id; ext: string }) | null {
    const row = this.#sql("SELECT * FROM attachments WHERE id = ?").get(id) as AttachmentRow | undefined;
    return row ? { ...toAttachment(row), projectId: row.project_id, ext: extForMime(row.mime) } : null;
  }

  /** Which of these ids are attachments of the project. */
  existingAttachments(projectId: Id, ids: Id[]): Set<Id> {
    const rows = this.#sql("SELECT id FROM attachments WHERE project_id = ? AND id IN (SELECT value FROM json_each(?))").all(projectId, toJson(ids)) as Row[];
    return new Set(rows.map((r) => String(r.id)));
  }
}

function toReply(row: ReplyRow): Reply {
  return {
    id: row.id,
    commentId: row.comment_id,
    author: parseJson<Author>(row.author, { kind: "system", name: "unknown" }),
    text: row.text,
    approval: row.approval as Approval,
    createdAt: row.created_at,
    forwardedAt: row.forwarded_at,
  };
}

export function attachmentUrl(projectId: Id, attachmentId: Id): string {
  return `/api/p/${encodeURIComponent(projectId)}/attachments/${encodeURIComponent(attachmentId)}`;
}

function toAttachment(row: AttachmentRow): Attachment {
  return {
    id: row.id,
    name: row.name,
    mime: row.mime,
    hash: row.hash,
    width: row.width == null ? null : Number(row.width),
    height: row.height == null ? null : Number(row.height),
    url: attachmentUrl(row.project_id, row.id),
  };
}
