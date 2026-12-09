// Devices in the data model: each device of a screen has its own version history, the primary device ("")
// keeps the shots from before devices, and a pin is on its shot's device.
import assert from "node:assert/strict";
import { mkdtempSync, readFileSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { test } from "node:test";
import { CommentStore } from "../../../src/comments/store.ts";
import type { DiscoveredFlow, IngestInput } from "../../../src/core/context.ts";
import { createBoardFixture, type BoardFixture } from "../../helpers/board.ts";
import { solidPng } from "../../helpers/ctx.ts";

const RED: [number, number, number, number] = [220, 30, 30, 255];
const BLUE: [number, number, number, number] = [30, 30, 220, 255];
const GREEN: [number, number, number, number] = [30, 200, 30, 255];

const HOME: DiscoveredFlow = { path: "e2e/home.spec.ts", app: "web", name: "Home", watch: [], roles: [], screens: [{ name: "home", screenId: "home", via: null }] };

function pngFile(rgba: [number, number, number, number], w = 8, h = 8): string {
  const path = join(mkdtempSync(join(tmpdir(), "vibeboard-png-")), "shot.png");
  writeFileSync(path, solidPng(w, h, rgba));
  return path;
}

async function ingest(fx: BoardFixture, files: IngestInput["files"], extra: Partial<IngestInput> = {}) {
  return fx.board.ingest({ projectId: fx.project.id, runId: "run_1", app: "web", flowId: HOME.path, git: await fx.git.state(fx.project.id), trigger: "manual", taskId: null, tainted: false, files, ...extra });
}

/** The app's inputs change (a new git state), so changed pixels are a new version rather than flaky. */
function editInputs(fx: BoardFixture, n: number): void {
  writeFileSync(join(fx.project.root, "src/app.ts"), `export const v = ${n};\n`);
}

test("each device of a screen has its own versions: a first mobile capture is its v1, not flaky against desktop", async () => {
  const fx = await createBoardFixture();
  try {
    await fx.board.syncFlows(fx.project.id, [HOME]);
    const desktop = await ingest(fx, [{ name: "home", path: pngFile(RED, 16, 10) }]);
    const mobile = await ingest(fx, [{ name: "home", path: pngFile(BLUE, 6, 12), device: "mobile" }]);
    assert.equal(mobile.newVersions, 1);
    assert.deepEqual(mobile.flaky, []);
    assert.equal(mobile.shots[0].device, "mobile");
    assert.equal(mobile.shots[0].version, 1);
    assert.equal(desktop.shots[0].device, "");
    assert.equal(desktop.shots[0].version, 1);
    // The desktop version stays current: a new version supersedes only its own device's.
    assert.equal(fx.board.shot(desktop.shots[0].id).state, "current");

    // Same inputs, other pixels: flaky on that device only.
    const noise = await ingest(fx, [{ name: "home", path: pngFile(GREEN, 6, 12), device: "mobile" }]);
    assert.deepEqual(noise.flaky, ["home"]);
    assert.equal(noise.shots[0].version, null);

    editInputs(fx, 2);
    const v2 = await ingest(fx, [{ name: "home", path: pngFile(GREEN, 6, 12), device: "mobile" }]);
    assert.equal(v2.shots[0].version, 2);
    assert.equal(fx.board.shot(mobile.shots[0].id).state, "superseded");
    assert.equal(fx.board.shot(desktop.shots[0].id).state, "current");
    const seqs = fx.ctx.db.prepare("SELECT version_seq, device_seqs FROM screens WHERE project_id = ? AND id = 'home'").get(fx.project.id) as { version_seq: number; device_seqs: string };
    assert.deepEqual({ version_seq: seqs.version_seq, device_seqs: JSON.parse(seqs.device_seqs) }, { version_seq: 1, device_seqs: { mobile: 2 } });

    // The board: the screen's own fields are the primary device's, the others are under devices.
    const screen = (await fx.board.board(fx.project.id)).screens.find((s) => s.id === "home");
    assert.equal(screen?.current?.id, desktop.shots[0].id);
    assert.equal(screen?.versions, 1);
    assert.deepEqual(Object.keys(screen?.devices ?? {}), ["mobile"]);
    assert.equal(screen?.devices.mobile.current?.id, v2.shots[0].id);
    assert.equal(screen?.devices.mobile.versions, 2);
    assert.deepEqual(screen?.devices.mobile.candidates, []);
    assert.equal(screen?.badges.includes("flaky"), false, "the mobile noise does not mark the desktop shot flaky");

    // The screen detail: versions per device, oldest first.
    const detail = await fx.board.screen(fx.project.id, "home");
    assert.deepEqual(detail.versions.map((s) => s.id), [desktop.shots[0].id]);
    assert.deepEqual(detail.devices.mobile.versions.map((s) => s.id), [mobile.shots[0].id, v2.shots[0].id]);
    assert.equal(detail.devices.mobile.current?.id, v2.shots[0].id);
  } finally {
    fx.cleanup();
  }
});

test("legacy shots (device '') and captures with no device are one history: the primary device's", async () => {
  const fx = await createBoardFixture();
  try {
    await fx.board.syncFlows(fx.project.id, [HOME]);
    const png = pngFile(RED);
    const { hash } = await fx.board.storeImage(fx.project.id, readFileSync(png));
    const git = await fx.git.state(fx.project.id);
    // A version as a database from before devices has it: no device or capture columns written.
    fx.ctx.db
      .prepare(
        `INSERT INTO shots (id, project_id, screen_id, app, version, run_id, image_hash, width, height, kind, state, checkout, head, branch, tree, dirty, inputs_key, created_at, confirmed_at)
         VALUES ('sht_legacy', ?, 'home', 'web', 1, 'run_0', ?, 8, 8, 'baseline', 'current', ?, ?, ?, ?, 0, ?, '2026-10-01T00:00:00.000Z', '2026-10-01T00:00:00.000Z')`,
      )
      .run(fx.project.id, hash, fx.project.root, git.head, git.branch, git.tree, git.inputs.web ?? null);
    fx.ctx.db.prepare("UPDATE screens SET version_seq = 1 WHERE project_id = ? AND id = 'home'").run(fx.project.id);
    assert.equal(fx.board.shot("sht_legacy").device, "");
    assert.equal(fx.board.shot("sht_legacy").capture, null);

    // The same pixels, with no device and with an explicit "", confirm that version.
    for (const file of [{ name: "home", path: png }, { name: "home", path: png, device: "" }]) {
      const again = await ingest(fx, [file]);
      assert.equal(again.newVersions, 0);
      assert.equal(again.shots[0].id, "sht_legacy");
    }
    // Changed pixels under changed inputs: v2 of the same history.
    editInputs(fx, 3);
    const next = await ingest(fx, [{ name: "home", path: pngFile(BLUE) }]);
    assert.equal(next.shots[0].version, 2);
    assert.equal(next.shots[0].device, "");
    assert.equal(fx.board.shot("sht_legacy").state, "superseded");
    const screen = (await fx.board.board(fx.project.id)).screens.find((s) => s.id === "home");
    assert.equal(screen?.current?.id, next.shots[0].id);
    assert.equal(screen?.versions, 2);
    assert.deepEqual(screen?.devices, {});
    assert.deepEqual((await fx.board.screen(fx.project.id, "home")).devices, {});
  } finally {
    fx.cleanup();
  }
});

test("ingest stores the capture geometry from the element map, or the one the runner gives", async () => {
  const fx = await createBoardFixture();
  try {
    await fx.board.syncFlows(fx.project.id, [HOME]);
    const mapPath = join(mkdtempSync(join(tmpdir(), "vibeboard-map-")), "map.json");
    const map = { v: 2, url: "/", title: "", viewport: { w: 390, h: 844 }, page: { w: 390, h: 8440 }, dpr: 3, elements: [], styles: [], links: [], aria: null, scrollers: [], hidden: { count: 2, selectors: [".devtools"] }, cut: 12000, fold: 844 };
    writeFileSync(mapPath, JSON.stringify(map));
    const mapped = await ingest(fx, [{ name: "home", path: pngFile(RED), mapPath, device: "mobile" }]);
    assert.deepEqual(mapped.shots[0].capture, { viewport: { w: 390, h: 844 }, dpr: 3, fold: 844, cut: 12000, hidden: 2 });

    const given = { viewport: { w: 1440, h: 900 }, dpr: 2, fold: null, cut: null, hidden: 0 };
    const own = await ingest(fx, [{ name: "home", path: pngFile(BLUE), capture: given }]);
    assert.deepEqual(own.shots[0].capture, given);
    assert.deepEqual((await fx.board.board(fx.project.id)).screens.find((s) => s.id === "home")?.current?.capture, given);
  } finally {
    fx.cleanup();
  }
});

test("try shots are candidates of their own device", async () => {
  const fx = await createBoardFixture();
  try {
    await fx.board.syncFlows(fx.project.id, [HOME]);
    await ingest(fx, [{ name: "home", path: pngFile(RED) }]);
    const at = new Date().toISOString();
    fx.ctx.db
      .prepare("INSERT INTO tasks (id, project_id, number, kind, title, mode, target_branch, state, launch_key, created_at, updated_at) VALUES ('tsk_1', ?, 1, 'comment', 'Fix', 'worktree', 'main', 'review', 'k1', ?, ?)")
      .run(fx.project.id, at, at);
    const tried = await ingest(fx, [{ name: "home", path: pngFile(BLUE), device: "mobile" }], { taskId: "tsk_1" });
    fx.board.assignIteration(tried.shots.map((s) => s.id), "tsk_1", 1, "Try 1");

    const screen = (await fx.board.board(fx.project.id)).screens.find((s) => s.id === "home");
    assert.deepEqual(screen?.candidates, []);
    assert.equal(screen?.badges.includes("try-ready"), false);
    assert.equal(screen?.devices.mobile.current, null);
    assert.equal(screen?.devices.mobile.versions, 0);
    assert.deepEqual(screen?.devices.mobile.candidates.map((c) => ({ id: c.id, device: c.device, taskNumber: c.taskNumber })), [{ id: tried.shots[0].id, device: "mobile", taskNumber: 1 }]);
  } finally {
    fx.cleanup();
  }
});

test("a pin is on its shot's device; a pin with no shot is on the primary device's current shot", async () => {
  const fx = await createBoardFixture();
  try {
    await fx.board.syncFlows(fx.project.id, [HOME]);
    const desktop = await ingest(fx, [{ name: "home", path: pngFile(RED) }]);
    // Newer, and on another device: never the screen's current shot for a pin with no shot.
    const mobile = await ingest(fx, [{ name: "home", path: pngFile(BLUE), device: "mobile" }]);
    const store = new CommentStore(fx.ctx.db);
    assert.equal(store.currentShotId(fx.project.id, ["home"]), desktop.shots[0].id);
    assert.equal(store.currentShotId(fx.project.id, ["home"], "mobile"), mobile.shots[0].id);

    const author = { kind: "owner" as const, name: "Alex" };
    const base = { projectId: fx.project.id, screenId: "home", x: 10, y: 10, text: "t", author, approval: "approved" as const, annotations: [], attachmentIds: [], target: null, at: new Date().toISOString() };
    store.insertComment({ ...base, id: "cmt_m", shotId: mobile.shots[0].id }, 1);
    store.insertComment({ ...base, id: "cmt_d", shotId: desktop.shots[0].id }, 2);
    store.insertComment({ ...base, id: "cmt_none", shotId: null }, 3);
    store.insertComment({ ...base, id: "cmt_note", screenId: null, shotId: null }, 4);
    assert.equal(store.comment("cmt_m")?.device, "mobile");
    assert.equal(store.comment("cmt_d")?.device, "");
    assert.equal(store.comment("cmt_none")?.device, "");
    assert.equal(store.comment("cmt_note")?.device, null);
  } finally {
    fx.cleanup();
  }
});

test("a board's apps name their capture devices, primary first; apps without devices name none", async () => {
  const { appInfos } = await import("../../../src/board/projects.ts");
  const apps = appInfos({
    version: 1,
    apps: {
      web: { title: "Web", platform: "web", runner: "playwright", flowsDir: "e2e", devices: ["desktop", { id: "kiosk", viewport: { width: 1080, height: 1920 } }, "mobile"] },
      site: { platform: "web", runner: "playwright", flowsDir: "e2e" },
      ios: { platform: "ios", runner: "maestro", flowsDir: ".maestro" },
    },
  } as never);
  assert.deepEqual(apps.map((a) => a.devices), [["desktop", "kiosk", "mobile"], undefined, undefined]);
  assert.equal("devices" in apps[1], false, "the board payload stays as before devices");
});
