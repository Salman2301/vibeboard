// Shot images at their shown size (web/src/board/shotImage.ts): ?w= by whole factors the daemon caches,
// ?fold= in steps, and the original when nothing would change.
import assert from "node:assert/strict";
import { test } from "node:test";
import { FOLD_STEP, scaledUrl, thumbUrl } from "../../../web/src/board/shotImage.ts";

const url = "/api/p/demo/images/abc.png";

test("the original when it is not much bigger than shown", () => {
  assert.equal(scaledUrl({ url, width: 1280, height: 720 }, { width: 498 }), url);
  assert.equal(scaledUrl({ url, width: 1280, height: 720 }, { width: 498, rows: 2000 }), url, "a fold taller than the image");
});

test("a whole factor smaller, never below the asked size", () => {
  const out = new URL(scaledUrl({ url, width: 2560, height: 1440 }, { width: 300 }), "http://x");
  // 300 css px at 2x = 600 px: a factor of 4 (640 px wide), not 5 (512 px).
  assert.equal(out.searchParams.get("w"), "640");
  assert.equal(Math.ceil(2560 / Number(out.searchParams.get("w"))), 4, "the daemon's factor");
  assert.equal(out.searchParams.get("fold"), null);
});

test("the fold is rounded up to a step so variants are shared", () => {
  const out = new URL(scaledUrl({ url, width: 1082, height: 22_000 }, { width: 160, rows: 1300 }), "http://x");
  assert.equal(out.searchParams.get("fold"), String(3 * FOLD_STEP));
  assert.equal(out.searchParams.get("w"), "361");
});

test("thumbnails crop the top at a ratio of their width", () => {
  const out = new URL(thumbUrl({ url, width: 1170, height: 25_000 }, 48, 2), "http://x");
  assert.equal(out.searchParams.get("fold"), String(5 * FOLD_STEP));
  assert.ok(Number(out.searchParams.get("w")) >= 96);
  assert.equal(thumbUrl({ url: `${url}?x=1`, width: 4000, height: 100 }, 100).startsWith(`${url}?x=1&w=`), true);
});
