// CommentsService: pins and notes with replies, approval of guest text, forwarding of
// replies to a comment's live task thread, attachments and annotated renders.
import { readFileSync } from "node:fs";
import { readFile } from "node:fs/promises";
import { join } from "node:path";
import { HttpError } from "../core/context.ts";
import type { CommentInput, CommentsService, Ctx, Services } from "../core/context.ts";
import { DbMemo } from "../core/memo.ts";
import { newId, now, sha256 } from "../core/util.ts";
import type { AppConfig } from "../shared/config.ts";
import { deviceIdsOf } from "../shared/devices.ts";
import { parseVariant, variantKey } from "../shared/variants.ts";
import { resolveVariant, variantLabel } from "../board/roles.ts";
import type { Annotation, Approval, Attachment, Author, Comment, ElementMap, ElementTarget, Id, Reply, TaskState, Viewer } from "../shared/types.ts";
import { attachmentFile, checkUpload, cleanFileName, exists, measure, writeFileAtomic } from "./attachments.ts";
import { resolveMentions, type Mention } from "./mentions.ts";
import { decodePng, drawComment, encodePng } from "./render.ts";
import { attachmentUrl, CommentStore, type ScreenIndex } from "./store.ts";
import { componentTarget, elementTarget, pinOnTarget } from "./target.ts";
import { boardCoord, checkAnnotations, checkApproval, checkTargetRef, cleanText, pinCoord } from "./validate.ts";
import { commentForViewer, visibleTo } from "./visibility.ts";

/** Tasks in these states have no thread to talk to any more. */
export const FINAL_TASK_STATES: readonly TaskState[] = ["applied", "discarded", "failed"];

export const OWNER: Author = { kind: "owner", name: "Owner" };

export interface CommentFilter {
  status?: "open" | "resolved" | "all";
  approval?: Approval | "all";
  /** null: only the notes on no screen. */
  screenId?: string | null;
}

export interface CommentsServiceOptions {
  /** Called after a comment changes or is removed (MCP resource updates). */
  onChange?(projectId: Id, commentId: Id): void;
}

/**
 * Only approved text written by a person reaches a thread: agent replies come from the
 * thread itself, system replies are vibeboard's own bookkeeping, pending guest text waits.
 */
export function isForwardable(reply: Reply): boolean {
  return reply.approval === "approved" && reply.forwardedAt === null && (reply.author.kind === "owner" || reply.author.kind === "guest");
}

const excerpt = (text: string, max = 140): string => (text.length > max ? `${text.slice(0, max - 1)}…` : text);

export class CommentsServiceImpl implements CommentsService {
  readonly #ctx: Ctx;
  readonly #store: CommentStore;
  /** Lists handed out again while the database is unchanged (routes.ts). */
  readonly memo: DbMemo;
  readonly #onChange: ((projectId: Id, commentId: Id) => void) | undefined;
  readonly #inflight = new Set<Promise<unknown>>();
  readonly #forwarding = new Set<Id>();
  /** Forwards run one after another per comment so the thread gets replies in order. */
  readonly #forwardChains = new Map<Id, Promise<void>>();
  /** Deduplicates concurrent annotated PNG renders for the same comment state. */
  readonly #annotatedMaking = new Map<string, Promise<string>>();

  constructor(ctx: Ctx, options: CommentsServiceOptions = {}) {
    this.#ctx = ctx;
    this.#store = new CommentStore(ctx.db);
    this.memo = new DbMemo(ctx.db);
    this.#onChange = options.onChange;
  }

  // Other modules may still be starting (or stubbed in tests): reach them defensively.
  get #services(): Partial<Services> {
    return this.#ctx.services;
  }

  // ---------------------------------------------------------------- reads

  list(projectId: Id, filter: CommentFilter = {}): Comment[] {
    const project = this.#requireProject(projectId);
    const screenIds = filter.screenId ? this.#store.screens(project.id).keysFor(filter.screenId) : null;
    return this.#store.comments(project.id, { status: filter.status ?? "all", approval: filter.approval ?? "all", screenIds, notes: filter.screenId === null });
  }

  get(id: Id): Comment {
    const comment = this.#store.comment(id);
    if (!comment) throw new HttpError(404, "Unknown comment", "unknown_comment");
    return comment;
  }

  byNumber(projectId: Id, number: number): Comment {
    const comment = this.#store.commentByNumber(this.#requireProject(projectId).id, number);
    if (!comment) throw new HttpError(404, `No comment #${number}`, "unknown_comment");
    return comment;
  }

  /** The comment as `viewer` may see it; null when hidden from them. */
  forViewer(comment: Comment, viewer: Viewer): Comment | null {
    return commentForViewer(comment, viewer);
  }

  project(idOrSlug: string): { id: Id; slug: string; name: string } | null {
    return this.#store.project(idOrSlug);
  }

  projectIds(): Id[] {
    return this.#store.projectIds();
  }

  screens(projectId: Id): ScreenIndex {
    return this.#store.screens(projectId);
  }

  /** The @mentions in `text` that point at existing screens (on a device, `@home@mobile v2`) and tasks of the project. */
  mentions(projectId: Id, text: string, screens: ScreenIndex = this.#store.screens(projectId)): Mention[] {
    return resolveMentions(text, {
      screen: (id) => {
        const screen = screens.resolve(id);
        if (!screen) return null;
        // The app's first device has the screen's own versions; the others count their own.
        const primary = this.#app(projectId, screen.app);
        const first = primary ? deviceIdsOf(primary)[0] : undefined;
        const devices: Record<string, number> = { ...screen.deviceVersions, ...(first ? { [first]: screen.versions } : {}) };
        // A role variant on the first device is stored "@member": "@home@desktop@member" names it as well as "@home@@member".
        if (first) for (const [key, n] of Object.entries(screen.deviceVersions)) if (key.startsWith("@")) devices[`${first}${key}`] = n;
        return { id: screen.id, versions: screen.versions, ...(Object.keys(devices).length ? { devices } : {}) };
      },
      task: (number) => this.#store.taskByNumber(projectId, number),
    });
  }

  /**
   * A pin's device as people and agents name it ("desktop", "mobile", "desktop as member" for a role variant); null
   * for notes and for the one device of an app without devices.
   */
  deviceName(projectId: Id, comment: Pick<Comment, "screenId" | "device">, screens: ScreenIndex = this.#store.screens(projectId)): string | null {
    if (comment.device === null || !comment.screenId) return null;
    const app = screens.resolve(comment.screenId)?.app;
    return variantLabel(comment.device, app ? this.#app(projectId, app) : null);
  }

  /**
   * The stored device ("" = the primary) a request names for a screen's app, or a role variant of it ("mobile@member",
   * "@member" for the primary device as member); 400 for a device it does not have or a role that is no role id.
   */
  storedDevice(projectId: Id, screenId: string, device: string | null | undefined): string {
    if (!device) return "";
    const appId = this.#store.screens(projectId).resolve(screenId)?.app;
    const app = appId ? this.#app(projectId, appId) : null;
    const stored = resolveVariant(app, device);
    if (stored === null) throw new HttpError(400, `No device "${device}"${app ? `: ${appId} captures ${deviceIdsOf(app).join(", ") || "one device"}` : ""}`, "unknown_device");
    return stored;
  }

  #app(projectId: Id, appId: string): AppConfig | null {
    try {
      return this.#services.projects?.config(projectId).apps[appId] ?? null;
    } catch {
      return null;
    }
  }

  // ---------------------------------------------------------------- comments

  /**
   * Fills a pin's shotId with the screen's current shot as the board shows it, on a stored device
   * ("" = the app's primary). Async (the board computes "current" for the lens), so routes and
   * tools call it before create(); create() alone falls back to the latest version in the database.
   */
  async withCurrentShot(projectId: Id, input: CommentInput, device = ""): Promise<CommentInput> {
    const board = this.#services.board;
    if (!input || typeof input.screenId !== "string" || input.shotId || !board) return input;
    let screen: Awaited<ReturnType<typeof board.screen>>;
    try {
      screen = await board.screen(projectId, input.screenId);
    } catch (error) {
      if ((error as { status?: number }).status === 404) throw new HttpError(404, `Unknown screen "${input.screenId}"`, "unknown_screen");
      this.#ctx.log.warn("comments: could not ask the board for the current shot", { projectId, screenId: input.screenId, error: String(error) });
      return input;
    }
    // The flow's own role has the plain keys: "@admin" on a screen whose flow signs in as admin is its primary device.
    const { device: on, role } = parseVariant(device);
    const key = variantKey(on, role, screen.variants?.base ?? null);
    const current = key ? (screen.devices[key]?.current ?? null) : screen.current;
    // Another device's (or role's) pin never falls back to the primary device's shot.
    if (key && !current) throw new HttpError(409, `${screen.id} has no shot on ${variantLabel(key, this.#app(projectId, screen.app)) ?? key} yet`, "not_captured");
    return { ...input, screenId: screen.id, shotId: current?.id ?? null };
  }

  create(projectId: Id, input: CommentInput, author: Author): Comment {
    const project = this.#requireProject(projectId);
    if (!input || typeof input !== "object") throw new HttpError(400, "A comment needs text and a position", "invalid_comment");
    const text = cleanText(input.text);
    const placement = this.#placement(project.id, input);
    const target = this.#targetFor(project.id, placement, input.target, author);
    const annotations = this.#annotationsFor(placement.screenId, input.annotations);
    const attachmentIds = this.#checkAttachmentIds(project.id, input.attachmentIds);
    const id = newId("cmt");
    this.#store.transaction(() => {
      const number = this.#store.nextNumber(project.id);
      if (number === null) throw new HttpError(404, "Unknown project", "unknown_project");
      this.#store.insertComment(
        { id, projectId: project.id, ...placement, target, text, author, approval: author.kind === "guest" ? "pending" : "approved", annotations, attachmentIds, at: now() },
        number,
      );
    });
    const comment = this.get(id);
    this.#changed(comment);
    if (author.kind === "guest") this.#notifyApprovalNeeded(comment, author, "commented", text);
    return comment;
  }

  update(id: Id, patch: { text?: string; annotations?: Annotation[]; x?: number; y?: number }): Comment {
    const comment = this.get(id);
    const coord = comment.screenId === null ? boardCoord : pinCoord;
    const next: { text?: string; annotations?: Annotation[]; x?: number; y?: number; target?: null; pinSpace?: "full" } = {};
    if (patch.text !== undefined) next.text = cleanText(patch.text);
    if (patch.x !== undefined) next.x = coord(patch.x, "x");
    if (patch.y !== undefined) next.y = coord(patch.y, "y");
    // A pin moved off its element is a pin on the screenshot again.
    if (comment.target && (next.x !== undefined || next.y !== undefined) && !pinOnTarget(comment.target, next.x ?? comment.x, next.y ?? comment.y)) next.target = null;
    if (patch.annotations !== undefined) next.annotations = this.#annotationsFor(comment.screenId, patch.annotations);
    // A moved or redrawn pin is written whole in % of the shot (an old crop-space pin was converted when read).
    if (next.x !== undefined || next.y !== undefined || next.annotations !== undefined) {
      Object.assign(next, { x: next.x ?? comment.x, y: next.y ?? comment.y, annotations: next.annotations ?? comment.annotations, pinSpace: "full" });
    }
    if (Object.keys(next).length === 0) return comment;
    this.#store.updateComment(id, next, now());
    const updated = this.get(id);
    this.#changed(updated);
    return updated;
  }

  /** Soft delete: the row (and its number) stays, so numbers are never reused. */
  delete(id: Id): void {
    const comment = this.get(id);
    if (!this.#store.softDelete(id, now())) return;
    this.#ctx.bus.emit({ type: "comment.removed", projectId: comment.projectId, commentId: id });
    this.#onChange?.(comment.projectId, id);
  }

  approve(commentId: Id, approval: Approval): Comment {
    return this.approveAs(commentId, approval, OWNER);
  }

  /** approve() with the approving owner named, so an auto-sent task records who sent it. */
  approveAs(commentId: Id, approval: Approval, by: Author): Comment {
    const value = checkApproval(approval);
    const comment = this.get(commentId);
    if (comment.approval === value) return comment;
    this.#store.setApproval(commentId, value, now());
    const updated = this.get(commentId);
    this.#changed(updated);
    if (value === "approved") this.#autoSend(updated, by);
    return updated;
  }

  resolve(commentId: Id, resolved: boolean, by: Author, note?: string): Comment {
    if (typeof resolved !== "boolean") throw new HttpError(400, "resolved must be true or false", "invalid_resolve");
    const comment = this.get(commentId);
    // The note closes the conversation; it is not an instruction for the thread.
    if (typeof note === "string" && note.trim()) this.#addReply(comment, note, by, { forward: false });
    else if (note != null && typeof note !== "string") throw new HttpError(400, "note must be text", "invalid_text");
    const at = now();
    if (resolved && comment.status !== "resolved") this.#store.setStatus(commentId, "resolved", at, by, at);
    else if (!resolved && comment.status !== "open") this.#store.setStatus(commentId, "open", null, null, at);
    const updated = this.get(commentId);
    this.#changed(updated);
    return updated;
  }

  // ---------------------------------------------------------------- replies

  reply(commentId: Id, text: string, author: Author): Reply {
    return this.#addReply(this.get(commentId), text, author, { forward: true });
  }

  approveReply(commentId: Id, replyId: Id, approval: Approval): Comment {
    const value = checkApproval(approval);
    const comment = this.get(commentId);
    const reply = this.#store.reply(replyId);
    if (!reply || reply.commentId !== commentId) throw new HttpError(404, "Unknown reply", "unknown_reply");
    if (reply.approval === value) return comment;
    this.#store.transaction(() => {
      this.#store.setReplyApproval(replyId, value);
      this.#store.touch(commentId, now());
    });
    const updated = this.get(commentId);
    this.#changed(updated);
    if (value === "approved") this.#forwardIfDue(comment.projectId, { ...reply, approval: value });
    return updated;
  }

  #addReply(comment: Comment, text: string, author: Author, opts: { forward: boolean }): Reply {
    const reply: Reply = {
      id: newId("rpl"),
      commentId: comment.id,
      author,
      text: cleanText(text, "Reply"),
      approval: author.kind === "guest" ? "pending" : "approved",
      createdAt: now(),
      forwardedAt: null,
    };
    this.#store.transaction(() => {
      this.#store.insertReply(reply);
      this.#store.touch(comment.id, reply.createdAt);
    });
    this.#changed(this.get(comment.id));
    if (author.kind === "guest") this.#notifyApprovalNeeded(comment, author, "replied", reply.text);
    if (opts.forward) this.#forwardIfDue(comment.projectId, reply);
    return reply;
  }

  #liveTask(projectId: Id, commentId: Id): boolean {
    const tasks = this.#services.tasks;
    if (!tasks) return false;
    try {
      return tasks.list(projectId, { commentId }).some((task) => !FINAL_TASK_STATES.includes(task.state));
    } catch (error) {
      this.#ctx.log.warn("comments: could not list the comment's tasks", { commentId, error: String(error) });
      return false;
    }
  }

  #forwardIfDue(projectId: Id, reply: Reply): void {
    const tasks = this.#services.tasks;
    if (!tasks || !isForwardable(reply) || this.#forwarding.has(reply.id)) return;
    if (!this.#liveTask(projectId, reply.commentId)) return;
    this.#forwarding.add(reply.id);
    const commentId = reply.commentId;
    const previous = this.#forwardChains.get(commentId) ?? Promise.resolve();
    const run = previous.then(async () => {
      const current = this.#store.reply(reply.id);
      if (!current || !isForwardable(current) || !this.#store.comment(commentId)) return;
      await tasks.forwardReply(commentId, current);
      this.#store.setForwarded(reply.id, now());
      this.#changed(this.get(commentId));
    });
    const done: Promise<void> = run
      .catch((error) => this.#ctx.log.warn("comments: forwarding a reply to its task failed", { commentId, replyId: reply.id, error: String(error) }))
      .finally(() => {
        this.#forwarding.delete(reply.id);
        if (this.#forwardChains.get(commentId) === done) this.#forwardChains.delete(commentId);
      });
    this.#forwardChains.set(commentId, done);
    this.#track(done);
  }

  #autoSend(comment: Comment, by: Author): void {
    const { settings, tasks } = this.#services;
    if (!settings || !tasks || comment.status !== "open") return;
    let enabled = false;
    try {
      enabled = settings.get().share.autoSendApproved;
    } catch (error) {
      this.#ctx.log.warn("comments: could not read settings", { error: String(error) });
    }
    if (!enabled || this.#liveTask(comment.projectId, comment.id)) return;
    this.#track(
      tasks.sendComment(comment.id, { kind: "new" }, by).catch((error) => this.#ctx.log.warn("comments: auto-send after approval failed", { commentId: comment.id, error: String(error) })),
    );
  }

  /** Resolves once every forward and auto-send started so far has finished. */
  async idle(): Promise<void> {
    while (this.#inflight.size > 0) await Promise.allSettled([...this.#inflight]);
  }

  #track(promise: Promise<unknown>): void {
    this.#inflight.add(promise);
    void promise.finally(() => this.#inflight.delete(promise));
  }

  // ---------------------------------------------------------------- attachments

  async addAttachment(projectId: Id, file: { name: string; mime: string; bytes: Buffer }): Promise<Attachment> {
    const project = this.#requireProject(projectId);
    if (!file || !Buffer.isBuffer(file.bytes)) throw new HttpError(400, "No file was sent", "invalid_attachment");
    // The declared mime is ignored: the bytes decide what the file is.
    const kind = checkUpload(file.bytes);
    const size = await measure(kind, file.bytes);
    const hash = sha256(file.bytes);
    const path = attachmentFile(this.#ctx.home, project.id, hash, kind.ext);
    if (!(await exists(path))) await writeFileAtomic(path, file.bytes);
    const attachment = { id: newId("att"), name: cleanFileName(String(file.name ?? ""), kind.ext), mime: kind.mime, hash, ...size };
    this.#store.insertAttachment(project.id, attachment, now());
    return { ...attachment, url: attachmentUrl(project.id, attachment.id) };
  }

  attachmentPath(projectId: Id, attachmentId: Id): string {
    return this.attachment(projectId, attachmentId).path;
  }

  attachment(projectId: Id, attachmentId: Id): { attachment: Attachment; path: string } {
    const project = this.#requireProject(projectId);
    const row = this.#store.attachment(attachmentId);
    if (!row || row.projectId !== project.id) throw new HttpError(404, "Unknown attachment", "unknown_attachment");
    const { projectId: _project, ext, ...attachment } = row;
    return { attachment, path: attachmentFile(this.#ctx.home, project.id, row.hash, ext) };
  }

  /**
   * Guests may open an attachment of a comment they can see, an image on the whiteboard, or one nobody has
   * posted yet (their own fresh upload: its random id is only known to the uploader).
   */
  attachmentVisibleTo(projectId: Id, attachmentId: Id, viewer: Viewer): boolean {
    if (viewer.role === "owner") return true;
    // An image on the whiteboard (a board item, board/items.ts) is shown to every viewer of the project.
    if (this.#ctx.db.prepare("SELECT 1 FROM board_items WHERE project_id = ? AND attachment_id = ? AND deleted_at IS NULL LIMIT 1").get(projectId, attachmentId)) return true;
    const commentIds = this.#store.commentsWithAttachment(projectId, attachmentId);
    if (commentIds.length === 0) return !this.#store.attachmentInUse(attachmentId);
    const rules = visibleTo(viewer);
    return commentIds.some((id) => {
      const comment = this.#store.comment(id);
      return comment !== null && rules.comment(comment);
    });
  }

  #checkAttachmentIds(projectId: Id, value: unknown): Id[] {
    if (value == null) return [];
    if (!Array.isArray(value) || value.some((id) => typeof id !== "string")) throw new HttpError(400, "attachmentIds must be a list of ids", "invalid_attachment");
    const ids = [...new Set(value as string[])];
    if (ids.length > 20) throw new HttpError(400, "At most 20 attachments per comment", "invalid_attachment");
    const known = this.#store.existingAttachments(projectId, ids);
    const missing = ids.filter((id) => !known.has(id));
    if (missing.length > 0) throw new HttpError(400, `Unknown attachment ${missing[0]}`, "invalid_attachment");
    return ids;
  }

  // ---------------------------------------------------------------- annotated render

  async renderAnnotated(commentId: Id): Promise<string | null> {
    const comment = this.get(commentId);
    if (comment.screenId === null) return null;
    const screen = this.#store.screens(comment.projectId).resolve(comment.screenId);
    const shotId = comment.shotId ?? this.#store.currentShotId(comment.projectId, screen ? [screen.id, ...screen.aliases] : [comment.screenId]);
    if (!shotId) return null;
    const board = this.#services.board;
    if (!board) throw new Error("comments: the board service is not available");
    const shot = board.shot(shotId);
    const out = join(this.#ctx.home, "projects", comment.projectId, "annotated", `${comment.id}.png`);
    const meta = join(this.#ctx.home, "projects", comment.projectId, "annotated", `${comment.id}.json`);
    const key = sha256(JSON.stringify([shot.imageHash, comment.x, comment.y, comment.annotations])).slice(0, 16);
    const cachedKey = await readFile(meta, "utf8").then((t) => (JSON.parse(t) as { key?: string }).key, () => null);
    if (cachedKey === key && (await exists(out))) return out;
    const inflightKey = `${comment.id}:${key}`;
    const inflight = this.#annotatedMaking.get(inflightKey);
    if (inflight) return inflight;
    const work = (async () => {
      let bytes: Buffer;
      try {
        bytes = await readFile(board.imagePath(comment.projectId, shot.imageHash));
      } catch {
        throw new HttpError(404, "The screenshot's image file is missing", "missing_image");
      }
      const raster = await decodePng(bytes);
      drawComment(raster, comment.annotations, { x: comment.x, y: comment.y });
      await writeFileAtomic(out, await encodePng(raster));
      await writeFileAtomic(meta, Buffer.from(JSON.stringify({ key })));
      return out;
    })();
    this.#annotatedMaking.set(inflightKey, work);
    try {
      return await work;
    } finally {
      this.#annotatedMaking.delete(inflightKey);
    }
  }

  // ---------------------------------------------------------------- helpers

  #requireProject(projectId: Id): { id: Id; slug: string; name: string } {
    const project = this.#store.project(projectId);
    if (!project) throw new HttpError(404, "Unknown project", "unknown_project");
    return project;
  }

  #placement(projectId: Id, input: CommentInput): { screenId: string | null; shotId: Id | null; x: number; y: number } {
    let screenId = input.screenId ?? null;
    const shotId = input.shotId ?? null;
    if (screenId !== null && (typeof screenId !== "string" || !screenId)) throw new HttpError(400, "screenId must be a screen id", "invalid_screen");
    if (shotId !== null && typeof shotId !== "string") throw new HttpError(400, "shotId must be a shot id", "invalid_shot");
    const screens = this.#store.screens(projectId);
    if (shotId) {
      const shot = this.#store.shot(shotId);
      if (!shot || shot.projectId !== projectId) throw new HttpError(404, "Unknown screenshot", "unknown_shot");
      const shotScreen = screens.resolve(shot.screenId)?.id ?? shot.screenId;
      if (screenId === null) screenId = shotScreen;
      else if ((screens.resolve(screenId)?.id ?? screenId) !== shotScreen) throw new HttpError(400, "That screenshot belongs to another screen", "invalid_shot");
    }
    if (screenId === null) return { screenId: null, shotId: null, x: boardCoord(input.x, "x"), y: boardCoord(input.y, "y") };
    const screen = screens.resolve(screenId);
    if (!screen && !shotId) throw new HttpError(404, `Unknown screen "${screenId}"`, "unknown_screen");
    const id = screen?.id ?? screenId;
    return {
      screenId: id,
      shotId: shotId ?? this.#store.currentShotId(projectId, screen ? [screen.id, ...screen.aliases] : [id]),
      x: pinCoord(input.x, "x"),
      y: pinCoord(input.y, "y"),
    };
  }

  /**
   * The ElementTarget of a pin's picked element, built from the shot's stored element map. The map must be
   * the pinned shot's; a map file that is gone leaves the pin without a target (x/y are what count).
   */
  #targetFor(projectId: Id, placement: { screenId: string | null; shotId: Id | null }, value: unknown, author: Author): ElementTarget | null {
    const ref = checkTargetRef(value);
    if (!ref) return null;
    const aboutComponent = ref.component !== undefined || ref.depth !== undefined;
    // Components are code: guests never see them, so they cannot pin a comment to one either.
    if (aboutComponent && author.kind === "guest") throw new HttpError(403, "Only the owner can pin a comment to a component.", "owner_only");
    if (placement.screenId === null) throw new HttpError(400, "A board note cannot be pinned to an element", "invalid_target");
    const shot = placement.shotId ? this.#store.shot(placement.shotId) : null;
    if (!shot || shot.mapHash !== ref.mapHash) throw new HttpError(400, "That element is not on this screenshot: pick it again", "invalid_target");
    const board = this.#services.board;
    let map: ElementMap;
    try {
      if (!board) throw new Error("the board service is not available");
      map = JSON.parse(readFileSync(board.mapPath(projectId, ref.mapHash), "utf8")) as ElementMap;
    } catch (error) {
      this.#ctx.log.warn("comments: could not read the element map of a pin", { projectId, mapHash: ref.mapHash, error: String(error) });
      return null;
    }
    const target = elementTarget(map, ref.element, shot);
    if (!target) throw new HttpError(400, `The screenshot's element map has no element ${ref.element}`, "invalid_target");
    if (aboutComponent) target.about = componentTarget(map, ref.element, ref, shot);
    return target;
  }

  #annotationsFor(screenId: string | null, value: unknown): Annotation[] {
    const annotations = checkAnnotations(value);
    if (annotations.length > 0 && screenId === null) throw new HttpError(400, "Annotations are drawn on a screenshot; a board note cannot have them", "invalid_annotation");
    return annotations;
  }

  #changed(comment: Comment): void {
    this.#ctx.bus.emit({ type: "comment.updated", projectId: comment.projectId, comment });
    this.#onChange?.(comment.projectId, comment.id);
  }

  #notifyApprovalNeeded(comment: Comment, author: Author, verb: "commented" | "replied", text: string): void {
    const notify = this.#services.notify;
    if (!notify) return;
    const project = this.#store.project(comment.projectId);
    const screen = comment.screenId ? this.#store.screens(comment.projectId).resolve(comment.screenId) : null;
    const where = comment.screenId ? (screen?.title ?? comment.screenId) : "the board";
    const query = new URLSearchParams(comment.screenId ? { screen: comment.screenId, comment: comment.id } : { comment: comment.id });
    try {
      notify.notify({
        projectId: comment.projectId,
        kind: "guest-comment",
        title: "Waiting for approval",
        body: `${author.name} ${verb} on #${comment.number} (${where}): ${excerpt(text)}`,
        link: `/p/${project?.slug ?? comment.projectId}/board?${query}`,
      });
    } catch (error) {
      this.#ctx.log.warn("comments: could not notify the owner", { commentId: comment.id, error: String(error) });
    }
  }
}
