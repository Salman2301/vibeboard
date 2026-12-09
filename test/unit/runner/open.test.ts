// Open a screen to test it (§9): the Maestro flow cut at a screenshot, Playwright's open mode, and the
// hold's idle clock.
import assert from "node:assert/strict";
import { existsSync, mkdtempSync, readFileSync, rmSync, utimesSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { pathToFileURL } from "node:url";
import { test } from "node:test";
import { parseAllDocuments } from "yaml";
import { cutMaestroFlow, idleCheckEvery, OpenHold, playwrightBrowserApp } from "../../../src/runner/open.ts";
import { playwrightInvocation, SHOT_RUNTIME, specFilter, wrapperConfigSource } from "../../../src/runner/playwright.ts";

const FLOWS = "/repo/.maestro";

/** Subflow files by absolute path, for cutMaestroFlow's reader. */
function reader(files: Record<string, string>): (path: string) => string | null {
  return (path) => files[path] ?? null;
}

function docsOf(yaml: string): { header: Record<string, unknown> | null; steps: Record<string, unknown>[] } {
  const docs = parseAllDocuments(yaml).map((d) => d.toJS());
  const header = docs.find((d) => d && !Array.isArray(d)) ?? null;
  return { header, steps: docs.find(Array.isArray) ?? [] };
}

const MAIN = `appId: \${VIBEBOARD_APP_ID}
name: Today
env:
  COACH: ana
onFlowStart:
  - runFlow: vibeboard/launch.yaml
onFlowComplete:
  - runFlow: logout.yaml
---
- runFlow: vibeboard/launch.yaml
- runFlow:
    file: login.yaml
    env:
      EMAIL: \${MEMBER_EMAIL}
- tapOn: "Today"
- takeScreenshot: today
- runScript: ../scripts/seed.js
- tapOn: "Workout"
- takeScreenshot:
    path: workout
- addMedia:
    - ../media/photo.png
`;

test("a Maestro flow is cut right after its screenshot: header kept (onFlowComplete dropped), paths absolute", () => {
  const cut = cutMaestroFlow({ text: MAIN, file: `${FLOWS}/today.yaml`, shot: "today", read: reader({}) });
  assert.equal(cut.subflow, null);
  assert.equal(cut.steps, 4);
  const { header, steps } = docsOf(cut.yaml);
  assert.equal(header?.appId, "${VIBEBOARD_APP_ID}", "env templates stay as they are");
  assert.deepEqual(header?.env, { COACH: "ana" });
  assert.equal(header?.onFlowComplete, undefined, "it would undo the screen when the copy ends");
  assert.deepEqual(header?.onFlowStart, [{ runFlow: `${FLOWS}/vibeboard/launch.yaml` }]);
  assert.deepEqual(steps, [
    { runFlow: `${FLOWS}/vibeboard/launch.yaml` },
    { runFlow: { file: `${FLOWS}/login.yaml`, env: { EMAIL: "${MEMBER_EMAIL}" } } },
    { tapOn: "Today" },
    { takeScreenshot: "today" },
  ]);

  const later = docsOf(cutMaestroFlow({ text: MAIN, file: `${FLOWS}/today.yaml`, shot: "workout", read: reader({}) }).yaml).steps;
  assert.deepEqual(later.at(-1), { takeScreenshot: { path: "workout" } }, "the object form of takeScreenshot");
  assert.deepEqual(later[4], { runScript: "/repo/scripts/seed.js" });
  assert.equal(later.length, 7, "nothing after the screenshot (addMedia is not kept)");

  const media = docsOf(cutMaestroFlow({ text: `${MAIN}- takeScreenshot: end\n`, file: `${FLOWS}/today.yaml`, shot: "end", read: reader({}) }).yaml).steps;
  assert.deepEqual(media.at(-2), { addMedia: ["/repo/media/photo.png"] });
});

test("a screenshot inside a subflow: the copy ends after the step that runs it, and says which", () => {
  const files = {
    [`${FLOWS}/coach/chat.yaml`]: "appId: x\n---\n- tapOn: Chat\n- runFlow: ../shared/thread.yaml\n",
    [`${FLOWS}/shared/thread.yaml`]: "appId: x\n---\n- tapOn: First\n- takeScreenshot: coach-thread\n- tapOn: Back\n",
  };
  const text = "appId: x\n---\n- runFlow: vibeboard/launch.yaml\n- runFlow: coach/chat.yaml\n- takeScreenshot: after\n";
  const cut = cutMaestroFlow({ text, file: `${FLOWS}/main.yaml`, shot: "coach-thread", read: reader(files) });
  assert.equal(cut.subflow, "coach/chat.yaml");
  assert.deepEqual(docsOf(cut.yaml).steps, [{ runFlow: `${FLOWS}/vibeboard/launch.yaml` }, { runFlow: `${FLOWS}/coach/chat.yaml` }]);

  const inline = "appId: x\n---\n- repeat:\n    times: 2\n    commands:\n      - runFlow: step.yaml\n      - takeScreenshot: looped\n- tapOn: Done\n";
  const block = cutMaestroFlow({ text: inline, file: `${FLOWS}/loop.yaml`, shot: "looped", read: reader({}) });
  assert.equal(block.subflow, "a repeat block");
  assert.deepEqual(docsOf(block.yaml).steps, [{ repeat: { times: 2, commands: [{ runFlow: `${FLOWS}/step.yaml` }, { takeScreenshot: "looped" }] } }]);

  const labelled = "appId: x\n---\n- runFlow:\n    label: Sign in\n    commands:\n      - takeScreenshot: signed-in\n";
  assert.equal(cutMaestroFlow({ text: labelled, file: `${FLOWS}/l.yaml`, shot: "signed-in", read: reader({}) }).subflow, "Sign in");
});

test("a flow that never takes the screenshot, or does not parse, is refused", () => {
  assert.throws(() => cutMaestroFlow({ text: "appId: x\n---\n- takeScreenshot: a\n", file: `${FLOWS}/a.yaml`, shot: "b", read: reader({}) }), /never takes the screenshot "b"/);
  assert.throws(() => cutMaestroFlow({ text: "appId: x\n---\n- tapOn: [\n", file: `${FLOWS}/a.yaml`, shot: "a", read: reader({}) }), /does not parse/);
  // A subflow that runs itself is followed once.
  const loop = { [`${FLOWS}/self.yaml`]: "appId: x\n---\n- runFlow: self.yaml\n" };
  assert.throws(() => cutMaestroFlow({ text: loop[`${FLOWS}/self.yaml`], file: `${FLOWS}/self.yaml`, shot: "z", read: reader(loop) }), /never takes/);
});

test("Playwright open mode: the first project only, VIBEBOARD_OPEN_AT / VIBEBOARD_OPEN_DIR, headed, one worker, no retries", async () => {
  const dir = mkdtempSync(join(tmpdir(), "vibeboard-open-pw-"));
  try {
    const files = ["/repo/e2e/a.spec.ts"];
    const capture = playwrightInvocation({ wrapper: "/run/w.mjs", projects: ["chromium", "mobile"], files });
    assert.deepEqual(capture.args, ["test", "-c", "/run/w.mjs", "--project", "chromium", "--project", "mobile", specFilter(files[0])]);
    assert.deepEqual(capture.env, { VIBEBOARD_SHOT_RUNTIME: SHOT_RUNTIME });

    const open = playwrightInvocation({ wrapper: "/run/w.mjs", projects: ["chromium", "mobile"], files, open: { shot: "today", dir: "/run" } });
    assert.deepEqual(open.args, ["test", "-c", "/run/w.mjs", "--project", "chromium", specFilter(files[0])]);
    assert.deepEqual(open.env, { VIBEBOARD_SHOT_RUNTIME: SHOT_RUNTIME, VIBEBOARD_OPEN_AT: "today", VIBEBOARD_OPEN_DIR: "/run" });

    // The generated configs, loaded as Playwright would: the repo's use and projects keep their own settings.
    const repo = join(dir, "playwright.config.mjs");
    writeFileSync(repo, "export default { retries: 2, workers: 4, use: { headless: true, viewport: { width: 1, height: 2 } }, projects: [{ name: 'chromium', use: { headless: true } }] };\n");
    const load = async (open: boolean) => {
      const file = join(dir, `wrapper-${open}.mjs`);
      writeFileSync(file, wrapperConfigSource({ repoConfig: repo, defaultTestDir: dir, baseURL: "http://127.0.0.1:5173", outputDir: join(dir, "pw"), reportFile: join(dir, "r.json"), runId: "run_1", open }));
      return (await import(pathToFileURL(file).href)).default;
    };
    const plain = await load(false);
    assert.equal(plain.workers, 4);
    assert.equal(plain.use.headless, true);
    assert.equal(plain.maxFailures, undefined);
    const held = await load(true);
    assert.deepEqual([held.workers, held.retries, held.maxFailures, held.fullyParallel, held.globalTimeout], [1, 0, 1, false, 0]);
    assert.deepEqual(held.use, { headless: false, viewport: { width: 1, height: 2 }, baseURL: "http://127.0.0.1:5173" });
    assert.equal(held.projects[0].use.headless, false, "a project's own headless does not win");
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
});

test("the hold: idle counts from ready and from the last input; the first end wins and writes stop", async () => {
  const dir = mkdtempSync(join(tmpdir(), "vibeboard-open-hold-"));
  try {
    writeFileSync(join(dir, "ready"), "old attempt");
    let clock = 1_000_000;
    const hold = new OpenHold({ dir, idleMs: 60_000, now: () => clock });
    assert.equal(existsSync(join(dir, "ready")), false, "an earlier attempt's markers are cleared");
    assert.equal(hold.checkIdle(), false, "not ready: the replay is bounded by the run's timeout instead");
    hold.markReady(0);
    clock += 59_000;
    assert.equal(hold.checkIdle(), false);
    // The runtime touches `active` on input in the page.
    writeFileSync(join(dir, "active"), "");
    utimesSync(join(dir, "active"), (clock - 1000) / 1000, (clock - 1000) / 1000);
    clock += 30_000;
    assert.equal(hold.checkIdle(), false, "used 31 s ago");
    clock += 31_000;
    assert.equal(hold.checkIdle(), true);
    assert.equal(hold.endedBy, "idle");
    assert.equal(readFileSync(join(dir, "stop"), "utf8").trim(), "idle");
    hold.end("done");
    assert.equal(await hold.ended, "idle");
    assert.equal(idleCheckEvery(30 * 60_000), 15_000);
    assert.equal(idleCheckEvery(100), 50);
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
});

test("the hold's own timer ends an idle session", async () => {
  const dir = mkdtempSync(join(tmpdir(), "vibeboard-open-idle-"));
  try {
    const hold = new OpenHold({ dir, idleMs: 120 });
    hold.markReady();
    assert.equal(await hold.ended, "idle");
    assert.ok(existsSync(join(dir, "stop")));
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
});

test("only a browser Playwright downloaded is brought to the front (never the owner's own Chrome)", () => {
  const cft = "/home/a/Library/Caches/ms-playwright/chromium-1248/chrome-mac-arm64/Google Chrome for Testing.app/Contents/MacOS/Google Chrome for Testing";
  assert.equal(playwrightBrowserApp(cft), "/home/a/Library/Caches/ms-playwright/chromium-1248/chrome-mac-arm64/Google Chrome for Testing.app");
  assert.equal(playwrightBrowserApp("/Applications/Google Chrome.app/Contents/MacOS/Google Chrome"), null);
  assert.equal(playwrightBrowserApp("/home/a/.cache/ms-playwright/chromium-1248/chrome-linux/chrome"), null, "no app bundle");
  assert.equal(playwrightBrowserApp(null), null);
});

test("the open wrapper installs the open hook (any shot() helper stops at the screen); a capture's wrapper does not", () => {
  const source = (open: boolean) => wrapperConfigSource({ repoConfig: null, defaultTestDir: "/repo/e2e", baseURL: null, outputDir: "/run/pw", reportFile: "/run/r.json", runId: "run_1", open });
  assert.match(source(true), /import \{ installOpenHook \} from "file:.*open-hook\.mjs";/);
  assert.match(source(true), /installOpenHook\(configDir\);/);
  assert.doesNotMatch(source(false), /installOpenHook/);
});
