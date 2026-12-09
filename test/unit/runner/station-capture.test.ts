// A capture at a thread's station, through the real runner with a fake Playwright: it runs in the station's own
// folder (no other warm checkout, no sync over the thread's code), the station cannot be parked or switched while it
// runs, and the stations view shows the device at work.
import assert from "node:assert/strict";
import { existsSync, readFileSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { test } from "node:test";
import type { SettingsService } from "../../../src/core/context.ts";
import { defaultSettings } from "../../../src/platform/settings.ts";
import { realProcesses, type ExecResult, type ProcessAdapter } from "../../../src/runner/procs.ts";
import { RunnerServiceImpl } from "../../../src/runner/service.ts";
import { StationBusyError } from "../../../src/runner/stations.ts";
import type { VibeBoardConfig } from "../../../src/shared/config.ts";
import { BOARD_CONFIG, createBoardFixture } from "../../helpers/board.ts";
import { onAbort } from "../../helpers/abort.ts";

const FILES = {
  "e2e/home.spec.ts": `import { test } from "@playwright/test";
import { shot } from "./vibeboard";
test("home", async ({ page }, testInfo) => {
  await page.goto("/home");
  await shot(page, testInfo, "home");
});
`,
};
const CONFIG = { ...BOARD_CONFIG, worktree: { install: "true" } } as unknown as VibeBoardConfig;
const OWNER = { kind: "owner" as const, name: "Owner" };

/** `playwright test` that runs until it is killed, and says where it was started. */
function fakePlaywright(cwds: (string | undefined)[]): ProcessAdapter {
  return {
    ...realProcesses,
    async exec(file, args, opts = {}) {
      if (!/playwright|npx/.test(file) || !args.includes("test")) return realProcesses.exec(file, args, opts);
      cwds.push(opts.cwd);
      const killed: ExecResult = { code: null, signal: "SIGTERM", stdout: "", stderr: "", timedOut: false, error: null };
      return new Promise((resolve) => onAbort(opts.signal, () => resolve(killed)));
    },
  };
}

async function until(what: string, check: () => boolean): Promise<void> {
  const end = Date.now() + 15_000;
  while (!check()) {
    if (Date.now() > end) throw new Error(`timed out waiting for ${what}`);
    await new Promise((r) => setTimeout(r, 20));
  }
}

test("a capture at a thread's station runs in place, and the station stays put until it ends", async () => {
  const fx = await createBoardFixture(FILES, CONFIG);
  const settings = defaultSettings();
  fx.ctx.services.settings = { get: () => settings, update: () => settings } as unknown as SettingsService;
  const cwds: (string | undefined)[] = [];
  const runner = new RunnerServiceImpl(fx.ctx, { procs: fakePlaywright(cwds) });
  fx.ctx.services.runner = runner;
  try {
    await runner.refreshFlows(fx.project.id);
    const head = fx.repo.git("rev-parse", "HEAD");
    const claimed = await runner.stations.claim({ projectId: fx.project.id, taskId: "tsk_1", sha: head, branch: "vibeboard/home-1" });
    assert.ok(claimed.ok);
    const path = claimed.record.path;
    // The thread's uncommitted work: a capture must see it, and must not wipe it.
    writeFileSync(join(path, "wip.ts"), "the thread's uncommitted file\n");
    let synced = 0;
    const acquire = runner.warm.acquire.bind(runner.warm);
    runner.warm.acquire = async (input) => {
      synced++;
      return acquire(input);
    };
    const [run] = await runner.capture({ projectId: fx.project.id, checkout: path, flowIds: ["e2e/home.spec.ts"], trigger: "manual", requestedBy: OWNER });
    await until("the flows to start", () => cwds.length === 1);
    assert.equal(cwds[0], path, "the flows run in the station itself");
    assert.equal(synced, 0, "no warm checkout was synced for it");
    assert.match(readFileSync(join(runner.runDir(run), "run.log"), "utf8"), /at the thread's station .*: no sync/);
    assert.ok(existsSync(join(path, "wip.ts")));
    // While it captures the station is busy: not parked, not given to another thread.
    assert.equal(runner.warm.busy(path), true);
    await assert.rejects(runner.stations.park("tsk_1"), StationBusyError);
    const view = await runner.stations.view(fx.project.id);
    assert.equal(view.stations[0].phase, "capturing");
    assert.equal(view.stations[0].devices.length, 1);
    assert.match(view.stations[0].devices[0].table, /^vibeboard-web-/);
    // The capture ends: the station can be parked, and the thread's file went into its parked commit.
    runner.cancel(run.id);
    await runner.wait(run.id);
    await until("the station to be free of the run", () => !runner.warm.busy(path));
    const parked = await runner.stations.park("tsk_1");
    assert.equal(parked.state, "parked");
    assert.ok(!existsSync(join(path, "wip.ts")));
    assert.equal(fx.repo.git("show", "refs/vibeboard/tasks/tsk_1/parked:wip.ts"), "the thread's uncommitted file");
  } finally {
    await runner.stop();
    fx.cleanup();
  }
});
