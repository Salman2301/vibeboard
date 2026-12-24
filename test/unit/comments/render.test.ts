import assert from "node:assert/strict";
import { readFileSync, statSync } from "node:fs";
import { join } from "node:path";
import { test } from "node:test";
import { PNG } from "pngjs";
import { drawComment, parseColor, type Raster } from "../../../src/comments/render.ts";
import type { Annotation } from "../../../src/shared/types.ts";
import { solidPng } from "../../helpers/ctx.ts";
import { OWNER, setup, writeShotImage } from "./fixtures.ts";

const WHITE = [255, 255, 255, 255];
const RED = [255, 0, 0, 255];

function white(width = 200, height = 200): Raster {
  return { width, height, data: Buffer.alloc(width * height * 4, 255) };
}

const px = (r: Raster, x: number, y: number): number[] => [...r.data.subarray((y * r.width + x) * 4, (y * r.width + x) * 4 + 4)];
const ann = (kind: Annotation["kind"], points: [number, number][], color = "#ff0000"): Annotation => ({ id: kind, kind, points, color });

test("parses the colour forms the board sends", () => {
  assert.deepEqual(parseColor("#f00"), [255, 0, 0, 255]);
  assert.deepEqual(parseColor("#ff000080"), [255, 0, 0, 128]);
  assert.deepEqual(parseColor("#0f08"), [0, 255, 0, 136]);
  assert.deepEqual(parseColor("rgb(1, 2, 3)"), [1, 2, 3, 255]);
  assert.deepEqual(parseColor("rgba(10,20,30,0.5)"), [10, 20, 30, 128]);
  assert.deepEqual(parseColor("Lime"), [0xc6, 0xf4, 0x32, 255]);
  assert.equal(parseColor("url(javascript:1)"), null);
  assert.equal(parseColor("#12345"), null);
});

test("a box is a 4px outline on its edges and leaves the inside alone", () => {
  const r = white();
  // 10%..50% across and 10%..40% down a 200px image: x 20..100, y 20..80.
  drawComment(r, [ann("box", [[50, 40], [10, 10]])], null);
  for (const [x, y] of [[60, 20], [60, 23], [20, 50], [23, 50], [100, 50], [97, 50], [60, 80], [60, 77]]) assert.deepEqual(px(r, x, y), RED, `edge ${x},${y}`);
  for (const [x, y] of [[60, 24], [24, 50], [96, 50], [60, 76], [60, 50], [19, 50], [101, 50], [60, 19], [60, 81]]) assert.deepEqual(px(r, x, y), WHITE, `not edge ${x},${y}`);
});

test("strokes scale with the screenshot width", () => {
  const r = white(800, 400);
  drawComment(r, [ann("box", [[10, 10], [50, 50]])], null);
  // 2x the 400px reference: an 8px outline from x = 80.
  assert.deepEqual(px(r, 87, 100), RED);
  assert.deepEqual(px(r, 88, 100), WHITE);
});

test("an arrow is a thick shaft with a filled head at its end", () => {
  const r = white();
  drawComment(r, [ann("arrow", [[10, 50], [90, 50]], "#0000ff")], null);
  const BLUE = [0, 0, 255, 255];
  assert.deepEqual(px(r, 60, 100), BLUE, "shaft");
  assert.deepEqual(px(r, 60, 98), BLUE, "shaft is thick");
  assert.deepEqual(px(r, 60, 105), WHITE, "but not too thick");
  assert.deepEqual(px(r, 178, 100), BLUE, "tip");
  assert.deepEqual(px(r, 158, 110), BLUE, "head is wider than the shaft");
  assert.deepEqual(px(r, 100, 110), WHITE);
});

test("a pen path is a polyline through its points", () => {
  const r = white();
  drawComment(r, [ann("pen", [[10, 10], [10, 90], [90, 90]], "#00ff00")], null);
  const GREEN = [0, 255, 0, 255];
  assert.deepEqual(px(r, 20, 100), GREEN);
  assert.deepEqual(px(r, 100, 180), GREEN);
  assert.deepEqual(px(r, 100, 100), WHITE);
});

test("translucent colours blend once even where the stroke overlaps itself", () => {
  const r = white();
  drawComment(r, [ann("pen", [[10, 10], [50, 10], [10, 10], [50, 10]], "#ff000080")], null);
  assert.deepEqual(px(r, 60, 20), [255, 127, 127, 255]);
});

test("the pin is a filled circle with a white ring and a dark outline", () => {
  const r = white();
  drawComment(r, [], { x: 50, y: 50 });
  assert.deepEqual(px(r, 100, 100), [0xc6, 0xf4, 0x32, 255], "centre");
  assert.deepEqual(px(r, 108, 100), [0xc6, 0xf4, 0x32, 255], "inside the fill");
  assert.deepEqual(px(r, 111, 100), WHITE, "the ring");
  assert.deepEqual(px(r, 113, 100), [0x16, 0x16, 0x1a, 255], "the outline");
  assert.deepEqual(px(r, 116, 100), WHITE, "the screenshot beyond");
});

test("renderAnnotated draws the comment on its shot and writes it under the project", async () => {
  const f = setup();
  try {
    writeShotImage(f, "hash-shot-home-2", solidPng(200, 200, [255, 255, 255, 255]));
    const comment = f.service.create("p1", { screenId: "home", x: 80, y: 80, text: "this box", annotations: [ann("box", [[10, 10], [50, 40]])] }, OWNER);
    const path = await f.service.renderAnnotated(comment.id);
    assert.equal(path, join(f.ctx.home, "projects", "p1", "annotated", `${comment.id}.png`));
    const out = PNG.sync.read(readFileSync(path as string));
    const at = (x: number, y: number) => [...out.data.subarray((y * out.width + x) * 4, (y * out.width + x) * 4 + 4)];
    assert.deepEqual(at(60, 21), RED, "box edge");
    assert.deepEqual(at(60, 50), WHITE, "box inside");
    assert.deepEqual(at(160, 160), [0xc6, 0xf4, 0x32, 255], "pin");
    assert.deepEqual(at(5, 190), WHITE, "untouched");

    const firstStat = statSync(path as string);
    const secondPath = await f.service.renderAnnotated(comment.id);
    assert.equal(secondPath, path);
    assert.equal(statSync(secondPath as string).mtimeMs, firstStat.mtimeMs, "unchanged comment reuses cached render");

    const note = f.service.create("p1", { x: 10, y: 10, text: "a note" }, OWNER);
    assert.equal(await f.service.renderAnnotated(note.id), null);
  } finally {
    f.cleanup();
  }
});
