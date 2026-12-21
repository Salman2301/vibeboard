// The design store (src/design/store.ts): versions and 409 conflicts, upsert PUT, all-or-nothing batches, screen id
// rules, files on disk and reload from disk, trash on delete, snapshot staleness, placement and markBuilt.
import assert from "node:assert/strict";
import { existsSync, mkdirSync, readdirSync, readFileSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { afterEach, beforeEach, test } from "node:test";
import { HttpError } from "../../../src/core/context.ts";
import { DesignConflictError, OWNER_WRITER, TRASH_KEEP } from "../../../src/design/store.ts";
import { MAX_FRAMES, type DesignChangedEvent, type DesignFrame } from "../../../src/shared/design.ts";
import { solidPng } from "../../helpers/ctx.ts";
import { frameInput, setup, type Fixture } from "./fixtures.ts";

let f: Fixture;
beforeEach(() => {
  f = setup();
});
afterEach(() => f.cleanup());

const AGENT_WRITER = { kind: "agent" as const, taskId: "task-1" };
const dir = () => join(f.ctx.home, "projects", "p1", "design");
const changes = () => f.ctx.events.filter((e): e is DesignChangedEvent => e.type === "design.changed").map((e) => e.frames);

function status(fn: () => unknown): { status: number; code: string | undefined; err: HttpError } {
  try {
    fn();
  } catch (err) {
    assert.ok(err instanceof HttpError, String(err));
    return { status: err.status, code: err.code, err };
  }
  throw new Error("expected an HttpError");
}

test("create writes the frame file, versions from 1, emits design.changed and survives a reload", () => {
  const frame = f.store.create("p1", frameInput("Home"), OWNER_WRITER);
  assert.match(frame.id, /^frm_/);
  assert.equal(frame.version, 1);
  assert.equal(frame.screenId, "home");
  assert.equal(frame.root.id, frame.id);
  assert.deepEqual(frame.updatedBy, OWNER_WRITER);
  const path = join(dir(), "frames", `${frame.id}.json`);
  assert.deepEqual(JSON.parse(readFileSync(path, "utf8")), frame);
  assert.deepEqual(changes(), [{ [frame.id]: 1 }]);
  assert.deepEqual(f.reload().list("p1"), [frame]);
  assert.deepEqual(readdirSync(join(dir(), "frames")).filter((n) => n.endsWith(".tmp")), []);
});

test("PUT with the current version bumps it; a stale version is a conflict with the current frame", () => {
  const frame = f.store.create("p1", frameInput("Home"), OWNER_WRITER);
  const v2 = f.store.put("p1", frame.id, { frame: { ...frame, name: "Start" }, baseVersion: 1 }, AGENT_WRITER);
  assert.equal(v2.version, 2);
  assert.equal(v2.name, "Start");
  assert.equal(v2.createdAt, frame.createdAt);
  assert.deepEqual(v2.updatedBy, AGENT_WRITER);
  const { status: s, err } = status(() => f.store.put("p1", frame.id, { frame: { ...frame, name: "Mine" }, baseVersion: 1 }, OWNER_WRITER));
  assert.equal(s, 409);
  assert.ok(err instanceof DesignConflictError);
  assert.equal(err.current?.name, "Start");
  assert.equal(f.store.get("p1", frame.id).name, "Start");
});

test("PUT upserts: baseVersion null creates or overwrites; a version for a missing frame is a conflict with null", () => {
  const id = "frm_upsert000001";
  const created = f.store.put("p1", id, { frame: frameInput("Fresh"), baseVersion: null }, OWNER_WRITER);
  assert.equal(created.id, id);
  assert.equal(created.version, 1);
  const overwritten = f.store.put("p1", id, { frame: frameInput("Again"), baseVersion: null }, OWNER_WRITER);
  assert.equal(overwritten.version, 2);
  const { err } = status(() => f.store.put("p1", "frm_missing00001", { frame: frameInput("x"), baseVersion: 3 }, OWNER_WRITER));
  assert.ok(err instanceof DesignConflictError);
  assert.equal(err.current, null);
  assert.equal(status(() => f.store.put("p1", "not-a-frame", { frame: frameInput("x"), baseVersion: null }, OWNER_WRITER)).status, 404);
  assert.equal(status(() => f.store.put("p1", id, { frame: frameInput("x"), baseVersion: "1" }, OWNER_WRITER)).code, "invalid_body");
  assert.equal(status(() => f.store.put("p1", id, { frame: { ...frameInput("x"), root: { type: "box", children: [{ id: "<x>", type: "box" }] } }, baseVersion: null }, OWNER_WRITER)).code, "invalid_id");
});

test("screen ids: create suffixes a taken one; PUT with a taken one is refused", () => {
  const a = f.store.create("p1", frameInput("Home"), OWNER_WRITER);
  const b = f.store.create("p1", frameInput("Home"), OWNER_WRITER);
  const c = f.store.create("p1", frameInput("Other", { screenId: "home" }), OWNER_WRITER);
  assert.deepEqual([a.screenId, b.screenId, c.screenId], ["home", "home-2", "home-3"]);
  const taken = status(() => f.store.put("p1", b.id, { frame: { ...b, screenId: "home" }, baseVersion: b.version }, OWNER_WRITER));
  assert.equal(taken.status, 400);
  assert.equal(taken.code, "screen_id_taken");
  // Keeping its own screen id is fine.
  assert.equal(f.store.put("p1", a.id, { frame: { ...a, name: "Home!" }, baseVersion: 1 }, OWNER_WRITER).screenId, "home");
});

test("a taken frame id on create gets a fresh id", () => {
  const a = f.store.create("p1", { ...frameInput("A"), id: "frm_sameid000001" }, OWNER_WRITER);
  const b = f.store.create("p1", { ...frameInput("B"), id: "frm_sameid000001" }, OWNER_WRITER);
  assert.equal(a.id, "frm_sameid000001");
  assert.notEqual(b.id, a.id);
  assert.equal(b.root.id, b.id);
});

test("batch is all or nothing: a stale version or a taken screen id writes nothing", () => {
  const a = f.store.create("p1", frameInput("A"), OWNER_WRITER);
  const b = f.store.create("p1", frameInput("B"), OWNER_WRITER);
  const before = changes().length;
  const stale = status(() => f.store.batch("p1", { put: [{ frame: { ...a, name: "A2" }, baseVersion: 1 }, { frame: { ...b, name: "B2" }, baseVersion: 0 }], delete: [] }, OWNER_WRITER));
  assert.equal(stale.status, 409);
  const clash = status(() => f.store.batch("p1", { put: [{ frame: { ...a, name: "A2" }, baseVersion: 1 }, { frame: { ...frameInput("C"), id: "frm_newframe0001", screenId: "b" }, baseVersion: null }], delete: [] }, OWNER_WRITER));
  assert.equal(clash.code, "screen_id_taken");
  assert.equal(f.store.get("p1", a.id).name, "A");
  assert.equal(f.store.list("p1").length, 2);
  assert.equal(changes().length, before);

  // Swapping screen ids in one batch is fine; deleting frees a screen id.
  const ok = f.store.batch("p1", { put: [{ frame: { ...a, screenId: "b" }, baseVersion: 1 }, { frame: { ...b, screenId: "a" }, baseVersion: 1 }], delete: ["frm_unknown00001"] }, OWNER_WRITER);
  assert.deepEqual(ok.frames.map((x) => [x.screenId, x.version]), [["b", 2], ["a", 2]]);
  assert.deepEqual(ok.deleted, []);
  const del = f.store.batch("p1", { put: [{ frame: { ...frameInput("New"), id: "frm_newframe0002", screenId: "a" }, baseVersion: null }], delete: [b.id] }, OWNER_WRITER);
  assert.deepEqual(del.deleted, [b.id]);
  assert.deepEqual(changes().at(-1), { frm_newframe0002: 1, [b.id]: null });
  assert.equal(status(() => f.store.batch("p1", { put: [{ frame: { ...a }, baseVersion: null }], delete: [a.id] }, OWNER_WRITER)).code, "invalid_body");
  assert.equal(status(() => f.store.batch("p1", { put: "x" }, OWNER_WRITER)).code, "invalid_body");
});

test("delete moves the file to the trash and removes the snapshot; unknown frames are 404", () => {
  const frame = f.store.create("p1", frameInput("Home"), OWNER_WRITER);
  f.store.putSnapshot("p1", frame.id, 1, solidPng(4, 4, [255, 0, 0, 255]));
  f.store.delete("p1", frame.id);
  assert.equal(existsSync(join(dir(), "frames", `${frame.id}.json`)), false);
  assert.equal(existsSync(join(dir(), "snapshots", `${frame.id}.png`)), false);
  const trashed = readdirSync(join(dir(), "trash"));
  assert.equal(trashed.length, 1);
  assert.ok(trashed[0]?.startsWith(frame.id));
  assert.equal(status(() => f.store.get("p1", frame.id)).status, 404);
  assert.equal(status(() => f.store.delete("p1", frame.id)).status, 404);
  assert.deepEqual(f.reload().list("p1"), []);
});

test("snapshots are served only while they show the current version", async () => {
  const frame = f.store.create("p1", frameInput("Home"), OWNER_WRITER);
  const png = solidPng(4, 4, [0, 0, 255, 255]);
  assert.equal(await f.store.snapshot("p1", frame.id), null);
  f.store.putSnapshot("p1", frame.id, 1, png);
  assert.deepEqual(await f.store.snapshot("p1", frame.id), png);
  f.store.put("p1", frame.id, { frame: { ...frame, name: "Moved" }, baseVersion: 1 }, OWNER_WRITER);
  assert.equal(await f.store.snapshot("p1", frame.id), null);
  assert.equal(status(() => f.store.putSnapshot("p1", frame.id, 3, png)).code, "invalid_version");
  assert.equal(status(() => f.store.putSnapshot("p1", frame.id, 2, Buffer.from("GIF89a"))).code, "invalid_png");
  assert.equal(await f.store.snapshot("p1", "frm_nothere00001"), null);
});

test("agent frames without a position go right of the rightmost frame", () => {
  f.store.create("p1", frameInput("A", { x: 100, y: 40 }), OWNER_WRITER);
  f.store.create("p1", frameInput("B", { x: -2000, y: 0 }), OWNER_WRITER);
  const placed = f.store.create("p1", frameInput("C"), AGENT_WRITER, { place: true });
  assert.deepEqual([placed.x, placed.y], [100 + 402 + 120, 40]);
});

test("markBuilt records the build without making the canvas's pending save a conflict", () => {
  const frame = f.store.create("p1", frameInput("Home"), OWNER_WRITER);
  f.store.markBuilt("p1", [frame.id, "frm_unknown00001"], { taskId: "task-9", taskNumber: 9, scope: "full", at: "2026-12-20T00:00:00.000Z" });
  const built = f.store.get("p1", frame.id);
  assert.equal(built.version, 2);
  assert.deepEqual(built.build, { taskId: "task-9", taskNumber: 9, scope: "full", at: "2026-12-20T00:00:00.000Z" });
  // The canvas saves an edit it made on version 1: it applies and keeps the build.
  const saved = f.store.put("p1", frame.id, { frame: { ...frame, name: "Edited" }, baseVersion: 1 }, OWNER_WRITER);
  assert.equal(saved.version, 3);
  assert.equal(saved.build?.taskNumber, 9);
  // After a real content write, version 1 is stale again.
  assert.equal(status(() => f.store.put("p1", frame.id, { frame, baseVersion: 1 }, OWNER_WRITER)).status, 409);
  assert.equal(f.reload().get("p1", frame.id).build?.taskId, "task-9");
});

test("exportFrames gives Build the HTML, readable links, specs and components", () => {
  const home = f.store.create("p1", frameInput("Home"), OWNER_WRITER);
  const { frame } = f.store.importHtml(
    "p1",
    {
      html: '<div style="width:402px;height:874px;display:flex;flex-direction:column"><button data-link-to="Home" data-action="Save the habit" data-component="Button" style="padding:12px">Save</button><a data-link-to="back">Back</a></div>',
      name: "Edit",
      device: "iphone-16-pro",
    },
    OWNER_WRITER,
  );
  const [exp] = f.store.exportFrames("p1", [frame.id]);
  assert.equal(exp?.screenId, "edit");
  assert.match(exp?.html ?? "", /^<!doctype html>/);
  assert.ok(!exp?.html.includes("data-id="));
  assert.deepEqual(exp?.links.map((l) => [l.from, l.to, l.transition]), [["Save", "Home (@home)", "push"], ["Back", "back", "push"]]);
  assert.deepEqual(exp?.specs.map((s) => [s.name, s.spec, s.component]), [["Save", { action: "Save the habit" }, "Button"]]);
  assert.deepEqual(exp?.components, ["Button"]);
  assert.ok(home.id);
  assert.equal(status(() => f.store.exportFrames("p1", ["frm_unknown00001"])).status, 404);
});

test("the trash keeps only the newest deleted frames, so a delete loop cannot fill the disk", () => {
  const trash = join(dir(), "trash");
  mkdirSync(trash, { recursive: true });
  for (let i = 0; i < TRASH_KEEP + 20; i++) writeFileSync(join(trash, `frm_old${String(i).padStart(9, "0")}-${1_000_000 + i}.json`), "{}");
  const frame = f.store.create("p1", frameInput("Doomed"), OWNER_WRITER);
  f.store.delete("p1", frame.id);
  const left = readdirSync(trash);
  assert.equal(left.length, TRASH_KEEP);
  assert.ok(left.some((n) => n.startsWith(frame.id)), "the frame just deleted is kept");
  assert.ok(!left.includes(`frm_old${"0".repeat(9)}-1000000.json`), "the oldest go first");
});

test("importHtml sizes new frames from the device or the root, and replaces a frame's content keeping its meta", () => {
  const { frame: sized, warnings } = f.store.importHtml("p1", { html: '<div style="width:390px;height:600px;background:#000"><p class="x">Hi</p></div>' }, OWNER_WRITER);
  assert.deepEqual([sized.width, sized.height, sized.device, sized.platform, sized.name], [390, 600, null, "web", "Imported frame"]);
  assert.deepEqual(warnings, ["class attributes are ignored: write inline styles."]);
  const { frame: phone } = f.store.importHtml("p1", { html: "<p>Hello</p>", platform: "android", name: "Hello", x: 10, y: 20 }, OWNER_WRITER);
  assert.deepEqual([phone.width, phone.height, phone.device, phone.x, phone.y], [412, 923, "pixel-9", 10, 20]);
  const { frame: replaced } = f.store.importHtml("p1", { html: '<div style="background:#eee"><h2>New</h2></div>', frameId: phone.id }, OWNER_WRITER);
  assert.equal(replaced.version, 2);
  assert.equal(replaced.name, "Hello");
  assert.equal(replaced.root.style.backgroundColor, undefined);
  assert.equal(replaced.root.style.background, "#eee");
  assert.equal(replaced.root.children?.[0]?.text, "New");
  assert.equal(status(() => f.store.importHtml("p1", { html: 42 }, OWNER_WRITER)).code, "invalid_body");
});

test("a corrupt or hand-edited frame file is skipped or cleaned on load, never fatal", () => {
  const frame = f.store.create("p1", frameInput("Home"), OWNER_WRITER);
  const framesDir = join(dir(), "frames");
  writeFileSync(join(framesDir, "frm_corrupt00001.json"), "{not json");
  writeFileSync(join(framesDir, `${frame.id}.json.123.abc.tmp`), "half");
  const raw = JSON.parse(readFileSync(join(framesDir, `${frame.id}.json`), "utf8")) as DesignFrame;
  (raw.root.children as unknown[]).push({ type: "box", style: { background: "url(javascript:alert(1))" }, onclick: "x" });
  writeFileSync(join(framesDir, `${frame.id}.json`), JSON.stringify(raw));
  const loaded = f.reload().list("p1");
  assert.equal(loaded.length, 1);
  assert.deepEqual(loaded[0]?.root.children?.[1]?.style, {});
  assert.equal(existsSync(join(framesDir, `${frame.id}.json.123.abc.tmp`)), false);
});

test("a canvas holds at most MAX_FRAMES frames", () => {
  for (let i = 0; i < MAX_FRAMES; i++) f.store.create("p1", { name: `F${i}`, root: null }, OWNER_WRITER);
  assert.equal(status(() => f.store.create("p1", frameInput("One more"), OWNER_WRITER)).code, "too_many_frames");
  assert.equal(status(() => f.store.put("p1", "frm_onemore00001", { frame: frameInput("x"), baseVersion: null }, OWNER_WRITER)).code, "too_many_frames");
});

test("project ids that are not ids never reach the file system", () => {
  assert.equal(status(() => f.store.list("../../etc")).status, 404);
});
