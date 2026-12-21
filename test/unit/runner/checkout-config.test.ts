// A thread's checkout runs with its own vibeboard.config.json, so a try that fixes the start command, the install or
// localEnv is captured with that fix; the main checkout and the owner's worktrees keep the project's config.
import assert from "node:assert/strict";
import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { test } from "node:test";
import { checkoutConfig } from "../../../src/runner/execute.ts";
import type { VibeBoardConfig } from "../../../src/shared/config.ts";
import type { Project } from "../../../src/shared/types.ts";

const base = (start: string, extra: Partial<VibeBoardConfig> = {}): VibeBoardConfig =>
  ({ version: 1, name: "app", baseBranch: "main", apps: { web: { title: "Web", platform: "web", runner: "playwright", flowsDir: "e2e", inputs: ["src/**"], playwright: { service: "web" } } }, services: { web: { start, port: { range: [3000, 3099] }, ready: { url: "http://localhost:${port}/" } } }, ...extra }) as unknown as VibeBoardConfig;

test("a station's own valid config wins over the project's, keeping the project's redact patterns", () => {
  const dir = mkdtempSync(join(tmpdir(), "vibeboard-cfg-"));
  try {
    const home = join(dir, "home");
    const project = { id: "prj_1", root: join(dir, "repo") } as Project;
    const station = join(home, "projects", "prj_1", "warm", "1");
    mkdirSync(station, { recursive: true });
    const mine = base("npm run dev -- --port ${port}", { redact: ["MY_TOKEN"] } as Partial<VibeBoardConfig>);
    writeFileSync(join(station, "vibeboard.config.json"), JSON.stringify(base("node server.js", { redact: ["THEIR_KEY"] } as Partial<VibeBoardConfig>)));
    const got = checkoutConfig(home, project, station, mine);
    assert.equal(got?.services?.web?.start, "node server.js");
    assert.deepEqual(got?.redact, ["MY_TOKEN", "THEIR_KEY"]);

    writeFileSync(join(station, "vibeboard.config.json"), "{ not json");
    assert.equal(checkoutConfig(home, project, station, mine), mine, "a broken config in the try: the project's");

    assert.equal(checkoutConfig(home, project, project.root, mine), mine, "the main checkout");
    const ownersWorktree = join(dir, "elsewhere");
    mkdirSync(ownersWorktree);
    writeFileSync(join(ownersWorktree, "vibeboard.config.json"), JSON.stringify(base("node other.js")));
    assert.equal(checkoutConfig(home, project, ownersWorktree, mine), mine, "the owner's own worktree");
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
});
