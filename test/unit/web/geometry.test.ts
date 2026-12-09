// Screen card geometry (web/src/board/geometry.ts): the card of one shot is the same as before devices,
// device columns share one CSS-px scale with aligned tops, the fold and unfolding, and pins below the fold.
import assert from "node:assert/strict";
import { test } from "node:test";
import type { BoardScreen, Shot, ShotCapture } from "../../../src/shared/types.ts";
import { DESK_NODE_W, PHONE_NODE_W, belowFold, colOf, cropY, cssWidth, isFullPage, multiGeo, screenGeo, shotGeo } from "../../../web/src/board/geometry.ts";

const capture = (w: number, h: number, dpr: number): ShotCapture => ({ viewport: { w, h }, dpr, fold: h, cut: null, hidden: null });
const shot = (id: string, width: number, height: number, cap: ShotCapture | null = null) => ({ id, width, height, capture: cap }) as Shot;

test("one shot keeps the card it had before devices", () => {
  const desk = shotGeo("desk", { w: 1440, h: 900 });
  assert.equal(desk.width, DESK_NODE_W);
  assert.deepEqual(desk.shot, { x: 11, y: 93, w: 498, h: 311 });
  assert.equal(desk.height, 58 + 20 + 2 + 24 + 311);
  assert.equal(desk.cols.length, 1);
  assert.equal(desk.cols[0].folds, false);
  const phone = shotGeo("phone", { w: 390, h: 844 });
  assert.equal(phone.width, PHONE_NODE_W);
  assert.deepEqual(phone.shot, { x: 17, y: 75, w: 230, h: 498 });
});

test("a tall shot is folded at the frame's ratio and unfolds to its whole height", () => {
  const folded = shotGeo("desk", { w: 1280, h: 7200 });
  assert.equal(folded.shot.h, Math.round(498 * 1.6));
  assert.equal(Math.round(folded.pageH), Math.round((498 * 7200) / 1280));
  assert.equal(folded.cols[0].folds, true);
  assert.equal(belowFold(folded.cols[0], 50), true);
  assert.equal(belowFold(folded.cols[0], 10), false);
  assert.equal(cropY(folded, 90), folded.shot.h, "kept inside the fold");
  const open = shotGeo("desk", { w: 1280, h: 7200 }, { open: true });
  assert.equal(open.shot.h, Math.round(open.pageH));
  assert.equal(open.height - folded.height, open.shot.h - folded.shot.h);
  // Nothing to unfold: open changes nothing.
  assert.deepEqual(shotGeo("desk", { w: 1440, h: 900 }, { open: true }).shot, shotGeo("desk", { w: 1440, h: 900 }).shot);
});

test("device columns share one CSS-px scale, tops aligned, widest first", () => {
  const geo = multiGeo([
    { column: { id: "desktop", stored: "" }, natural: { w: 1280, h: 720 }, cssW: 1280 },
    { column: { id: "mobile", stored: "mobile" }, natural: { w: 1082, h: 2203 }, cssW: 412 },
  ]);
  const [desk, mobile] = geo.cols;
  assert.equal(desk.shot.w, 498);
  assert.equal(mobile.shot.w, Math.round((412 * 498) / 1280));
  assert.equal(desk.shot.y, mobile.shot.y, "tops aligned");
  assert.equal(mobile.shot.x, desk.shot.x + desk.shot.w + 2 + 12);
  assert.equal(geo.width, 10 + (498 + 2) + 12 + (mobile.shot.w + 2) + 10);
  assert.equal(geo.height, 58 + 20 + 2 + 24 + Math.max(desk.shot.h, mobile.shot.h));
  assert.equal(geo.shot, desk.shot);
  // One desktop column is as wide as the desk card.
  assert.equal(multiGeo([{ column: { id: "desktop", stored: "" }, natural: { w: 1280, h: 720 }, cssW: 1280 }]).width, DESK_NODE_W);
});

test("device columns fold at the same CSS height", () => {
  const inputs = [
    { column: { id: "desktop", stored: "" }, natural: { w: 1280, h: 7200 }, cssW: 1280 },
    { column: { id: "mobile", stored: "mobile" }, natural: { w: 412, h: 8390 }, cssW: 412 },
  ];
  const geo = multiGeo(inputs);
  assert.equal(geo.cols[0].shot.h, geo.cols[1].shot.h);
  assert.equal(geo.cols.every((c) => c.folds), true);
  const open = multiGeo(inputs, { open: true });
  assert.equal(open.cols[1].shot.h, Math.round(open.cols[1].pageH));
  assert.equal(open.height, 58 + 20 + 2 + 24 + open.cols[1].shot.h);
});

test("a screen's card: the fixed card on the primary device, columns for several devices", () => {
  const desk = shot("d", 2560, 1440, capture(1280, 720, 2));
  const mob = shot("m", 1082, 2203, capture(412, 839, 2.625));
  const s = { current: desk, devices: { mobile: { current: mob, versions: 1, candidates: [], stale: false } } } as unknown as BoardScreen;
  const app = { platform: "web" as const };
  const one = screenGeo(s, app, [{ id: "desktop", stored: "" }]);
  assert.equal(one.width, DESK_NODE_W);
  assert.equal(one.cols[0].device, "desktop");
  const two = screenGeo(s, app, [
    { id: "desktop", stored: "" },
    { id: "tablet", stored: "tablet" },
    { id: "mobile", stored: "mobile" },
  ]);
  assert.deepEqual(two.cols.map((c) => c.shot.w), [498, Math.round((800 * 498) / 1280), Math.round((412 * 498) / 1280)]);
  assert.equal(colOf(two, "mobile").device, "mobile");
  assert.equal(colOf(two, "watch").device, "desktop", "falls back to the first column");
  assert.equal(colOf(two, null).stored, "");
});

test("a shot's CSS width: its capture, else the preset, else its pixels", () => {
  assert.equal(cssWidth(shot("a", 2560, 100, capture(1280, 720, 2)), "desktop"), 1280);
  assert.equal(cssWidth(shot("a", 2880, 100), "desktop"), 1280);
  assert.equal(cssWidth(shot("a", 1500, 100), "kiosk"), 1500);
  assert.equal(cssWidth(null, "mobile"), 412);
});

test("only a web capture longer than its first screen is a full page (phone shots stay fitted in the viewer)", () => {
  assert.equal(isFullPage(shot("a", 2560, 9000, capture(1280, 720, 2))), true);
  assert.equal(isFullPage(shot("a", 2560, 1440, capture(1280, 720, 2))), false, "a viewport shot: the fold is the page");
  assert.equal(isFullPage(shot("a", 2560, 9000, { ...capture(1280, 720, 2), fold: null })), false, "an older map without the fold");
  assert.equal(isFullPage(shot("a", 1080, 2400)), false, "a 20:9 Android screenshot");
  assert.equal(isFullPage(shot("a", 1440, 3200)), false);
});
