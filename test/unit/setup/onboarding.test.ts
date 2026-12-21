// The Get started checklist: five steps from the setup, threads, local env, sign-ins and warm table; skip; and
// "Do the rest for me" running steps 3 to 5 one at a time, stopping on the first failure with its reason.
import assert from "node:assert/strict";
import { test } from "node:test";
import { OnboardingService, signInsAwaitSeed, warmPart } from "../../../src/setup/onboarding.ts";
import type { WarmDevice, WarmStatus } from "../../../src/shared/station.ts";
import type { OnboardingMemo } from "../../../src/shared/onboarding.ts";
import type { ProjectSetup, Task } from "../../../src/shared/types.ts";
import { createTestCtx } from "../../helpers/ctx.ts";

const author = { kind: "owner" as const, name: "Owner" };
const SHA = "abc1234def5678";
const BASE = { branch: "main", sha: SHA, source: "remote" as const, note: null };

function harness(opts: { state?: ProjectSetup["state"]; initState?: Task["state"]; tasks?: Partial<Task>[]; stack?: { up: number; total: number }; upFails?: boolean; warmReady?: boolean; accountsReady?: boolean; warmAfter?: () => WarmStatus } = {}) {
  const log: string[] = [];
  let memo: OnboardingMemo = { started: true };
  let stackUp = opts.stack ?? { up: 0, total: 2 };
  let warmReady = opts.warmReady ?? false;
  let last: { action: string; ok: boolean; output: string } | null = null;
  const setup = {
    get: () => ({ state: opts.state ?? "ready", initTaskId: "t_init", roles: [{ id: "public", public: true }, { id: "member", public: false }], onboarding: memo }) as unknown as ProjectSetup,
    updateOnboarding: (_id: string, fn: (m: OnboardingMemo) => OnboardingMemo) => ((memo = fn({ ...memo })), setup.get()),
    initialize: async () => void log.push("initialize"),
  };
  let seeded = false;
  const seed = { status: () => ({ task: seeded ? { id: "t_seed", state: "working" } : null }), start: async () => void (seeded = true, log.push("seed-with-ai")) };
  const ctx = createTestCtx({
    projects: { get: () => ({ id: "p1", root: "/x" }), config: () => ({ version: 1, apps: {} }) } as never,
    tasks: { list: () => opts.tasks ?? [], get: () => ({ createdAt: "2026-11-02T10:00:00.000Z", state: opts.initState ?? "working" }) } as never,
    localEnv: {
      async status() {
        return { source: "detected", detected: { compose: ["compose.yaml"] }, plan: { up: "docker compose up -d" }, running: null, docker: { running: true, problem: null }, last };
      },
      async stack() {
        return { ...stackUp, line: "app · 2/2" };
      },
      async start(_id: string, action: string) {
        log.push(action);
        if (action === "up") {
          if (opts.upFails) last = { action: "up", ok: false, output: "port 5432 is already allocated\n" };
          else stackUp = { up: 2, total: 2 };
        }
      },
      async idle() {},
      async migrations() {
        return { pending: 0, command: null };
      },
    } as never,
    runner: {
      warmStatus: () => (warmReady && opts.warmAfter ? opts.warmAfter() : { slots: [{ slot: 0, ready: warmReady, busy: false, ref: "main", sha: SHA }], base: BASE, note: null, error: null, screens: [], devices: [] }),
      async prewarm() {
        log.push("prewarm");
        warmReady = true;
      },
    } as never,
  });
  const svc = new OnboardingService(ctx, setup as never, seed as never);
  svc.pollMs = 1;
  return { svc, log, ctx, memo: () => memo, setWarmReady: (v: boolean) => void (warmReady = v) };
}

const settle = async (svc: OnboardingService) => {
  for (let i = 0; i < 100; i++) {
    const o = await svc.get("p1");
    if (!o.chain) return o;
    await new Promise((r) => setTimeout(r, 5));
  }
  throw new Error("the chain did not end");
};

test("five steps with states, estimates and the elapsed start", async () => {
  const { svc, ctx } = harness({ state: "proposed", tasks: [{ id: "e1", kind: "explore", state: "working" }] });
  const o = await svc.get("p1");
  assert.deepEqual(o.steps.map((s) => s.id), ["read", "explore", "services", "signins", "warm"]);
  assert.deepEqual(o.steps.map((s) => s.state), ["needs-you", "running", "todo", "todo", "todo"]);
  assert.ok(o.steps.every((s) => s.estimateSec > 0));
  assert.equal(o.done, false);
  assert.equal(o.active, true);
  assert.equal(o.startedAt, "2026-11-02T10:00:00.000Z");
  ctx.cleanup();
});

test("read row: an init thread parked while T3 is away says it waits for T3, not that it reads the repo", async () => {
  const parked = (await harness({ state: "initializing", initState: "waiting-t3" }).svc.get("p1")).steps[0];
  assert.deepEqual([parked.state, parked.reason], ["running", "Waiting for T3 Code to connect"]);
  const reading = (await harness({ state: "initializing", initState: "working" }).svc.get("p1")).steps[0];
  assert.deepEqual([reading.state, reading.reason], ["running", "Reading the repo"]);
});

test("done when every step is done or skipped; skipped rows count", async () => {
  const { svc, ctx } = harness({ tasks: [{ id: "e1", kind: "explore", state: "applied" }], stack: { up: 2, total: 2 }, warmReady: true });
  await svc.skip("p1", "signins");
  const o = await svc.get("p1");
  assert.deepEqual(o.steps.map((s) => s.state), ["done", "done", "done", "skipped", "done"]);
  assert.equal(o.done, true);
  await assert.rejects(svc.skip("p1", "nope"));
  ctx.cleanup();
});

test("do the rest for me: services, then sign-ins (auto-seed stops for the owner), never warm before that", async () => {
  const h = harness();
  const started = await h.svc.run("p1", {}, author);
  assert.ok(started.chain);
  const o = await settle(h.svc);
  assert.deepEqual(h.log, ["up", "seed-with-ai"]);
  assert.equal(o.steps[2].state, "done");
  // Auto-seed started: the chain stops there (the owner applies the seed thread's try); it is not a failure.
  assert.equal(h.memo().failed ?? null, null);
  assert.equal(o.steps[3].state, "running");
  assert.equal(h.log.includes("prewarm"), false);
  h.ctx.cleanup();
});

test("a failing step stops the chain with its reason and the later steps do not run", async () => {
  const h = harness({ upFails: true });
  await h.svc.run("p1", {}, author);
  const o = await settle(h.svc);
  assert.deepEqual(h.log, ["up"]);
  assert.equal(o.steps[2].state, "failed");
  assert.match(o.steps[2].reason!, /port 5432/);
  assert.ok(!h.log.includes("prewarm"));
  h.ctx.cleanup();
});

test("from: warm runs only the warm step", async () => {
  const h = harness({ stack: { up: 2, total: 2 } });
  await h.svc.run("p1", { from: "warm" }, author);
  const o = await settle(h.svc);
  assert.deepEqual(h.log, ["prewarm"]);
  assert.equal(o.steps[4].state, "done");
  await assert.rejects(h.svc.run("p1", { from: "read" }, author));
  h.ctx.cleanup();
});

// ------------------------------------------------------------------ the warm row: a slot at the base and a device per app

const slot = (over: Partial<WarmStatus["slots"][number]> = {}): WarmStatus["slots"][number] => ({ slot: 0, path: "/w/0", sha: SHA, ref: "main", installKey: "k", devServers: [], busy: false, ready: true, step: null, ...over });
const screens = (apps: string[]): WarmStatus["screens"] => apps.map((app) => ({ app, platform: "web", title: app, chosen: [{ screenId: "login", title: "Login", flowId: "e2e/login.spec.ts", flowName: "Login", role: null, roleTitle: null }], isDefault: true, defaults: [], note: null }));
const device = (over: Partial<WarmDevice>): WarmDevice => ({ app: "web", platform: "web", tableId: "tbl_1", tableName: "web-1", screenId: "login", screenTitle: "Login", role: null, roleTitle: null, state: "ready", step: null, reason: null, runId: "run_1", ...over });
const status = (over: Partial<WarmStatus>): WarmStatus => ({ slots: [slot()], base: BASE, note: null, error: null, screens: screens(["web"]), devices: [device({})], ...over });

test("warm row: done once the slot is at the base and every app that can holds a device at its warm screen", () => {
  assert.deepEqual(warmPart(status({})), { state: "done", reason: "main @abc1234 · web-1 at Login", taskId: null });
  // A custom-runner app cannot warm a device: it does not block, the web device is enough.
  const custom = status({ screens: [...screens(["web"]), { app: "cli", platform: "web", title: "CLI", chosen: [], isDefault: true, defaults: [], note: "CLI runs a custom command: no device to warm" }], devices: [device({}), device({ app: "cli", screenId: "", screenTitle: "", state: "skipped", reason: "CLI runs a custom command: no device to warm", runId: null, tableId: null, tableName: null })] });
  assert.equal(warmPart(custom).state, "done");
  // A device held as a role is named with it.
  assert.equal(warmPart(status({ devices: [device({ screenTitle: "Dashboard", role: "admin", roleTitle: "Admin" })] })).reason, "main @abc1234 · web-1 at Dashboard as Admin");
  // The slot is not at the base (an old sync): not done yet.
  assert.equal(warmPart(status({ slots: [slot({ sha: "0000000" })] })).state, "todo");
});

test("warm row: an app left without a table (more apps than tables) does not fail the step once the others hold a device", () => {
  const three = screens(["web", "tablet", "mobile"]);
  const noTable = device({ app: "mobile", state: "skipped", reason: "no free web table left: 2 tables, 3 warm screens", runId: null, tableId: null, tableName: null, noTable: true });
  const held = [device({}), device({ app: "tablet", tableId: "tbl_2", tableName: "web-2", runId: "run_2" })];
  assert.deepEqual(warmPart(status({ screens: three, devices: [...held, noTable] })), { state: "done", reason: "main @abc1234 · web-1 at Login · web-2 at Login · mobile: no free web table", taskId: null });
  // No device held at all: still failed, with the reason.
  assert.deepEqual(warmPart(status({ screens: screens(["mobile"]), devices: [noTable] })), { state: "failed", reason: "no free web table left: 2 tables, 3 warm screens", taskId: null });
  // A real skip (no sign-in) still fails the step.
  const noSignIn = device({ app: "mobile", state: "skipped", reason: "Login needs a sign-in for Member", runId: null, tableId: null, tableName: null });
  assert.equal(warmPart(status({ screens: three, devices: [...held, noSignIn] })).state, "failed");
});

test("warm row: running with the current step, failed with the first reason", () => {
  assert.deepEqual(warmPart(status({ slots: [slot({ busy: true, ready: false, step: "Fetching main" })], devices: [] })), { state: "running", reason: "Fetching main", taskId: null });
  assert.deepEqual(warmPart(status({ devices: [device({ state: "starting", step: "Booting web-1" })] })), { state: "running", reason: "Booting web-1 · Login", taskId: null });
  assert.deepEqual(warmPart(status({ devices: [device({ state: "skipped", reason: "Login needs a sign-in for member", runId: null })] })), { state: "failed", reason: "Login needs a sign-in for member", taskId: null });
  assert.deepEqual(warmPart(status({ slots: [slot({ ready: false, sha: null })], base: null, error: "No branch main to warm at", devices: [] })), { state: "failed", reason: "No branch main to warm at", taskId: null });
});

test("warm row: without warm checkouts the devices alone count; with nothing to warm it is skipped", () => {
  assert.deepEqual(warmPart(status({ slots: [], base: null })), { state: "done", reason: "main checkout as it is · web-1 at Login", taskId: null });
  const nothing = status({ slots: [], base: null, screens: [], devices: [], note: "No warm checkouts (worktree.install is not set): devices warm on the main checkout as it is." });
  assert.equal(warmPart(nothing).state, "skipped");
});

test("warm row: once done it stays done when its sessions end, so setup does not come back", async () => {
  const h = harness({ tasks: [{ id: "e1", kind: "explore", state: "applied" }], stack: { up: 2, total: 2 }, warmReady: true, accountsReady: true });
  await h.svc.skip("p1", "signins");
  assert.equal((await h.svc.get("p1")).done, true);
  assert.ok(h.memo().warmedAt, "remembered");
  // The warm session ended (idle, or a capture took the table and synced the slot): the row is still done.
  h.setWarmReady(false);
  const o = await h.svc.get("p1");
  assert.equal(o.steps[4].state, "done");
  assert.match(o.steps[4].reason ?? "", /^Warmed up before/);
  assert.equal(o.done, true);
  assert.equal(o.active, false, "no board strip");
  h.ctx.cleanup();
});

test("P10: a warm step that ends neither done nor failed names the step and what its device did, not \"warm did not finish\"", async () => {
  const ended = () => status({ devices: [device({ state: "ended", reason: "Warm-up ended: a capture needs web-1." })] });
  const h = harness({ stack: { up: 2, total: 2 }, warmAfter: ended });
  await h.svc.run("p1", { from: "warm" }, author);
  const o = await settle(h.svc);
  assert.equal(o.steps[4].state, "failed");
  assert.equal(o.steps[4].reason, "Warm table ready did not finish: Login on web-1 ended before it was ready (Warm-up ended: a capture needs web-1.)");
  const none = harness({ stack: { up: 2, total: 2 }, warmAfter: () => status({ devices: [] }) });
  await none.svc.run("p1", { from: "warm" }, author);
  assert.equal((await settle(none.svc)).steps[4].reason, "Warm table ready did not finish: no device got ready at a warm screen");
  h.ctx.cleanup();
  none.ctx.cleanup();
});

test("services row: a SQLite app has no services to start, so the step is skipped, not offered a Start that fails", async () => {
  const { svc, ctx } = harness();
  (ctx.services.localEnv as unknown as { status: () => Promise<unknown> }).status = async () => ({ source: "detected", detected: { compose: [] }, plan: { up: null, compose: [], env: { DATABASE_URL: "file:/x/prisma/data.db" } }, running: null, docker: { running: true, problem: null }, last: null });
  const step = (await svc.get("p1")).steps.find((s) => s.id === "services");
  assert.deepEqual([step?.state, step?.reason, step?.skippedByOwner], ["skipped", "No services to start (the database is a SQLite file)", false]);
  ctx.cleanup();
});

test("sign-ins row waits for step 1 until the proposal is confirmed, and only an owner's skip offers Undo skip", async () => {
  const proposed = harness({ state: "proposed" });
  const waiting = (await proposed.svc.get("p1")).steps.find((s) => s.id === "signins");
  assert.deepEqual([waiting?.state, waiting?.reason], ["todo", "Waits for step 1"]);
  proposed.ctx.cleanup();
  const { svc, ctx } = harness();
  await svc.skip("p1", "signins");
  const skipped = (await svc.get("p1")).steps.find((s) => s.id === "signins");
  assert.deepEqual([skipped?.state, skipped?.skippedByOwner], ["skipped", true]);
  ctx.cleanup();
});

test("saved sign-ins are not ready while captures use a local stack that seeds and no seed has succeeded yet", () => {
  const plan = { seed: "npm run db:seed" } as never;
  assert.equal(signInsAwaitSeed({ plan, useForCaptures: true, seededAt: null }), true);
  assert.equal(signInsAwaitSeed({ plan, useForCaptures: true, seededAt: "2026-12-21T10:00:00.000Z" }), false);
  // No local stack in use, or one without a seed: the saved accounts are the owner's own, so they count.
  assert.equal(signInsAwaitSeed({ plan, useForCaptures: false, seededAt: null }), false);
  assert.equal(signInsAwaitSeed({ plan: { seed: null } as never, useForCaptures: true, seededAt: null }), false);
  assert.equal(signInsAwaitSeed(null), false);
  // A stack Start would run counts before captures use it: a fresh one is off, and its database has no users yet.
  assert.equal(signInsAwaitSeed({ plan: { seed: "npm run setup", up: "docker compose up -d" } as never, useForCaptures: false, seededAt: null }), true);
});
