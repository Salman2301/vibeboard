// A capture's git handling end to end, through the runner service with a fake Playwright (git and the rest run for
// real): a worktree page's capture without a warm checkout copies and installs nothing into the owner's worktree
// (decision 7), and an edit inside a submodule under the app's inputs during a run taints it (its inputs key moved
// though the superproject's tree did not).
import assert from "node:assert/strict";
import { existsSync, writeFileSync } from "node:fs";
import { dirname, join } from "node:path";
import { test } from "node:test";
import { realProcesses, type ExecResult, type ProcessAdapter } from "../../../src/runner/procs.ts";
import { RunnerServiceImpl } from "../../../src/runner/service.ts";
import type { AppConfig, VibeBoardConfig } from "../../../src/shared/config.ts";
import { BOARD_CONFIG, createBoardFixture } from "../../helpers/board.ts";
import { solidPng } from "../../helpers/ctx.ts";
import { addSubmodule, addWorktree, isolateGit } from "../../helpers/git.ts";

isolateGit();

const SPEC = `import { test } from "@playwright/test";
import { shot } from "./vibeboard";
test("cart", async ({ page }, testInfo) => {
  await page.goto("/cart");
  await shot(page, testInfo, "cart");
});
`;
const OWNER = { kind: "owner" as const, name: "Owner" };

interface Call {
  file: string;
  args: string[];
  cwd: string | undefined;
}

/** `playwright test` passing with one shot (after `during` ran); every other command runs for real, and each is recorded. */
function fakePlaywright(calls: Call[], during: () => void = () => {}): ProcessAdapter {
  return {
    ...realProcesses,
    async exec(file, args, opts = {}) {
      calls.push({ file, args, cwd: opts.cwd });
      if (!/playwright|npx/.test(file) || !args.includes("test")) return realProcesses.exec(file, args, opts);
      during();
      const env = opts.env ?? {};
      const spec = (args.find((a) => a.endsWith("cart\\.spec\\.ts$")) ?? "").replace(/\\/g, "").replace(/\$$/, "");
      const png = join(dirname(env.PLAYWRIGHT_JSON_OUTPUT_NAME as string), "cart.png");
      writeFileSync(png, solidPng(8, 8, [200, 40, 40, 255]));
      const attachments = [{ name: "vibeboard:cart", path: png, contentType: "image/png" }];
      writeFileSync(env.PLAYWRIGHT_JSON_OUTPUT_NAME as string, JSON.stringify({ suites: [{ file: spec, specs: [{ title: "cart", file: spec, tests: [{ status: "expected", results: [{ status: "passed", attachments }] }] }] }] }));
      const result: ExecResult = { code: 0, signal: null, stdout: "", stderr: "", timedOut: false, error: null };
      return result;
    },
  };
}

function config(patch: Partial<VibeBoardConfig>, inputs = ["src/**"]): VibeBoardConfig {
  const out = { ...structuredClone(BOARD_CONFIG), ...patch };
  (out.apps.web as AppConfig).inputs = inputs;
  return out;
}

test("a worktree page's capture without a warm checkout copies and installs nothing into the owner's worktree", async () => {
  const fx = await createBoardFixture({ "e2e/cart.spec.ts": SPEC, ".gitignore": ".env.local\ninstalled.flag\n" }, config({ worktree: { install: "touch installed.flag", copyFiles: [".env.local"], warm: false } } as Partial<VibeBoardConfig>));
  writeFileSync(join(fx.project.root, ".env.local"), "SECRET=1\n");
  const wt = addWorktree(fx.project.root, "mine");
  const page = fx.addPage({ kind: "explore", slug: "wt", title: "wt (worktree)", branch: "mine", worktree: true, checkout: wt.path });
  const calls: Call[] = [];
  const runner = new RunnerServiceImpl(fx.ctx, { procs: fakePlaywright(calls) });
  fx.ctx.services.runner = runner;
  try {
    await runner.refreshFlows(fx.project.id);
    const [queued] = await runner.capture({ projectId: fx.project.id, pageId: page.id, trigger: "page", priority: "manual", requestedBy: OWNER });
    const run = await runner.wait(queued.id);
    assert.equal(run.status, "passed", run.error ?? "");
    assert.equal(run.checkout, wt.path);
    assert.equal(run.shotIds.length, 1);
    assert.ok(!existsSync(join(wt.path, "installed.flag")), "the install never ran in it");
    assert.ok(!existsSync(join(wt.path, ".env.local")), "nothing copied into it");
    assert.deepEqual(calls.filter((c) => c.file === "/bin/sh" && c.cwd === wt.path), []);
  } finally {
    await runner.stop();
    wt.cleanup();
    fx.cleanup();
  }
});

test("an edit inside a submodule under the inputs during a run taints it: its inputs key moved, the superproject's tree did not", async () => {
  const fx = await createBoardFixture({ "e2e/cart.spec.ts": SPEC }, config({}, ["src/**", "libs/ui/**"]));
  const added = addSubmodule(fx.project.root, "libs/ui", { "button.tsx": "export const Button = 1;\n" });
  const calls: Call[] = [];
  let edit = true;
  const runner = new RunnerServiceImpl(fx.ctx, { procs: fakePlaywright(calls, () => edit && writeFileSync(join(fx.project.root, "libs/ui/button.tsx"), "export const Button = 2;\n")) });
  fx.ctx.services.runner = runner;
  try {
    await runner.refreshFlows(fx.project.id);
    const [queued] = await runner.capture({ projectId: fx.project.id, trigger: "manual", priority: "manual", requestedBy: OWNER });
    const run = await runner.wait(queued.id);
    assert.equal(run.status, "passed", run.error ?? "");
    assert.equal(run.treeAfter, run.git?.tree, "the superproject's tree does not see the edit");
    assert.equal(run.tainted, true);

    // Nothing changes during the next run: not tainted.
    edit = false;
    const [again] = await runner.capture({ projectId: fx.project.id, trigger: "manual", priority: "manual", requestedBy: OWNER });
    assert.equal((await runner.wait(again.id)).tainted, false);
  } finally {
    await runner.stop();
    fx.cleanup();
    added.cleanup();
  }
});
