// What a viewer may see of comments. The owner sees everything; a guest sees approved
// comments and replies plus their own pending ones, with authors stripped of internals
// (thread ids, other guests' ids) and element targets without the code behind them.
import type { Author, Comment, Reply, Viewer } from "../shared/types.ts";
import { guestTarget } from "./target.ts";

export interface Visibility {
  comment(comment: Comment): boolean;
  reply(reply: Reply): boolean;
}

const isOwnGuest = (author: Author, viewer: Viewer): boolean =>
  author.kind === "guest" && viewer.guestId != null && author.guestId === viewer.guestId;

export function visibleTo(viewer: Viewer): Visibility {
  if (viewer.role === "owner") return { comment: () => true, reply: () => true };
  const visible = (item: { approval: Comment["approval"]; author: Author }) =>
    item.approval === "approved" || (item.approval === "pending" && isOwnGuest(item.author, viewer));
  return { comment: visible, reply: visible };
}

export function publicAuthor(author: Author, viewer: Viewer): Author {
  if (viewer.role === "owner") return author;
  const shown: Author = { kind: author.kind, name: author.name };
  if (isOwnGuest(author, viewer)) shown.guestId = author.guestId;
  return shown;
}

export function replyForViewer(reply: Reply, viewer: Viewer): Reply {
  return viewer.role === "owner" ? reply : { ...reply, author: publicAuthor(reply.author, viewer) };
}

/** The comment as this viewer may see it, or null when it is hidden from them. */
export function commentForViewer(comment: Comment, viewer: Viewer): Comment | null {
  if (viewer.role === "owner") return comment;
  const rules = visibleTo(viewer);
  if (!rules.comment(comment)) return null;
  return {
    ...comment,
    author: publicAuthor(comment.author, viewer),
    resolvedBy: comment.resolvedBy ? publicAuthor(comment.resolvedBy, viewer) : null,
    target: comment.target ? guestTarget(comment.target) : null,
    replies: comment.replies.filter(rules.reply).map((r) => replyForViewer(r, viewer)),
  };
}

export function commentsForViewer(comments: Comment[], viewer: Viewer): Comment[] {
  if (viewer.role === "owner") return comments;
  return comments.map((c) => commentForViewer(c, viewer)).filter((c): c is Comment => c !== null);
}

/** Who wrote a comment or reply from a request: the name is bound to the viewer, never taken from the body. */
export function authorFromViewer(viewer: Viewer): Author {
  if (viewer.role === "owner") return { kind: "owner", name: viewer.name || "Owner" };
  const author: Author = { kind: "guest", name: viewer.name || "Guest" };
  if (viewer.guestId) author.guestId = viewer.guestId;
  return author;
}

/** A guest may edit a comment only while it is their own and still waiting for approval. */
export function canEdit(comment: Comment, viewer: Viewer): boolean {
  if (viewer.role === "owner") return true;
  return comment.approval === "pending" && isOwnGuest(comment.author, viewer);
}
