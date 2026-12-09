import assert from "node:assert/strict";
import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { dirname, join } from "node:path";
import { test } from "node:test";
import { discoverAll, parseFlowFile, parseMaestroFlow } from "../../../src/runner/discovery.ts";
import { MAX_STEPS, scanPlaywrightSteps } from "../../../src/runner/steps.ts";
import type { AppConfig, VibeBoardConfig } from "../../../src/shared/config.ts";
import type { FlowStep } from "../../../src/shared/types.ts";

const MOBILE: AppConfig = { title: "Mobile", platform: "ios", runner: "maestro", flowsDir: ".maestro", inputs: [] };
const WEB: AppConfig = { title: "Web", platform: "web", runner: "playwright", flowsDir: "e2e", inputs: [] };

function configWith(apps: Record<string, AppConfig>, map: Record<string, string> = {}): VibeBoardConfig {
  return { version: 1, apps, screens: { map } } as unknown as VibeBoardConfig;
}

/** A temp checkout with these files; removed by the returned cleanup. */
function repoWith(files: Record<string, string>): { root: string; cleanup: () => void } {
  const root = mkdtempSync(join(tmpdir(), "vibeboard-steps-"));
  for (const [path, content] of Object.entries(files)) {
    mkdirSync(dirname(join(root, path)), { recursive: true });
    writeFileSync(join(root, path), content);
  }
  return { root, cleanup: () => rmSync(root, { recursive: true, force: true }) };
}

const brief = (steps: FlowStep[]): string[] => steps.map((s) => `${s.kind}: ${s.label}`);

// ------------------------------------------------------------------ Maestro

const LAUNCH = "appId: com.example.shop\n---\n- launchApp:\n    clearState: true\n- openLink: exp://127.0.0.1:8081\n";
const SIGN_IN = [
  "appId: com.example.shop",
  "---",
  "- tapOn: Email",
  "- inputText: ${EMAIL}",
  "- tapOn: Password",
  "- inputText: ${PASSWORD}",
  '- tapOn: "Sign in"',
  "",
].join("\n");
const OPEN_SETTINGS = ["appId: com.example.shop", "---", "- tapOn: Menu", "- takeScreenshot: menu", '- tapOn: ".*Settings.*"', ""].join("\n");
const SETTINGS_FLOW = [
  "appId: com.example.shop",
  "---",
  "- runFlow: vibeboard/launch.yaml",
  "- runFlow:",
  "    file: subflows/login.yaml",
  "    env:",
  "      EMAIL: ${ADMIN_EMAIL}",
  "      PASSWORD: ${ADMIN_PASSWORD}",
  "- runFlow: subflows/open-settings.yaml",
  "- assertVisible: Notifications",
  "- tapOn: Display name",
  "- inputText: hunter2-secret",
  "- takeScreenshot: settings",
  "",
].join("\n");

function mobileRepo(): { root: string; cleanup: () => void } {
  return repoWith({
    ".maestro/settings.yaml": SETTINGS_FLOW,
    ".maestro/vibeboard/launch.yaml": LAUNCH,
    ".maestro/subflows/login.yaml": SIGN_IN,
    ".maestro/subflows/open-settings.yaml": OPEN_SETTINGS,
  });
}

test("Maestro: the launch helper and a sign-in subflow are one step each, other subflows are inlined with their file", () => {
  const { root, cleanup } = mobileRepo();
  try {
    const flow = parseFlowFile({ root, appId: "mobile", app: MOBILE, config: configWith({ mobile: MOBILE }), repoRelPath: ".maestro/settings.yaml", text: SETTINGS_FLOW });
    assert.deepEqual(brief(flow.steps), [
      "launch: Open the app",
      "sign-in: Sign in as admin",
      'tap: Tap "Menu"',
      "shot: Screenshot menu",
      'tap: Tap "Settings"',
      'assert: See "Notifications"',
      'tap: Tap "Display name"',
      'input: Type into "Display name"',
      "shot: Screenshot settings",
    ]);
    const [launch, signIn, menu, menuShot] = flow.steps;
    assert.deepEqual(launch, { kind: "launch", label: "Open the app", line: 3 });
    assert.deepEqual(signIn, { kind: "sign-in", label: "Sign in as admin", role: "admin", line: 4 });
    // Inlined steps point at the subflow and its own lines.
    assert.deepEqual(menu, { kind: "tap", label: 'Tap "Menu"', line: 3, file: ".maestro/subflows/open-settings.yaml" });
    assert.deepEqual(menuShot, { kind: "shot", label: "Screenshot menu", screenId: "menu", line: 4, file: ".maestro/subflows/open-settings.yaml" });
    assert.equal(flow.steps.at(-1)?.line, 13);
    assert.equal(flow.steps.at(-1)?.file, undefined);
    assert.deepEqual(flow.deps, [".maestro/vibeboard/launch.yaml", ".maestro/subflows/login.yaml", ".maestro/subflows/open-settings.yaml"]);
    // The screens are read as before.
    assert.deepEqual(
      flow.screens.map((s) => [s.screenId, s.via]).slice(0, 1),
      [["menu", "Menu"]],
    );
    assert.deepEqual(
      flow.screens.map((s) => s.screenId),
      ["menu", "settings"],
    );
  } finally {
    cleanup();
  }
});

test("Maestro: what inputText types never shows in a step, and an inline sign-in is one step", () => {
  const text = [
    "appId: x",
    "---",
    "- launchApp",
    "- tapOn: Email",
    "- inputText: ${MEMBER_EMAIL}",
    "- tapOn: Password",
    "- inputText: ${MEMBER_PASSWORD}",
    "- hideKeyboard",
    '- tapOn: "Log in"',
    "- tapOn: Notes",
    "- inputText: correct-horse-battery",
    "- tapOn: { id: search }",
    "- inputText: { text: s3cr3t-token }",
    "- takeScreenshot: { path: search }",
    "",
  ].join("\n");
  const { steps, screens } = parseMaestroFlow(text);
  assert.deepEqual(brief(steps), [
    "launch: Open the app",
    "sign-in: Sign in as member",
    'tap: Tap "Notes"',
    'input: Type into "Notes"',
    'tap: Tap "search"',
    'input: Type into "search"',
    "shot: Screenshot search",
  ]);
  assert.equal(steps[1].role, "member");
  assert.equal(steps[1].line, 5);
  const all = JSON.stringify(steps);
  for (const secret of ["correct-horse-battery", "s3cr3t-token", "MEMBER_PASSWORD", "MEMBER_EMAIL"]) assert.ok(!all.includes(secret), `${secret} leaked into the steps`);
  assert.deepEqual(screens, [{ name: "search", via: "search" }], "the arrow names the field typed into, not the text");
  assert.equal(parseMaestroFlow('- inputText: { text: hunter2, label: "Enter the code" }\n- takeScreenshot: done\n').screens[0].via, "Enter the code");
  assert.deepEqual(brief(parseMaestroFlow("- inputText: hunter2\n").steps), ["input: Type text"]);
});

test("Maestro: a sign-in subflow is found by its name, by the env passed to it, or by what it reads", () => {
  const { root, cleanup } = repoWith({
    ".maestro/subflows/signin.yaml": SIGN_IN,
    ".maestro/subflows/coach.yaml": "appId: x\n---\n- inputText: ${COACH_EMAIL}\n- takeScreenshot: login\n",
    ".maestro/subflows/fill.yaml": SIGN_IN,
  });
  try {
    const text = ["appId: x", "---", "- runFlow: subflows/signin.yaml", "- runFlow: subflows/coach.yaml", "- runFlow: { file: subflows/fill.yaml, env: { EMAIL: '${OWNER_EMAIL}' } }", "- runFlow: subflows/missing.yaml", ""].join("\n");
    const steps = parseMaestroFlow(text, { file: join(root, ".maestro/flow.yaml"), flowsDir: join(root, ".maestro") }).steps;
    assert.deepEqual(brief(steps), ["sign-in: Sign in", "sign-in: Sign in as coach", "shot: Screenshot login", "sign-in: Sign in as owner", "subflow: Run missing"]);
    // The screenshot a sign-in subflow takes stays a step, from its own file.
    assert.equal(steps[2].file, "subflows/coach.yaml");
  } finally {
    cleanup();
  }
});

test("Maestro: inline runFlow, repeat and retry blocks are inlined; a subflow run twice lists its steps twice", () => {
  const { root, cleanup } = repoWith({ ".maestro/add.yaml": "appId: x\n---\n- tapOn: Add\n- takeScreenshot: added\n" });
  try {
    const text = [
      "appId: x",
      "---",
      "- runFlow:",
      "    when: { platform: iOS }",
      "    commands:",
      "      - tapOn: Allow",
      "- repeat:",
      "    times: 2",
      "    commands:",
      "      - scrollUntilVisible: { element: { text: Footer } }",
      "- retry:",
      "    maxRetries: 2",
      "    commands:",
      "      - extendedWaitUntil: { visible: Done, timeout: 5000 }",
      "- runFlow: add.yaml",
      "- runFlow: add.yaml",
      "- swipe: { direction: UP }",
      "",
    ].join("\n");
    const steps = parseMaestroFlow(text, { file: join(root, ".maestro/flow.yaml"), flowsDir: join(root, ".maestro") }).steps;
    assert.deepEqual(brief(steps), [
      'tap: Tap "Allow"',
      'scroll: Scroll to "Footer"',
      'wait: Wait for "Done"',
      'tap: Tap "Add"',
      "shot: Screenshot added",
      'tap: Tap "Add"',
      "shot: Screenshot added",
      "other: swipe",
    ]);
    assert.deepEqual(
      steps.slice(0, 3).map((s) => s.line),
      [6, 10, 14],
    );
  } finally {
    cleanup();
  }
});

test("Maestro: a flow lists at most MAX_STEPS steps, labels at most 120 characters", () => {
  const text = `appId: x\n---\n${Array.from({ length: MAX_STEPS + 50 }, (_, i) => `- tapOn: Item ${i}`).join("\n")}\n- assertVisible: ${"x".repeat(300)}\n`;
  const steps = parseMaestroFlow(text).steps;
  assert.equal(steps.length, MAX_STEPS);
  assert.ok(parseMaestroFlow(`- assertVisible: ${"x".repeat(300)}\n`).steps[0].label.length <= 120);
});

test("discovery keeps hiding subflows from the lanes and gives each flow its deps and screens.map'd shot steps", async () => {
  const { root, cleanup } = mobileRepo();
  try {
    const flows = await discoverAll(root, configWith({ mobile: MOBILE }, { menu: "main-menu" }));
    assert.deepEqual(
      flows.map((f) => f.path),
      [".maestro/settings.yaml"],
    );
    const [flow] = flows;
    assert.deepEqual(flow.deps, [".maestro/vibeboard/launch.yaml", ".maestro/subflows/login.yaml", ".maestro/subflows/open-settings.yaml"]);
    const shots = (flow.steps ?? []).filter((s) => s.kind === "shot");
    assert.deepEqual(
      shots.map((s) => [s.screenId, s.label]),
      [
        ["main-menu", "Screenshot main-menu"],
        ["settings", "Screenshot settings"],
      ],
    );
    assert.equal("subflows" in flow, false);
  } finally {
    cleanup();
  }
});

// ------------------------------------------------------------------ Playwright

const SETTINGS_SPEC = `// vibeboard: Settings
import { expect, test } from "@playwright/test";
import { openMenu } from "./helpers/menu";
import { shot } from "./vibeboard";

test.beforeEach(async ({ page }) => {
  await page.goto("/login");
});

test("settings", async ({ page }, testInfo) => {
  await page.getByLabel("Email").fill(process.env.ADMIN_EMAIL!);
  await page.getByLabel("Password").fill(process.env.ADMIN_PASSWORD!);
  await page.getByRole("button", { name: "Sign in" }).click();
  await expect(page.getByText("Welcome back")).toBeVisible();
  // await page.getByRole("link", { name: "Billing" }).click();
  await openMenu(page);
  await page
    .getByRole("navigation")
    .getByRole("link", { name: /^Settings$/ })
    .click();
  await expect(page).toHaveURL("/settings");
  await page.fill("#display-name", "Ada Lovelace");
  await page.waitForLoadState("networkidle");
  await shot(page, testInfo, "settings");
});
`;

test("Playwright: goto, a sign-in typed from env vars, clicks, asserts, helpers and shots, in order with lines", () => {
  const steps = scanPlaywrightSteps(SETTINGS_SPEC);
  assert.deepEqual(brief(steps), [
    "goto: Go to /login",
    "sign-in: Sign in as admin",
    'assert: See "Welcome back"',
    "subflow: Run openMenu",
    'tap: Click "Settings"',
    'assert: See "/settings"',
    'input: Type into "#display-name"',
    "wait: Wait for the page to load",
    "shot: Screenshot settings",
  ]);
  assert.deepEqual(steps[0], { kind: "goto", label: "Go to /login", url: "/login", line: 7 });
  assert.deepEqual(steps[1], { kind: "sign-in", label: "Sign in as admin", role: "admin", line: 11 });
  assert.equal(steps[4].line, 17);
  assert.deepEqual(steps.at(-1), { kind: "shot", label: "Screenshot settings", screenId: "settings", line: 24 });
  assert.ok(!JSON.stringify(steps).includes("Ada Lovelace"), "a typed value leaked into the steps");
});

test("Playwright: signIn helpers are sign-in steps, only test bodies count, typed values never show", () => {
  const spec = `import { test } from "@playwright/test";
import { signIn } from "../helpers/auth";
import { shot } from "./vibeboard";

async function openBilling(page) {
  await page.getByRole("link", { name: "Billing" }).click();
}

test("billing", async ({ page }, testInfo) => {
  await signIn(page, "admin");
  await signIn(page, testInfo, "gym_owner");
  const search = page.getByPlaceholder("Search");
  await search.fill("top secret query");
  await search.press("Enter");
  await openBilling(page);
  await shot(page, "billing");
});
`;
  const steps = scanPlaywrightSteps(spec);
  assert.deepEqual(brief(steps), [
    "sign-in: Sign in as admin",
    "sign-in: Sign in as gym-owner",
    'input: Type into "Search"',
    "other: Press Enter",
    "subflow: Run openBilling",
    "shot: Screenshot billing",
  ]);
  assert.equal(steps[1].role, "gym-owner");
  assert.ok(!JSON.stringify(steps).includes("top secret"));
});

test("Playwright: deps are the spec's relative imports that exist in the checkout, followed through helpers", () => {
  const spec = `import { expect, test } from "@playwright/test";
import { signIn } from "../helpers/auth";
import { shot } from "./vibeboard.js";
import { SEED } from "./fixture";
import data from "./data.json" with { type: "json" };
import { gone } from "./missing";
import { outside } from "../../elsewhere/x";
// import { old } from "./old";
test("a", async ({ page }) => { await signIn(page, "admin"); });
`;
  const { root, cleanup } = repoWith({
    "e2e/a.spec.ts": spec,
    "helpers/auth.ts": 'import { accounts } from "./accounts";\nexport const signIn = 1;\n',
    "helpers/accounts.ts": "export const accounts = [];\n",
    "e2e/vibeboard.ts": 'import "node:fs";\nexport const shot = 1;\n',
    "e2e/fixture/index.ts": "export const SEED = {};\n",
    "e2e/data.json": "{}\n",
    "e2e/old.ts": "export const old = 1;\n",
  });
  try {
    const flow = parseFlowFile({ root, appId: "web", app: WEB, config: configWith({ web: WEB }), repoRelPath: "e2e/a.spec.ts", text: spec });
    assert.deepEqual(flow.deps, ["helpers/auth.ts", "e2e/vibeboard.ts", "e2e/fixture/index.ts", "e2e/data.json", "helpers/accounts.ts"]);
    assert.deepEqual(brief(flow.steps ?? []), ["sign-in: Sign in as admin"]);
  } finally {
    cleanup();
  }
});

test("Playwright: a file without test(...) calls is read whole, imports aside; screens and arrows are as before", () => {
  const spec = `import { shot } from "./vibeboard";
await page.goto("https://example.com/");
await page.getByText(/Get started/).click();
await shot(page, "start");
`;
  const flow = parseFlowFile({ root: "/repo", appId: "web", app: WEB, config: configWith({ web: WEB }, { start: "getting-started" }), repoRelPath: "e2e/start.spec.ts", text: spec });
  assert.deepEqual(brief(flow.steps ?? []), ["goto: Go to https://example.com/", 'tap: Click "Get started"', "shot: Screenshot getting-started"]);
  assert.deepEqual(flow.screens, [{ name: "start", screenId: "getting-started", via: "https://example.com/" }]);
});

test("Playwright: each test of a spec is its own run, its beforeEach hooks first (only those of its describe block)", () => {
  const spec = `import { test } from "@playwright/test";
import { shot } from "./vibeboard";

test.beforeEach(async ({ page }) => {
  await page.goto("/");
});

test("home", async ({ page }, testInfo) => {
  await shot(page, testInfo, "home");
});

test.describe("settings", () => {
  test.beforeEach(async ({ page }) => {
    await page.getByRole("link", { name: "Settings" }).click();
  });

  test("profile", async ({ page }, testInfo) => {
    await page.getByRole("tab", { name: "Profile" }).click();
    await shot(page, testInfo, "settings-profile");
  });
});

test("billing", async ({ page }, testInfo) => {
  await page.getByRole("link", { name: "Billing" }).click();
  await shot(page, testInfo, "billing");
});
`;
  const steps = scanPlaywrightSteps(spec);
  assert.deepEqual(
    steps.map((s) => `${s.test} ${s.kind}: ${s.label}`),
    [
      "1 goto: Go to /",
      "1 shot: Screenshot home",
      "2 goto: Go to /",
      '2 tap: Click "Settings"',
      '2 tap: Click "Profile"',
      "2 shot: Screenshot settings-profile",
      "3 goto: Go to /",
      '3 tap: Click "Billing"',
      "3 shot: Screenshot billing",
    ],
  );
  // A hook's steps keep the hook's lines in every test that runs it.
  assert.deepEqual(
    steps.filter((s) => s.kind === "goto").map((s) => s.line),
    [5, 5, 5],
  );
  // One test: no test numbers, the hook still first.
  const single = scanPlaywrightSteps(`test("a", async ({ page }) => {\n  await page.getByText("Go").click();\n});\ntest.beforeEach(async ({ page }) => {\n  await page.goto("/");\n});\n`);
  assert.deepEqual(single.map((s) => [s.kind, s.test]), [["goto", undefined], ["tap", undefined]]);
});

test("Maestro: a subflow outside flowsDir is not read, but is a dep when it is in the checkout", () => {
  const app: AppConfig = { ...MOBILE, flowsDir: "maestro/flows" };
  const text = "appId: x\n---\n- runFlow: ../shared/sign-in.yaml\n- runFlow: ../../../elsewhere/setup.yaml\n- takeScreenshot: home\n";
  const { root, cleanup } = repoWith({ "maestro/flows/home.yaml": text, "maestro/shared/sign-in.yaml": SIGN_IN });
  try {
    const flow = parseFlowFile({ root, appId: "mobile", app, config: configWith({ mobile: app }), repoRelPath: "maestro/flows/home.yaml", text });
    assert.deepEqual(flow.deps, ["maestro/shared/sign-in.yaml"]);
    assert.deepEqual(brief(flow.steps ?? []), ["sign-in: Sign in", "subflow: Run setup", "shot: Screenshot home"]);
  } finally {
    cleanup();
  }
});
