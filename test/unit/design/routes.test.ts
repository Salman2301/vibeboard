// The design canvas's HTTP routes (src/design/routes.ts): access levels, the 409 conflict body, import with link
// resolution, the standalone HTML page, snapshots, and Generate / Build validating their body before tasks.launch.
import assert from "node:assert/strict";
import { afterEach, beforeEach, test } from "node:test";
import type { Handler } from "../../../src/core/context.ts";
import { HttpError } from "../../../src/core/context.ts";
import { registerDesignRoutes } from "../../../src/design/routes.ts";
import { OWNER_WRITER } from "../../../src/design/store.ts";
import type { DesignConflict, DesignFrame } from "../../../src/shared/design.ts";
import { solidPng } from "../../helpers/ctx.ts";
import { FakeRouter } from "../comments/fixtures.ts";
import { GUEST_VIEWER, frameInput, requestCtx, setup, type Fixture } from "./fixtures.ts";

let f: Fixture;
let router: FakeRouter;
beforeEach(() => {
  f = setup();
  router = new FakeRouter();
  registerDesignRoutes(f.ctx, router, f.store);
});
afterEach(() => f.cleanup());

const P = "/api/p/:project/design";
const handler = (method: string, path: string): Handler => router.route(method, path).handler;

async function httpError(run: () => unknown): Promise<HttpError> {
  try {
    await run();
  } catch (err) {
    assert.ok(err instanceof HttpError, String(err));
    return err;
  }
  throw new Error("expected an HttpError");
}

test("reads are open to viewers; every write, Generate and Build are owner only", () => {
  const access = Object.fromEntries(router.routes.map((r) => [`${r.method} ${r.path.replace(P, "")}`, r.access]));
  assert.deepEqual(access, {
    "GET ": "viewer",
    "GET /frames/:id": "viewer",
    "POST /frames": "owner",
    "PUT /frames/:id": "owner",
    "DELETE /frames/:id": "owner",
    "POST /batch": "owner",
    "POST /import": "owner",
    "GET /frames/:id/html": "viewer",
    "PUT /frames/:id/snapshot": "owner",
    "GET /frames/:id/snapshot": "viewer",
    "POST /generate": "owner",
    "POST /build": "owner",
  });
});

test("a guest reads the canvas and a frame", async () => {
  const frame = f.store.create("p1", frameInput("Home"), OWNER_WRITER);
  const doc = (await handler("GET", P)(requestCtx({ viewer: GUEST_VIEWER }).rc)) as { frames: DesignFrame[] };
  assert.deepEqual(doc.frames.map((x) => x.id), [frame.id]);
  const one = (await handler("GET", `${P}/frames/:id`)(requestCtx({ viewer: GUEST_VIEWER, params: { id: frame.id } }).rc)) as DesignFrame;
  assert.equal(one.name, "Home");
  assert.equal((await httpError(() => handler("GET", `${P}/frames/:id`)(requestCtx({ params: { id: "frm_nothere00001" } }).rc))).status, 404);
});

test("POST places a frame without x/y; PUT answers a stale version with 409 and the current frame", async () => {
  const placedFirst = (await handler("POST", `${P}/frames`)(requestCtx({ body: { ...frameInput("A"), x: 50, y: 60 } }).rc)) as DesignFrame;
  assert.deepEqual([placedFirst.x, placedFirst.y], [50, 60]);
  const { x: _x, y: _y, ...noPos } = frameInput("B");
  const placed = (await handler("POST", `${P}/frames`)(requestCtx({ body: noPos }).rc)) as DesignFrame;
  assert.deepEqual([placed.x, placed.y], [50 + 402 + 120, 60]);

  const put = handler("PUT", `${P}/frames/:id`);
  const v2 = (await put(requestCtx({ params: { id: placed.id }, body: { frame: { ...placed, name: "B2" }, baseVersion: 1 } }).rc)) as DesignFrame;
  assert.equal(v2.version, 2);
  const { rc, out } = requestCtx({ params: { id: placed.id }, body: { frame: { ...placed, name: "B3" }, baseVersion: 1 } });
  assert.equal(await put(rc), undefined);
  assert.equal(out.status, 409);
  const body = JSON.parse(out.body) as DesignConflict;
  assert.equal(body.code, "design_conflict");
  assert.equal(body.current?.name, "B2");
  assert.equal(body.current?.version, 2);

  const batch = requestCtx({ body: { put: [{ frame: { ...placed, name: "B4" }, baseVersion: 1 }], delete: [] } });
  await handler("POST", `${P}/batch`)(batch.rc);
  assert.equal(batch.out.status, 409);

  assert.deepEqual(await handler("DELETE", `${P}/frames/:id`)(requestCtx({ params: { id: placed.id } }).rc), { ok: true });
  assert.equal(f.store.list("p1").length, 1);
});

test("import makes a frame from HTML and resolves data-link-to by frame name or screen id", async () => {
  const settings = f.store.create("p1", frameInput("Settings"), OWNER_WRITER);
  const html = `<div style="width:402px;height:874px;display:flex;flex-direction:column">
    <a data-link-to="Settings" style="padding:12px">Settings</a><a data-link-to="settings">Again</a><a data-link-to="Profile">Profile</a>
  </div>`;
  const frame = (await handler("POST", `${P}/import`)(requestCtx({ body: { html, name: "Home", device: "iphone-16-pro" } }).rc)) as DesignFrame;
  assert.equal(frame.device, "iphone-16-pro");
  assert.deepEqual(frame.root.children?.map((c) => c.link?.to ?? null), [settings.id, settings.id, null]);
  assert.equal((await httpError(() => handler("POST", `${P}/import`)(requestCtx({ body: { html: 1 } }).rc))).status, 400);
});

test("the HTML route serves a standalone page under a script-free CSP", async () => {
  const frame = f.store.create("p1", frameInput("Home"), OWNER_WRITER);
  const { rc, out } = requestCtx({ viewer: GUEST_VIEWER, params: { id: frame.id }, query: { ids: "1" } });
  await handler("GET", `${P}/frames/:id/html`)(rc);
  assert.equal(out.status, 200);
  assert.equal(out.headers["content-type"], "text/html; charset=utf-8");
  assert.match(String(out.headers["content-security-policy"]), /default-src 'none'/);
  assert.match(out.body, /^<!doctype html>/);
  assert.ok(out.body.includes(`data-id="${frame.id}"`));
});

test("snapshots: PUT stores PNG bytes for a version, GET serves them until the frame moves on", async () => {
  const frame = f.store.create("p1", frameInput("Home"), OWNER_WRITER);
  const png = solidPng(3, 3, [0, 128, 0, 255]);
  assert.deepEqual(await handler("PUT", `${P}/frames/:id/snapshot`)(requestCtx({ params: { id: frame.id }, query: { version: "1" }, raw: png }).rc), { ok: true });
  const { rc, out } = requestCtx({ viewer: GUEST_VIEWER, params: { id: frame.id } });
  await handler("GET", `${P}/frames/:id/snapshot`)(rc);
  assert.equal(out.status, 200);
  assert.equal(out.headers["content-type"], "image/png");
  assert.deepEqual(Buffer.from(out.body, "latin1"), png);
  f.store.put("p1", frame.id, { frame, baseVersion: 1 }, OWNER_WRITER);
  assert.equal((await httpError(() => handler("GET", `${P}/frames/:id/snapshot`)(requestCtx({ params: { id: frame.id } }).rc))).code, "no_snapshot");
  const big = await httpError(() => handler("PUT", `${P}/frames/:id/snapshot`)(requestCtx({ params: { id: frame.id }, headers: { "content-length": String(9 * 1024 * 1024) } }).rc));
  assert.equal(big.status, 413);
});

test("Generate validates its body and launches a design thread", async () => {
  const frame = f.store.create("p1", frameInput("Home"), OWNER_WRITER);
  const generate = handler("POST", `${P}/generate`);
  const task = (await generate(requestCtx({ body: { prompt: " A habit tracker ", platform: "ios", device: "iphone-16-pro", frameIds: [frame.id], attachmentIds: ["att_1"], model: { instanceId: "codex", model: "gpt-5" } } }).rc)) as { id: string };
  assert.equal(task.id, "task-1");
  assert.deepEqual(f.launches[0], {
    projectId: "p1",
    kind: "design",
    // No runtime mode: design threads are always approval-required (src/tasks/launch.ts).
    args: { text: "A habit tracker", design: { frameIds: [frame.id], platform: "ios", device: "iphone-16-pro" }, model: { instanceId: "codex", model: "gpt-5" }, attachmentIds: ["att_1"] },
    by: { kind: "owner", name: "Alex" },
  });
  for (const body of [{ prompt: "", platform: "ios" }, { prompt: "x", platform: "watch" }, { prompt: "x", platform: "web", device: "nokia" }, { prompt: "x", platform: "web", model: "gpt" }, "nope"]) {
    assert.equal((await httpError(() => generate(requestCtx({ body }).rc))).status, 400, JSON.stringify(body));
  }
  assert.equal((await httpError(() => generate(requestCtx({ body: { prompt: "x", platform: "web", frameIds: ["frm_unknown00001"] } }).rc))).status, 404);
  assert.equal(f.launches.length, 1);
});

test("Build validates its body, launches a build thread and records it on the frames", async () => {
  const a = f.store.create("p1", frameInput("A"), OWNER_WRITER);
  const b = f.store.create("p1", frameInput("B"), OWNER_WRITER);
  const build = handler("POST", `${P}/build`);
  const task = (await build(requestCtx({ body: { frameIds: [a.id, b.id, a.id], scope: "full", notes: " Use Postgres ", runtimeMode: "full-access" } }).rc)) as { id: string; number: number };
  assert.deepEqual(f.launches[0]?.args, { text: "Use Postgres", design: { frameIds: [a.id, b.id], scope: "full", notes: "Use Postgres" }, model: undefined, runtimeMode: "full-access", attachmentIds: undefined });
  assert.equal(f.launches[0]?.kind, "build");
  assert.equal(f.store.get("p1", a.id).build?.taskId, task.id);
  assert.equal(f.store.get("p1", b.id).build?.scope, "full");
  for (const body of [{ frameIds: [], scope: "ui" }, { frameIds: [a.id], scope: "everything" }, { frameIds: [a.id], scope: "ui", runtimeMode: "yolo" }, { frameIds: "x", scope: "ui" }]) {
    assert.equal((await httpError(() => build(requestCtx({ body }).rc))).status, 400, JSON.stringify(body));
  }
  assert.equal(f.launches.length, 1);
});
