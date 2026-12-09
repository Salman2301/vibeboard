import assert from "node:assert/strict";
import { mkdirSync, mkdtempSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { test } from "node:test";
import { playwrightBin, specFilter } from "../../../src/runner/playwright.ts";

test("specFilter matches the spec by its path, with or without a resolved symlink, and nothing else", () => {
  const re = new RegExp(specFilter("/tmp/store/web/a(1).spec.ts"), "gi");
  assert.equal(re.test("/tmp/store/web/a(1).spec.ts"), true);
  re.lastIndex = 0;
  assert.equal(re.test("/private/tmp/store/web/a(1).spec.ts"), true);
  re.lastIndex = 0;
  assert.equal(re.test("/tmp/store/web/a(1).spec.tsx"), false);
  re.lastIndex = 0;
  assert.equal(re.test("/tmp/store/web/xa(1)Xspec.ts"), false);
});

test("a checkout with its own Playwright uses it; one without gets vibeboard's and the bridge", () => {
  const withOwn = mkdtempSync(join(tmpdir(), "vibeboard-pw-own-"));
  mkdirSync(join(withOwn, "node_modules", ".bin"), { recursive: true });
  writeFileSync(join(withOwn, "node_modules", ".bin", "playwright"), "");
  const own = playwrightBin(join(withOwn));
  assert.equal(own.file, join(withOwn, "node_modules", ".bin", "playwright"));
  assert.deepEqual(own.env, {});

  const without = mkdtempSync(join(tmpdir(), "vibeboard-pw-none-"));
  const fallback = playwrightBin(without);
  assert.match(fallback.file, /node_modules\/\.bin\/playwright$/);
  assert.match(fallback.env.NODE_OPTIONS, /--import=file:.*pw-bridge\.mjs/);
  assert.match(fallback.env.NODE_PATH, /node_modules$/);
  // Without vibeboard's own copy either: npx, which refuses to install anything.
  assert.deepEqual(playwrightBin(without, join(without, "missing")).prefix, ["--no", "playwright"]);
});
