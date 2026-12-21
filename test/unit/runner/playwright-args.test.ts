// The `playwright test` arguments with a repo config that has projects: the spec filters must reach Playwright as
// filters, not as values of the variadic --project option ("Project(s) \"…\\.e2e\\.test\\.js$\" not found").
import assert from "node:assert/strict";
import { execFileSync } from "node:child_process";
import { mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { test } from "node:test";
import type { FlowOutcome } from "../../../src/runner/flowrun.ts";
import { ensurePlaywrightBrowser, MISSING_BROWSER, outcomesFromReport, playwrightBin, playwrightInvocation, wrapperConfigSource } from "../../../src/runner/playwright.ts";

test("spec filters after --project are still filters: Playwright lists the one spec of the named project", () => {
  const dir = mkdtempSync(join(tmpdir(), "vibeboard-pwargs-"));
  try {
    mkdirSync(join(dir, "e2e"));
    const spec = 'import { test } from "@playwright/test";\ntest("t", async () => {});\n';
    writeFileSync(join(dir, "e2e", "home.e2e.test.js"), spec);
    writeFileSync(join(dir, "e2e", "login.e2e.test.js"), spec);
    const config = join(dir, "pw.config.mjs");
    writeFileSync(
      config,
      `export default { testDir: ${JSON.stringify(dir)}, projects: [{ name: "chromium", testMatch: ["e2e/*.e2e.test.js"] }, { name: "chromium-replay", testMatch: ["e2e/*.e2e.test.js"] }] };\n`,
    );
    const run = playwrightInvocation({ wrapper: config, projects: ["chromium"], files: [join(dir, "e2e", "home.e2e.test.js")] });
    const bin = playwrightBin(process.cwd());
    const out = execFileSync(bin.file, [...bin.prefix, ...run.args, "--list"], { cwd: dir, encoding: "utf8", env: { ...process.env, ...bin.env } });
    assert.match(out, /\[chromium\] › \S*home\.e2e\.test\.js/);
    assert.doesNotMatch(out, /login\.e2e\.test\.js/);
    assert.doesNotMatch(out, /chromium-replay/);
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
});

test("with no project configured the wrapper keeps one of the repo's projects (chromium first) and its setup project", () => {
  const dir = mkdtempSync(join(tmpdir(), "vibeboard-pwone-"));
  try {
    mkdirSync(join(dir, "e2e"));
    const spec = 'import { test } from "@playwright/test";\ntest("t", async () => {});\n';
    writeFileSync(join(dir, "e2e", "home.e2e.test.js"), spec);
    writeFileSync(join(dir, "e2e", "auth.setup.js"), 'import { test as setup } from "@playwright/test";\nsetup("login", async () => {});\n');
    const repoConfig = join(dir, "playwright.config.mjs");
    writeFileSync(
      repoConfig,
      `export default { testDir: "e2e", projects: [{ name: "setup", testMatch: /.*\\.setup\\.js/ }, { name: "chromium-record", testMatch: ["*.e2e.test.js"], dependencies: ["setup"] }, { name: "chromium", testMatch: ["*.e2e.test.js"], dependencies: ["setup"] }, { name: "chromium-replay", testMatch: ["*.e2e.test.js"] }] };\n`,
    );
    const wrapper = join(dir, "w.mjs");
    writeFileSync(wrapper, wrapperConfigSource({ repoConfig, defaultTestDir: join(dir, "e2e"), baseURL: null, outputDir: join(dir, "out"), reportFile: join(dir, "r.json"), runId: "run_t" }));
    const run = playwrightInvocation({ wrapper, projects: [], files: [] });
    const bin = playwrightBin(process.cwd());
    const out = execFileSync(bin.file, [...bin.prefix, ...run.args, "--list"], { cwd: dir, encoding: "utf8", env: { ...process.env, ...bin.env } });
    assert.match(out, /\[chromium\] › \S*home\.e2e\.test\.js/);
    assert.match(out, /\[setup\] › \S*auth\.setup\.js/, "the setup project it depends on still runs");
    assert.doesNotMatch(out, /chromium-record|chromium-replay/);
    assert.match(out, /Total: 2 tests/);
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
});

test("a project filter is one argument (--project=name), as repos that read process.argv expect", () => {
  assert.deepEqual(playwrightInvocation({ wrapper: "/w.mjs", projects: ["chromium-replay"], files: [] }).args, ["test", "-c", "/w.mjs", "--project=chromium-replay"]);
});

/** Runs one spec through the generated wrapper (no repo config) and reads its outcome. */
async function captureOnce(dir: string, retries: number | null): Promise<FlowOutcome> {
  const reportFile = join(dir, `report-${retries}.json`);
  const wrapper = join(dir, `w-${retries}.mjs`);
  writeFileSync(wrapper, wrapperConfigSource({ repoConfig: null, defaultTestDir: join(dir, "e2e"), baseURL: null, outputDir: join(dir, "out"), reportFile, runId: "run_t", retries }));
  const file = join(dir, "e2e", "slow.spec.js");
  const run = playwrightInvocation({ wrapper, projects: [], files: [file] });
  const bin = playwrightBin(process.cwd());
  try {
    execFileSync(bin.file, [...bin.prefix, ...run.args], { cwd: dir, encoding: "utf8", stdio: "pipe", env: { ...process.env, ...bin.env, PLAYWRIGHT_JSON_OUTPUT_NAME: reportFile } });
  } catch {}
  const report = JSON.parse(readFileSync(reportFile, "utf8"));
  const [outcome] = await outcomesFromReport(report, [{ flowId: "e2e/slow.spec.js", file }] as never, join(dir, "att"));
  return outcome;
}

test("a capture retries a failing test once by default: a flow that passes on the retry captures, marked flaky; run.retries 0 turns it off", async () => {
  const dir = mkdtempSync(join(tmpdir(), "vibeboard-pwretry-"));
  try {
    mkdirSync(join(dir, "e2e"));
    writeFileSync(join(dir, "e2e", "slow.spec.js"), 'import { test } from "@playwright/test";\ntest("slow page", async ({}, info) => { if (info.retry === 0) throw new Error("not there yet"); });\n');
    const byDefault = await captureOnce(dir, null);
    assert.equal(byDefault.status, "passed");
    assert.equal(byDefault.retried, true);
    assert.equal(byDefault.attempts, 2);
    const off = await captureOnce(dir, 0);
    assert.equal(off.status, "failed");
    assert.match(off.failure?.message ?? "", /not there yet/);
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
});

test("a repo's own Playwright whose chromium build is missing gets it installed once before the flows run", async () => {
  const calls: string[] = [];
  const fake = (installed: boolean) =>
    ({
      exec: async (_file: string, args: string[]) => {
        calls.push(args.join(" "));
        if (args.includes("--dry-run")) return { code: 0, stdout: `Chrome\n  Install location:    ${installed ? tmpdir() : "/nowhere/chromium_headless_shell-1260"}\nFFmpeg\n  Install location:    /nowhere/ffmpeg-1\n`, stderr: "", timedOut: false, signal: null };
        return { code: 0, stdout: "", stderr: "", timedOut: false, signal: null };
      },
    }) as never;
  const log: string[] = [];
  const bin = { file: "/repo-a/node_modules/.bin/playwright", prefix: [], env: {} };
  assert.equal(await ensurePlaywrightBrowser(fake(false), bin, "/repo-a", (l) => log.push(l)), true);
  assert.deepEqual(calls, ["install --dry-run chromium", "install chromium"]);
  assert.ok(log.some((l) => l.includes("playwright install chromium")));
  calls.length = 0;
  assert.equal(await ensurePlaywrightBrowser(fake(false), bin, "/repo-a", () => {}), false, "checked once per binary");
  assert.deepEqual(calls, []);
  const other = { file: "/repo-b/node_modules/.bin/playwright", prefix: [], env: {} };
  assert.equal(await ensurePlaywrightBrowser(fake(true), other, "/repo-b", () => {}), false, "already installed (ffmpeg not needed)");
  assert.deepEqual(calls, ["install --dry-run chromium"]);
  assert.ok(MISSING_BROWSER.test("browserType.launch: Executable doesn't exist at /Users/x/Library/Caches/ms-playwright/chromium_headless_shell-1260/chrome-headless-shell"));
});
