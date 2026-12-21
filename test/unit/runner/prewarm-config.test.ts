// A station is prepared with the checkout's own vibeboard.config.json (checkoutConfig in src/runner/prewarm.ts).
import assert from "node:assert/strict";
import { mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { test } from "node:test";
import { checkoutConfig } from "../../../src/runner/prewarm.ts";
import type { VibeBoardConfig } from "../../../src/shared/config.ts";

const project = { apps: {}, worktree: { install: "pnpm install" } } as unknown as VibeBoardConfig;

test("a thread's fixed install command is used for its station before the try is applied", () => {
  const dir = mkdtempSync(join(tmpdir(), "vibeboard-prewarm-"));
  try {
    writeFileSync(join(dir, "vibeboard.config.json"), JSON.stringify({ version: 1, apps: { web: { platform: "web", runner: "playwright", flowsDir: "e2e", inputs: ["src/**"] } }, worktree: { install: "npx -y pnpm@12.3.4 install" } }));
    assert.equal(checkoutConfig(dir, project).worktree?.install, "npx -y pnpm@12.3.4 install");
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
});

test("a checkout without a config, or with a broken one, uses the project's config", () => {
  const dir = mkdtempSync(join(tmpdir(), "vibeboard-prewarm-"));
  try {
    assert.equal(checkoutConfig(dir, project), project);
    writeFileSync(join(dir, "vibeboard.config.json"), "{ not json");
    assert.equal(checkoutConfig(dir, project), project);
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
});
