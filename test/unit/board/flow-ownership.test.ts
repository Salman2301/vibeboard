// A flow per screen (docs/plans/screen-flows-and-store.md, decisions 1-4): the target wins. A flow made for a
// screen takes it from a journey that passed through, keeping the screen's row; two flows made for one screen leave
// it with the earliest registered and flag the other a duplicate; a screen nobody targets goes to the earliest
// registered flow passing through, and never stays with an imported lane a flow with a file takes it from; a
// proposed flow never takes a screen from an applied one but owns a screen new to the board. Steps, deps and targets
// (the last screenshot, read from the steps) are stored (aliases resolved), gotos to a screen's route draw arrows
// as the step list links them, and rows from before migration v11 read as no steps.
import assert from "node:assert/strict";
import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { test } from "node:test";
import type { DiscoveredFlow } from "../../../src/core/context.ts";
import { applySchema, openDb, schemaVersion } from "../../../src/core/db.ts";
import { toFlow, type FlowRow, type ScreenRow } from "../../../src/board/rows.ts";
import { guestFlow } from "../../../src/board/lens.ts";
import { IMPORTED_FLOW_PREFIX, syncFlowRows } from "../../../src/board/sync.ts";
import { parseFlowFile } from "../../../src/runner/discovery.ts";
import type { AppConfig, VibeBoardConfig } from "../../../src/shared/config.ts";
import type { FlowStep } from "../../../src/shared/types.ts";
import { createTestCtx } from "../../helpers/ctx.ts";

const PROJECT = "prj_1";
const CONFIG = {
  version: 1,
  name: "Demo",
  baseBranch: "main",
  apps: { web: { title: "Web", platform: "web", runner: "playwright", flowsDir: "e2e", inputs: ["src/**"] } },
  screens: { routes: { home: "/", settings: "/settings/", profile: "/profile" } },
} as unknown as VibeBoardConfig;

function world() {
  const ctx = createTestCtx();
  const at = new Date().toISOString();
  ctx.db.prepare("INSERT INTO projects (id, slug, name, root, color, created_at, updated_at) VALUES (?, 'demo', 'Demo', ?, '#000', ?, ?)").run(PROJECT, ctx.home, at, at);
  return {
    ctx,
    sync: (flows: DiscoveredFlow[], proposed?: Map<string, string>) => syncFlowRows(ctx.db, PROJECT, ctx.home, CONFIG, flows, proposed),
    flow: (id: string) => toFlow(ctx.db.prepare("SELECT * FROM flows WHERE project_id = ? AND id = ?").get(PROJECT, id) as unknown as FlowRow),
    screen: (id: string) => ctx.db.prepare("SELECT * FROM screens WHERE project_id = ? AND id = ?").get(PROJECT, id) as unknown as ScreenRow,
    edges: (flowId: string) =>
      ctx.db
        .prepare("SELECT from_screen, to_screen, label, cross_lane FROM edges WHERE project_id = ? AND flow_id = ? ORDER BY from_screen, to_screen")
        .all(PROJECT, flowId)
        .map((row) => ({ ...row })),
    /** What board.setProposed does: the flow is a task's until applied (null). */
    propose: (flowId: string, taskId: string | null) => ctx.db.prepare("UPDATE flows SET proposed_by = ? WHERE project_id = ? AND id = ?").run(taskId, PROJECT, flowId),
    registeredAt: (flowId: string, at: string) => ctx.db.prepare("UPDATE flows SET added_at = ? WHERE project_id = ? AND id = ?").run(at, PROJECT, flowId),
  };
}

function flow(path: string, screens: string[], extra: Partial<DiscoveredFlow> = {}): DiscoveredFlow {
  return { path, app: "web", name: "", watch: [], roles: [], screens: screens.map((id) => ({ name: id, screenId: id, via: null })), ...extra };
}

const shot = (screenId: string): FlowStep => ({ kind: "shot", label: `Screenshot ${screenId}`, screenId });
const goto = (url: string): FlowStep => ({ kind: "goto", label: `Go to ${url}`, url });
const tap = (label: string): FlowStep => ({ kind: "tap", label });

test("a flow made for a screen takes it from the journey passing through; the screen keeps its row and history", () => {
  const w = world();
  try {
    const journey = flow("e2e/journey.spec.ts", ["home", "settings", "profile"]);
    w.sync([journey]);
    assert.equal(w.screen("settings").flow_id, journey.path);
    assert.equal(w.flow(journey.path).targetScreen, "profile");
    w.ctx.db.prepare("UPDATE screens SET version_seq = 4 WHERE project_id = ? AND id = 'settings'").run(PROJECT);
    const before = w.screen("settings");

    const settings = flow("e2e/settings.spec.ts", ["home", "settings"]);
    const result = w.sync([journey, settings]);
    assert.ok(result.changed);
    const after = w.screen("settings");
    assert.equal(after.flow_id, settings.path, "the target wins");
    assert.equal(after.ord, 1, "its place in its owner's list");
    assert.equal(after.first_seen_at, before.first_seen_at);
    assert.equal(after.version_seq, 4);
    assert.equal(w.screen("home").flow_id, journey.path, "a screen nobody targets stays where it was");
    assert.equal(w.screen("profile").flow_id, journey.path);
    assert.equal(w.flow(settings.path).targetScreen, "settings");
    assert.equal(w.flow(settings.path).duplicateOf, null);
    assert.equal(w.flow(journey.path).duplicateOf, null);

    assert.equal(w.sync([journey, settings]).changed, false, "a second identical sync writes nothing");

    // The settings flow gone, the journey has the screen back.
    w.sync([journey]);
    assert.equal(w.screen("settings").flow_id, journey.path);
  } finally {
    w.ctx.cleanup();
  }
});

test("two flows made for one screen: the earliest registered owns it and the other is its duplicate", () => {
  const w = world();
  try {
    const first = flow("e2e/z-settings.spec.ts", ["settings"]);
    const second = flow("e2e/a-settings.spec.ts", ["home", "settings"]);
    w.sync([first]);
    w.registeredAt(first.path, "2000-01-01T00:00:00.000Z");
    w.sync([second, first]);
    assert.equal(w.screen("settings").flow_id, first.path, "registration order, not discovery or id order");
    assert.equal(w.flow(second.path).duplicateOf, first.path);
    assert.equal(w.flow(first.path).duplicateOf, null);
    assert.equal(w.screen("home").flow_id, second.path, "a duplicate still owns the screens it alone takes");

    // The earlier one removed: the other owns its target and is no duplicate any more.
    w.sync([second]);
    assert.notEqual(w.flow(first.path).removedAt, null);
    assert.equal(w.screen("settings").flow_id, second.path);
    assert.equal(w.flow(second.path).duplicateOf, null);
  } finally {
    w.ctx.cleanup();
  }
});

test("registered together, two flows for one screen go by id", () => {
  const w = world();
  try {
    const b = flow("e2e/b.spec.ts", ["settings"]);
    const a = flow("e2e/a.spec.ts", ["settings"]);
    w.sync([b, a]);
    assert.equal(w.screen("settings").flow_id, a.path);
    assert.equal(w.flow(b.path).duplicateOf, a.path);
  } finally {
    w.ctx.cleanup();
  }
});

test("a proposed flow never takes a screen from an applied flow, but owns a screen new to the board", () => {
  const w = world();
  try {
    const journey = flow("e2e/journey.spec.ts", ["home", "settings", "profile"]);
    w.sync([journey]);
    const proposedSettings = flow("e2e/settings.spec.ts", ["home", "settings"]);
    const proposedBilling = flow("e2e/billing.spec.ts", ["home", "billing"]);
    // As the runner does: the discovery that brings in the task's new files stores them as proposed in one pass.
    w.sync([journey, proposedSettings, proposedBilling], new Map([proposedSettings.path, proposedBilling.path].map((id) => [id, "tsk_1"])));
    assert.equal(w.flow(proposedSettings.path).proposedBy, "tsk_1");
    assert.equal(w.screen("settings").flow_id, journey.path, "not taken even for the first sync");
    w.sync([journey, proposedSettings, proposedBilling]);
    assert.equal(w.screen("settings").flow_id, journey.path, "the applied journey keeps it");
    assert.equal(w.screen("home").flow_id, journey.path);
    assert.equal(w.screen("billing").flow_id, proposedBilling.path, "only the proposal takes it");
    assert.equal(w.flow(proposedSettings.path).duplicateOf, null, "the journey does not target settings");

    // Not rediscovered (its worktree is gone for now), a proposal stays on the board and still owns nothing taken.
    w.sync([journey]);
    assert.equal(w.screen("settings").flow_id, journey.path);
    assert.equal(w.screen("billing").flow_id, proposedBilling.path);

    // Applied: the target wins.
    w.propose(proposedSettings.path, null);
    w.sync([journey, proposedSettings, proposedBilling]);
    assert.equal(w.screen("settings").flow_id, proposedSettings.path);
  } finally {
    w.ctx.cleanup();
  }
});

test("a proposed flow targeting a screen an applied flow targets is its duplicate", () => {
  const w = world();
  try {
    const applied = flow("e2e/settings.spec.ts", ["settings"]);
    w.sync([applied]);
    const proposal = flow("e2e/settings-2.spec.ts", ["settings"]);
    w.sync([applied, proposal]);
    w.propose(proposal.path, "tsk_1");
    w.registeredAt(applied.path, "2030-01-01T00:00:00.000Z");
    w.sync([applied, proposal]);
    assert.equal(w.screen("settings").flow_id, applied.path, "registered later, yet applied");
    assert.equal(w.flow(proposal.path).duplicateOf, applied.path);
  } finally {
    w.ctx.cleanup();
  }
});

test("a goto to a board screen's route draws an arrow to the next screenshot, labelled with the tap between", () => {
  const w = world();
  try {
    const journey = flow("e2e/journey.spec.ts", ["home", "profile"]);
    const settings = flow("e2e/settings.spec.ts", ["settings"], {
      steps: [{ kind: "sign-in", label: "Sign in as admin", role: "admin" }, goto("http://localhost:3000/?tab=1#top"), tap('Tap "Menu"'), tap('Tap "Settings"'), shot("settings")],
    });
    w.sync([journey, settings]);
    assert.deepEqual(w.edges(settings.path), [{ from_screen: "home", to_screen: "settings", label: 'Tap "Menu"', cross_lane: 1 }]);
    assert.deepEqual(w.edges(journey.path), [{ from_screen: "home", to_screen: "profile", label: null, cross_lane: 0 }], "flows with no steps: arrows between screenshots only");

    // A goto to its own screen, to an unknown route, or overtaken by another goto links nothing.
    const profile = flow("e2e/profile.spec.ts", ["profile", "settings"], {
      steps: [goto("/profile/"), shot("profile"), goto("/nowhere"), shot("settings"), goto("/"), goto("/settings"), { kind: "input", label: 'Type "Ada"' }, shot("settings")],
    });
    w.sync([journey, settings, profile]);
    assert.deepEqual(w.edges(profile.path), [{ from_screen: "profile", to_screen: "settings", label: null, cross_lane: 1 }]);

    // Steps changing redraw the arrows.
    w.sync([journey, { ...settings, steps: [goto("/profile"), tap('Tap "Settings"'), shot("settings")] }, profile]);
    assert.deepEqual(w.edges(settings.path), [{ from_screen: "profile", to_screen: "settings", label: 'Tap "Settings"', cross_lane: 1 }]);
  } finally {
    w.ctx.cleanup();
  }
});

test("a goto matches a screen's route as the step list does: a route parameter, a base-URL template", () => {
  const w = world();
  try {
    const users = flow("e2e/users.spec.ts", ["user-detail"]);
    const home = flow("e2e/home.spec.ts", ["home"]);
    w.sync([users, home]);
    // Captured at /users/42, the screen's route reads as /users/:id.
    w.ctx.db.prepare("UPDATE screens SET route = '/users/:id' WHERE project_id = ? AND id = 'user-detail'").run(PROJECT);
    const edit = flow("e2e/user-edit.spec.ts", ["user-edit"], { steps: [goto("/users/42"), tap('Click "Edit"'), shot("user-edit")] });
    const settings = flow("e2e/settings.spec.ts", ["settings"], { steps: [goto("${BASE_URL}/"), tap('Tap "Settings"'), shot("settings")] });
    w.sync([users, home, edit, settings]);
    assert.deepEqual(w.edges(edit.path), [{ from_screen: "user-detail", to_screen: "user-edit", label: 'Click "Edit"', cross_lane: 1 }]);
    assert.deepEqual(w.edges(settings.path), [{ from_screen: "home", to_screen: "settings", label: 'Tap "Settings"', cross_lane: 1 }]);
  } finally {
    w.ctx.cleanup();
  }
});

test("a goto in one test of a spec never links to a screenshot of the next test: each starts on a fresh page", () => {
  const w = world();
  try {
    // Test 1 ends on a goto home; test 2 clicks Profile on whatever page it opens with.
    const spec = flow("e2e/pages.spec.ts", ["settings", "profile"], {
      steps: [{ ...goto("/"), test: 1 }, { ...tap('Click "Settings"'), test: 1 }, { ...shot("settings"), test: 1 }, { ...goto("/"), test: 1 }, { ...tap('Click "Profile"'), test: 2 }, { ...shot("profile"), test: 2 }],
    });
    w.sync([spec, flow("e2e/home.spec.ts", ["home"])]);
    assert.deepEqual(w.edges(spec.path), [
      { from_screen: "home", to_screen: "settings", label: 'Click "Settings"', cross_lane: 1 },
      { from_screen: "settings", to_screen: "profile", label: null, cross_lane: 0 },
    ]);
  } finally {
    w.ctx.cleanup();
  }
});

test("steps and deps are stored, screenshot steps and the target naming canonical screens", () => {
  const w = world();
  try {
    const main = flow("e2e/main.spec.ts", ["old-name"]);
    // A proposal that is not rediscovered when the screen is renamed still follows it.
    const proposal = flow("e2e/proposal.spec.ts", ["old-name"], { steps: [goto("/"), shot("old-name")] });
    w.sync([main, proposal]);
    w.propose(proposal.path, "tsk_1");
    const renamed = w.sync([flow(main.path, ["new-name"])]);
    assert.deepEqual(renamed.renamedScreens, [{ from: "old-name", to: "new-name" }]);
    assert.equal(w.flow(proposal.path).targetScreen, "new-name");
    assert.deepEqual(w.flow(proposal.path).steps, [goto("/"), { ...shot("old-name"), screenId: "new-name" }], "the label stays what the file says");

    // A discovery still naming the old id (a stale map, a branch) stores the canonical one.
    const other = flow("e2e/other.spec.ts", ["old-name"], {
      steps: [tap('Tap "Open"'), shot("old-name"), { kind: "bogus" } as unknown as FlowStep],
      deps: ["e2e/helpers/sign-in.ts", "e2e/helpers/sign-in.ts", "", 3 as unknown as string, "e2e/vibeboard/launch.yaml"],
    });
    w.sync([flow(main.path, ["new-name"]), other]);
    const stored = w.flow(other.path);
    assert.deepEqual(stored.steps, [tap('Tap "Open"'), { ...shot("old-name"), screenId: "new-name" }]);
    assert.deepEqual(stored.deps, ["e2e/helpers/sign-in.ts", "e2e/vibeboard/launch.yaml"]);
    assert.equal(stored.targetScreen, "new-name");
  } finally {
    w.ctx.cleanup();
  }
});

const WEB = (CONFIG.apps as Record<string, AppConfig>).web;
const MOBILE: AppConfig = { title: "Mobile", platform: "ios", runner: "maestro", flowsDir: "maestro", inputs: [] };

/** A flow file as discovery reads it (parseFlowFile), from text alone: no checkout behind it. */
function discovered(repoRelPath: string, text: string): DiscoveredFlow {
  const app = repoRelPath.endsWith(".yaml") ? MOBILE : WEB;
  const { errors: _errors, subflows: _subflows, ...found } = parseFlowFile({ root: "/nowhere", appId: "web", app, config: { ...CONFIG, apps: { web: app } }, repoRelPath, text });
  return found;
}

test("the target is the last screenshot, even of a screen taken before (as discovery reads the file)", () => {
  const w = world();
  try {
    const spec = discovered(
      "e2e/round-trip.spec.ts",
      `import { test } from "@playwright/test";
test("round trip", async ({ page }, testInfo) => {
  await page.goto("/");
  await shot(page, testInfo, "home");
  await page.getByRole("link", { name: "Settings" }).click();
  await shot(page, testInfo, "settings");
  await page.getByRole("button", { name: "Save" }).click();
  await shot(page, testInfo, "home");
});
`,
    );
    const yaml = discovered("maestro/round-trip.yaml", "appId: x\n---\n- launchApp\n- takeScreenshot: home\n- tapOn: Settings\n- takeScreenshot: profile\n- tapOn: Back\n- takeScreenshot: home\n");
    assert.deepEqual(spec.screens.map((s) => s.screenId), ["home", "settings"], "discovery lists each screen once");
    // Registered first, a flow made for settings keeps it: the round trip is for home.
    const settings = flow("e2e/settings.spec.ts", ["settings"]);
    w.sync([settings]);
    w.registeredAt(settings.path, "2000-01-01T00:00:00.000Z");
    w.sync([settings, spec, yaml]);
    assert.equal(w.flow(spec.path).targetScreen, "home");
    assert.deepEqual(w.flow(spec.path).screenIds, ["home", "settings"]);
    assert.equal(w.flow(yaml.path).targetScreen, "home");
    assert.equal(w.screen("settings").flow_id, settings.path, "the round trip passes through settings");
    assert.equal(w.flow(settings.path).duplicateOf, null);
    assert.equal(w.screen("profile").flow_id, yaml.path);

    // Steps cut short before the list's last screen (a very long flow): the list says the target.
    w.sync([settings, { ...spec, steps: (spec.steps ?? []).slice(0, 2) }]);
    assert.equal(w.flow(spec.path).targetScreen, "settings");
  } finally {
    w.ctx.cleanup();
  }
});

test("a screen no flow targets goes to the earliest registered flow passing through it, not the first by path", () => {
  const w = world();
  try {
    const home = flow("e2e/home.spec.ts", ["home"]);
    const late = flow("e2e/a-journey.spec.ts", ["home", "profile"]);
    const early = flow("e2e/z-journey.spec.ts", ["home", "settings"]);
    w.sync([early]);
    w.registeredAt(early.path, "2000-01-02T00:00:00.000Z");
    w.sync([home, late, early]);
    assert.equal(w.screen("home").flow_id, home.path);
    w.sync([late, early]);
    assert.equal(w.screen("home").flow_id, early.path);
  } finally {
    w.ctx.cleanup();
  }
});

test("an imported lane keeps only the screens no flow with a file takes", () => {
  const w = world();
  try {
    const lane = `${IMPORTED_FLOW_PREFIX}onb`;
    const at = new Date().toISOString();
    w.ctx.db.prepare("INSERT INTO flows (project_id, id, app, path, name, screen_ids, added_at) VALUES (?, ?, 'web', ?, 'Onboarding', '[\"welcome\",\"home\",\"tour\"]', '1999-01-01T00:00:00.000Z')").run(PROJECT, lane, lane);
    const screen = w.ctx.db.prepare("INSERT INTO screens (project_id, id, title, app, aliases, flow_id, ord, version_seq, first_seen_at) VALUES (?, ?, ?, 'web', '[]', ?, 0, 3, ?)");
    for (const id of ["welcome", "home", "tour"]) screen.run(PROJECT, id, id, lane, at);

    const onboarding = flow("e2e/onboarding.spec.ts", ["welcome", "home"]);
    w.sync([onboarding]);
    assert.equal(w.screen("home").flow_id, onboarding.path, "its target");
    assert.equal(w.screen("welcome").flow_id, onboarding.path, "a flow that runs takes it from the lane that never does");
    assert.equal(w.screen("welcome").version_seq, 3, "with its history");
    assert.equal(w.screen("tour").flow_id, lane, "no flow takes it: it stays");
    assert.equal(w.flow(lane).removedAt, null);
  } finally {
    w.ctx.cleanup();
  }
});

test("a flow named only at run time keeps its stored target and steps", () => {
  const w = world();
  try {
    const known = flow("e2e/dynamic.spec.ts", ["report"], { steps: [goto("/reports"), shot("report")], deps: ["e2e/helpers.ts"] });
    w.sync([known]);
    w.sync([flow(known.path, [])]);
    const kept = w.flow(known.path);
    assert.equal(kept.targetScreen, "report");
    assert.deepEqual(kept.screenIds, ["report"]);
    assert.deepEqual(kept.steps, [goto("/reports"), shot("report")]);
    assert.deepEqual(kept.deps, ["e2e/helpers.ts"]);
    assert.equal(w.screen("report").flow_id, known.path);
  } finally {
    w.ctx.cleanup();
  }
});

test("migration v11: flows from before it, and rows written without the new columns, read as no steps, deps or target", () => {
  const home = mkdtempSync(join(tmpdir(), "vibeboard-v11-"));
  try {
    const db = openDb(home);
    for (const column of ["target_screen", "duplicate_of", "steps", "deps"]) db.exec(`ALTER TABLE flows DROP COLUMN ${column}`);
    db.prepare("UPDATE meta SET value = '10' WHERE key = 'schema_version'").run();
    const at = new Date().toISOString();
    db.prepare("INSERT INTO projects (id, slug, name, root, color, created_at, updated_at) VALUES (?, 'demo', 'Demo', '/tmp/demo', '#000', ?, ?)").run(PROJECT, at, at);
    const insert = "INSERT INTO flows (project_id, id, app, path, name, screen_ids, added_at) VALUES (?, ?, 'web', ?, 'Old', '[\"home\"]', ?)";
    db.prepare(insert).run(PROJECT, "e2e/old.spec.ts", "e2e/old.spec.ts", at);
    applySchema(db);
    assert.ok(schemaVersion(db)! >= 11);
    db.prepare(insert).run(PROJECT, "e2e/new.spec.ts", "e2e/new.spec.ts", at);
    for (const id of ["e2e/old.spec.ts", "e2e/new.spec.ts"]) {
      const f = toFlow(db.prepare("SELECT * FROM flows WHERE project_id = ? AND id = ?").get(PROJECT, id) as unknown as FlowRow);
      assert.deepEqual([f.steps, f.deps, f.targetScreen, f.duplicateOf], [[], [], null, null], id);
    }
    db.close();
  } finally {
    rmSync(home, { recursive: true, force: true });
  }
});

test("a guest's flow keeps its step labels and links but not where they are in the code or the files it runs", () => {
  const w = world();
  try {
    const helper: FlowStep = { kind: "sign-in", label: "Sign in as admin", role: "admin", file: "e2e/helpers.ts", line: 4 };
    w.sync([flow("e2e/settings.spec.ts", ["settings"], { steps: [helper, goto("/settings"), { ...shot("settings"), line: 9 }], deps: ["e2e/helpers.ts"] })]);
    const seen = guestFlow(w.flow("e2e/settings.spec.ts"));
    assert.deepEqual(seen.steps, [{ kind: "sign-in", label: "Sign in as admin", role: "admin" }, goto("/settings"), shot("settings")]);
    assert.deepEqual(seen.deps, []);
    assert.equal(seen.targetScreen, "settings");
  } finally {
    w.ctx.cleanup();
  }
});
