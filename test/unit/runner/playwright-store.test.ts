import assert from "node:assert/strict";
import { mkdirSync, mkdtempSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { describe, it } from "node:test";
import type { AppConfig } from "../../../src/shared/config.ts";
import { findPlaywrightConfig, wrapperConfigSource } from "../../../src/runner/playwright.ts";

function repoWithConfig(): { repo: string; store: string } {
  const root = mkdtempSync(join(tmpdir(), "vibeboard-pw-store-"));
  const repo = join(root, "repo");
  const store = join(root, "home", "flows", "tour");
  mkdirSync(join(repo, "e2e", "specs"), { recursive: true });
  mkdirSync(store, { recursive: true });
  writeFileSync(join(repo, "playwright.config.ts"), "export default { testDir: './e2e/specs' };\n");
  return { repo, store };
}

const storeApp = (store: string): AppConfig => ({ title: "Tour", platform: "web", runner: "playwright", flowsDir: "vibeboard-store/tour", flowStore: store }) as AppConfig;

describe("Playwright flow-store apps", () => {
  it("prefer a config in the store folder, else borrow the repo's", () => {
    const { repo, store } = repoWithConfig();
    assert.equal(findPlaywrightConfig(repo, storeApp(store)), join(repo, "playwright.config.ts"));
    writeFileSync(join(store, "playwright.config.ts"), "export default {};\n");
    assert.equal(findPlaywrightConfig(repo, storeApp(store)), join(store, "playwright.config.ts"));
  });

  it("run the store folder, not the borrowed config's testDir (projects too)", () => {
    const { repo, store } = repoWithConfig();
    const src = wrapperConfigSource({ repoConfig: join(repo, "playwright.config.ts"), defaultTestDir: store, testDir: store, baseURL: null, outputDir: "/tmp/pw", reportFile: "/tmp/r.json", runId: "run_1" });
    assert.match(src, new RegExp(`testDir: ${JSON.stringify(store).replace(/[/\\]/g, "\\$&")},`));
    assert.doesNotMatch(src, /testDir: abs\(base\.testDir/);
    assert.match(src, new RegExp(`testDir: ${JSON.stringify(store).replace(/[/\\]/g, "\\$&")}, testMatch: "[^"]+", testIgnore: undefined, use: withBase`));
    // The repo's testMatch (e2e/**) would hide the store specs.
    assert.match(src, /^  testMatch: "\*\*\/\*\.@\(spec\|test\)/m);
  });

  it("leave repo apps on the repo config's testDir", () => {
    const { repo } = repoWithConfig();
    const src = wrapperConfigSource({ repoConfig: join(repo, "playwright.config.ts"), defaultTestDir: join(repo, "e2e"), baseURL: null, outputDir: "/tmp/pw", reportFile: "/tmp/r.json", runId: "run_1" });
    assert.match(src, /testDir: abs\(base\.testDir \?\? configDir\)/);
  });
});
