// HTTP routes for comments, replies and attachments (see web/src/api/client.ts).
// Guests reach list/create/reply/upload; everything they get back goes through the
// visibility rules, and the author is always the viewer, never the request body.
import { createReadStream, statSync } from "node:fs";
import { stat } from "node:fs/promises";
import { pipeline } from "node:stream/promises";
import { HttpError } from "../core/context.ts";
import type { CommentInput, RequestCtx, Router } from "../core/context.ts";
import type { Approval, Comment, Project } from "../shared/types.ts";
import type { CommentsServiceImpl } from "./service.ts";
import { APPROVALS } from "./validate.ts";
import { authorFromViewer, canEdit, commentsForViewer, replyForViewer } from "./visibility.ts";

const P = "/api/p/:project";
const STATUSES = ["open", "resolved", "all"] as const;

export function registerCommentRoutes(router: Router, service: CommentsServiceImpl): void {
  router.get(`${P}/comments`, (rc) => listComments(rc, service), { access: "viewer" });
  router.post(`${P}/comments`, (rc) => createComment(rc, service), { access: "commenter" });
  router.patch(`${P}/comments/:id`, (rc) => updateComment(rc, service), { access: "commenter" });
  router.delete(`${P}/comments/:id`, (rc) => deleteComment(rc, service), { access: "owner" });
  router.post(`${P}/comments/:id/replies`, (rc) => addReply(rc, service), { access: "commenter" });
  router.post(`${P}/comments/:id/resolve`, (rc) => resolveComment(rc, service), { access: "owner" });
  router.post(`${P}/comments/:id/approval`, (rc) => approveComment(rc, service), { access: "owner" });
  router.post(`${P}/comments/:id/replies/:reply/approval`, (rc) => approveReply(rc, service), { access: "owner" });
  router.get(`${P}/comments/:id/annotated.png`, (rc) => annotatedPng(rc, service), { access: "owner" });
  router.post(`${P}/attachments`, (rc) => uploadAttachment(rc, service), { access: "commenter" });
  router.get(`${P}/attachments/:id`, (rc) => getAttachment(rc, service), { access: "viewer" });
}

function oneOf<T extends string>(value: string | null, allowed: readonly T[], name: string): T | undefined {
  if (value === null || value === "") return undefined;
  if (!(allowed as readonly string[]).includes(value)) throw new HttpError(400, `${name} must be one of ${allowed.join(", ")}`, "invalid_query");
  return value as T;
}

async function jsonBody(rc: RequestCtx): Promise<Record<string, unknown>> {
  const body = await rc.body<unknown>();
  if (body == null) return {};
  if (typeof body !== "object" || Array.isArray(body)) throw new HttpError(400, "Expected a JSON object", "invalid_body");
  return body as Record<string, unknown>;
}

/** An unchanged list is only kept this long, so a page nobody has open does not hold it. */
const COMMENTS_KEPT_MS = 5 * 60_000;

/** The route's comment, in the route's project, visible to the viewer; 404 otherwise. */
function commentIn(rc: RequestCtx, service: CommentsServiceImpl): { project: Project; comment: Comment } {
  const project = rc.project();
  const comment = service.get(rc.params.id);
  if (comment.projectId !== project.id || !service.forViewer(comment, rc.viewer)) throw new HttpError(404, "Unknown comment", "unknown_comment");
  return { project, comment };
}

function shown(service: CommentsServiceImpl, comment: Comment, rc: RequestCtx): Comment {
  const visible = service.forViewer(comment, rc.viewer);
  if (!visible) throw new HttpError(404, "Unknown comment", "unknown_comment");
  return visible;
}

function listComments(rc: RequestCtx, service: CommentsServiceImpl): Comment[] {
  const project = rc.project();
  const filter = {
    status: oneOf(rc.query.get("status"), STATUSES, "status"),
    approval: oneOf<Approval | "all">(rc.query.get("approval"), [...APPROVALS, "all"], "approval"),
    screenId: rc.query.get("screen") || undefined,
  };
  // Everything a comment shows is in the database.
  return service.memo.now(JSON.stringify([project.id, filter, rc.viewer.role === "owner" ? null : rc.viewer]), [], COMMENTS_KEPT_MS, () => commentsForViewer(service.list(project.id, filter), rc.viewer));
}

async function createComment(rc: RequestCtx, service: CommentsServiceImpl): Promise<Comment> {
  const project = rc.project();
  const body = await jsonBody(rc);
  const input: CommentInput = {
    screenId: body.screenId as string | null | undefined,
    shotId: body.shotId as string | null | undefined,
    x: body.x as number,
    y: body.y as number,
    text: body.text as string,
    annotations: body.annotations as CommentInput["annotations"],
    attachmentIds: body.attachmentIds as string[] | undefined,
    target: body.target as CommentInput["target"],
  };
  const comment = service.create(project.id, await service.withCurrentShot(project.id, input), authorFromViewer(rc.viewer));
  return shown(service, comment, rc);
}

async function updateComment(rc: RequestCtx, service: CommentsServiceImpl): Promise<Comment> {
  const { comment } = commentIn(rc, service);
  if (!canEdit(comment, rc.viewer)) throw new HttpError(403, "Only the owner can edit this comment", "forbidden");
  const body = await jsonBody(rc);
  const patch: Parameters<CommentsServiceImpl["update"]>[1] = {};
  if (body.text !== undefined) patch.text = body.text as string;
  if (body.annotations !== undefined) patch.annotations = body.annotations as Comment["annotations"];
  if (body.x !== undefined) patch.x = body.x as number;
  if (body.y !== undefined) patch.y = body.y as number;
  return shown(service, service.update(comment.id, patch), rc);
}

function deleteComment(rc: RequestCtx, service: CommentsServiceImpl): { ok: true } {
  const { comment } = commentIn(rc, service);
  service.delete(comment.id);
  return { ok: true };
}

async function addReply(rc: RequestCtx, service: CommentsServiceImpl) {
  const { comment } = commentIn(rc, service);
  const body = await jsonBody(rc);
  const reply = service.reply(comment.id, body.text as string, authorFromViewer(rc.viewer));
  return replyForViewer(reply, rc.viewer);
}

async function resolveComment(rc: RequestCtx, service: CommentsServiceImpl): Promise<Comment> {
  const { comment } = commentIn(rc, service);
  const body = await jsonBody(rc);
  return service.resolve(comment.id, body.resolved as boolean, authorFromViewer(rc.viewer), body.note as string | undefined);
}

async function approveComment(rc: RequestCtx, service: CommentsServiceImpl): Promise<Comment> {
  const { comment } = commentIn(rc, service);
  const body = await jsonBody(rc);
  return service.approveAs(comment.id, body.approval as Approval, authorFromViewer(rc.viewer));
}

async function approveReply(rc: RequestCtx, service: CommentsServiceImpl): Promise<Comment> {
  const { comment } = commentIn(rc, service);
  const body = await jsonBody(rc);
  return service.approveReply(comment.id, rc.params.reply, body.approval as Approval);
}

async function annotatedPng(rc: RequestCtx, service: CommentsServiceImpl): Promise<undefined> {
  const { comment } = commentIn(rc, service);
  const path = await service.renderAnnotated(comment.id);
  if (!path) throw new HttpError(404, "This comment has no screenshot to draw on", "no_screenshot");
  const st = statSync(path);
  const etag = `W/"${st.size.toString(16)}-${Math.floor(st.mtimeMs).toString(16)}"`;
  const inm = headerValue(rc.req.headers["if-none-match"]);
  if (inm && inm.split(",").some((t) => t.trim() === "*" || t.trim().replace(/^W\//, "") === etag.replace(/^W\//, ""))) {
    rc.res.writeHead(304, { etag, "cache-control": "private, no-cache" });
    rc.res.end();
    return undefined;
  }
  await sendFile(rc, path, { "content-type": "image/png", etag, "cache-control": "private, no-cache" });
  return undefined;
}

function headerValue(value: string | string[] | undefined): string {
  return (Array.isArray(value) ? value[0] : value) ?? "";
}

async function uploadAttachment(rc: RequestCtx, service: CommentsServiceImpl) {
  const project = rc.project();
  const rawName = headerValue(rc.req.headers["x-filename"]);
  let name = rawName;
  try {
    name = decodeURIComponent(rawName);
  } catch {
    // Not percent-encoded: keep it as sent.
  }
  const bytes = await rc.raw();
  return service.addAttachment(project.id, { name, mime: headerValue(rc.req.headers["content-type"]), bytes });
}

async function getAttachment(rc: RequestCtx, service: CommentsServiceImpl): Promise<undefined> {
  const project = rc.project();
  const { attachment, path } = service.attachment(project.id, rc.params.id);
  if (!service.attachmentVisibleTo(project.id, attachment.id, rc.viewer)) throw new HttpError(404, "Unknown attachment", "unknown_attachment");
  const etag = `"${attachment.id}"`;
  const inm = headerValue(rc.req.headers["if-none-match"]);
  if (inm && inm.split(",").some((t) => t.trim() === "*" || t.trim() === etag)) {
    rc.res.writeHead(304, { etag, "cache-control": "private, max-age=31536000, immutable" });
    rc.res.end();
    return undefined;
  }
  const isImage = attachment.mime.startsWith("image/");
  const headers: Record<string, string> = {
    "content-type": attachment.mime,
    etag,
    // Content-addressed: the bytes behind an id never change.
    "cache-control": "private, max-age=31536000, immutable",
    "content-disposition": `${isImage ? "inline" : "attachment"}; filename*=UTF-8''${encodeURIComponent(attachment.name)}`,
    "content-security-policy": "default-src 'none'; sandbox",
  };
  if (rc.req.method === "HEAD") {
    rc.res.writeHead(200, headers);
    rc.res.end();
    return undefined;
  }
  await sendFile(rc, path, headers);
  return undefined;
}

async function sendFile(rc: RequestCtx, path: string, headers: Record<string, string>): Promise<void> {
  let size: number;
  try {
    size = (await stat(path)).size;
  } catch {
    throw new HttpError(404, "File not found", "missing_file");
  }
  rc.res.writeHead(200, { ...headers, "content-length": String(size), "x-content-type-options": "nosniff" });
  await pipeline(createReadStream(path), rc.res);
}
