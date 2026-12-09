import assert from "node:assert/strict";
import { afterEach, beforeEach, test } from "node:test";
import type { Author } from "../../../src/shared/types.ts";
import { AGENT, OWNER, guest, setup, type Fixture } from "./fixtures.ts";

let f: Fixture;
beforeEach(() => {
  f = setup();
});
afterEach(() => f.cleanup());

function commentWithLiveTask(state: Parameters<Fixture["tasks"]["setTask"]>[2] = "review") {
  const comment = f.service.create("p1", { screenId: "home", x: 50, y: 50, text: "make it bolder" }, OWNER);
  f.tasks.setTask(comment.id, "p1", state);
  return comment;
}

test("an owner reply on a comment with a live task is forwarded and stamped", async () => {
  const comment = commentWithLiveTask();
  const reply = f.service.reply(comment.id, "bolder still", OWNER);
  assert.equal(reply.approval, "approved");
  assert.equal(reply.forwardedAt, null);
  await f.service.idle();
  assert.deepEqual(
    f.tasks.forwarded.map((x) => x.reply.text),
    ["bolder still"],
  );
  const stored = f.service.get(comment.id).replies[0];
  assert.ok(stored.forwardedAt, "forwardedAt is set once the task accepted it");
  const last = f.ctx.events.at(-1);
  assert.equal(last?.type, "comment.updated");
});

test("agent and system replies are never forwarded", async () => {
  const comment = commentWithLiveTask("working");
  f.service.reply(comment.id, "Starting: making the title bolder", AGENT);
  f.service.reply(comment.id, "Try 2 is ready", { kind: "system", name: "vibeboard" } satisfies Author);
  await f.service.idle();
  assert.equal(f.tasks.forwarded.length, 0);
});

test("a guest reply waits for approval, then is forwarded when approved", async () => {
  const comment = commentWithLiveTask();
  const reply = f.service.reply(comment.id, "still too small", guest("g1", "Ana"));
  assert.equal(reply.approval, "pending");
  await f.service.idle();
  assert.equal(f.tasks.forwarded.length, 0, "pending guest text never reaches the thread");
  assert.match(f.notifications.at(-1)?.body ?? "", /Ana replied on #1/);

  f.service.approveReply(comment.id, reply.id, "rejected");
  await f.service.idle();
  assert.equal(f.tasks.forwarded.length, 0);

  const approved = f.service.approveReply(comment.id, reply.id, "approved");
  assert.equal(approved.replies[0].approval, "approved");
  await f.service.idle();
  assert.deepEqual(
    f.tasks.forwarded.map((x) => [x.reply.id, x.reply.approval]),
    [[reply.id, "approved"]],
  );

  // Approving again does not send it twice.
  f.service.approveReply(comment.id, reply.id, "approved");
  await f.service.idle();
  assert.equal(f.tasks.forwarded.length, 1);
});

test("nothing is forwarded without a live task", async () => {
  const comment = commentWithLiveTask("applied");
  f.service.reply(comment.id, "thanks!", OWNER);
  const other = f.service.create("p1", { x: 0, y: 0, text: "note" }, OWNER);
  f.service.reply(other.id, "hello", OWNER);
  await f.service.idle();
  assert.equal(f.tasks.forwarded.length, 0);
});

test("a resolve note closes the conversation without being forwarded", async () => {
  const comment = commentWithLiveTask();
  f.service.resolve(comment.id, true, OWNER, "looks good");
  await f.service.idle();
  assert.equal(f.tasks.forwarded.length, 0);
  assert.equal(f.service.get(comment.id).replies[0].text, "looks good");
});

test("replies reach the thread in the order they were written", async () => {
  const comment = commentWithLiveTask();
  f.tasks.forwardDelays = [30, 0, 0];
  f.service.reply(comment.id, "first", OWNER);
  f.service.reply(comment.id, "second", OWNER);
  f.service.reply(comment.id, "third", OWNER);
  await f.service.idle();
  assert.deepEqual(
    f.tasks.forwarded.map((x) => x.reply.text),
    ["first", "second", "third"],
  );
});

test("a failed forward leaves forwardedAt empty and does not throw", async () => {
  const comment = commentWithLiveTask();
  f.tasks.failForward = true;
  f.service.reply(comment.id, "please retry", OWNER);
  await f.service.idle();
  assert.equal(f.service.get(comment.id).replies[0].forwardedAt, null);
});

test("approving a guest comment auto-sends it to T3 only when the setting is on", async () => {
  const first = f.service.create("p1", { screenId: "home", x: 5, y: 5, text: "a" }, guest("g1"));
  f.service.approveAs(first.id, "approved", OWNER);
  await f.service.idle();
  assert.equal(f.tasks.sent.length, 0);

  f.settings.autoSendApproved = true;
  const second = f.service.create("p1", { screenId: "home", x: 5, y: 5, text: "b" }, guest("g1"));
  const approved = f.service.approveAs(second.id, "approved", OWNER);
  assert.equal(approved.approval, "approved");
  await f.service.idle();
  assert.deepEqual(f.tasks.sent, [{ commentId: second.id, target: { kind: "new" }, by: OWNER }]);

  // Re-approving an approved comment, or approving a resolved one, sends nothing more.
  f.service.approveAs(second.id, "approved", OWNER);
  const third = f.service.create("p1", { screenId: "home", x: 5, y: 5, text: "c" }, guest("g1"));
  f.service.resolve(third.id, true, OWNER);
  f.service.approve(third.id, "approved");
  await f.service.idle();
  assert.equal(f.tasks.sent.length, 1);
});
