// Board items (src/board/items.ts): create, move, edit and delete (owner), validation, every viewer reads the same
// list, the content-free board.items.changed event (guests get it), item images visible to guests, migration v8.
import assert from "node:assert/strict";
import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { test } from "node:test";
import { BoardItems, MAX_ITEM_TEXT, registerBoardItemRoutes } from "../../../src/board/items.ts";
import { applySchema, openDb, schemaVersion } from "../../../src/core/db.ts";
import { eventForViewer } from "../../../src/daemon/sse.ts";
import type { BoardItem } from "../../../src/shared/types.ts";
import { solidPng } from "../../helpers/ctx.ts";
import { FakeRouter, OWNER, OWNER_VIEWER, guestViewer, insertProject, rejectsWith, requestCtx, setup } from "../comments/fixtures.ts";

function world() {
  const f = setup();
  const items = new BoardItems(f.ctx);
  const router = new FakeRouter();
  registerBoardItemRoutes(router, items);
  return { f, items, router };
}

test("routes: the list is for every viewer, every write is the owner's", () => {
  const { f, router } = world();
  try {
    const access = Object.fromEntries(router.routes.map((r) => [`${r.method} ${r.path}`, r.access]));
    assert.deepEqual(access, {
      "GET /api/p/:project/board-items": "viewer",
      "POST /api/p/:project/board-items": "owner",
      "PATCH /api/p/:project/board-items/:id": "owner",
      "DELETE /api/p/:project/board-items/:id": "owner",
      "POST /api/p/:project/board-items/clear-annotations": "owner",
    });
  } finally {
    f.cleanup();
  }
});

test("create, move, edit and delete; each emits board.items.changed without content", async () => {
  const { f, items, router } = world();
  try {
    const post = router.route("POST", "/api/p/:project/board-items").handler;
    const sticky = (await post(requestCtx(f, { viewer: OWNER_VIEWER, body: { kind: "sticky", x: 10.4, y: -20, text: "Ship it", color: "pink" } }))) as BoardItem;
    assert.deepEqual([sticky.kind, sticky.x, sticky.y, sticky.w, sticky.h, sticky.text, sticky.color, sticky.attachment], ["sticky", 10, -20, 220, 220, "Ship it", "pink", null]);
    const label = items.create("p1", { kind: "label", x: 0, y: 0, text: "Checkout" }, OWNER);
    assert.equal(label.color, "yellow");

    const patch = router.route("PATCH", "/api/p/:project/board-items/:id").handler;
    const moved = (await patch(requestCtx(f, { viewer: OWNER_VIEWER, params: { id: sticky.id }, body: { x: 300, y: 400, w: 10, text: "Ship it!", kind: "image" } }))) as BoardItem;
    // Sizes are clamped; the kind never changes.
    assert.deepEqual([moved.x, moved.y, moved.w, moved.text, moved.kind], [300, 400, 40, "Ship it!", "sticky"]);

    const list = router.route("GET", "/api/p/:project/board-items").handler;
    const forGuest = (await list(requestCtx(f, { viewer: guestViewer("g-ana") }))) as BoardItem[];
    assert.deepEqual(
      forGuest.map((i) => i.id),
      [sticky.id, label.id],
    );
    assert.ok(!("createdBy" in forGuest[0]));

    await router.route("DELETE", "/api/p/:project/board-items/:id").handler(requestCtx(f, { viewer: OWNER_VIEWER, params: { id: label.id } }));
    assert.deepEqual(
      items.list("p1").map((i) => i.id),
      [sticky.id],
    );
    await rejectsWith(() => items.update("p1", label.id, { x: 1 }), 404);
    await rejectsWith(() => items.remove("p1", label.id), 404);

    const events = f.ctx.events.filter((e) => e.type === "board.items.changed");
    assert.equal(events.length, 4);
    assert.deepEqual(events[0], { type: "board.items.changed", projectId: "p1" });
    // Guests of the project get it as it is; guests of other projects do not.
    assert.deepEqual(eventForViewer(guestViewer("g-ana"), events[0]), events[0]);
    assert.equal(eventForViewer({ ...guestViewer("g-bo"), projectIds: ["p2"] }, events[0]), null);
  } finally {
    f.cleanup();
  }
});

test("validation: kind, palette, positions, text length, image attachments of the project only", async () => {
  const { f, items } = world();
  try {
    await rejectsWith(() => items.create("p1", { kind: "html" as never, x: 0, y: 0 }, OWNER), 400);
    await rejectsWith(() => items.create("p1", { kind: "sticky", x: 0, y: 0, color: "#f00" as never }, OWNER), 400);
    await rejectsWith(() => items.create("p1", { kind: "sticky", x: Number.NaN, y: 0 }, OWNER), 400);
    await rejectsWith(() => items.create("p1", { kind: "sticky", x: "1" as never, y: 0 }, OWNER), 400);
    await rejectsWith(() => items.create("p1", { kind: "text", x: 0, y: 0, text: "x".repeat(MAX_ITEM_TEXT + 1) }, OWNER), 400);
    await rejectsWith(() => items.create("p1", { kind: "image", x: 0, y: 0 }, OWNER), 400);
    await rejectsWith(() => items.create("p1", { kind: "text", x: 0, y: 0, attachmentId: "att_x" }, OWNER), 400);

    const png = await f.service.addAttachment("p1", { name: "ref.png", mime: "image/png", bytes: solidPng(4, 4, [0, 0, 0, 255]) });
    const pdf = await f.service.addAttachment("p1", { name: "spec.pdf", mime: "application/pdf", bytes: Buffer.from("%PDF-1.4\n%%EOF\n") });
    await rejectsWith(() => items.create("p1", { kind: "image", x: 0, y: 0, attachmentId: pdf.id }, OWNER), 400);
    insertProject(f.ctx, "p2", "other");
    await rejectsWith(() => items.create("p2", { kind: "image", x: 0, y: 0, attachmentId: png.id }, OWNER), 400);

    const image = items.create("p1", { kind: "image", x: 0, y: 0, w: 200, h: 100, attachmentId: png.id }, OWNER);
    assert.deepEqual([image.attachment?.id, image.attachment?.mime, image.attachment?.url, image.w, image.h], [png.id, "image/png", `/api/p/p1/attachments/${png.id}`, 200, 100]);
    await rejectsWith(() => items.update("p2", image.id, { x: 1 }), 404);
  } finally {
    f.cleanup();
  }
});

test("an image on the whiteboard is visible to guests, also once a guest-hidden comment uses it", async () => {
  const { f, items } = world();
  try {
    const png = await f.service.addAttachment("p1", { name: "ref.png", mime: "image/png", bytes: solidPng(4, 4, [9, 9, 9, 255]) });
    // A pending guest comment of someone else would hide it from ana; the board item shows it to every viewer.
    f.service.create("p1", { x: 0, y: 0, text: "bo's", attachmentIds: [png.id] }, { kind: "guest", name: "bo", guestId: "g-bo" });
    assert.equal(f.service.attachmentVisibleTo("p1", png.id, guestViewer("g-ana")), false);
    const image = items.create("p1", { kind: "image", x: 0, y: 0, attachmentId: png.id }, OWNER);
    assert.equal(f.service.attachmentVisibleTo("p1", png.id, guestViewer("g-ana")), true);
    items.remove("p1", image.id);
    assert.equal(f.service.attachmentVisibleTo("p1", png.id, guestViewer("g-ana")), false);
  } finally {
    f.cleanup();
  }
});

test("an image item is deleted through the route like any item: gone for every viewer, its attachment kept", async () => {
  const { f, items, router } = world();
  try {
    const png = await f.service.addAttachment("p1", { name: "ref.png", mime: "image/png", bytes: solidPng(4, 4, [1, 2, 3, 255]) });
    const image = items.create("p1", { kind: "image", x: 5, y: 5, attachmentId: png.id }, OWNER);
    const sticky = items.create("p1", { kind: "sticky", x: 0, y: 0, text: "keep" }, OWNER);
    const del = router.route("DELETE", "/api/p/:project/board-items/:id").handler;
    assert.deepEqual(await del(requestCtx(f, { viewer: OWNER_VIEWER, params: { id: image.id } })), { ok: true });
    const list = router.route("GET", "/api/p/:project/board-items").handler;
    for (const viewer of [OWNER_VIEWER, guestViewer("g-ana")]) {
      assert.deepEqual(
        ((await list(requestCtx(f, { viewer }))) as BoardItem[]).map((i) => i.id),
        [sticky.id],
      );
    }
    // The upload is the project's attachment, not the item's: it stays (comments may use it too).
    assert.ok(f.ctx.db.prepare("SELECT id FROM attachments WHERE id = ?").get(png.id));
    // Deleting again (another tab got there first) is a 404 the board treats as done.
    await rejectsWith(() => del(requestCtx(f, { viewer: OWNER_VIEWER, params: { id: image.id } })), 404);
    assert.equal(f.ctx.events.filter((e) => e.type === "board.items.changed").length, 3);
  } finally {
    f.cleanup();
  }
});

test("migration v8: an older database gets board_items and the new version", () => {
  const home = mkdtempSync(join(tmpdir(), "vibeboard-db-"));
  try {
    const db = openDb(home);
    db.exec("DROP TABLE board_items");
    db.prepare("UPDATE meta SET value = '7' WHERE key = 'schema_version'").run();
    applySchema(db);
    assert.ok(schemaVersion(db)! >= 8);
    assert.ok(db.prepare("SELECT name FROM sqlite_master WHERE type = 'table' AND name = 'board_items'").get());
    db.close();
  } finally {
    rmSync(home, { recursive: true, force: true });
  }
});
