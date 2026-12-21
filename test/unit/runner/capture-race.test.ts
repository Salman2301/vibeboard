// Apply's confirm run and the git watcher's commit run ask for the same recapture a moment apart: the second must see
// the first in the queue, even when both calls are in flight at once (each awaits before it inserts its run).
import assert from "node:assert/strict";
import { test } from "node:test";
import { realProcesses, type ExecResult, type ProcessAdapter } from "../../../src/runner/procs.ts";
import { RunnerServiceImpl } from "../../../src/runner/service.ts";
import { createBoardFixture } from "../../helpers/board.ts";
import { onAbort } from "../../helpers/abort.ts";

const SPEC = `import { test } from "@playwright/test";
import { shot } from "./vibeboard";
test("home", async ({ page }) => { await page.goto("/"); await shot(page, "home"); });
`;

/** `playwright test` that runs until it is stopped: the first run stays active while the second request arrives. */
const holdingPlaywright: ProcessAdapter = {
  ...realProcesses,
  async exec(file, args, opts = {}) {
    if (!/playwright|npx/.test(file) || !args.includes("test")) return realProcesses.exec(file, args, opts);
    return new Promise<ExecResult>((resolve) => onAbort(opts.signal, () => resolve({ code: null, signal: "SIGTERM", stdout: "", stderr: "", timedOut: false, error: null })));
  },
};

test("a confirm run and a commit run asked for at the same moment make one recapture", async () => {
  const fx = await createBoardFixture({ "e2e/home.spec.ts": SPEC });
  const runner = new RunnerServiceImpl(fx.ctx, { procs: holdingPlaywright });
  fx.ctx.services.runner = runner;
  try {
    await runner.refreshFlows(fx.project.id);
    const by = { kind: "owner" as const, name: "Owner" };
    const [confirm, commit] = await Promise.all([
      runner.capture({ projectId: fx.project.id, trigger: "confirm", requestedBy: by }),
      runner.capture({ projectId: fx.project.id, trigger: "commit", requestedBy: by }),
    ]);
    assert.equal(confirm.length, 1);
    assert.deepEqual(commit, [], "the commit recapture found the confirm run covering its flows");
    assert.equal(runner.runs(fx.project.id, { active: true }).length, 1);
  } finally {
    for (const r of runner.runs(fx.project.id, { active: true })) runner.cancel(r.id);
    await runner.stop();
    fx.cleanup();
  }
});
