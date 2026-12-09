// A capture of an app with devices through the runner service, with a fake Playwright: one project per device,
// VIBEBOARD_CAPTURE with the config's and this machine's hides, shots stored per device (the primary as ""),
// flow health per device, `devices` narrowing a run, and devices nobody has refused.
import assert from "node:assert/strict";
import { readFileSync, writeFileSync } from "node:fs";
import { dirname, join } from "node:path";
import { test } from "node:test";
import type { SetupService } from "../../../src/core/context.ts";
import { realProcesses, type ExecResult, type ProcessAdapter } from "../../../src/runner/procs.ts";
import { RunnerServiceImpl } from "../../../src/runner/service.ts";
import type { ProjectSetup } from "../../../src/shared/types.ts";
import { BOARD_CONFIG, createBoardFixture } from "../../helpers/board.ts";
import { solidPng } from "../../helpers/ctx.ts";

const SPEC = `import { test } from "@playwright/test";
import { shot } from "./vibeboard";
test("checkout", async ({ page }, testInfo) => {
  await page.goto("/cart");
  await shot(page, testInfo, "cart");
  await page.getByText("Checkout").click();
  await shot(page, testInfo, "checkout");
});
`;

const CONFIG = {
  ...BOARD_CONFIG,
  capture: { hide: [".promo"] },
  apps: { web: { ...BOARD_CONFIG.apps.web, devices: ["desktop", "mobile"], capture: { maxScreens: 4 } } },
};

interface Call {
  args: string[];
  capture: { hide?: string[]; maxScreens?: number; devices?: Record<string, { id: string }> };
}

/** `playwright test` as the wrapper's device projects would run it: "vibeboard@<device>" (no repo config). */
function fakePlaywright(calls: Call[], mobileFails: () => boolean): ProcessAdapter {
  return {
    ...realProcesses,
    async exec(file, args, opts = {}) {
      if (!/playwright|npx/.test(file) || !args.includes("test")) return realProcesses.exec(file, args, opts);
      const env = opts.env ?? {};
      const capture = JSON.parse(env.VIBEBOARD_CAPTURE ?? "{}") as Call["capture"];
      calls.push({ args, capture });
      const out = dirname(env.PLAYWRIGHT_JSON_OUTPUT_NAME as string);
      const spec = (args.find((a) => a.endsWith("checkout\\.spec\\.ts$")) ?? "").replace(/\\/g, "").replace(/\$$/, "");
      const png = (device: string, name: string, rgba: [number, number, number, number]) => {
        const path = join(out, `${device}-${name}.png`);
        writeFileSync(path, solidPng(8, 8, rgba));
        return { name: `vibeboard:${name}`, path, contentType: "image/png" };
      };
      const tests = Object.keys(capture.devices ?? {}).map((device) => {
        const fails = device === "mobile" && mobileFails();
        const shots = [png(device, "cart", device === "mobile" ? [0, 0, 255, 255] : [255, 0, 0, 255]), ...(fails ? [] : [png(device, "checkout", [0, 255, 0, 255])])];
        return {
          projectName: `vibeboard@${device}`,
          status: fails ? "unexpected" : "expected",
          results: [{ status: fails ? "failed" : "passed", attachments: shots, errors: fails ? [{ message: "Error: Checkout is under the fold" }] : [] }],
        };
      });
      writeFileSync(env.PLAYWRIGHT_JSON_OUTPUT_NAME as string, JSON.stringify({ suites: [{ file: spec, specs: [{ title: "checkout", file: spec, tests }] }] }));
      const result: ExecResult = { code: tests.every((t) => t.status === "expected") ? 0 : 1, signal: null, stdout: "", stderr: "", timedOut: false, error: null };
      return result;
    },
  };
}

const OWNER = { kind: "owner" as const, name: "Owner" };

test("an app with devices: each flow runs per device, shots and health per device, `devices` narrows a run", async () => {
  const fx = await createBoardFixture({ "e2e/checkout.spec.ts": SPEC });
  writeFileSync(join(fx.repo.root, "vibeboard.config.json"), `${JSON.stringify(CONFIG, null, 2)}\n`);
  fx.repo.git("commit", "-qam", "devices");
  fx.ctx.services.setup = { get: () => ({ captureHide: ["#local-banner"] }) as ProjectSetup } as Partial<SetupService> as SetupService;
  const calls: Call[] = [];
  let mobileFails = true;
  const runner = new RunnerServiceImpl(fx.ctx, { procs: fakePlaywright(calls, () => mobileFails) });
  fx.ctx.services.runner = runner;
  try {
    await runner.refreshFlows(fx.project.id);
    const [queued] = await runner.capture({ projectId: fx.project.id, trigger: "manual", priority: "manual", requestedBy: OWNER });
    const run = await runner.wait(queued.id);

    assert.equal(calls.length, 1, "one Playwright process for every device");
    assert.equal(calls[0].args.includes("--project"), false);
    assert.deepEqual(calls[0].capture.hide, [".promo", "#local-banner"], "the config's hides, then this machine's");
    assert.equal(calls[0].capture.maxScreens, 4);
    assert.deepEqual(Object.keys(calls[0].capture.devices ?? {}), ["desktop", "mobile"]);

    const shots = fx.board.shots(fx.project.id, { runId: run.id });
    const stored = shots.map((s) => `${s.screenId}@${s.device}`).sort();
    assert.deepEqual(stored, ["cart@", "cart@mobile", "checkout@"], "the primary device as '', the others by id");
    assert.ok(shots.every((s) => s.version === 1), "each device starts its own history");

    assert.equal(run.status, "failed");
    assert.match(run.error ?? "", /failed at checkout \(on mobile\): Error: Checkout is under the fold/);
    const results = JSON.parse(readFileSync(join(runner.runDir(run), "flows.json"), "utf8")) as { device?: string; status: string }[];
    assert.deepEqual(results.map((r) => [r.device, r.status]), [["", "passed"], ["mobile", "failed"]]);
    const failing = fx.board.flows(fx.project.id)[0].health;
    assert.equal(failing.lastStatus, "failed");
    assert.equal(failing.failure?.step, "checkout (on mobile)");
    assert.equal(failing.passRate, 0, "mobile's pass rate, not the flow's 1 of 2");

    // Only mobile, now passing: desktop keeps its history, the flow is healthy again.
    mobileFails = false;
    const [again] = await runner.capture({ projectId: fx.project.id, devices: ["mobile"], trigger: "manual", priority: "manual", requestedBy: OWNER });
    const second = await runner.wait(again.id);
    assert.equal(second.status, "passed");
    assert.deepEqual(Object.keys(calls[1].capture.devices ?? {}), ["mobile"]);
    // cart is the same picture again (its v1 confirmed), checkout is mobile's first.
    assert.deepEqual(second.shotIds.map((id) => fx.board.shot(id)).map((s) => `${s.screenId}@${s.device} v${s.version}`).sort(), ["cart@mobile v1", "checkout@mobile v1"]);
    const healthy = fx.board.flows(fx.project.id)[0].health;
    assert.equal(healthy.failure, null);
    assert.equal(healthy.lastStatus, "passed");

    await assert.rejects(runner.capture({ projectId: fx.project.id, devices: ["tablet"], trigger: "manual", priority: "manual", requestedBy: OWNER }), /No device "tablet" to capture on \(web: desktop, mobile\)/);
    await assert.rejects(runner.openScreen(fx.project.id, "cart", { device: "watch" }, OWNER), /Web has no device "watch" \(devices: desktop, mobile\)/);
  } finally {
    await runner.stop();
    fx.cleanup();
  }
});
