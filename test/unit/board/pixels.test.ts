// The WebAssembly pixel core (native/pixels) against the JavaScript it replaced: pixelmatch's counts and pictures, and
// pngjs's pixels, on random images. A count that differs would make or miss a screen version.
import assert from "node:assert/strict";
import { test } from "node:test";
import pixelmatch from "pixelmatch";
import { PNG } from "pngjs";
import { runPixels } from "../../../src/board/pixel-pool.ts";
import { compare, decode, downscale, encode, type Decoded } from "../../../src/board/pixels.ts";

/** A small seeded generator (mulberry32): a failing case can be run again. */
function random(seed: number): () => number {
  return () => {
    seed = (seed + 0x6d2b79f5) | 0;
    let t = Math.imul(seed ^ (seed >>> 15), 1 | seed);
    t = (t + Math.imul(t ^ (t >>> 7), 61 | t)) ^ t;
    return ((t ^ (t >>> 14)) >>> 0) / 4294967296;
  };
}

/** Screen-like pixels: flat blocks, soft edges, some noise, dark parts; see-through ones when `alpha`. */
function picture(rnd: () => number, width: number, height: number, alpha: boolean): Decoded {
  const data = Buffer.alloc(width * height * 4, 255);
  for (let n = 0; n < 12; n++) {
    const [x0, y0] = [Math.floor(rnd() * width), Math.floor(rnd() * height)];
    const [w, h] = [1 + Math.floor(rnd() * width), 1 + Math.floor(rnd() * height)];
    const dark = rnd() < 0.4 ? 12 : 256;
    const colour = [0, 1, 2].map(() => Math.floor(rnd() * dark));
    const a = alpha && rnd() < 0.5 ? Math.floor(rnd() * 256) : 255;
    const noise = rnd() < 0.3 ? 40 : 0;
    for (let y = y0; y < Math.min(height, y0 + h); y++)
      for (let x = x0; x < Math.min(width, x0 + w); x++) {
        const edge = x === x0 || y === y0 ? 0.5 : 1;
        const i = (y * width + x) * 4;
        for (let c = 0; c < 3; c++) data[i + c] = Math.max(0, Math.min(255, Math.round(data[i + c] * (1 - edge) + colour[c] * edge + (rnd() - 0.5) * noise)));
        data[i + 3] = a;
      }
  }
  return { width, height, data };
}

/** A copy with some of it changed: a shifted block, a nudged colour, single pixels. */
function changed(rnd: () => number, img: Decoded): Decoded {
  const data = Buffer.from(img.data);
  for (let n = 0; n < 6; n++) {
    const at = Math.floor(rnd() * (data.length / 4)) * 4;
    const size = Math.min(data.length - at, 4 * Math.floor(rnd() * 90));
    if (rnd() < 0.5) data.copyWithin(at, Math.max(0, at - 4), Math.max(0, at - 4) + size);
    else for (let i = at; i < at + size; i++) data[i] = Math.max(0, Math.min(255, data[i] + Math.round((rnd() - 0.5) * 60)));
  }
  return { ...img, data };
}

test("a comparison equals pixelmatch's, count and picture, on random images, masks and thresholds", () => {
  let differing = 0;
  for (let seed = 1; seed <= 300; seed++) {
    const rnd = random(seed);
    const [w, h] = [1 + Math.floor(rnd() * 70), 1 + Math.floor(rnd() * 50)];
    const a = picture(rnd, w, h, seed % 3 === 0);
    const b = seed % 10 === 0 ? { ...a, data: Buffer.from(a.data) } : changed(rnd, a);
    const mask = seed % 4 === 0 ? Uint8Array.from({ length: w * h }, () => (rnd() < 0.3 ? 1 : 0)) : undefined;
    const threshold = [0.02, 0.1, 0.3][seed % 3];
    const wanted = pixelmatch(a.data, b.data, null, w, h, { threshold, ignoreMask: mask });
    assert.equal(compare(a, b, { threshold, mask }).count, wanted, `count, seed ${seed} (${w}x${h})`);
    const drawn = Buffer.alloc(w * h * 4);
    pixelmatch(a.data, b.data, drawn, w, h, { threshold, ignoreMask: mask, alpha: 0.2 });
    const got = compare(a, b, { threshold, mask, picture: 0.2 });
    assert.equal(got.count, wanted);
    assert.ok(drawn.equals(got.picture as Buffer), `picture, seed ${seed}`);
    if (wanted > 0) differing++;
  }
  assert.ok(differing > 150, `most cases must differ to mean anything (${differing})`);
});

test("decoding equals pngjs's for every row filter, with and without alpha, and for the kinds only pngjs reads", () => {
  for (let seed = 1; seed <= 60; seed++) {
    const rnd = random(seed);
    const img = picture(rnd, 1 + Math.floor(rnd() * 60), 1 + Math.floor(rnd() * 40), seed % 2 === 0);
    const png = new PNG({ width: img.width, height: img.height });
    img.data.copy(png.data);
    for (const filterType of [0, 1, 2, 3, 4, -1]) {
      for (const colorType of [2, 6, 0] as const) {
        const bytes = PNG.sync.write(png, { filterType, colorType });
        const got = decode(bytes);
        assert.deepEqual([got.width, got.height], [img.width, img.height]);
        assert.ok(got.data.equals(PNG.sync.read(bytes).data), `seed ${seed}, filter ${filterType}, colour type ${colorType}`);
      }
    }
  }
});

test("encoding keeps every pixel, and pngjs reads it back", () => {
  for (let seed = 1; seed <= 60; seed++) {
    const rnd = random(seed);
    const img = picture(rnd, 1 + Math.floor(rnd() * 60), 1 + Math.floor(rnd() * 40), seed % 2 === 0);
    const bytes = encode(img);
    assert.ok(PNG.sync.read(bytes).data.equals(img.data), `seed ${seed}`);
    assert.ok(decode(bytes).data.equals(img.data), `seed ${seed}`);
  }
});

test("scaling down averages whole blocks, rounded half up", () => {
  for (let seed = 1; seed <= 60; seed++) {
    const rnd = random(seed);
    const factor = 1 + Math.floor(rnd() * 6);
    const img = picture(rnd, factor + Math.floor(rnd() * 60), factor + Math.floor(rnd() * 40), true);
    const out = downscale(img, factor);
    for (let y = 0; y < out.height; y++)
      for (let x = 0; x < out.width; x++)
        for (let c = 0; c < 4; c++) {
          let sum = 0;
          for (let dy = 0; dy < factor; dy++) for (let dx = 0; dx < factor; dx++) sum += img.data[((y * factor + dy) * img.width + x * factor + dx) * 4 + c];
          assert.equal(out.data[(y * out.width + x) * 4 + c], Math.round(sum / (factor * factor)), `seed ${seed}`);
        }
  }
  // Narrower than the factor: the pixels there are, never what is past them.
  assert.deepEqual([...downscale({ width: 1, height: 3, data: Buffer.from([10, 0, 0, 255, 20, 0, 0, 255, 30, 0, 0, 255]) }, 4).data], [20, 0, 0, 255]);
});

test("a damaged PNG is refused, and the next job still works", async () => {
  const good = encode({ width: 8, height: 8, data: Buffer.alloc(256, 200) });
  const cut = good.subarray(0, good.length - 20);
  assert.throws(() => decode(Buffer.from(cut)));
  assert.throws(() => decode(Buffer.from("not a png at all, not even close")), /not a PNG/);
  assert.equal(decode(good).data[0], 200);
  await assert.rejects(runPixels({ op: "percent", a: "/nowhere/a.png", b: "/nowhere/b.png", threshold: 0.1, masks: [] }), { code: "ENOENT" });
});
