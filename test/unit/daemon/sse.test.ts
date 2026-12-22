import assert from "node:assert/strict";
import { test } from "node:test";
import { eventForViewer } from "../../../src/daemon/sse.ts";
import type { ProjectSetup, Run, VibeBoardEvent, Viewer } from "../../../src/shared/types.ts";

const OWNER: Viewer = { role: "owner", name: "Owner", guestId: null, projectIds: "all", canComment: true };
const GUEST: Viewer = { role: "guest", name: "Ana", guestId: "gst_1", projectIds: ["prj_shared"], canComment: true };

const setup: ProjectSetup = {
  projectId: "prj_shared",
  state: "ready",
  initTaskId: null,
  proposal: null,
  roles: [],
  environments: [],
  budget: 20,
  productionData: false,
  confirmedAt: null,
  updatedAt: "2026-10-27T00:00:00.000Z",
};

test("page and frontier events reach guests of that project only", () => {
  const events = (projectId: string): VibeBoardEvent[] => [
    { type: "pages.changed", projectId },
    { type: "frontier.changed", projectId, pageId: "pg_1" },
  ];
  for (const event of events("prj_shared")) assert.deepEqual(eventForViewer(GUEST, event), event);
  for (const event of events("prj_other")) {
    assert.equal(eventForViewer(GUEST, event), null);
    assert.deepEqual(eventForViewer(OWNER, event), event);
  }
});

test("setup changes are for the owner only", () => {
  const event: VibeBoardEvent = { type: "setup.changed", projectId: "prj_shared", setup };
  assert.equal(eventForViewer(GUEST, event), null);
  assert.deepEqual(eventForViewer(OWNER, event), event);
});

test("a clone under way is for the owner only: it names a folder and maybe a private repository", () => {
  const event: VibeBoardEvent = { type: "clone.progress", clone: { root: "/Users/me/code/shop", repo: "github.com/me/shop", stage: "downloading", progress: 0.4, received: 1_000 } };
  assert.equal(eventForViewer(GUEST, event), null);
  assert.deepEqual(eventForViewer(OWNER, event), event);
});

test("a run's git state reaches guests field by field: no checkout, anchor or submodule paths (SSE and REST)", async () => {
  const { runForViewer } = await import("../../../src/runner/routes.ts");
  const git = { checkout: "/Users/me/repo", head: "a".repeat(40), branch: "main", tree: "b".repeat(40), dirty: true, quality: "ok" as const, inputs: { web: "k" }, dirtySubmodules: ["libs/ui"], anchor: "refs/vibeboard/runs/r1", at: "2026-11-01T00:00:00.000Z" };
  const run = { id: "run_1", projectId: "prj_shared", checkout: "/Users/me/repo", git, threadId: null, logTail: [], requestedBy: { kind: "owner", name: "Owner" }, error: null, retryReasons: [], progress: { flowId: null, flowIndex: 0, flowCount: 0, step: null, stepIndex: 0, stepCount: null }, failure: null } as unknown as Run;
  const event = eventForViewer(GUEST, { type: "run.updated", projectId: "prj_shared", run } as VibeBoardEvent);
  assert.ok(event && event.type === "run.updated");
  assert.deepEqual(event.run.git, { checkout: "", head: git.head, branch: "main", tree: git.tree, dirty: true, quality: "ok", inputs: {}, anchor: null, at: git.at });
  const rest = runForViewer(run, GUEST);
  assert.deepEqual(rest.git, { checkout: "", head: git.head, branch: "main", tree: git.tree, dirty: true, quality: "ok", inputs: { web: "k" }, anchor: null, at: git.at });
  assert.equal(runForViewer(run, OWNER).git?.dirtySubmodules?.[0], "libs/ui", "the owner sees it");
});

test("comment events reach guests with the element only: no components, sources, styles or component target", () => {
  const comment = {
    id: "cmt_1",
    projectId: "prj_shared",
    number: 1,
    screenId: "home",
    shotId: "shot_1",
    x: 10,
    y: 10,
    text: "Bigger",
    author: { kind: "owner", name: "Owner" },
    approval: "approved",
    status: "open",
    resolvedBy: null,
    replies: [],
    annotations: [],
    attachments: [],
    target: {
      selector: "button",
      tag: "button",
      role: "button",
      name: "Hire",
      text: "Hire",
      testId: null,
      component: ["Card", "App"],
      source: "src/Card.tsx:9",
      box: { x: 1, y: 2, w: 3, h: 4 },
      styles: { color: "red" },
      about: { name: "Card", source: "src/Card.tsx:9:7", chain: [{ name: "Card", source: "src/Card.tsx:9:7" }], instances: [], instanceCount: 1, scope: "instance" },
    },
  } as unknown as Extract<VibeBoardEvent, { type: "comment.updated" }>["comment"];
  const event: VibeBoardEvent = { type: "comment.updated", projectId: "prj_shared", comment };
  const seen = eventForViewer(GUEST, event) as Extract<VibeBoardEvent, { type: "comment.updated" }>;
  assert.ok(seen);
  assert.deepEqual(seen.comment.target, { selector: "button", tag: "button", role: "button", name: "Hire", text: "Hire", testId: null, component: [], source: null, box: { x: 1, y: 2, w: 3, h: 4 }, styles: {} });
  assert.deepEqual((eventForViewer(OWNER, event) as typeof seen).comment.target, comment.target);
});
