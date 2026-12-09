// Pins in % of the whole shot: pins put on a board card before v5 (pin_space 'crop', % of the card's crop)
// are converted when read, in renders and target checks too, and written back whole when moved.
import assert from "node:assert/strict";
import { readFileSync } from "node:fs";
import { test } from "node:test";
import { PNG } from "pngjs";
import { cropShare, cropToFull } from "../../../src/comments/pin-space.ts";
import type { Annotation, ElementTarget } from "../../../src/shared/types.ts";
import { solidPng } from "../../helpers/ctx.ts";
import { OWNER, insertScreen, insertShot, setup, writeShotImage, type Fixture } from "./fixtures.ts";

const box = (points: [number, number][]): Annotation => ({ id: "a1", kind: "box", points, color: "#ff0000" });

/** A web shot 100 x 400 px (four widths tall: a desktop card showed its top 1.6 widths) and a run that says web. */
function tallWebShot(f: Fixture): void {
  insertScreen(f.ctx, "p1", "orders", { title: "Orders" });
  insertShot(f.ctx, "p1", "orders", { id: "shot-orders", version: 1 });
  f.ctx.db.prepare("UPDATE shots SET width = 100, height = 400, app = 'web', run_id = 'run-web' WHERE id = 'shot-orders'").run();
  f.ctx.db
    .prepare(
      `INSERT INTO runs (id, project_id, app, platform, priority, flow_ids, checkout, trigger, requested_by, status, queued_at)
       VALUES ('run-web', 'p1', 'web', 'web', 'manual', '[]', '/tmp/x', 'manual', '{}', 'passed', '2026-10-01T00:00:00.000Z')`,
    )
    .run();
}

const markCrop = (f: Fixture, id: string) => f.ctx.db.prepare("UPDATE comments SET pin_space = 'crop' WHERE id = ?").run(id);
const stored = (f: Fixture, id: string) => f.ctx.db.prepare("SELECT x, y, annotations, pin_space FROM comments WHERE id = ?").get(id) as { x: number; y: number; annotations: string; pin_space: string };

test("the share of a shot a pre-v5 card showed follows its card: desktop up to 1.6 widths, phone up to 2.3", () => {
  assert.equal(cropShare({ width: 1440, height: 2304 }, "web"), 1);
  assert.equal(cropShare({ width: 390, height: 844 }, "ios"), 1);
  // 498 px card: 797 px of a 1992 px tall image.
  assert.equal(cropShare({ width: 1000, height: 4000 }, "web"), 797 / 1992);
  // 230 px card: 529 px of 920 (phones, and shots whose platform is unknown).
  assert.equal(cropShare({ width: 100, height: 400 }, "android"), 529 / 920);
  assert.equal(cropShare({ width: 100, height: 400 }, null), 529 / 920);
  assert.equal(cropShare({ width: 0, height: 0 }, "web"), 1);
});

test("a crop-space pin and its annotations move up by the share; x never changes", () => {
  const pin = cropToFull({ x: 30, y: 50, annotations: [box([[10, 100], [40, 20]])] }, 0.4);
  assert.deepEqual(pin, { x: 30, y: 20, annotations: [box([[10, 40], [40, 8]])] });
  const whole = { x: 1, y: 2, annotations: [] };
  assert.equal(cropToFull(whole, 1), whole);
});

test("a pin from before v5 on a tall shot reads in % of the whole shot; new pins are stored as they come", () => {
  const f = setup();
  try {
    tallWebShot(f);
    const old = f.service.create("p1", { screenId: "orders", shotId: "shot-orders", x: 30, y: 50, text: "old pin", annotations: [box([[10, 100], [40, 20]])] }, OWNER);
    const fresh = f.service.create("p1", { screenId: "orders", shotId: "shot-orders", x: 30, y: 50, text: "new pin" }, OWNER);
    assert.equal(stored(f, fresh.id).pin_space, "full");
    markCrop(f, old.id);

    const share = 797 / 1992;
    const read = f.service.get(old.id);
    assert.equal(read.x, 30);
    assert.equal(read.y, Math.round(50 * share * 100) / 100);
    assert.deepEqual(read.annotations[0].points, [[10, Math.round(100 * share * 100) / 100], [40, Math.round(20 * share * 100) / 100]]);
    assert.equal(f.service.get(fresh.id).y, 50);
    // A list converts the same way, and only the old pin: the new one on the same shot reads as stored.
    const listed = f.service.list("p1", { screenId: "orders" });
    assert.equal(listed.find((c) => c.id === old.id)?.y, read.y);
    assert.equal(listed.find((c) => c.id === fresh.id)?.y, 50);

    // Phone shots shorter than 2.3 widths were shown whole: nothing to convert.
    const phone = f.service.create("p1", { screenId: "home", x: 10, y: 90, text: "phone pin" }, OWNER);
    markCrop(f, phone.id);
    assert.equal(f.service.get(phone.id).y, 90);
  } finally {
    f.cleanup();
  }
});

test("moving an old pin writes it whole in % of the shot, annotations included", () => {
  const f = setup();
  try {
    tallWebShot(f);
    const c = f.service.create("p1", { screenId: "orders", shotId: "shot-orders", x: 30, y: 50, text: "old pin", annotations: [box([[10, 100], [40, 20]])] }, OWNER);
    markCrop(f, c.id);
    const before = f.service.get(c.id);
    const moved = f.service.update(c.id, { x: 60 });
    assert.equal(moved.x, 60);
    assert.equal(moved.y, before.y);
    assert.deepEqual(moved.annotations, before.annotations);
    const row = stored(f, c.id);
    assert.equal(row.pin_space, "full");
    assert.equal(row.y, before.y);
    assert.deepEqual(JSON.parse(row.annotations), before.annotations);
    // Editing the text alone leaves the stored pin as it was.
    markCrop(f, c.id);
    f.service.update(c.id, { text: "reworded" });
    assert.equal(stored(f, c.id).pin_space, "crop");
  } finally {
    f.cleanup();
  }
});

test("an old pin keeps its element when moved within it: the target box and the pin are both in % of the whole shot", () => {
  const f = setup();
  try {
    tallWebShot(f);
    const c = f.service.create("p1", { screenId: "orders", shotId: "shot-orders", x: 30, y: 50, text: "on the button" }, OWNER);
    // An element at 20..40% across and 15..25% down the whole shot (where the pin's 50% of the crop is: 20%).
    const target = { selector: "getByRole('button')", tag: "button", role: "button", name: "Pay", text: "Pay", testId: null, component: [], source: null, box: { x: 20, y: 15, w: 20, h: 10 }, styles: {} } as ElementTarget;
    f.ctx.db.prepare("UPDATE comments SET pin_space = 'crop', target = ? WHERE id = ?").run(JSON.stringify(target), c.id);
    assert.ok(f.service.update(c.id, { x: 35 }).target, "still on the button");
    assert.equal(f.service.update(c.id, { y: 60 }).target, null, "moved off it");
  } finally {
    f.cleanup();
  }
});

test("the annotated render of an old pin draws it where it was put, on the whole shot", async () => {
  const f = setup();
  try {
    tallWebShot(f);
    f.ctx.db.prepare("UPDATE shots SET image_hash = 'hash-tall' WHERE id = 'shot-orders'").run();
    writeShotImage(f, "hash-tall", solidPng(100, 400, [255, 255, 255, 255]));
    const c = f.service.create("p1", { screenId: "orders", shotId: "shot-orders", x: 50, y: 50, text: "here" }, OWNER);
    markCrop(f, c.id);
    const out = PNG.sync.read(readFileSync((await f.service.renderAnnotated(c.id)) as string));
    const at = (x: number, y: number) => [...out.data.subarray((y * out.width + x) * 4, (y * out.width + x) * 4 + 4)];
    // 50% of the crop is 20% of the whole shot: y 80, not 200.
    assert.deepEqual(at(50, 80), [0xc6, 0xf4, 0x32, 255]);
    assert.deepEqual(at(50, 200), [255, 255, 255, 255]);
  } finally {
    f.cleanup();
  }
});
