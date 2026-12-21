// Only specs that use vibeboard's helper are flows: a repo's other Playwright tests (no shot(), no import of the
// helper) are skipped and logged as "not a vibeboard flow", while vibeboard's own e2e flows and the demo's stay.
import assert from "node:assert/strict";
import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { test } from "node:test";
import { discoverAll, isVibeboardSpec } from "../../../src/runner/discovery.ts";
import type { AppConfig, VibeBoardConfig } from "../../../src/shared/config.ts";

const web = (flowsDir: string): AppConfig => ({ title: "Web", platform: "web", runner: "playwright", flowsDir, inputs: [] }) as unknown as AppConfig;
const configOf = (flowsDir: string): VibeBoardConfig => ({ version: 1, apps: { web: web(flowsDir) } }) as unknown as VibeBoardConfig;

test("isVibeboardSpec(): a shot() call, an import of the helper, or a helper among its files makes a spec a flow", () => {
  assert.equal(isVibeboardSpec(`await shot(page, testInfo, "home");`), true);
  assert.equal(isVibeboardSpec(`import { signIn } from "./vibeboard.ts";`), true);
  assert.equal(isVibeboardSpec(`import { signIn } from "../vibeboard";`), true);
  assert.equal(isVibeboardSpec(`import { openSetup } from "./setup-page.ts";`, ["e2e/setup-page.ts", "e2e/vibeboard.ts"]), true);
  assert.equal(isVibeboardSpec(`import { expect, test } from "@playwright/test";\ntest("x", async ({ page }) => { await page.screenshot(); });`), false);
  assert.equal(isVibeboardSpec(`import { x } from "./my-vibeboard-utils";`), false);
});

test("discoverAll() skips a repo's plain Playwright tests and logs them as not a vibeboard flow", async () => {
  const root = mkdtempSync(join(tmpdir(), "vb-discover-"));
  try {
    mkdirSync(join(root, "e2e"));
    writeFileSync(join(root, "e2e/vibeboard.ts"), "export async function shot() {}\n");
    writeFileSync(join(root, "e2e/home.spec.ts"), `import { test } from "@playwright/test";\nimport { shot } from "./vibeboard";\ntest("home", async ({ page }, testInfo) => { await shot(page, testInfo, "home"); });\n`);
    writeFileSync(join(root, "e2e/api.spec.ts"), `import { expect, test } from "@playwright/test";\ntest("api", async ({ request }) => { expect((await request.get("/api")).ok()).toBe(true); });\n`);
    const said: string[] = [];
    const flows = await discoverAll(root, configOf("e2e"), { log: (m) => said.push(m) });
    assert.deepEqual(flows.map((f) => f.path), ["e2e/home.spec.ts"]);
    assert.equal(said.length, 1);
    assert.match(said[0], /e2e\/api\.spec\.ts: not a vibeboard flow/);
  } finally {
    rmSync(root, { recursive: true, force: true });
  }
});

test("vibeboard's own e2e flows and the demo's flows are all still discovered", async () => {
  const said: string[] = [];
  const own = await discoverAll(process.cwd(), configOf("e2e"), { log: (m) => said.push(m) });
  for (const name of ["home", "board", "comments", "viewer"]) assert.ok(own.some((f) => f.path === `e2e/${name}.spec.ts`), `e2e/${name}.spec.ts`);
  assert.ok(!said.some((m) => /e2e\/(home|board|comments|viewer)\.spec\.ts/.test(m)), said.join("\n"));
  const demo = await discoverAll(join(process.cwd(), "examples/demo-web"), configOf("e2e"), { log: (m) => said.push(m) });
  assert.deepEqual(demo.map((f) => f.path).sort(), ["e2e/settings.spec.ts", "e2e/sign-in.spec.ts"]);
});
