// The image route's variants (?w= scaled, ?fold= cut at the top) and the decoded-image cache, bounded in bytes.
import assert from "node:assert/strict";
import { readFileSync } from "node:fs";
import { Writable } from "node:stream";
import { test } from "node:test";
import { PNG } from "pngjs";
import type { RequestCtx } from "../../../src/core/context.ts";
import { ImageStore, encodePng } from "../../../src/board/images.ts";
import { registerBoardRoutes, type RouteDeps } from "../../../src/board/routes.ts";
import { createTestCtx, solidPng } from "../../helpers/ctx.ts";
import { FakeRouter, OWNER_VIEWER, insertProject, rejectsWith, requestCtx, type Fixture } from "../comments/fixtures.ts";

const RED = [255, 0, 0, 255];
const BLUE = [0, 0, 255, 255];

/** 40 x 100 px: red on top (rows 0..59), blue below. */
async function twoTone(): Promise<Buffer> {
  const data = Buffer.alloc(40 * 100 * 4);
  for (let i = 0; i < 40 * 100; i++) data.set(i < 40 * 60 ? RED : BLUE, i * 4);
  return encodePng({ width: 40, height: 100, data });
}

const read = (png: Buffer) => PNG.sync.read(png);
const px = (img: PNG, x: number, y: number) => [...img.data.subarray((y * img.width + x) * 4, (y * img.width + x) * 4 + 4)];

test("a variant is the image cut to its top rows and scaled down by a whole factor; nothing asked is the original", async () => {
  const ctx = createTestCtx();
  try {
    const images = new ImageStore(ctx.home);
    const { hash } = await images.store("p1", await twoTone());
    const original = images.imagePath("p1", hash);
    assert.equal(await images.variant("p1", hash, {}), original);
    assert.equal(await images.variant("p1", hash, { width: 40, fold: 100 }), original, "as wide and as tall as it is");
    assert.equal(await images.variant("p1", hash, { width: 4000, fold: 5000 }), original, "never scaled up or padded");

    const narrow = read(readFileSync(await images.variant("p1", hash, { width: 10 })));
    assert.deepEqual([narrow.width, narrow.height], [10, 25]);
    assert.deepEqual(px(narrow, 5, 2), RED);
    assert.deepEqual(px(narrow, 5, 20), BLUE);

    const fold = read(readFileSync(await images.variant("p1", hash, { fold: 50 })));
    assert.deepEqual([fold.width, fold.height], [40, 50]);
    assert.deepEqual(px(fold, 0, 49), RED, "only the top 50 rows");

    // 13 px wide asks for a factor of 4 (10 px): the same file as 10 px.
    const both = await images.variant("p1", hash, { width: 13, fold: 80 });
    assert.equal(both, await images.variant("p1", hash, { width: 10, fold: 80 }));
    const img = read(readFileSync(both));
    assert.deepEqual([img.width, img.height], [10, 20]);
    assert.deepEqual(px(img, 5, 19), BLUE);
  } finally {
    ctx.cleanup();
  }
});

test("the decoded-image cache stays under its byte bound, keeping the most recently used", async () => {
  const ctx = createTestCtx();
  try {
    // Each image decodes to 40 x 100 x 4 = 16,000 bytes; room for two.
    const images = new ImageStore(ctx.home, { decodeCacheBytes: 40_000 });
    const hashes: string[] = [];
    for (const shade of [10, 20, 30]) hashes.push((await images.store("p1", solidPng(40, 100, [shade, 0, 0, 255]))).hash);
    const a = await images.decode("p1", hashes[0]);
    const b = await images.decode("p1", hashes[1]);
    assert.equal(images.decodedCacheBytes, 32_000);
    // Using the first again makes the second the oldest: it goes when the third comes.
    assert.equal(await images.decode("p1", hashes[0]), a);
    await images.decode("p1", hashes[2]);
    assert.equal(images.decodedCacheBytes, 32_000);
    assert.equal(await images.decode("p1", hashes[0]), a, "still cached");
    assert.notEqual(await images.decode("p1", hashes[1]), b, "decoded again");

    // An image larger than the whole bound is decoded for the caller and not kept.
    const tiny = new ImageStore(ctx.home, { decodeCacheBytes: 1000 });
    const img = await tiny.decode("p1", hashes[0]);
    assert.equal(img.width, 40);
    assert.equal(tiny.decodedCacheBytes, 0);
  } finally {
    ctx.cleanup();
  }
});

/** A response that keeps what the route writes. */
function fakeResponse(): { res: RequestCtx["res"]; done: Promise<void>; status: () => number; headers: () => Record<string, string>; body: () => Buffer } {
  let status = 0;
  let headers: Record<string, string> = {};
  const chunks: Buffer[] = [];
  let finish!: () => void;
  const done = new Promise<void>((resolve) => (finish = resolve));
  const res = new Writable({
    write(chunk, _enc, cb) {
      chunks.push(Buffer.from(chunk));
      cb();
    },
  });
  res.on("finish", finish);
  Object.assign(res, {
    writeHead(code: number, h: Record<string, string>) {
      status = code;
      headers = h;
      return res;
    },
  });
  return { res: res as unknown as RequestCtx["res"], done, status: () => status, headers: () => headers, body: () => Buffer.concat(chunks) };
}

test("GET /images/:file?w=&fold= serves the scaled top of the image; bad sizes are refused", async () => {
  const ctx = createTestCtx();
  try {
    insertProject(ctx, "p1", "demo");
    const images = new ImageStore(ctx.home);
    const { hash } = await images.store("p1", await twoTone());
    const router = new FakeRouter();
    registerBoardRoutes(router, { ctx, images } as unknown as RouteDeps);
    const route = router.route("GET", "/api/p/:project/images/:file");
    assert.equal(route.access, "viewer");
    const fixture = { ctx, projectId: "p1" } as unknown as Fixture;
    const get = async (query: Record<string, string>) => {
      const out = fakeResponse();
      const rc = { ...requestCtx(fixture, { viewer: OWNER_VIEWER, params: { file: `${hash}.png` }, query }), res: out.res };
      await route.handler(rc);
      await out.done;
      return out;
    };

    const whole = await get({});
    assert.equal(whole.status(), 200);
    assert.deepEqual([read(whole.body()).width, read(whole.body()).height], [40, 100]);

    const card = await get({ w: "20", fold: "60" });
    assert.equal(card.status(), 200);
    assert.equal(card.headers()["content-type"], "image/png");
    assert.match(card.headers()["cache-control"], /immutable/);
    assert.notEqual(card.headers().etag, whole.headers().etag);
    const img = read(card.body());
    assert.deepEqual([img.width, img.height], [20, 30]);
    assert.deepEqual(px(img, 10, 29), RED, "the fold is all red");

    for (const bad of [{ w: "0" }, { w: "wide" }, { fold: "-5" }, { w: "1.5" }, { w: "99999" }] as Record<string, string>[]) {
      await rejectsWith(async () => route.handler(requestCtx(fixture, { viewer: OWNER_VIEWER, params: { file: `${hash}.png` }, query: bad })), 400);
    }
    await rejectsWith(async () => route.handler(requestCtx(fixture, { viewer: OWNER_VIEWER, params: { file: `${"c".repeat(64)}.png` }, query: { w: "20" } })), 404);
  } finally {
    ctx.cleanup();
  }
});
