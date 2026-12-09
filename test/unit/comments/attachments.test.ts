import assert from "node:assert/strict";
import { existsSync, readFileSync } from "node:fs";
import { join } from "node:path";
import { afterEach, beforeEach, test } from "node:test";
import { MAX_ATTACHMENT_BYTES, cleanFileName, jpegSize, sniffKind } from "../../../src/comments/attachments.ts";
import { registerCommentRoutes } from "../../../src/comments/routes.ts";
import { sha256 } from "../../../src/core/util.ts";
import type { Attachment } from "../../../src/shared/types.ts";
import { solidPng } from "../../helpers/ctx.ts";
import { FakeRouter, OWNER, OWNER_VIEWER, guestViewer, insertProject, rejectsWith, requestCtx, setup, type Fixture } from "./fixtures.ts";

let f: Fixture;
beforeEach(() => {
  f = setup();
});
afterEach(() => f.cleanup());

const upload = (bytes: Buffer, name = "file", mime = "application/octet-stream") => f.service.addAttachment("p1", { name, mime, bytes });

function jpeg(width: number, height: number): Buffer {
  const app0 = [0xff, 0xe0, 0x00, 0x10, ...Buffer.from("JFIF\0"), 1, 1, 0, 0, 1, 0, 1, 0, 0];
  const sof0 = [0xff, 0xc0, 0x00, 0x11, 0x08, height >> 8, height & 0xff, width >> 8, width & 0xff, 3, 1, 0x22, 0, 2, 0x11, 1, 3, 0x11, 1];
  return Buffer.from([0xff, 0xd8, ...app0, 0xff, 0xff, ...sof0, 0xff, 0xd9]);
}

function gif(width: number, height: number): Buffer {
  const b = Buffer.alloc(16);
  b.write("GIF89a", 0, "latin1");
  b.writeUInt16LE(width, 6);
  b.writeUInt16LE(height, 8);
  return b;
}

function webpX(width: number, height: number): Buffer {
  const b = Buffer.alloc(30);
  b.write("RIFF", 0, "latin1");
  b.writeUInt32LE(22, 4);
  b.write("WEBPVP8X", 8, "latin1");
  b.writeUInt32LE(10, 16);
  b.writeUIntLE(width - 1, 24, 3);
  b.writeUIntLE(height - 1, 27, 3);
  return b;
}

function webpLossless(width: number, height: number): Buffer {
  const b = Buffer.alloc(30);
  b.write("RIFF", 0, "latin1");
  b.writeUInt32LE(22, 4);
  b.write("WEBPVP8L", 8, "latin1");
  b.writeUInt32LE(10, 16);
  b[20] = 0x2f;
  b.writeUInt32LE(((width - 1) | ((height - 1) << 14)) >>> 0, 21);
  return b;
}

test("accepts PNG, JPEG, GIF, WebP and PDF by their bytes, with dimensions", async () => {
  const png = await upload(solidPng(30, 20, [0, 0, 0, 255]), "shot.png", "image/png");
  assert.deepEqual([png.mime, png.width, png.height], ["image/png", 30, 20]);
  const jpg = await upload(jpeg(640, 480), "photo.jpg", "image/jpeg");
  assert.deepEqual([jpg.mime, jpg.width, jpg.height], ["image/jpeg", 640, 480]);
  const animated = await upload(gif(320, 240), "loop.gif");
  assert.deepEqual([animated.mime, animated.width, animated.height], ["image/gif", 320, 240]);
  const extended = await upload(webpX(1000, 3000), "x.webp");
  assert.deepEqual([extended.mime, extended.width, extended.height], ["image/webp", 1000, 3000]);
  const lossless = await upload(webpLossless(17, 9), "l.webp");
  assert.deepEqual([lossless.width, lossless.height], [17, 9]);
  const pdf = await upload(Buffer.from("%PDF-1.7\n%âãÏÓ\n1 0 obj\n<<>>\nendobj\n"), "spec.pdf", "application/pdf");
  assert.deepEqual([pdf.mime, pdf.width, pdf.height], ["application/pdf", null, null]);
  assert.equal(pdf.url, `/api/p/p1/attachments/${pdf.id}`);
});

test("the declared type is ignored: what the bytes are decides", async () => {
  await rejectsWith(upload(Buffer.from("<svg xmlns='http://www.w3.org/2000/svg'><script>alert(1)</script></svg>"), "x.png", "image/png"), 415);
  await rejectsWith(upload(Buffer.from("hello"), "x.txt", "text/plain"), 415);
  const png = await upload(solidPng(2, 2, [1, 2, 3, 255]), "named.pdf", "application/pdf");
  assert.equal(png.mime, "image/png");
});

test("rejects empty, oversized and unreadable files", async () => {
  await rejectsWith(upload(Buffer.alloc(0)), 400);
  const huge = Buffer.alloc(MAX_ATTACHMENT_BYTES + 1);
  Buffer.from([0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a]).copy(huge);
  await rejectsWith(upload(huge), 413);
  const corrupt = Buffer.concat([Buffer.from([0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a]), Buffer.from("not really a png at all, sorry")]);
  await rejectsWith(upload(corrupt), 400);
  await rejectsWith(upload(Buffer.from([0xff, 0xd8, 0xff, 0xd9])), 400);
  // Exactly 20 MB is within the limit.
  const limit = Buffer.alloc(MAX_ATTACHMENT_BYTES, 0x20);
  limit.write("%PDF-1.4", 0, "latin1");
  assert.equal((await upload(limit)).mime, "application/pdf");
});

test("files are stored content-addressed; each upload gets its own id", async () => {
  const bytes = solidPng(4, 4, [9, 9, 9, 255]);
  const a = await upload(bytes, "a.png");
  const b = await upload(bytes, "b.png");
  assert.notEqual(a.id, b.id);
  assert.equal(a.hash, sha256(bytes));
  assert.equal(a.hash, b.hash);
  const path = f.service.attachmentPath("p1", a.id);
  assert.equal(path, join(f.ctx.home, "projects", "p1", "attachments", `${a.hash}.png`));
  assert.equal(f.service.attachmentPath("p1", b.id), path);
  assert.deepEqual(readFileSync(path), bytes);
  insertProject(f.ctx, "p2");
  assert.throws(() => f.service.attachmentPath("p2", a.id), /Unknown attachment/);
});

test("comments carry their attachments; unknown ids are refused", async () => {
  const a = await upload(solidPng(4, 4, [9, 9, 9, 255]), "ref.png");
  const comment = f.service.create("p1", { x: 0, y: 0, text: "like this", attachmentIds: [a.id, a.id] }, OWNER);
  assert.deepEqual(
    comment.attachments.map((x) => x.name),
    ["ref.png"],
  );
  await rejectsWith(() => f.service.create("p1", { x: 0, y: 0, text: "x", attachmentIds: ["att_missing"] }, OWNER), 400);
  insertProject(f.ctx, "p2");
  await rejectsWith(() => f.service.create("p2", { x: 0, y: 0, text: "x", attachmentIds: [a.id] }, OWNER), 400);
});

test("upload route takes the raw body and a percent-encoded x-filename", async () => {
  const router = new FakeRouter();
  registerCommentRoutes(router, f.service);
  const attachment = (await router.route("POST", "/api/p/:project/attachments").handler(
    requestCtx(f, { viewer: guestViewer("g1"), raw: jpeg(10, 20), headers: { "x-filename": encodeURIComponent("my ref ✓.jpg"), "content-type": "image/jpeg" } }),
  )) as Attachment;
  assert.equal(attachment.name, "my ref ✓.jpg");
  assert.equal(attachment.width, 10);
  assert.ok(existsSync(f.service.attachmentPath("p1", attachment.id)));
  const fallback = (await router.route("POST", "/api/p/:project/attachments").handler(requestCtx(f, { viewer: OWNER_VIEWER, raw: gif(1, 1), headers: {} }))) as Attachment;
  assert.equal(fallback.name, "attachment.gif");
});

test("helpers: names lose directories and control characters; JPEG scanning stops at scan data", () => {
  assert.equal(cleanFileName("../../etc/passwd.png", "png"), "passwd.png");
  assert.equal(cleanFileName("C:\\Users\\me\\a\u0000b.jpg", "jpg"), "ab.jpg");
  assert.equal(cleanFileName("   ", "pdf"), "attachment.pdf");
  assert.equal(sniffKind(Buffer.from("GIF87a......")), sniffKind(gif(1, 1)));
  assert.equal(jpegSize(Buffer.from([0xff, 0xd8, 0xff, 0xda, 0x00, 0x02])), null);
});
