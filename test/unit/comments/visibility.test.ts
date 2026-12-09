import assert from "node:assert/strict";
import { afterEach, beforeEach, test } from "node:test";
import { registerCommentRoutes } from "../../../src/comments/routes.ts";
import { commentForViewer, visibleTo } from "../../../src/comments/visibility.ts";
import type { Comment, Reply } from "../../../src/shared/types.ts";
import { solidPng } from "../../helpers/ctx.ts";
import { AGENT, FakeRouter, OWNER, OWNER_VIEWER, guest, guestViewer, rejectsWith, requestCtx, setup, type Fixture } from "./fixtures.ts";

let f: Fixture;
let router: FakeRouter;
beforeEach(() => {
  f = setup();
  router = new FakeRouter();
  registerCommentRoutes(router, f.service);
});
afterEach(() => f.cleanup());

const ana = guestViewer("g-ana", "Ana");
const bo = guestViewer("g-bo", "Bo");

function seed() {
  const approved = f.service.create("p1", { screenId: "home", x: 10, y: 10, text: "approved by owner" }, OWNER);
  const anaPending = f.service.create("p1", { screenId: "home", x: 20, y: 20, text: "ana pending" }, guest("g-ana", "Ana"));
  const boPending = f.service.create("p1", { screenId: "home", x: 30, y: 30, text: "bo pending" }, guest("g-bo", "Bo"));
  const anaRejected = f.service.create("p1", { x: 0, y: 0, text: "ana rejected" }, guest("g-ana", "Ana"));
  f.service.approve(anaRejected.id, "rejected");
  f.service.reply(approved.id, "agent says hi", AGENT);
  f.service.reply(approved.id, "ana reply", guest("g-ana", "Ana"));
  f.service.reply(approved.id, "bo reply", guest("g-bo", "Bo"));
  return { approved, anaPending, boPending, anaRejected };
}

const solidPngFor = (red: number) => solidPng(2, 2, [red, 0, 0, 255]);

const list = (viewer = ana, query: Record<string, string> = {}) =>
  router.route("GET", "/api/p/:project/comments").handler(requestCtx(f, { viewer, query })) as Comment[];

test("guests see approved comments plus their own pending ones", () => {
  const s = seed();
  assert.deepEqual(
    list(ana).map((c) => c.id),
    [s.approved.id, s.anaPending.id],
  );
  assert.deepEqual(
    list(bo).map((c) => c.id),
    [s.approved.id, s.boPending.id],
  );
  assert.equal(list(OWNER_VIEWER).length, 4);
  assert.deepEqual(
    list(ana, { approval: "pending" }).map((c) => c.id),
    [s.anaPending.id],
  );
});

test("pending guest replies are visible only to the owner and their author; authors lose internals", () => {
  const s = seed();
  const forAna = list(ana).find((c) => c.id === s.approved.id) as Comment;
  assert.deepEqual(
    forAna.replies.map((r) => r.text),
    ["agent says hi", "ana reply"],
  );
  const agentReply = forAna.replies[0];
  assert.equal(agentReply.author.threadId, undefined, "thread ids never reach guests");
  assert.equal(forAna.replies[1].author.guestId, "g-ana", "a guest keeps their own id");

  const forOwner = list(OWNER_VIEWER).find((c) => c.id === s.approved.id) as Comment;
  assert.equal(forOwner.replies.length, 3);
  assert.equal(forOwner.replies[0].author.threadId, "thread-1");

  f.service.approveReply(s.approved.id, forOwner.replies[2].id, "approved");
  const forAnaAfter = list(ana).find((c) => c.id === s.approved.id) as Comment;
  assert.deepEqual(
    forAnaAfter.replies.map((r) => [r.text, r.author.guestId]),
    [
      ["agent says hi", undefined],
      ["ana reply", "g-ana"],
      ["bo reply", undefined],
    ],
  );
});

test("visibleTo rules match the documented table", () => {
  const rules = visibleTo(ana);
  const reply = (approval: Reply["approval"], guestId: string): Reply => ({
    id: "r",
    commentId: "c",
    author: { kind: "guest", name: "x", guestId },
    text: "t",
    approval,
    createdAt: "",
    forwardedAt: null,
  });
  assert.equal(rules.reply(reply("pending", "g-ana")), true);
  assert.equal(rules.reply(reply("pending", "g-bo")), false);
  assert.equal(rules.reply(reply("rejected", "g-ana")), false);
  assert.equal(rules.reply(reply("approved", "g-bo")), true);
  // A guest without an id (should not happen) never matches someone else's null id.
  const anonymous = { ...ana, guestId: null };
  assert.equal(visibleTo(anonymous).reply({ ...reply("pending", "g-ana"), author: { kind: "guest", name: "x" } }), false);
  assert.equal(commentForViewer(f.service.create("p1", { x: 0, y: 0, text: "x" }, guest("g-bo")), ana), null);
});

test("guest authorship comes from the viewer, never from the body", async () => {
  const comment = (await router.route("POST", "/api/p/:project/comments").handler(
    requestCtx(f, { viewer: ana, body: { screenId: "home", x: 40, y: 40, text: "hi", author: { kind: "owner", name: "Alex" }, approval: "approved" } }),
  )) as Comment;
  assert.equal(comment.author.kind, "guest");
  assert.equal(comment.author.name, "Ana");
  assert.equal(comment.approval, "pending");
  assert.equal(comment.shotId, "shot-home-2", "the route fills the current shot through the board");

  const reply = (await router.route("POST", "/api/p/:project/comments/:id/replies").handler(
    requestCtx(f, { viewer: ana, params: { id: comment.id }, body: { text: "more", author: "Owner" } }),
  )) as Reply;
  assert.deepEqual(reply.author, { kind: "guest", name: "Ana", guestId: "g-ana" });
  assert.equal(reply.approval, "pending");
});

test("a guest may edit only their own pending comment", async () => {
  const s = seed();
  const patch = (viewer: typeof ana, id: string, body: unknown) =>
    router.route("PATCH", "/api/p/:project/comments/:id").handler(requestCtx(f, { viewer, params: { id }, body }));

  const edited = (await patch(ana, s.anaPending.id, { text: "ana edited", x: 25 })) as Comment;
  assert.equal(edited.text, "ana edited");
  assert.equal(edited.x, 25);

  await rejectsWith(patch(bo, s.anaPending.id, { text: "hijack" }) as Promise<unknown>, 404);
  await rejectsWith(patch(ana, s.approved.id, { text: "hijack" }) as Promise<unknown>, 403);
  f.service.approve(s.anaPending.id, "approved");
  await rejectsWith(patch(ana, s.anaPending.id, { text: "after approval" }) as Promise<unknown>, 403);
  assert.equal(((await patch(OWNER_VIEWER, s.anaPending.id, { text: "owner fix" })) as Comment).text, "owner fix");
});

test("guests cannot reply to comments they cannot see; routes check the project", async () => {
  const s = seed();
  const replyTo = (viewer: typeof ana, id: string, project = "p1") =>
    router.route("POST", "/api/p/:project/comments/:id/replies").handler(requestCtx(f, { viewer, params: { id, project }, body: { text: "x" } })) as Promise<unknown>;
  await rejectsWith(replyTo(ana, s.boPending.id), 404);
  await rejectsWith(replyTo(ana, s.anaRejected.id), 404);
  f.ctx.db.prepare("INSERT INTO projects (id, slug, name, root, color, created_at, updated_at) VALUES ('p2', 'p2', 'P2', '/tmp/p2', '#000', 'x', 'x')").run();
  await rejectsWith(replyTo(OWNER_VIEWER, s.approved.id, "p2"), 404);
});

test("route access levels follow the contract", () => {
  const access = Object.fromEntries(router.routes.map((r) => [`${r.method} ${r.path}`, r.access]));
  assert.deepEqual(access, {
    "GET /api/p/:project/comments": "viewer",
    "POST /api/p/:project/comments": "commenter",
    "PATCH /api/p/:project/comments/:id": "commenter",
    "DELETE /api/p/:project/comments/:id": "owner",
    "POST /api/p/:project/comments/:id/replies": "commenter",
    "POST /api/p/:project/comments/:id/resolve": "owner",
    "POST /api/p/:project/comments/:id/approval": "owner",
    "POST /api/p/:project/comments/:id/replies/:reply/approval": "owner",
    "GET /api/p/:project/comments/:id/annotated.png": "owner",
    "POST /api/p/:project/attachments": "commenter",
    "GET /api/p/:project/attachments/:id": "viewer",
  });
});

test("guests open attachments of comments they can see, and their own fresh uploads", async () => {
  const visible = await f.service.addAttachment("p1", { name: "a.png", mime: "image/png", bytes: solidPngFor(1) });
  const hidden = await f.service.addAttachment("p1", { name: "b.png", mime: "image/png", bytes: solidPngFor(2) });
  const fresh = await f.service.addAttachment("p1", { name: "c.png", mime: "image/png", bytes: solidPngFor(3) });
  f.service.create("p1", { x: 0, y: 0, text: "approved", attachmentIds: [visible.id] }, OWNER);
  f.service.create("p1", { x: 0, y: 0, text: "bo's", attachmentIds: [hidden.id] }, guest("g-bo"));
  assert.equal(f.service.attachmentVisibleTo("p1", visible.id, ana), true);
  assert.equal(f.service.attachmentVisibleTo("p1", hidden.id, ana), false);
  assert.equal(f.service.attachmentVisibleTo("p1", hidden.id, bo), true);
  assert.equal(f.service.attachmentVisibleTo("p1", fresh.id, ana), true);
  assert.equal(f.service.attachmentVisibleTo("p1", hidden.id, OWNER_VIEWER), true);
});
