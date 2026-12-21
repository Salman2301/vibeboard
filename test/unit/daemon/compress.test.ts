// Compression is for clients past a tunnel: a browser on this machine gets the bytes as they are.
import assert from "node:assert/strict";
import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { createServer, request, type IncomingHttpHeaders } from "node:http";
import type { AddressInfo } from "node:net";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { test } from "node:test";
import { brotliDecompressSync, gunzipSync } from "node:zlib";
import { sendJson } from "../../../src/daemon/server.ts";
import { serveStatic } from "../../../src/daemon/static.ts";

test("answers are compressed through a tunnel and plain on this machine", async () => {
  const root = mkdtempSync(join(tmpdir(), "vibeboard-web-"));
  mkdirSync(join(root, "assets"));
  const script = "export const a = 1;\n".repeat(500);
  writeFileSync(join(root, "assets/app.js"), script);
  writeFileSync(join(root, "index.html"), "<p>small</p>");
  const big = { rows: Array.from({ length: 300 }, (_, i) => ({ i, name: `row ${i}` })) };
  const server = createServer((req, res) => {
    if (req.url === "/api") sendJson(res, 200, big);
    else if (req.url === "/api/small") sendJson(res, 200, { ok: true });
    else void serveStatic(req, res, root, req.url ?? "/");
  });
  await new Promise<void>((r) => server.listen(0, "127.0.0.1", r));
  const { port } = server.address() as AddressInfo;
  const get = (path: string, headers: Record<string, string> = {}, method = "GET") =>
    new Promise<{ status: number; headers: IncomingHttpHeaders; body: Buffer }>((resolve, reject) => {
      const req = request({ port, host: "127.0.0.1", path, method, headers: { "accept-encoding": "gzip, deflate, br", ...headers } }, (res) => {
        const chunks: Buffer[] = [];
        res.on("data", (c) => chunks.push(c)).on("end", () => resolve({ status: res.statusCode ?? 0, headers: res.headers, body: Buffer.concat(chunks) }));
      });
      req.on("error", reject).end();
    });
  const tunnel = { "x-forwarded-for": "203.0.113.9" };
  try {
    assert.equal((await get("/api")).headers["content-encoding"], undefined);
    assert.equal((await get("/assets/app.js")).headers["content-encoding"], undefined);

    const json = await get("/api", tunnel);
    assert.equal(json.headers["content-encoding"], "gzip");
    assert.deepEqual(JSON.parse(gunzipSync(json.body).toString()), big);
    assert.equal((await get("/api/small", tunnel)).headers["content-encoding"], undefined);
    assert.equal((await get("/api", { ...tunnel, "accept-encoding": "gzip;q=0, identity" })).headers["content-encoding"], undefined);

    const js = await get("/assets/app.js", tunnel);
    assert.equal(js.headers["content-encoding"], "br");
    assert.equal(js.headers["content-type"], "text/javascript; charset=utf-8");
    assert.equal(brotliDecompressSync(js.body).toString(), script);
    assert.ok(js.body.length < script.length / 10);
    const head = await get("/assets/app.js", tunnel, "HEAD");
    assert.equal(head.headers["content-length"], String(js.body.length));
    assert.equal(head.body.length, 0);
    assert.equal((await get("/assets/app.js", { ...tunnel, "if-none-match": String(js.headers.etag) })).status, 304);
    assert.equal((await get("/some/route", tunnel)).body.toString(), "<p>small</p>");
  } finally {
    server.close();
    rmSync(root, { recursive: true, force: true });
  }
});
