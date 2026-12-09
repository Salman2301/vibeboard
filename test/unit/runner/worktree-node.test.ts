import assert from "node:assert/strict";
import { chmodSync, mkdirSync, mkdtempSync, writeFileSync } from "node:fs";
import { arch, tmpdir } from "node:os";
import { join } from "node:path";
import { test } from "node:test";
import { nodeBinDir } from "../../../src/runner/worktree.ts";

/** A fake nvm install: an executable `node` that either reports this machine's arch or fails like a wrong-arch build. */
function fakeNode(root: string, version: string, native: boolean): void {
  const bin = join(root, version, "bin");
  mkdirSync(bin, { recursive: true });
  const body = native ? `#!/bin/sh\necho ${arch()}\n` : `#!/bin/sh\necho "bad CPU type in executable" >&2\nexit 1\n`;
  writeFileSync(join(bin, "node"), body);
  chmodSync(join(bin, "node"), 0o755);
}

test("nodeBinDir picks the newest native install of the requested major", async () => {
  const root = mkdtempSync(join(tmpdir(), "vibeboard-nvm-"));
  fakeNode(root, "v22.9.0", true);
  fakeNode(root, "v22.21.1", true);
  fakeNode(root, "v22.22.2", false); // newest, but built for the other architecture
  fakeNode(root, "v23.1.0", true);
  assert.equal(await nodeBinDir("22", root), join(root, "v22.21.1", "bin"));
});

test("nodeBinDir skips a build that does not run here and returns null when none is left", async () => {
  const root = mkdtempSync(join(tmpdir(), "vibeboard-nvm-"));
  fakeNode(root, "v22.2.0", false);
  assert.equal(await nodeBinDir("22", root), null);
  assert.equal(await nodeBinDir("22", join(root, "missing")), null);
});
