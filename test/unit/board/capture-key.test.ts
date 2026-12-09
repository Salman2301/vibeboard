// Capture keys: what goes in the key, and ingest's flaky path only for recaptures under the same capture
// settings (other settings make a new version; legacy shots without a key keep today's behaviour).
import assert from "node:assert/strict";
import { mkdtempSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { test } from "node:test";
import type { IngestInput } from "../../../src/core/context.ts";
import { LEGACY_RUNTIME, captureKey, sameCaptureKey } from "../../../src/runner/capture-key.ts";
import { createBoardFixture, type BoardFixture } from "../../helpers/board.ts";
import { solidPng } from "../../helpers/ctx.ts";

const RED: [number, number, number, number] = [220, 30, 30, 255];
const BLUE: [number, number, number, number] = [30, 30, 220, 255];
const GREEN: [number, number, number, number] = [30, 200, 30, 255];
const FLOW = { path: "e2e/orders.spec.ts", app: "web", name: "Orders", watch: [], roles: [], screens: [{ name: "orders", screenId: "orders", via: null }] };

function pngFile(rgba: [number, number, number, number]): string {
  const path = join(mkdtempSync(join(tmpdir(), "vibeboard-png-")), "shot.png");
  writeFileSync(path, solidPng(8, 8, rgba));
  return path;
}

async function capture(fx: BoardFixture, rgba: [number, number, number, number], key: string | null | undefined) {
  const file: IngestInput["files"][number] = { name: "orders", path: pngFile(rgba) };
  if (key !== undefined) file.captureKey = key;
  return fx.board.ingest({ projectId: fx.project.id, runId: "run_1", app: "web", flowId: FLOW.path, git: await fx.git.state(fx.project.id), trigger: "manual", taskId: null, tainted: false, files: [file] });
}

const keyOf = (fx: BoardFixture, shotId: string): string | null => (fx.ctx.db.prepare("SELECT capture_key FROM shots WHERE id = ?").get(shotId) as { capture_key: string | null }).capture_key;

test("the legacy capture with nothing configured has no key, so shots from before capture keys match it", () => {
  assert.equal(captureKey({ runtime: LEGACY_RUNTIME }), null);
  assert.equal(captureKey({ runtime: LEGACY_RUNTIME, device: null, hide: [" ", ""], maxScreens: null }), null);
  assert.ok(sameCaptureKey(null, undefined));
  assert.ok(!sameCaptureKey(null, "abc"));
});

test("a capture key covers the runtime, the device preset, the hide list and the cap, not their order", () => {
  const base = captureKey({ runtime: 2 });
  assert.match(base ?? "", /^[0-9a-f]{16}$/);
  assert.equal(captureKey({ runtime: 2, hide: [".b", ".a", ".a"] }), captureKey({ runtime: 2, hide: [" .a", ".b"] }));
  assert.equal(
    captureKey({ runtime: 2, device: { viewport: { width: 390, height: 844 }, deviceScaleFactor: 3, isMobile: true } }),
    captureKey({ runtime: 2, device: { isMobile: true, deviceScaleFactor: 3, viewport: { height: 844, width: 390 } } }),
  );
  const keys = [
    base,
    captureKey({ runtime: 3 }),
    captureKey({ runtime: 2, hide: [".devtools"] }),
    captureKey({ runtime: 2, maxScreens: 10 }),
    captureKey({ runtime: 2, device: { viewport: { width: 390, height: 844 }, deviceScaleFactor: 3 } }),
    captureKey({ runtime: 2, device: { viewport: { width: 390, height: 844 }, deviceScaleFactor: 2 } }),
    captureKey({ runtime: LEGACY_RUNTIME, hide: [".devtools"] }),
  ];
  assert.equal(new Set(keys).size, keys.length);
});

test("changed pixels under the same capture settings are flaky; under other settings they are a new version", async () => {
  const fx = await createBoardFixture();
  try {
    await fx.board.syncFlows(fx.project.id, [FLOW]);
    const first = await capture(fx, RED, undefined);
    assert.equal(first.newVersions, 1);
    assert.equal(keyOf(fx, first.shots[0].id), null);

    // Legacy against legacy (no key on either side): today's flaky path.
    const legacy = await capture(fx, BLUE, null);
    assert.deepEqual(legacy.flaky, ["orders"]);
    assert.equal(legacy.newVersions, 0);

    // The same app under a new capture pipeline: a new version, never flaky.
    const piped = await capture(fx, BLUE, "k-two");
    assert.deepEqual(piped.flaky, []);
    assert.equal(piped.newVersions, 1);
    assert.equal(piped.shots[0].version, 2);
    assert.equal(keyOf(fx, piped.shots[0].id), "k-two");

    // Then pixels moving under that same pipeline are flaky again.
    const noise = await capture(fx, GREEN, "k-two");
    assert.deepEqual(noise.flaky, ["orders"]);
    assert.equal(noise.newVersions, 0);
  } finally {
    fx.cleanup();
  }
});

test("a recapture with the same pixels under other settings confirms the version, which takes the new key", async () => {
  const fx = await createBoardFixture();
  try {
    await fx.board.syncFlows(fx.project.id, [FLOW]);
    const first = await capture(fx, RED, undefined);
    const same = await capture(fx, RED, "k-two");
    assert.equal(same.newVersions, 0);
    assert.equal(same.shots[0].id, first.shots[0].id);
    assert.equal(keyOf(fx, first.shots[0].id), "k-two");
    // So the next noise under those settings is flaky, not a version.
    const noise = await capture(fx, BLUE, "k-two");
    assert.deepEqual(noise.flaky, ["orders"]);
  } finally {
    fx.cleanup();
  }
});
