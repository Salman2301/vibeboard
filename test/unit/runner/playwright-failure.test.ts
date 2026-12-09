// A failing spec reports what the page showed (Playwright's error-context snapshot) and asks for a failure screenshot;
// the wrapper config and the invocation with capture devices (one project per device).
import assert from "node:assert/strict";
import { mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { test } from "node:test";
import { pageAtFailure, wrapperConfigSource } from "../../../src/runner/playwright.ts";

const CONTEXT = "# Error details\n\n```\nError: element(s) not found\n```\n\n```yaml\n- text: Not Found\n```\n\n# Test source\n";

test("the page at failure is the snapshot block of the error-context attachment, by path or body", async () => {
  const dir = mkdtempSync(join(tmpdir(), "vibeboard-pw-fail-"));
  try {
    const file = join(dir, "error-context.md");
    writeFileSync(file, CONTEXT);
    assert.equal(await pageAtFailure([{ name: "error-context", path: file }]), "- text: Not Found");
    assert.equal(await pageAtFailure([{ name: "error-context", body: Buffer.from(CONTEXT).toString("base64") }]), "- text: Not Found");
    assert.equal(await pageAtFailure([{ name: "screenshot", path: "/x.png" }]), null);
    assert.equal(await pageAtFailure([{ name: "error-context", path: join(dir, "gone.md") }]), null);
    const long = `\`\`\`yaml\n${Array.from({ length: 40 }, (_, i) => `- text: line ${i}`).join("\n")}\n\`\`\``;
    const page = await pageAtFailure([{ name: "error-context", body: Buffer.from(long).toString("base64") }]);
    assert.equal(page?.split("\n").length, 16);
    assert.match(page ?? "", /… 25 more line\(s\)$/);
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
});

test("the wrapper config keeps a failure screenshot unless the repo set its own", () => {
  const src = wrapperConfigSource({ repoConfig: null, defaultTestDir: "/repo/e2e", baseURL: "http://localhost:1", outputDir: "/out", reportFile: "/out/r.json", runId: "run_1" });
  assert.match(src, /const withBase = \(use\) => \(\{ screenshot: "only-on-failure", \.\.\.\(use \|\| \{\}\)/);
});

test("a passing spec that attached images under other names says why nothing reached the board", async () => {
  const SPEC = "/repo/e2e/login.spec.ts";
  const report = {
    config: { rootDir: "/repo" },
    suites: [{ file: SPEC, specs: [{ title: "login", file: SPEC, tests: [{ projectName: "chromium", status: "expected", results: [{ status: "passed", attachments: [{ name: "web-login", path: "/out/web-login.png", contentType: "image/png" }, { name: "trace", path: "/out/trace.zip", contentType: "application/zip" }] }] }] }] }],
  };
  const { outcomesFromReport } = await import("../../../src/runner/playwright.ts");
  const [outcome] = await outcomesFromReport(report as never, [{ flowId: "e2e/login.spec.ts", file: SPEC } as never], "/tmp", ["chromium"]);
  assert.equal(outcome.status, "passed");
  assert.deepEqual(outcome.files, []);
  assert.match(outcome.note ?? "", /attached "web-login", but a screen is an attachment named "vibeboard:<screen-id>"/);
});

test("with devices the wrapper runs the repo's first project once per device, keeping its setup projects and its userAgent", async () => {
  const { pathToFileURL } = await import("node:url");
  const { DEVICE_PRESETS } = await import("../../../src/shared/devices.ts");
  const dir = mkdtempSync(join(tmpdir(), "vibeboard-pw-devices-"));
  try {
    const repo = join(dir, "playwright.config.mjs");
    writeFileSync(
      repo,
      `export default { use: { viewport: { width: 1, height: 2 } }, projects: [
        { name: "setup", testMatch: /auth\\.setup\\.ts/, teardown: "cleanup" },
        { name: "cleanup", testMatch: /auth\\.teardown\\.ts/ },
        { name: "chromium", dependencies: ["setup"], use: { userAgent: "Mozilla/5.0 Real", locale: "fr-FR", viewport: { width: 3, height: 4 } } },
        { name: "firefox", dependencies: ["setup"], use: { browserName: "firefox" } },
      ] };\n`,
    );
    let n = 0;
    const load = async (devices: typeof DEVICE_PRESETS[number][], project: string | null = null, repoConfig = repo) => {
      const file = join(dir, `wrapper-${++n}.mjs`);
      writeFileSync(file, wrapperConfigSource({ repoConfig, defaultTestDir: dir, baseURL: "http://127.0.0.1:5173", outputDir: join(dir, "pw"), reportFile: join(dir, "r.json"), runId: "run_1", devices, project }));
      return (await import(pathToFileURL(file).href)).default as { projects: { name: string; dependencies?: string[]; use: Record<string, unknown> }[] };
    };
    const [desktop, , mobile] = DEVICE_PRESETS;
    const cfg = await load([desktop, mobile]);
    assert.deepEqual(cfg.projects.map((p) => p.name), ["setup", "cleanup", "chromium@desktop", "chromium@mobile"], "the setup it needs, then one project per device; firefox is not run");
    const onMobile = cfg.projects[3];
    assert.deepEqual(onMobile.dependencies, ["setup"]);
    assert.equal(onMobile.use.userAgent, "Mozilla/5.0 Real", "the repo's own userAgent stays");
    assert.equal(onMobile.use.locale, "fr-FR");
    assert.deepEqual(onMobile.use.viewport, mobile.viewport, "the device's size wins over the project's");
    assert.deepEqual([onMobile.use.deviceScaleFactor, onMobile.use.isMobile, onMobile.use.hasTouch], [mobile.deviceScaleFactor, true, true]);
    assert.equal(onMobile.use.baseURL, "http://127.0.0.1:5173");
    assert.equal(onMobile.use.screenshot, "only-on-failure");
    assert.deepEqual(cfg.projects[2].use.viewport, desktop.viewport);

    // vibeboard.config.json names the project; Firefox refuses isMobile.
    const ff = await load([mobile], "firefox");
    assert.deepEqual(ff.projects.map((p) => p.name), ["setup", "cleanup", "firefox@mobile"]);
    assert.equal("isMobile" in ff.projects[2].use, false);
    assert.equal(ff.projects[2].use.hasTouch, true);

    // A repo config without projects: its top-level settings, once per device.
    const plain = join(dir, "plain.config.mjs");
    writeFileSync(plain, "export default { use: { locale: 'en-GB' } };\n");
    const bare = await load([desktop, mobile], null, plain);
    assert.deepEqual(bare.projects.map((p) => p.name), ["vibeboard@desktop", "vibeboard@mobile"]);
    assert.deepEqual(bare.projects[1].use.viewport, mobile.viewport);
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
});

test("with devices the run passes no --project (the wrapper holds them) and tells the runtime its settings", async () => {
  const { playwrightInvocation, SHOT_RUNTIME, specFilter } = await import("../../../src/runner/playwright.ts");
  const { DEVICE_PRESETS } = await import("../../../src/shared/devices.ts");
  const files = ["/repo/e2e/a.spec.ts"];
  const capture = { devices: [DEVICE_PRESETS[0], DEVICE_PRESETS[2]], primary: "desktop", hide: ["#chat"], maxScreens: 4 };
  const run = playwrightInvocation({ wrapper: "/run/w.mjs", projects: ["chromium"], files, capture });
  assert.deepEqual(run.args, ["test", "-c", "/run/w.mjs", specFilter(files[0])]);
  assert.equal(run.env.VIBEBOARD_SHOT_RUNTIME, SHOT_RUNTIME);
  assert.deepEqual(JSON.parse(run.env.VIBEBOARD_CAPTURE), { hide: ["#chat"], maxScreens: 4, devices: { desktop: DEVICE_PRESETS[0], mobile: DEVICE_PRESETS[2] } });

  // Hides without devices: the repo's projects as before, the hides still reach the runtime.
  const hides = playwrightInvocation({ wrapper: "/run/w.mjs", projects: ["chromium"], files, capture: { devices: null, primary: null, hide: ["#chat"], maxScreens: null } });
  assert.deepEqual(hides.args, ["test", "-c", "/run/w.mjs", "--project", "chromium", specFilter(files[0])]);
  assert.deepEqual(JSON.parse(hides.env.VIBEBOARD_CAPTURE), { hide: ["#chat"] });
  const none = playwrightInvocation({ wrapper: "/run/w.mjs", projects: [], files, capture: { devices: null, primary: null, hide: [], maxScreens: null } });
  assert.equal("VIBEBOARD_CAPTURE" in none.env, false, "nothing configured: today's captures");
});
