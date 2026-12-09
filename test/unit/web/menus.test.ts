// The board's right-click menus (web/src/board/menus.ts): what the owner and guests are offered on a screen card and
// on the empty board, the links they copy and share, and new items' sizes.
import assert from "node:assert/strict";
import { test } from "node:test";
import { boardActions, centredAt, imageItemSize, resizeKeepingRatio, screenActions, screenPath, shareUrl, textItemSize } from "../../../web/src/board/menus.ts";

const OWNER = { owner: true, canComment: true, readOnly: false, onBoard: true, hasShot: true, hasMap: true, canCapture: true };
const GUEST = { ...OWNER, owner: false, canCapture: false };

test("the owner's screen menu: open, share and copy, comment and compare, code, capture", () => {
  assert.deepEqual(screenActions(OWNER), ["open", "url", "copy-route", "|", "share", "copy-link", "copy-image", "full-size", "|", "comment", "compare", "|", "code", "components", "|", "recapture", "hide"]);
  // Time travel: nothing that writes; no shot: nothing to copy or inspect.
  assert.deepEqual(screenActions({ ...OWNER, readOnly: true }), ["open", "url", "copy-route", "|", "copy-link", "copy-image", "full-size", "|", "compare", "|", "code", "components"]);
  assert.deepEqual(screenActions({ ...OWNER, hasShot: false, hasMap: false, canCapture: false }), ["open", "url", "copy-route", "|", "share", "copy-link", "|", "comment", "compare"]);
  // The viewer's "…": no board actions.
  assert.deepEqual(screenActions({ ...OWNER, onBoard: false }), ["open", "url", "copy-route", "|", "share", "copy-link", "copy-image", "full-size", "|", "code"]);
});

test("a guest's screen menu has nothing about code, captures, testing or sharing", () => {
  const guest = screenActions(GUEST);
  assert.deepEqual(guest, ["copy-link", "copy-image", "full-size", "|", "comment", "compare"]);
  for (const owned of ["open", "url", "copy-route", "share", "code", "components", "recapture", "hide"]) assert.ok(!guest.includes(owned as never), owned);
  assert.deepEqual(screenActions({ ...GUEST, canComment: false }), ["copy-link", "copy-image", "full-size", "|", "compare"]);
});

test("the board menu: items and paste for the owner, a note for commenters, recapture, fit for everyone", () => {
  const base = { owner: true, canComment: true, readOnly: false, work: false, canCapture: true };
  assert.deepEqual(boardActions(base), ["image", "text", "sticky", "label", "paste", "|", "annotate", "|", "note", "|", "recapture-all", "|", "fit"]);
  assert.deepEqual(boardActions({ ...base, work: true }), ["recapture-all", "|", "fit"]);
  assert.deepEqual(boardActions({ ...base, readOnly: true }), ["fit"]);
  assert.deepEqual(boardActions({ ...base, owner: false, canCapture: false }), ["note", "|", "fit"]);
  assert.deepEqual(boardActions({ ...base, owner: false, canComment: false, canCapture: false }), ["fit"]);
});

test("links: the board on the screen, a page's board, and a guest link that lands there", () => {
  assert.equal(screenPath("demo", null, "checkout"), "/p/demo/board?screen=checkout");
  assert.equal(screenPath("demo", { kind: "explore", slug: "main", base: true }, "a b"), "/p/demo/board?screen=a%20b");
  assert.equal(screenPath("demo", { kind: "work", slug: "issue-12" }, "cart"), "/p/demo/work/issue-12?screen=cart");
  assert.equal(shareUrl("https://x.example/g/tok", "/p/demo/board?screen=cart"), "https://x.example/g/tok?to=%2Fp%2Fdemo%2Fboard%3Fscreen%3Dcart");
});

test("sizes: text by its lines, images scaled to fit, centred on the click, resized keeping the ratio", () => {
  assert.deepEqual(textItemSize("sticky", "anything"), { w: 220, h: 220 });
  assert.deepEqual(textItemSize("text", "hi"), { w: 200, h: 80 });
  assert.deepEqual(textItemSize("text", "a".repeat(100)), { w: 640, h: 80 });
  assert.equal(textItemSize("text", "a\nb\nc\nd").h, 120);
  assert.deepEqual(textItemSize("label", "Checkout"), { w: 240, h: 80 });
  assert.deepEqual(imageItemSize(1280, 800), { w: 640, h: 400 });
  assert.deepEqual(imageItemSize(100, 50), { w: 100, h: 50 });
  assert.deepEqual(imageItemSize(null, null), { w: 480, h: 320 });
  assert.deepEqual(centredAt({ x: 100, y: 100 }, { w: 40, h: 20 }), { x: 80, y: 90 });
  assert.deepEqual(resizeKeepingRatio({ w: 200, h: 100 }, 100), { w: 300, h: 150 });
  assert.deepEqual(resizeKeepingRatio({ w: 200, h: 100 }, -1000), { w: 40, h: 40 });
});
