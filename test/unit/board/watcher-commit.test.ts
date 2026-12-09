// A commit that brings a new vibeboard.config.json (a branch merged into the main checkout) is recaptured with the
// flows of that commit: the vibeboard project's commit run asked for examples/demo-web specs the new config had moved
// away from, a few milliseconds before the board's flow list caught up ("no test of this spec ran").
import assert from "node:assert/strict";
import { test } from "node:test";
import { ProjectWatcher, type WatcherDeps } from "../../../src/board/watcher.ts";
import type { Flow, GitState, Project } from "../../../src/shared/types.ts";

const flow = (id: string): Flow => ({ id, app: "web", path: id, watch: [], quarantined: false, proposedBy: null }) as unknown as Flow;

test("a commit recapture reloads the config and asks for the flows of the new tree, not the board's stale list", async () => {
  const project = { id: "prj_1", slug: "vb", root: "/repo", archivedAt: null } as unknown as Project;
  const order: string[] = [];
  const captured: string[][] = [];
  let configVersion = "old";
  const deps = {
    ctx: {
      log: { debug() {}, info() {}, warn() {}, error() {} },
      bus: { emit() {} },
      services: {
        settings: { get: () => ({ git: { autoRecaptureOnCommit: true } }) },
        runner: {
          refreshFlows: async () => {
            order.push("refreshFlows");
            return [flow("e2e/app.spec.ts"), flow("e2e/board.spec.ts")];
          },
          capture: async (req: { flowIds: string[] }) => {
            captured.push(req.flowIds);
            return [];
          },
        },
      },
    },
    projects: {
      reloadConfig: () => {
        order.push("reloadConfig");
        configVersion = "new";
      },
      lastGoodConfig: () => {
        order.push(`config:${configVersion}`);
        return { apps: { web: { flowsDir: configVersion === "new" ? "e2e" : "examples/demo-web/e2e" } } };
      },
    },
    git: {
      inputsKeyAt: async (_root: string, sha: string) => `inputs-${sha}`,
      changedBetween: async () => ["vibeboard.config.json", "e2e/app.spec.ts"],
      knownSubmodules: () => [],
    },
    board: {
      markCommitted: () => 0,
      // Still the old config's flows: the sync the config change starts has not run yet.
      flows: () => [flow("examples/demo-web/e2e/settings.spec.ts"), flow("examples/demo-web/e2e/sign-in.spec.ts")],
    },
    states: {},
    onState() {},
  } as unknown as WatcherDeps;
  const watcher = new ProjectWatcher(deps, project);
  const prev = { head: "aaa", branch: "main" } as GitState;
  const next = { head: "bbb", branch: "main" } as GitState;
  await (watcher as unknown as { onCommit(p: Project, a: GitState, b: GitState): Promise<void> }).onCommit(project, prev, next);
  assert.deepEqual(order.slice(0, 2), ["reloadConfig", "config:new"]);
  assert.deepEqual(captured, [["e2e/app.spec.ts", "e2e/board.spec.ts"]]);
});
