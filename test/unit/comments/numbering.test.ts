import assert from "node:assert/strict";
import { afterEach, beforeEach, test } from "node:test";
import { AGENT, OWNER, guest, insertProject, rejectsWith, setup, type Fixture } from "./fixtures.ts";

let f: Fixture;
beforeEach(() => {
  f = setup();
});
afterEach(() => f.cleanup());

const note = (text: string) => ({ x: 10, y: 20, text });

test("numbers count up per project and never repeat after deletes", () => {
  insertProject(f.ctx, "p2");
  const a1 = f.service.create("p1", note("a1"), OWNER);
  const b1 = f.service.create("p2", note("b1"), OWNER);
  const a2 = f.service.create("p1", note("a2"), OWNER);
  const a3 = f.service.create("p1", note("a3"), OWNER);
  assert.deepEqual([a1.number, a2.number, a3.number, b1.number], [1, 2, 3, 1]);

  f.service.delete(a3.id);
  f.service.delete(a2.id);
  const a4 = f.service.create("p1", note("a4"), OWNER);
  assert.equal(a4.number, 4);
  assert.deepEqual(
    f.service.list("p1").map((c) => c.number),
    [1, 4],
  );
  assert.throws(() => f.service.get(a2.id), /Unknown comment/);
  assert.ok(f.ctx.events.some((e) => e.type === "comment.removed" && e.commentId === a2.id));
});

test("interleaved async creates (routes awaiting the board) get distinct, gapless numbers", async () => {
  f.boardDelay.ms = 2;
  const creates = Array.from({ length: 25 }, async (_, i) => {
    const input = await f.service.withCurrentShot("p1", { screenId: "home", x: i * 4, y: 50, text: `pin ${i}` });
    return f.service.create("p1", input, i % 3 === 0 ? guest("g1") : OWNER);
  });
  const comments = await Promise.all(creates);
  const numbers = comments.map((c) => c.number).sort((a, b) => a - b);
  assert.deepEqual(
    numbers,
    Array.from({ length: 25 }, (_, i) => i + 1),
  );
  const seq = f.ctx.db.prepare("SELECT comment_seq FROM projects WHERE id = 'p1'").get() as { comment_seq: number };
  assert.equal(seq.comment_seq, 25);
});

test("numbering continues past imported comments when the sequence lags behind", () => {
  f.ctx.db
    .prepare(
      `INSERT INTO comments (id, project_id, number, x, y, text, author, approval, status, created_at, updated_at)
       VALUES ('cmt_imported', 'p1', 10, 0, 0, 'old', '{"kind":"owner","name":"x"}', 'approved', 'open', 'now', 'now')`,
    )
    .run();
  assert.equal(f.service.create("p1", note("next"), OWNER).number, 11);
});

test("a failed insert rolls the sequence back with it", () => {
  f.ctx.db.exec("CREATE TRIGGER boom BEFORE INSERT ON comments WHEN NEW.text = 'boom' BEGIN SELECT RAISE(ABORT, 'boom'); END;");
  assert.throws(() => f.service.create("p1", note("boom"), OWNER), /boom/);
  assert.equal(f.service.create("p1", note("fine"), OWNER).number, 1);
});

test("guest comments wait for approval and notify the owner; owner and agent comments are approved", () => {
  const byGuest = f.service.create("p1", { screenId: "home", x: 10, y: 10, text: "too small" }, guest("g1", "Ana"));
  const byOwner = f.service.create("p1", note("owner"), OWNER);
  const byAgent = f.service.create("p1", note("agent"), AGENT);
  assert.equal(byGuest.approval, "pending");
  assert.equal(byOwner.approval, "approved");
  assert.equal(byAgent.approval, "approved");
  assert.equal(f.notifications.length, 1);
  assert.equal(f.notifications[0].title, "Waiting for approval");
  assert.equal(f.notifications[0].kind, "guest-comment");
  assert.match(f.notifications[0].body, /Ana commented on #1 \(Home\): too small/);
  assert.match(f.notifications[0].link, /^\/p\/demo\/board\?screen=home&comment=cmt_/);
  const updates = f.ctx.events.filter((e) => e.type === "comment.updated");
  assert.equal(updates.length, 3);
});

test("pins resolve aliases, default to the current shot and validate percent ranges", async () => {
  const pin = f.service.create("p1", { screenId: "start", x: 12.5, y: 99, text: "on an old name" }, OWNER);
  assert.equal(pin.screenId, "home");
  assert.equal(pin.shotId, "shot-home-2");

  const viaBoard = f.service.create("p1", await f.service.withCurrentShot("p1", { screenId: "home", x: 1, y: 1, text: "x" }), OWNER);
  assert.equal(viaBoard.shotId, "shot-home-2");

  const onOldVersion = f.service.create("p1", { shotId: "shot-home-1", x: 50, y: 50, text: "on v1" }, OWNER);
  assert.equal(onOldVersion.screenId, "home");
  assert.equal(onOldVersion.shotId, "shot-home-1");

  await rejectsWith(() => f.service.create("p1", { screenId: "home", x: 101, y: 5, text: "x" }, OWNER), 400);
  await rejectsWith(() => f.service.create("p1", { screenId: "home", x: Number.NaN, y: 5, text: "x" }, OWNER), 400);
  await rejectsWith(() => f.service.create("p1", { screenId: "nope", x: 5, y: 5, text: "x" }, OWNER), 404);
  await rejectsWith(f.service.withCurrentShot("p1", { screenId: "nope", x: 5, y: 5, text: "x" }), 404);
  await rejectsWith(() => f.service.create("p1", { screenId: "profile", shotId: "shot-home-1", x: 5, y: 5, text: "x" }, OWNER), 400);
  await rejectsWith(() => f.service.create("p1", { x: 5, y: 5, text: "   " }, OWNER), 400);
  await rejectsWith(() => f.service.create("p1", { x: 5, y: 5, text: "note", annotations: [{ id: "a", kind: "box", points: [[1, 1], [2, 2]], color: "#f00" }] }, OWNER), 400);
  await rejectsWith(() => f.service.create("nope", note("x"), OWNER), 404);
  // Notes are board px and may sit left of or above the origin.
  assert.equal(f.service.create("p1", { x: -340, y: 1200, text: "note" }, OWNER).x, -340);
});

test("update validates per kind and resolve records who resolved; reopening clears it", () => {
  const pin = f.service.create("p1", { screenId: "home", x: 10, y: 10, text: "x" }, OWNER);
  assert.throws(() => f.service.update(pin.id, { x: 140 }), /percent/);
  const moved = f.service.update(pin.id, {
    x: 30,
    text: " bigger ",
    annotations: [{ id: "a1", kind: "box", points: [[10, 10], [40, 30]], color: "#ff0000" }],
  });
  assert.equal(moved.x, 30);
  assert.equal(moved.text, "bigger");
  assert.equal(moved.annotations.length, 1);

  const resolved = f.service.resolve(pin.id, true, OWNER, "done, thanks");
  assert.equal(resolved.status, "resolved");
  assert.deepEqual(resolved.resolvedBy, OWNER);
  assert.ok(resolved.resolvedAt);
  assert.equal(resolved.replies.at(-1)?.text, "done, thanks");

  const reopened = f.service.resolve(pin.id, false, OWNER);
  assert.equal(reopened.status, "open");
  assert.equal(reopened.resolvedBy, null);
  assert.equal(reopened.resolvedAt, null);
});

test("taskIds come from task_comments, oldest first", async () => {
  const { insertTask } = await import("./fixtures.ts");
  const c = f.service.create("p1", note("x"), OWNER);
  insertTask(f.ctx, "p1", "task-b", 2);
  insertTask(f.ctx, "p1", "task-a", 1);
  f.ctx.db.prepare("INSERT INTO task_comments (task_id, comment_id, added_at) VALUES ('task-b', ?, '2026-10-02')").run(c.id);
  f.ctx.db.prepare("INSERT INTO task_comments (task_id, comment_id, added_at) VALUES ('task-a', ?, '2026-10-03')").run(c.id);
  assert.deepEqual(f.service.get(c.id).taskIds, ["task-b", "task-a"]);
});
