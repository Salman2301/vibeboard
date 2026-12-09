// Board annotations (src/board/items.ts, kinds "drawing" and "shape"): their data checked and normalised (bounded
// points, finite numbers, known shapes, stroke widths, the ink palette), moved, recoloured, cleared all at once (owner,
// confirm: true) while the other items stay, read by guests as they are, and migration v9 (board_items.data).
import assert from "node:assert/strict";
import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { test } from "node:test";
import { BoardItems, MAX_ANNOTATIONS, MAX_POINTS, annotationData, registerBoardItemRoutes } from "../../../src/board/items.ts";
import { applySchema, openDb, schemaVersion } from "../../../src/core/db.ts";
import type { BoardItem } from "../../../src/shared/types.ts";
import { FakeRouter, OWNER, OWNER_VIEWER, guestViewer, rejectsWith, requestCtx, setup } from "../comments/fixtures.ts";

function world() {
  const f = setup();
  const items = new BoardItems(f.ctx);
  const router = new FakeRouter();
  registerBoardItemRoutes(router, items);
  return { f, items, router };
}

const PEN = {
  stroke: 4,
  points: [
    [0, 0],
    [0.5, 0.25],
    [1, 1],
  ] as [number, number][],
};

test("annotation data: normalised, and everything off-shape refused", () => {
  // Rounded, clamped into the box, unknown keys dropped.
  assert.deepEqual(annotationData("drawing", { stroke: 3.14159, points: [[0.123456, -0.2], [1.5, 0.5]], extra: "<script>" }), {
    stroke: 3.14,
    points: [
      [0.1235, 0],
      [1, 0.5],
    ],
  });
  assert.deepEqual(annotationData("shape", { stroke: 2, shape: "arrow", points: [[0, 0], [1, 1]] }), { stroke: 2, shape: "arrow", points: [[0, 0], [1, 1]] });
  const bad: [string, unknown][] = [
    ["drawing", null],
    ["drawing", []],
    ["drawing", { points: PEN.points }],
    ["drawing", { stroke: 0, points: PEN.points }],
    ["drawing", { stroke: 501, points: PEN.points }],
    ["drawing", { stroke: Number.NaN, points: PEN.points }],
    ["drawing", { stroke: 2, points: [[0, 0]] }],
    ["drawing", { stroke: 2, points: [[0, 0], [Number.POSITIVE_INFINITY, 1]] }],
    ["drawing", { stroke: 2, points: [[0, 0], ["1", 1]] }],
    ["drawing", { stroke: 2, points: [[0, 0], [1, 1, 1]] }],
    ["drawing", { stroke: 2, points: "M0 0" }],
    ["drawing", { stroke: 2, shape: "ellipse", points: PEN.points }],
    ["drawing", { stroke: 2, points: Array.from({ length: MAX_POINTS + 1 }, () => [0, 0]) }],
    ["shape", { stroke: 2, shape: "star", points: [[0, 0], [1, 1]] }],
    ["shape", { stroke: 2, points: [[0, 0], [1, 1]] }],
    ["shape", { stroke: 2, shape: "rect", points: PEN.points }],
  ];
  for (const [kind, data] of bad) assert.throws(() => annotationData(kind as "drawing", data), (err: { status?: number }) => err.status === 400, JSON.stringify(data)?.slice(0, 80));
});

test("create, move and recolour an annotation; guests read it as it is; text and the sticky palette are not for it", async () => {
  const { f, items, router } = world();
  try {
    const post = router.route("POST", "/api/p/:project/board-items").handler;
    const pen = (await post(requestCtx(f, { viewer: OWNER_VIEWER, body: { kind: "drawing", x: 10, y: 20, w: 300, h: 120, text: "ignored", data: PEN } }))) as BoardItem;
    assert.deepEqual([pen.kind, pen.x, pen.y, pen.w, pen.h, pen.text, pen.color, pen.attachment], ["drawing", 10, 20, 300, 120, "", "red", null]);
    assert.deepEqual(pen.data, PEN);
    // Annotations may be drawn larger than other items (zoomed far out).
    const circle = items.create("p1", { kind: "shape", x: 0, y: 0, w: 20_000, h: 9000, color: "ink", data: { stroke: 120, shape: "ellipse", points: [[0, 0], [1, 1]] } }, OWNER);
    assert.deepEqual([circle.w, circle.h, circle.color, circle.data?.shape], [20_000, 9000, "ink", "ellipse"]);
    // A box past the limits is refused, not clamped (clamping would squash the mark's 0..1 points).
    await rejectsWith(() => items.create("p1", { kind: "shape", x: 0, y: 0, w: 100_001, h: 9000, data: { stroke: 2, shape: "rect", points: [[0, 0], [1, 1]] } }, OWNER), 400);
    await rejectsWith(() => items.create("p1", { kind: "drawing", x: 0, y: 0, w: 300, h: 12, data: PEN }, OWNER), 400);

    await rejectsWith(() => items.create("p1", { kind: "shape", x: 0, y: 0, color: "gray", data: { stroke: 2, shape: "rect", points: [[0, 0], [1, 1]] } }, OWNER), 400);
    await rejectsWith(() => items.create("p1", { kind: "sticky", x: 0, y: 0, color: "red" }, OWNER), 400);
    await rejectsWith(() => items.create("p1", { kind: "sticky", x: 0, y: 0, data: PEN }, OWNER), 400);
    await rejectsWith(() => items.create("p1", { kind: "drawing", x: 0, y: 0 }, OWNER), 400);

    const patch = router.route("PATCH", "/api/p/:project/board-items/:id").handler;
    const moved = (await patch(requestCtx(f, { viewer: OWNER_VIEWER, params: { id: pen.id }, body: { x: 500, y: -40, color: "blue", text: "nope" } }))) as BoardItem;
    assert.deepEqual([moved.x, moved.y, moved.color, moved.text], [500, -40, "blue", ""]);
    const thicker = items.update("p1", pen.id, { data: { ...PEN, stroke: 8 } });
    assert.equal(thicker.data?.stroke, 8);
    await rejectsWith(() => items.update("p1", pen.id, { data: { stroke: 2, points: [] } }), 400);
    await rejectsWith(() => items.update("p1", pen.id, { color: "gray" }), 400);
    const sticky = items.create("p1", { kind: "sticky", x: 0, y: 0 }, OWNER);
    await rejectsWith(() => items.update("p1", sticky.id, { data: PEN }), 400);

    const list = router.route("GET", "/api/p/:project/board-items").handler;
    const forGuest = (await list(requestCtx(f, { viewer: guestViewer("g-ana") }))) as BoardItem[];
    assert.deepEqual(
      forGuest.map((i) => [i.kind, i.data ?? null]),
      [
        ["drawing", { ...PEN, stroke: 8 }],
        ["shape", { stroke: 120, shape: "ellipse", points: [[0, 0], [1, 1]] }],
        ["sticky", null],
      ],
    );
  } finally {
    f.cleanup();
  }
});

test("clear all: owner only, needs confirm: true, takes every drawing and shape and leaves the other items", async () => {
  const { f, items, router } = world();
  try {
    const route = router.routes.find((r) => r.method === "POST" && r.path === "/api/p/:project/board-items/clear-annotations");
    assert.equal(route?.access, "owner");
    items.create("p1", { kind: "drawing", x: 0, y: 0, data: PEN }, OWNER);
    items.create("p1", { kind: "shape", x: 0, y: 0, data: { stroke: 2, shape: "line", points: [[0, 0], [1, 0]] } }, OWNER);
    const sticky = items.create("p1", { kind: "sticky", x: 0, y: 0 }, OWNER);
    const before = f.ctx.events.length;
    await rejectsWith(() => route!.handler(requestCtx(f, { viewer: OWNER_VIEWER, body: {} })), 400);
    assert.equal(items.list("p1").length, 3);
    assert.deepEqual(await route!.handler(requestCtx(f, { viewer: OWNER_VIEWER, body: { confirm: true } })), { ok: true, removed: 2 });
    assert.deepEqual(
      items.list("p1").map((i) => i.id),
      [sticky.id],
    );
    assert.deepEqual(f.ctx.events.slice(before), [{ type: "board.items.changed", projectId: "p1" }]);
    // Nothing left to clear: no event.
    assert.equal(items.clearAnnotations("p1"), 0);
    assert.equal(f.ctx.events.length, before + 1);
  } finally {
    f.cleanup();
  }
});

test("annotations count apart from the other items", async () => {
  const { f, items } = world();
  try {
    const insert = f.ctx.db.prepare("INSERT INTO board_items (id, project_id, kind, x, y, w, h, text, color, data, created_by, created_at, updated_at) VALUES (?, 'p1', 'drawing', 0, 0, 40, 40, '', 'red', ?, '{}', 'x', 'x')");
    for (let i = 0; i < MAX_ANNOTATIONS; i++) insert.run(`bit_${i}`, JSON.stringify(PEN));
    await rejectsWith(() => items.create("p1", { kind: "drawing", x: 0, y: 0, data: PEN }, OWNER), 409);
    assert.equal(items.create("p1", { kind: "sticky", x: 0, y: 0 }, OWNER).kind, "sticky");
  } finally {
    f.cleanup();
  }
});

test("migration v9: an older board_items gets the data column and keeps its rows", () => {
  const home = mkdtempSync(join(tmpdir(), "vibeboard-db-"));
  try {
    const db = openDb(home);
    db.exec("DROP TABLE board_items");
    // The v8 shape (no data column).
    db.exec(`CREATE TABLE board_items (id TEXT PRIMARY KEY, project_id TEXT NOT NULL REFERENCES projects(id) ON DELETE CASCADE, kind TEXT NOT NULL, x REAL NOT NULL, y REAL NOT NULL, w REAL NOT NULL, h REAL NOT NULL,
      text TEXT NOT NULL DEFAULT '', color TEXT NOT NULL DEFAULT 'yellow', attachment_id TEXT, created_by TEXT NOT NULL, created_at TEXT NOT NULL, updated_at TEXT NOT NULL, deleted_at TEXT)`);
    db.exec("INSERT INTO projects (id, slug, name, root, color, created_at, updated_at) VALUES ('p1', 'p1', 'P', '/tmp/p1', '#000', 'x', 'x')");
    db.exec("INSERT INTO board_items (id, project_id, kind, x, y, w, h, created_by, created_at, updated_at) VALUES ('bit_old', 'p1', 'sticky', 0, 0, 220, 220, '{}', 'x', 'x')");
    db.prepare("UPDATE meta SET value = '8' WHERE key = 'schema_version'").run();
    applySchema(db);
    assert.ok(schemaVersion(db)! >= 9);
    const cols = (db.prepare("PRAGMA table_info(board_items)").all() as { name: string }[]).map((c) => c.name);
    assert.ok(cols.includes("data"));
    assert.deepEqual({ ...(db.prepare("SELECT id, data FROM board_items").get() as object) }, { id: "bit_old", data: null });
    db.close();
  } finally {
    rmSync(home, { recursive: true, force: true });
  }
});
