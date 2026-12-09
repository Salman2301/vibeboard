// A screen belongs to the flow that owns it (docs/plans/screen-flows-and-store.md, decisions 3 and 6): only the
// owner's shots become versions and page shots (any flow's while the owner cannot capture: gone, quarantined, an
// imported lane), a flow targeting the screen without owning it still leaves tries for review, another flow's shot
// on its way is a pass-through (its element map's route and links still count); editing
// the owner's file or a helper it runs makes exactly the screens it owns stale; get_screen shows the owner's way in.
import assert from "node:assert/strict";
import { createHash } from "node:crypto";
import { mkdirSync, mkdtempSync, readFileSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { dirname, join } from "node:path";
import { test } from "node:test";
import { ImageStore } from "../../../src/board/images.ts";
import { captureOfMap } from "../../../src/board/maps.ts";
import { registerBoardMcp, wayIn } from "../../../src/board/mcp.ts";
import type { DiscoveredFlow, IngestInput, McpCallCtx, McpToolResult } from "../../../src/core/context.ts";
import { ensurePageWorktree, pageCheckoutPath, pageWorktreesDir } from "../../../src/runner/pagecheckout.ts";
import type { ElementMap, FlowStep, Project } from "../../../src/shared/types.ts";
import { createBoardFixture, type BoardFixture } from "../../helpers/board.ts";
import { solidPng } from "../../helpers/ctx.ts";
import { FakeMcp } from "../comments/fixtures.ts";

const RED: [number, number, number, number] = [220, 30, 30, 255];
const BLUE: [number, number, number, number] = [30, 30, 220, 255];

const HOME: DiscoveredFlow = { path: "e2e/home.spec.ts", app: "web", name: "Home", watch: [], roles: [], screens: [{ name: "home", screenId: "home", via: null }] };
/** Passes home on its way to settings. */
const SETTINGS: DiscoveredFlow = {
  path: "e2e/settings.spec.ts",
  app: "web",
  name: "Settings",
  watch: [],
  roles: [],
  screens: [
    { name: "home", screenId: "home", via: null },
    { name: "settings", screenId: "settings", via: 'click "Settings"' },
  ],
};
/** Targets home too, registered after HOME: a duplicate target. */
const HOME_AGAIN: DiscoveredFlow = { path: "e2e/home-again.spec.ts", app: "web", name: "Home again", watch: [], roles: [], screens: [{ name: "home", screenId: "home", via: null }] };

const FILES = {
  "e2e/home.spec.ts": "// home\n",
  "e2e/settings.spec.ts": "// settings\n",
  "e2e/home-again.spec.ts": "// home again\n",
  "e2e/helpers/signin.ts": "// sign in\n",
};

function pngFile(rgba: [number, number, number, number]): string {
  const path = join(mkdtempSync(join(tmpdir(), "vibeboard-png-")), "shot.png");
  writeFileSync(path, solidPng(8, 8, rgba));
  return path;
}

function mapFile(url: string, links: string[]): string {
  const path = join(mkdtempSync(join(tmpdir(), "vibeboard-map-")), "map.json");
  writeFileSync(path, JSON.stringify({ v: 1, url, title: "", viewport: { w: 8, h: 8 }, page: { w: 8, h: 8 }, dpr: 1, elements: [], styles: [], links, aria: null }));
  return path;
}

/** MapStore.store reduced to what ingest relies on: content-addressed, path-only url. */
function fakeMapStore(fx: BoardFixture): void {
  fx.maps.store = async (projectId, jsonPath) => {
    const text = readFileSync(jsonPath, "utf8");
    const hash = createHash("sha256").update(text).digest("hex");
    const target = fx.maps.path(projectId, hash);
    mkdirSync(dirname(target), { recursive: true });
    writeFileSync(target, text);
    const map = JSON.parse(text) as ElementMap;
    return { hash, url: map.url, links: map.links, capture: captureOfMap(map) };
  };
}

/**
 * HOME, SETTINGS and HOME_AGAIN synced, with ownership as discovery records it: home targeted by HOME (owner) and
 * HOME_AGAIN (duplicate), settings by SETTINGS, which passes home on its way. Written here so these tests do not
 * depend on how sync derives it.
 */
async function threeFlows(): Promise<BoardFixture> {
  const fx = await createBoardFixture(FILES);
  await fx.board.syncFlows(fx.project.id, [HOME, SETTINGS, HOME_AGAIN]);
  const db = fx.ctx.db;
  const target = db.prepare("UPDATE flows SET target_screen = ?, duplicate_of = ? WHERE project_id = ? AND id = ?");
  target.run("home", null, fx.project.id, HOME.path);
  target.run("settings", null, fx.project.id, SETTINGS.path);
  target.run("home", HOME.path, fx.project.id, HOME_AGAIN.path);
  const owner = db.prepare("UPDATE screens SET flow_id = ? WHERE project_id = ? AND id = ?");
  owner.run(HOME.path, fx.project.id, "home");
  owner.run(SETTINGS.path, fx.project.id, "settings");
  return fx;
}

async function ingest(fx: BoardFixture, flow: DiscoveredFlow, files: IngestInput["files"], extra: Partial<IngestInput> = {}) {
  return fx.board.ingest({ projectId: fx.project.id, runId: "run_1", app: "web", flowId: flow.path, git: await fx.git.state(fx.project.id), trigger: "manual", taskId: null, tainted: false, files, ...extra });
}

const shotsOf = (fx: BoardFixture, screenId: string) => fx.ctx.db.prepare("SELECT id, version, kind, state, page_id FROM shots WHERE project_id = ? AND screen_id = ?").all(fx.project.id, screenId) as { id: string; version: number | null; kind: string; state: string; page_id: string | null }[];

// ------------------------------------------------------------------ ingest

test("a pass-through shot is not recorded (no shot, no version), but its element map's route and links still count", async () => {
  const fx = await threeFlows();
  try {
    fakeMapStore(fx);
    const res = await ingest(fx, SETTINGS, [
      { name: "home", path: pngFile(RED), mapPath: mapFile("/", ["/settings", "/help"]) },
      { name: "settings", path: pngFile(BLUE), mapPath: mapFile("/settings", []) },
    ]);
    assert.deepEqual(res.shots.map((s) => s.screenId), ["settings"]);
    assert.equal(res.newVersions, 1);
    assert.deepEqual(res.passedThrough, ["home"], "the run log names it");
    assert.deepEqual(shotsOf(fx, "home"), []);
    const home = fx.ctx.db.prepare("SELECT version_seq, route FROM screens WHERE project_id = ? AND id = 'home'").get(fx.project.id) as { version_seq: number; route: string | null };
    assert.equal(home.version_seq, 0);
    assert.equal(home.route, "/", "the route comes from the pass-through's element map");
    assert.deepEqual(
      fx.notedLinks.map((l) => [l.screenId, l.links]),
      [["home", ["/settings", "/help"]]],
      "the pass-through's links are noted (settings has none)",
    );

    // The owner's shot of home is its v1.
    const own = await ingest(fx, HOME, [{ name: "home", path: pngFile(RED) }]);
    assert.equal(own.newVersions, 1);
    assert.equal(own.shots[0].version, 1);
    // The pass-through never competes with it: other pixels, no new version and no flaky mark.
    const again = await ingest(fx, SETTINGS, [{ name: "home", path: pngFile(BLUE) }]);
    assert.deepEqual(again, { shots: [], newVersions: 0, flaky: [], passedThrough: ["home"] });
    assert.equal(fx.board.shot(own.shots[0].id).state, "current");
    assert.deepEqual(shotsOf(fx, "home").map((s) => s.id), [own.shots[0].id]);
  } finally {
    fx.cleanup();
  }
});

test("a flow that targets a screen it does not own leaves tries for review, never versions; a pass-through leaves neither", async () => {
  const fx = await threeFlows();
  try {
    const owned = await ingest(fx, HOME, [{ name: "home", path: pngFile(RED) }]);
    assert.equal(owned.newVersions, 1);

    // The duplicate target in a task: a candidate the owner can review.
    const tried = await ingest(fx, HOME_AGAIN, [{ name: "home", path: pngFile(BLUE) }], { taskId: "tsk_1" });
    assert.equal(tried.shots.length, 1);
    assert.deepEqual([tried.shots[0].kind, tried.shots[0].state, tried.shots[0].version], ["iteration", "candidate", null]);

    // On the main checkout it would compete with the owner's versions: not recorded.
    const baseline = await ingest(fx, HOME_AGAIN, [{ name: "home", path: pngFile(BLUE) }]);
    assert.deepEqual(baseline.shots, []);
    assert.equal(fx.board.shot(owned.shots[0].id).state, "current");

    // A pass-through in a task: nothing for home, its own screen's try is kept.
    const passing = await ingest(fx, SETTINGS, [{ name: "home", path: pngFile(BLUE) }, { name: "settings", path: pngFile(BLUE) }], { taskId: "tsk_1" });
    assert.deepEqual(passing.shots.map((s) => [s.screenId, s.kind]), [["settings", "iteration"]]);
    assert.deepEqual(shotsOf(fx, "home").map((s) => s.id).sort(), [owned.shots[0].id, tried.shots[0].id].sort());
  } finally {
    fx.cleanup();
  }
});

test("page shots follow ownership too; a new screen is recorded by the flow that found it, and so is a screen whose owner is gone", async () => {
  const fx = await threeFlows();
  try {
    const page = fx.addPage({ kind: "explore", slug: "staging", branch: "main" });
    const res = await ingest(fx, SETTINGS, [{ name: "home", path: pngFile(RED) }, { name: "settings", path: pngFile(RED) }], { pageId: page.id });
    assert.deepEqual(res.shots.map((s) => [s.screenId, s.pageId]), [["settings", page.id]]);
    assert.deepEqual(shotsOf(fx, "home"), []);

    // A screenshot no flow was known to take: the screen is created in this flow's lane, and recorded.
    const found = await ingest(fx, SETTINGS, [{ name: "profile", path: pngFile(BLUE) }]);
    assert.equal(found.newVersions, 1);
    assert.equal((fx.ctx.db.prepare("SELECT flow_id FROM screens WHERE project_id = ? AND id = 'profile'").get(fx.project.id) as { flow_id: string }).flow_id, SETTINGS.path);

    // The owner's file is gone (removed until the next discovery moves the screen): the flow passing it records it.
    fx.ctx.db.prepare("UPDATE flows SET removed_at = '2026-11-01T00:00:00.000Z' WHERE project_id = ? AND id = ?").run(fx.project.id, HOME.path);
    const orphan = await ingest(fx, SETTINGS, [{ name: "home", path: pngFile(BLUE) }]);
    assert.equal(orphan.newVersions, 1);
  } finally {
    fx.cleanup();
  }
});

test("while the owner is quarantined, or is an imported lane that never runs, the flow passing the screen records it", async () => {
  const fx = await threeFlows();
  try {
    // Captures of home run SETTINGS in its place (flowForScreen): its shot is home's version, not a pass-through.
    fx.ctx.db.prepare("UPDATE flows SET quarantined = 1 WHERE project_id = ? AND id = ?").run(fx.project.id, HOME.path);
    const standIn = await ingest(fx, SETTINGS, [{ name: "home", path: pngFile(RED) }]);
    assert.equal(standIn.newVersions, 1);
    assert.equal(standIn.passedThrough, undefined);

    // Out of quarantine, the owner is the one again.
    fx.ctx.db.prepare("UPDATE flows SET quarantined = 0 WHERE project_id = ? AND id = ?").run(fx.project.id, HOME.path);
    assert.deepEqual((await ingest(fx, SETTINGS, [{ name: "home", path: pngFile(BLUE) }])).passedThrough, ["home"]);

    // A lane the flow-board import made owns home (until the next discovery): it has no file to run.
    const lane = "flow-board:onb";
    fx.ctx.db.prepare("INSERT INTO flows (project_id, id, app, path, name, screen_ids, added_at) VALUES (?, ?, 'web', ?, 'Onboarding', '[\"home\"]', ?)").run(fx.project.id, lane, lane, new Date().toISOString());
    fx.ctx.db.prepare("UPDATE screens SET flow_id = ? WHERE project_id = ? AND id = 'home'").run(lane, fx.project.id);
    const imported = await ingest(fx, SETTINGS, [{ name: "home", path: pngFile(BLUE) }]);
    assert.deepEqual(imported.shots.map((shot) => shot.screenId), ["home"], "recorded (flaky here: other pixels, the same inputs)");
    assert.equal(imported.passedThrough, undefined);
  } finally {
    fx.cleanup();
  }
});

test("without a known target (before the next discovery) only the owner records", async () => {
  const fx = await threeFlows();
  try {
    fx.ctx.db.prepare("UPDATE flows SET target_screen = NULL, duplicate_of = NULL WHERE project_id = ?").run(fx.project.id);
    const tried = await ingest(fx, HOME_AGAIN, [{ name: "home", path: pngFile(BLUE) }], { taskId: "tsk_1" });
    assert.deepEqual(tried.shots, []);
    assert.equal((await ingest(fx, HOME, [{ name: "home", path: pngFile(RED) }])).newVersions, 1);
  } finally {
    fx.cleanup();
  }
});

// ------------------------------------------------------------------ staleness

/** home and settings captured by their owners on the clean main checkout; SETTINGS runs the sign-in helper. */
async function captured(): Promise<BoardFixture> {
  const fx = await threeFlows();
  fx.ctx.db.prepare("UPDATE flows SET deps = ? WHERE project_id = ? AND id = ?").run(JSON.stringify(["e2e/helpers/signin.ts"]), fx.project.id, SETTINGS.path);
  await ingest(fx, HOME, [{ name: "home", path: pngFile(RED) }]);
  await ingest(fx, SETTINGS, [{ name: "home", path: pngFile(RED) }, { name: "settings", path: pngFile(BLUE) }]);
  return fx;
}

async function staleness(fx: BoardFixture): Promise<Record<string, string[] | null>> {
  fx.board.invalidateState(fx.project.id);
  const board = await fx.board.board(fx.project.id);
  return Object.fromEntries(["home", "settings"].map((id) => {
    const s = board.screens.find((x) => x.id === id);
    return [id, s?.badges.includes("stale") ? s.staleBecause : null];
  }));
}

test("editing a flow file stales the screens it owns, not the ones it passes; a helper it runs counts the same", async () => {
  const fx = await captured();
  try {
    assert.deepEqual(await staleness(fx), { home: null, settings: null });

    fx.repo.write("e2e/settings.spec.ts", "// settings, edited\n");
    assert.deepEqual(await staleness(fx), { home: null, settings: ["e2e/settings.spec.ts"] }, "SETTINGS passes home: home stays fresh");
    assert.deepEqual(fx.board.affectedScreens(fx.project.id, ["e2e/settings.spec.ts"]), ["settings"]);

    fx.repo.git("checkout", "--", "e2e/settings.spec.ts");
    fx.repo.write("e2e/helpers/signin.ts", "// sign in, edited\n");
    assert.deepEqual(await staleness(fx), { home: null, settings: ["e2e/helpers/signin.ts"] });
    assert.deepEqual(fx.board.affectedScreens(fx.project.id, ["e2e/helpers/signin.ts"]), ["settings"]);
    assert.deepEqual(fx.board.scopeFor(fx.project.id, ["e2e/helpers/signin.ts"]), { screens: ["settings"], precision: "flow" });

    fx.repo.git("checkout", "--", "e2e/helpers/signin.ts");
    fx.repo.write("e2e/home.spec.ts", "// home, edited\n");
    assert.deepEqual(await staleness(fx), { home: ["e2e/home.spec.ts"], settings: null });
    // The duplicate target owns nothing: its edits stale nothing.
    fx.repo.git("checkout", "--", "e2e/home.spec.ts");
    fx.repo.write("e2e/home-again.spec.ts", "// home again, edited\n");
    assert.deepEqual(await staleness(fx), { home: null, settings: null });
  } finally {
    fx.cleanup();
  }
});

test("a page shot's staleBecause names the owner's flow file changed on the page's branch", async () => {
  const fx = await threeFlows();
  try {
    fx.repo.git("branch", "staging");
    const page = fx.addPage({ kind: "explore", slug: "staging", title: "staging", branch: "staging" });
    const wt = pageCheckoutPath(fx.ctx.home, fx.project.id, page.id);
    await ensurePageWorktree({ git: fx.git, root: fx.project.root, pagesDir: pageWorktreesDir(fx.ctx.home, fx.project.id), path: wt, sha: fx.repo.git("rev-parse", "staging"), stopDevServers: async () => {} });
    const onPage = { git: await fx.git.state(fx.project.id, wt), pageId: page.id, branchAs: "staging" };
    await ingest(fx, HOME, [{ name: "home", path: pngFile(RED) }], onPage);
    await ingest(fx, SETTINGS, [{ name: "settings", path: pngFile(BLUE) }], onPage);

    writeFileSync(join(wt, "e2e/settings.spec.ts"), "// settings on staging\n");
    fx.repo.git("-C", wt, "commit", "-qam", "staging flow change");
    fx.repo.git("update-ref", "refs/heads/staging", fx.repo.git("-C", wt, "rev-parse", "HEAD"));
    const screens = (await fx.board.board(fx.project.id, { pageId: page.id })).screens;
    // Every page shot is stale once the branch moves; only the owner's screen names the flow file.
    assert.deepEqual(screens.find((s) => s.id === "settings")?.staleBecause, ["e2e/settings.spec.ts"]);
    assert.deepEqual(screens.find((s) => s.id === "home")?.staleBecause, []);
  } finally {
    fx.cleanup();
  }
});

// ------------------------------------------------------------------ get_screen

const STEPS: FlowStep[] = [
  { kind: "launch", label: "Open the app" },
  { kind: "sign-in", label: "Sign in as admin", role: "admin", file: "e2e/helpers/signin.ts" },
  { kind: "shot", label: "Screenshot home", screenId: "home" },
  { kind: "tap", label: 'Tap "Settings"' },
  { kind: "shot", label: "Screenshot settings", screenId: "settings" },
  { kind: "tap", label: 'Tap "Back"' },
];

function call(fx: BoardFixture): McpCallCtx {
  return { cwd: null, clientName: "test", project: () => ({ id: fx.project.id, slug: fx.project.slug, name: fx.project.name }) as Project, task: () => null, progress() {}, log() {}, signal: new AbortController().signal } as unknown as McpCallCtx;
}

async function getScreen(fx: BoardFixture, screen: string): Promise<McpToolResult> {
  const mcp = new FakeMcp();
  registerBoardMcp(mcp, { ctx: fx.ctx, projects: fx.ctx.services.projects as never, board: fx.board, images: new ImageStore(fx.ctx.home) });
  const tool = mcp.tools.get("get_screen");
  assert.ok(tool);
  return tool.handler({ screen, include_image: false }, call(fx));
}

test("get_screen names the owner flow and its steps up to the screen's shot", async () => {
  const fx = await threeFlows();
  try {
    fx.ctx.db.prepare("UPDATE flows SET steps = ? WHERE project_id = ? AND id = ?").run(JSON.stringify(STEPS), fx.project.id, SETTINGS.path);
    const settings = (await getScreen(fx, "settings")).structuredContent as { flow: Record<string, unknown> };
    assert.deepEqual(settings.flow, { path: SETTINGS.path, name: "Settings", targetsThis: true, target: undefined, steps: ["Open the app", "Sign in as admin", "Screenshot home", 'Tap "Settings"', "Screenshot settings"] });

    // A journey owner: home is on its way to settings.
    fx.ctx.db.prepare("UPDATE screens SET flow_id = ? WHERE project_id = ? AND id = 'home'").run(SETTINGS.path, fx.project.id);
    const home = (await getScreen(fx, "home")).structuredContent as { flow: Record<string, unknown> };
    assert.deepEqual(home.flow, { path: SETTINGS.path, name: "Settings", targetsThis: false, target: "settings", steps: ["Open the app", "Sign in as admin", "Screenshot home"] });

    // Steps not known yet (before the next discovery): just the flow.
    fx.ctx.db.prepare("UPDATE screens SET flow_id = ? WHERE project_id = ? AND id = 'home'").run(HOME.path, fx.project.id);
    const plain = (await getScreen(fx, "home")).structuredContent as { flow: Record<string, unknown> };
    assert.deepEqual(plain.flow, { path: HOME.path, name: "Home", targetsThis: true, target: undefined, steps: undefined });
  } finally {
    fx.cleanup();
  }
});

test("wayIn: the first shot of the screen or an old id of it; a long way keeps its start and end", () => {
  const steps: FlowStep[] = [
    { kind: "goto", label: "Go to /" },
    { kind: "shot", label: "Screenshot old-home", screenId: "old-home" },
    { kind: "shot", label: "Screenshot home again", screenId: "home" },
  ];
  assert.deepEqual(wayIn({ steps }, ["home", "old-home"]), ["Go to /", "Screenshot old-home"]);
  assert.deepEqual(wayIn({ steps }, ["settings"]), []);

  const long: FlowStep[] = [...Array.from({ length: 40 }, (_, i) => ({ kind: "tap" as const, label: `Tap ${i + 1}` })), { kind: "shot", label: "Screenshot deep", screenId: "deep" }];
  const lines = wayIn({ steps: long }, ["deep"]);
  assert.equal(lines.length, 30);
  assert.deepEqual(lines.slice(0, 6), ["Tap 1", "Tap 2", "Tap 3", "Tap 4", "Tap 5", "… 12 more step(s)"]);
  assert.deepEqual(lines.slice(-2), ["Tap 40", "Screenshot deep"]);

  // A spec of several tests: only the shot's own test (each starts on a fresh page).
  const tests: FlowStep[] = [
    { kind: "goto", label: "Go to /", test: 1 },
    { kind: "shot", label: "Screenshot home", screenId: "home", test: 1 },
    { kind: "goto", label: "Go to /settings", test: 2 },
    { kind: "shot", label: "Screenshot settings", screenId: "settings", test: 2 },
  ];
  assert.deepEqual(wayIn({ steps: tests }, ["settings"]), ["Go to /settings", "Screenshot settings"]);
});
