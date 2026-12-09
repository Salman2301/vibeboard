import assert from "node:assert/strict";
import { test } from "node:test";
import { drawComment, strokeScale, type Raster } from "../../../src/comments/render.ts";
import { checkAnnotations } from "../../../src/comments/validate.ts";
import type { Annotation } from "../../../src/shared/types.ts";

const WHITE = [255, 255, 255, 255];
const RED = [255, 0, 0, 255];

function white(width = 200, height = 200): Raster {
  return { width, height, data: Buffer.alloc(width * height * 4, 255) };
}

const px = (r: Raster, x: number, y: number): number[] => [...r.data.subarray((y * r.width + x) * 4, (y * r.width + x) * 4 + 4)];
const ann = (kind: Annotation["kind"], points: [number, number][], stroke?: Annotation["stroke"]): Annotation => ({ id: kind, kind, points, color: "#ff0000", ...(stroke ? { stroke } : {}) });

test("validate accepts ellipse and line with two points, and a stroke size", () => {
  const out = checkAnnotations([
    { kind: "ellipse", points: [[10, 10], [50, 40]], color: "#ff0000", stroke: 3 },
    { kind: "line", points: [[0, 0], [100, 100]], color: "red" },
  ]);
  assert.equal(out.length, 2);
  assert.equal(out[0].kind, "ellipse");
  assert.equal(out[0].stroke, 3);
  assert.equal(out[1].kind, "line");
  assert.equal("stroke" in out[1], false, "no stroke means the medium default, not a stored value");
});

test("validate refuses unknown kinds, wrong point counts and bad strokes", () => {
  const bad: unknown[] = [
    [{ kind: "circle", points: [[1, 1], [2, 2]], color: "red" }],
    [{ kind: "ellipse", points: [[1, 1]], color: "red" }],
    [{ kind: "line", points: [[1, 1], [2, 2], [3, 3]], color: "red" }],
    [{ kind: "line", points: [[1, 1], ["a", 2]], color: "red" }],
    [{ kind: "box", points: [[1, 1], [2, 2]], color: "red", stroke: 4 }],
    [{ kind: "box", points: [[1, 1], [2, 2]], color: "red", stroke: "2" }],
    [{ kind: "pen", points: [[1, 1]], color: "red", stroke: 0 }],
  ];
  for (const value of bad) assert.throws(() => checkAnnotations(value), (e: { status?: number; code?: string }) => e.status === 400 || e.code === "invalid_annotation", JSON.stringify(value));
});

test("an ellipse is an outline through its box's edge midpoints and leaves the centre alone", () => {
  const r = white();
  // 10%..90% across, 20%..80% down: x 20..180, y 40..160, centre (100, 100).
  drawComment(r, [ann("ellipse", [[10, 20], [90, 80]])], null);
  for (const [x, y] of [[20, 100], [180, 100], [100, 40], [100, 160]]) assert.deepEqual(px(r, x, y), RED, `edge ${x},${y}`);
  for (const [x, y] of [[100, 100], [25, 45], [175, 155], [60, 100]]) assert.deepEqual(px(r, x, y), WHITE, `not edge ${x},${y}`);
});

test("a line is a plain stroke with no head", () => {
  const r = white();
  drawComment(r, [ann("line", [[10, 50], [90, 50]])], null);
  assert.deepEqual(px(r, 60, 100), RED, "shaft");
  assert.deepEqual(px(r, 176, 100), RED, "reaches the end");
  assert.deepEqual(px(r, 170, 108), WHITE, "no arrow head");
});

test("stroke sizes thin and thicken the mark", () => {
  assert.ok(strokeScale(1) < strokeScale(2) && strokeScale(2) < strokeScale(3));
  assert.equal(strokeScale(undefined), 1);
  const thin = white();
  const thick = white();
  drawComment(thin, [ann("line", [[10, 50], [90, 50]], 1)], null);
  drawComment(thick, [ann("line", [[10, 50], [90, 50]], 3)], null);
  const height = (r: Raster) => [...Array(20).keys()].filter((d) => px(r, 100, 90 + d)[1] === 0).length;
  assert.ok(height(thin) < height(thick), `thin ${height(thin)} < thick ${height(thick)}`);
});
