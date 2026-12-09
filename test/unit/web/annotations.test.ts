// Board annotations' geometry (web/src/board/annotations.ts): simplifying a pen stroke, the item box and points in
// 0..1 of it, shift constraints, the stroke width at a zoom, and a finished mark as the item the daemon accepts.
import assert from "node:assert/strict";
import { test } from "node:test";
import { annotationData } from "../../../src/board/items.ts";
import { MAX_POINTS, annotationBox, arrowGeometry, constrainEnd, denormalise, normalise, penPath, simplify, simplifyTo, strokeAt, toAnnotation, type Pt } from "../../../web/src/board/annotations.ts";

test("simplify keeps the ends and the corners, drops points on a straight run", () => {
  const line: Pt[] = Array.from({ length: 50 }, (_, i) => [i, 0]);
  assert.deepEqual(simplify(line, 0.5), [
    [0, 0],
    [49, 0],
  ]);
  const corner: Pt[] = [...Array.from({ length: 10 }, (_, i): Pt => [i, 0]), ...Array.from({ length: 10 }, (_, i): Pt => [9, i + 1])];
  assert.deepEqual(simplify(corner, 0.5), [
    [0, 0],
    [9, 0],
    [9, 10],
  ]);
  assert.deepEqual(simplify([[1, 2]], 1), [[1, 2]]);
  // A long wiggly stroke is cut down to the cap.
  const wiggle: Pt[] = Array.from({ length: 3000 }, (_, i): Pt => [i, (i % 2) * 5]);
  assert.ok(simplifyTo(wiggle, 0.1).length <= MAX_POINTS);
});

test("the box: padded, integer, at least 40 px each way (centred), and points round-trip through 0..1", () => {
  const pts: Pt[] = [
    [10.5, 20],
    [110.2, 220.7],
  ];
  const box = annotationBox(pts, 3);
  assert.deepEqual(box, { x: 7, y: 17, w: 107, h: 207 });
  const flat = annotationBox(
    [
      [0, 100],
      [200, 100],
    ],
    2,
  );
  assert.deepEqual(flat, { x: -2, y: 80, w: 204, h: 40 });
  const unit = normalise(pts, box);
  assert.ok(unit.every(([x, y]) => x >= 0 && x <= 1 && y >= 0 && y <= 1));
  const back = denormalise(unit, box.w, box.h).map(([x, y]): Pt => [x + box.x, y + box.y]);
  back.forEach((p, i) => {
    assert.ok(Math.abs(p[0] - pts[i][0]) < 0.05 && Math.abs(p[1] - pts[i][1]) < 0.05);
  });
});

test("shift: circles and squares keep the larger side, arrows and lines snap to 45°", () => {
  assert.deepEqual(constrainEnd([0, 0], [30, -10], "ellipse", true), [30, -30]);
  assert.deepEqual(constrainEnd([0, 0], [-10, 40], "rect", true), [-40, 40]);
  assert.deepEqual(constrainEnd([0, 0], [30, -10], "rect", false), [30, -10]);
  assert.deepEqual(constrainEnd([0, 0], [100, 3], "arrow", true), [100.04, 0]);
  const diag = constrainEnd([0, 0], [100, 90], "line", true);
  assert.ok(Math.abs(diag[0] - diag[1]) < 0.01);
});

test("stroke widths: the on-screen size at the zoom drawn at, in board px, within bounds", () => {
  assert.equal(strokeAt(4, 1), 4);
  assert.equal(strokeAt(4, 0.5), 8);
  assert.equal(strokeAt(2, 2.5), 0.8);
  assert.equal(strokeAt(8, 0.001), 500);
  assert.equal(strokeAt(2, 100), 0.5);
});

test("a finished mark becomes an item the daemon accepts; too small to keep is nothing", () => {
  const pen = toAnnotation(
    "pen",
    Array.from({ length: 300 }, (_, i): Pt => [i, Math.sin(i / 20) * 50]),
    4,
    { epsilon: 0.8, minDrag: 4 },
  );
  assert.ok(pen);
  assert.equal(pen.kind, "drawing");
  assert.ok(pen.data.points.length < 300 && pen.data.points.length >= 2);
  assert.deepEqual(annotationData("drawing", pen.data), pen.data);

  const dot = toAnnotation("pen", [[5, 5]], 4, { epsilon: 1, minDrag: 4 });
  assert.equal(dot?.data.points.length, 2);
  assert.deepEqual([dot?.w, dot?.h], [40, 40]);

  const circle = toAnnotation("ellipse", [[0, 0], [10, 10], [100, 60]], 3, { epsilon: 1, minDrag: 4 });
  assert.equal(circle?.kind, "shape");
  assert.equal(circle?.data.shape, "ellipse");
  assert.equal(circle?.data.points.length, 2);
  assert.deepEqual(annotationData("shape", circle!.data), circle!.data);

  assert.equal(toAnnotation("arrow", [[0, 0], [2, 1]], 3, { epsilon: 1, minDrag: 4 }), null);
  assert.equal(toAnnotation("line", [], 3, { epsilon: 1, minDrag: 4 }), null);
});

test("SVG: a smooth pen path, and an arrow's head at its end", () => {
  assert.equal(penPath([]), "");
  assert.equal(
    penPath([
      [0, 0],
      [10, 5],
    ]),
    "M0 0 L10 5",
  );
  assert.equal(
    penPath([
      [0, 0],
      [10, 0],
      [10, 10],
    ]),
    "M0 0 Q10 0 10 5 L10 10",
  );
  const a = arrowGeometry([0, 0], [100, 0], 4);
  assert.deepEqual(a.head[0], [100, 0]);
  assert.ok(a.shaft[1][0] < 100 && a.head[1][0] < 100 && a.head[2][0] < 100);
});
