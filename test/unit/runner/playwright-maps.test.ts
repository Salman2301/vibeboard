// The Playwright report → flow outcomes: each screenshot carries the element map attached with it, and an app
// with devices gets one outcome per flow and device.
import assert from "node:assert/strict";
import { mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { test } from "node:test";
import { captureKey } from "../../../src/runner/capture-key.ts";
import { outcomesFromReport, type PwReport } from "../../../src/runner/playwright.ts";

const SPEC = "/repo/e2e/inbox.spec.ts";
const jobs = [{ flowId: "e2e/inbox.spec.ts", name: "Inbox", file: SPEC, shotNames: [] }];
const result = (attachments: { name: string; path?: string; body?: string; contentType?: string }[]) => ({ status: "passed", retry: 0, attachments });

test("a screenshot's map comes from the same result, by path or as a body written to .map.json", async () => {
  const dir = mkdtempSync(join(tmpdir(), "vibeboard-pw-maps-"));
  try {
    const report: PwReport = {
      config: { rootDir: "/repo" },
      suites: [
        {
          file: SPEC,
          specs: [
            {
              title: "inbox",
              file: SPEC,
              tests: [
                {
                  projectName: "chromium",
                  status: "expected",
                  results: [
                    result([
                      { name: "vibeboard:inbox", path: "/out/vibeboard-inbox.png", contentType: "image/png" },
                      { name: "vibeboard-map:inbox", path: "/out/vibeboard-map-inbox.json", contentType: "application/json" },
                      { name: "vibeboard:detail", path: "/out/vibeboard-detail.png", contentType: "image/png" },
                      { name: "vibeboard-map:detail", body: Buffer.from('{"v":1}').toString("base64"), contentType: "application/json" },
                      { name: "vibeboard:legacy", path: "/out/vibeboard-legacy.png", contentType: "image/png" },
                      // A map without its screenshot is nothing to the board.
                      { name: "vibeboard-map:orphan", path: "/out/vibeboard-map-orphan.json", contentType: "application/json" },
                    ]),
                  ],
                },
                // Other projects' maps are ignored, like their screenshots.
                { projectName: "firefox", status: "expected", results: [result([{ name: "vibeboard:inbox", path: "/out/ff.png" }, { name: "vibeboard-map:inbox", path: "/out/ff.json" }])] },
              ],
            },
          ],
        },
      ],
    };
    const [outcome] = await outcomesFromReport(report, jobs, dir, ["chromium"]);
    assert.equal(outcome.status, "passed");
    assert.deepEqual(outcome.files.map((f) => f.name), ["inbox", "detail", "legacy"]);
    assert.deepEqual(outcome.files[0], { name: "inbox", path: "/out/vibeboard-inbox.png", mapPath: "/out/vibeboard-map-inbox.json" });
    assert.equal(outcome.files[1].mapPath, join(dir, "detail.map.json"));
    assert.equal(readFileSync(outcome.files[1].mapPath!, "utf8"), '{"v":1}');
    assert.equal("mapPath" in outcome.files[2], false, "old helpers: shots without maps");
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
});

test("a shot the runtime's capture() took carries the capture key of its settings; others have none", async () => {
  const dir = mkdtempSync(join(tmpdir(), "vibeboard-pw-capture-"));
  try {
    const used = { runtime: 2, device: null, hide: [".TanStackRouterDevtools", "nextjs-portal"], maxScreens: 10 };
    const usedPath = join(dir, "vibeboard-capture-inbox.json");
    writeFileSync(usedPath, JSON.stringify(used));
    const report: PwReport = {
      config: { rootDir: "/repo" },
      suites: [
        {
          file: SPEC,
          specs: [
            {
              title: "inbox",
              file: SPEC,
              tests: [
                {
                  projectName: "chromium",
                  status: "expected",
                  results: [
                    result([
                      { name: "vibeboard:inbox", path: "/out/vibeboard-inbox.png", contentType: "image/png" },
                      { name: "vibeboard-capture:inbox", path: usedPath, contentType: "application/json" },
                      { name: "vibeboard:detail", path: "/out/vibeboard-detail.png", contentType: "image/png" },
                      { name: "vibeboard-capture:detail", body: Buffer.from(JSON.stringify({ ...used, maxScreens: 4 })).toString("base64"), contentType: "application/json" },
                      { name: "vibeboard:legacy", path: "/out/vibeboard-legacy.png", contentType: "image/png" },
                      { name: "vibeboard:broken", path: "/out/vibeboard-broken.png", contentType: "image/png" },
                      { name: "vibeboard-capture:broken", body: Buffer.from("not json").toString("base64"), contentType: "application/json" },
                    ]),
                  ],
                },
              ],
            },
          ],
        },
      ],
    };
    const [outcome] = await outcomesFromReport(report, jobs, dir, ["chromium"]);
    assert.equal(outcome.note, undefined, "settings are not images a spec attached by mistake");
    assert.deepEqual(outcome.files[0], { name: "inbox", path: "/out/vibeboard-inbox.png", captureKey: captureKey(used) });
    assert.match(outcome.files[0].captureKey ?? "", /^[0-9a-f]{16}$/);
    assert.equal(outcome.files[1].captureKey, captureKey({ ...used, maxScreens: 4 }));
    assert.notEqual(outcome.files[1].captureKey, outcome.files[0].captureKey);
    assert.equal("captureKey" in outcome.files[2], false, "an older helper's shot: the legacy pipeline");
    assert.equal("captureKey" in outcome.files[3], false, "unreadable settings count as none");
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
});

test("with devices: one outcome per device from its <project>@<device> project, deduped per device, the primary stored as ''", async () => {
  const dir = mkdtempSync(join(tmpdir(), "vibeboard-pw-devices-"));
  try {
    const shot = (device: string, name: string) => ({ name: `vibeboard:${name}`, path: `/out/${device}/vibeboard-${name}.png`, contentType: "image/png" });
    const report: PwReport = {
      config: { rootDir: "/repo" },
      suites: [
        {
          file: SPEC,
          specs: [
            {
              title: "inbox",
              file: SPEC,
              tests: [
                // The setup project the device projects depend on is not the flow.
                { projectName: "setup", status: "expected", results: [result([shot("setup", "inbox")])] },
                { projectName: "chromium@desktop", status: "expected", results: [result([shot("desktop", "inbox"), shot("desktop", "inbox"), shot("desktop", "detail")])] },
                {
                  projectName: "chromium@mobile",
                  status: "unexpected",
                  results: [
                    {
                      status: "failed",
                      retry: 0,
                      attachments: [
                        { name: "vibeboard:inbox", body: Buffer.from("png").toString("base64"), contentType: "image/png" },
                        { name: "vibeboard-map:inbox", body: Buffer.from('{"v":2}').toString("base64"), contentType: "application/json" },
                        { name: "screenshot", path: "/out/mobile/test-failed-1.png", contentType: "image/png" },
                      ],
                      errors: [{ message: "Error: the menu button is hidden" }],
                    },
                  ],
                },
                // A device this run did not capture (`capture --device mobile` earlier, say) is left alone.
                { projectName: "chromium@tablet", status: "expected", results: [result([shot("tablet", "inbox")])] },
              ],
            },
          ],
        },
      ],
    };
    const outcomes = await outcomesFromReport(report, jobs, dir, ["chromium"], { ids: ["desktop", "mobile"], primary: "desktop" });
    assert.deepEqual(outcomes.map((o) => [o.flowId, o.device, o.status]), [
      ["e2e/inbox.spec.ts", "desktop", "passed"],
      ["e2e/inbox.spec.ts", "mobile", "failed"],
    ]);
    const [desktop, mobile] = outcomes;
    assert.deepEqual(desktop.files, [
      { name: "inbox", path: "/out/desktop/vibeboard-inbox.png", device: "" },
      { name: "detail", path: "/out/desktop/vibeboard-detail.png", device: "" },
    ]);
    assert.equal(desktop.failure, null);
    // Every device takes the same screens: bodies are written to files of their own.
    assert.deepEqual(mobile.files, [{ name: "inbox", path: join(dir, "inbox_mobile.png"), mapPath: join(dir, "inbox_mobile.map.json"), device: "mobile" }]);
    assert.equal(readFileSync(mobile.files[0].mapPath!, "utf8"), '{"v":2}');
    assert.equal(mobile.failure?.step, "inbox (on mobile)", "the failure names the device");
    assert.equal(mobile.failure?.imagePath, "/out/mobile/test-failed-1.png");
    assert.match(mobile.failure?.message ?? "", /menu button is hidden/);

    // A device whose project never ran the spec fails on its own.
    const [, wide] = await outcomesFromReport(report, jobs, dir, [], { ids: ["desktop", "wide"], primary: "desktop" });
    assert.equal(wide.device, "wide");
    assert.equal(wide.status, "failed");
    assert.match(wide.failure?.message ?? "", /no test of this spec ran on wide/);
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
});
