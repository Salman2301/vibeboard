// Which file names count as flows: *.test.ts (Playwright's own default) does when it sits in the app's flows folder,
// unit tests elsewhere never do. Whether a spec is a vibeboard flow at all (it calls shot()) is tested separately.
import assert from "node:assert/strict";
import { test } from "node:test";
import { isAppFlow } from "../../../src/runner/discovery.ts";
import type { AppConfig } from "../../../src/shared/config.ts";

const app = (flowsDir: string, include?: string[]): AppConfig => ({ title: "Web", platform: "web", runner: "playwright", flowsDir, inputs: ["app/**"], ...(include ? { include } : {}) }) as AppConfig;

test("Playwright *.test.ts files in the flows folder are flows, as Playwright itself runs them", () => {
  assert.equal(isAppFlow(app("tests/e2e"), "tests/e2e/settings-profile.test.ts"), true);
  assert.equal(isAppFlow(app("tests/e2e"), "tests/e2e/onboarding.spec.ts"), true);
});

test("*.test.ts files outside the flows folder, or anywhere when flows live at the repo root, are not flows", () => {
  assert.equal(isAppFlow(app("tests/e2e"), "app/utils/misc.test.ts"), false);
  assert.equal(isAppFlow(app("."), "app/utils/misc.test.ts"), false, "flowsDir at the root: only *.spec.* files");
  assert.equal(isAppFlow(app("."), "e2e/home.spec.ts"), true);
  assert.equal(isAppFlow(app("tests/e2e", ["**/*.spec.ts"]), "tests/e2e/a.test.ts"), false, "an explicit include wins");
});
