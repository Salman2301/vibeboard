// A warm-up's devices through the runner service, with a fake Playwright: a session per warm screen on a table free
// now (headless, held), never queued; a queued run ends one at once and takes its table; warm sessions never end
// each other; a run on vibeboard's warm checkout runs there without another slot or a sync. Plus the warm screens:
// the default (every login by role, else the login screen), the PUT's validation, and picks opened as a role.
import assert from "node:assert/strict";
import { existsSync, readFileSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { test } from "node:test";
import type { SettingsService } from "../../../src/core/context.ts";
import { defaultSettings } from "../../../src/platform/settings.ts";
import { accountsFile, saveAccount } from "../../../src/runner/accounts.ts";
import { openTarget, WARM_READY_STEP } from "../../../src/runner/open.ts";
import { realProcesses, type ExecResult, type ProcessAdapter } from "../../../src/runner/procs.ts";
import { RunnerServiceImpl } from "../../../src/runner/service.ts";
import { leases } from "../../../src/runner/store.ts";
import { defaultWarmScreen, defaultWarmScreens } from "../../../src/runner/warmscreens.ts";
import { warmPart } from "../../../src/setup/onboarding.ts";
import type { VibeBoardConfig } from "../../../src/shared/config.ts";
import type { WarmScreenPick } from "../../../src/shared/station.ts";
import type { Flow, Run } from "../../../src/shared/types.ts";
import { BOARD_CONFIG, createBoardFixture, type BoardFixture } from "../../helpers/board.ts";
import { onAbort } from "../../helpers/abort.ts";
import type { Account } from "../../../src/shared/types.ts";

const spec = (name: string, extra = "") => `import { test } from "@playwright/test";
import { shot } from "./vibeboard";
test("${name}", async ({ page }, testInfo) => {
  ${extra}await page.goto("/${name}");
  await shot(page, testInfo, "${name}");
});
`;

const FILES = {
  "e2e/home.spec.ts": spec("home"),
  "e2e/login.spec.ts": spec("login"),
  "e2e/account.spec.ts": spec("account", "await page.fill('#email', process.env.MEMBER_EMAIL ?? '');\n  "),
};

const CONFIG = { ...BOARD_CONFIG, accounts: { member: { title: "Member" } } } as unknown as VibeBoardConfig;
/** Two roles: account.spec.ts signs in as member; admin reaches it only as a variant. */
const ROLES_CONFIG = { ...BOARD_CONFIG, accounts: { member: { title: "Member" }, admin: { title: "Admin" } } } as unknown as VibeBoardConfig;
/** No roles: account.spec.ts reads MEMBER_EMAIL, but no role is known, so every flow is public. */
const NO_ROLES = BOARD_CONFIG as unknown as VibeBoardConfig;

interface Fake {
  calls: { args: string[]; cwd: string | undefined; env: Record<string, string | undefined> }[];
}

/** `playwright test`: an open or warm session holds (ready, then wait for stop or a kill); a capture holds until killed too. */
function fakePlaywright(fake: Fake): ProcessAdapter {
  return {
    ...realProcesses,
    async exec(file, args, opts = {}) {
      if (!/playwright|npx/.test(file) || !args.includes("test")) return realProcesses.exec(file, args, opts);
      const env = opts.env ?? {};
      fake.calls.push({ args, cwd: opts.cwd, env });
      const result = (code: number | null): ExecResult => ({ code, signal: code === null ? "SIGTERM" : null, stdout: "", stderr: "", timedOut: false, error: null });
      const dir = env.VIBEBOARD_OPEN_DIR as string | undefined;
      if (dir) writeFileSync(join(dir, "ready"), new Date().toISOString());
      return new Promise((resolve) => {
        const timer = setInterval(() => {
          if (dir && existsSync(join(dir, "stop"))) finish(1);
        }, 20);
        const finish = (code: number | null) => {
          clearInterval(timer);
          resolve(result(code));
        };
        onAbort(opts.signal, () => finish(null));
      });
    },
  };
}

async function setup(opts: { webTables?: number; idleMin?: number; config?: VibeBoardConfig } = {}): Promise<{ fx: BoardFixture; runner: RunnerServiceImpl; fake: Fake }> {
  const fx = await createBoardFixture(FILES, opts.config ?? CONFIG);
  const base = defaultSettings();
  const settings = { ...base, tables: { ...base.tables, maxPerPlatform: { web: opts.webTables ?? 2 } }, devServers: { ...base.devServers, idleMin: opts.idleMin ?? 10 } };
  fx.ctx.services.settings = { get: () => settings, update: () => settings } as unknown as SettingsService;
  const fake: Fake = { calls: [] };
  const runner = new RunnerServiceImpl(fx.ctx, { procs: fakePlaywright(fake) });
  fx.ctx.services.runner = runner;
  await runner.refreshFlows(fx.project.id);
  return { fx, runner, fake };
}

async function until<T>(read: () => T, check: (v: T) => boolean, what: string): Promise<T> {
  const end = Date.now() + 15_000;
  for (;;) {
    const v = read();
    if (check(v)) return v;
    if (Date.now() > end) throw new Error(`timed out waiting for ${what}: ${JSON.stringify(v).slice(0, 400)}`);
    await new Promise((r) => setTimeout(r, 20));
  }
}

const pick = (screenId: string, role: string | null = null): WarmScreenPick => ({ screenId, title: screenId[0].toUpperCase() + screenId.slice(1), flowId: `e2e/${screenId}.spec.ts`, flowName: screenId, role, roleTitle: role ? role[0].toUpperCase() + role.slice(1) : null });
const signIn = (fx: BoardFixture, config: VibeBoardConfig, role: string) => saveAccount(config, accountsFile(fx.ctx.home, fx.project.id), role, { email: `${role}@example.test`, password: `${role}-secret` });
const held = (runner: RunnerServiceImpl, id: string) => until(() => runner.run(id), (r: Run) => r.interactive, `${id} to be held`);
const OWNER = { kind: "owner" as const, name: "Owner" };

test("the default warm screen: a public login screen, else the first public flow's, else the first flow's", () => {
  const flow = (id: string, screens: string[], roles: string[] = [], order = 0): Flow => ({ id, name: id, app: "web", screenIds: screens, targetScreen: screens.at(-1) ?? null, roles, order, removedAt: null, proposedBy: null, quarantined: false }) as unknown as Flow;
  const titles = new Map([["s2", { title: "Sign in", flowId: "b" }]]);
  assert.equal(defaultWarmScreen([flow("a", ["home"]), flow("b", ["welcome", "s2"], [], 1)], titles)?.screenId, "s2", "matched by its title");
  const middle = defaultWarmScreen([flow("a", ["dashboard"]), flow("b", ["landing", "login", "done"], [], 1)], new Map());
  assert.equal(middle?.screenId, "login", "a login screen in the middle of a public journey");
  assert.equal(middle?.flowId, "b", "replayed through the flow it was found in");
  assert.equal(defaultWarmScreen([flow("a", ["home"]), flow("b", ["log-in"], ["member"], 1)], new Map())?.screenId, "home", "a login screen behind a sign-in is no default");
  assert.equal(defaultWarmScreen([flow("a", ["dash"], ["member"]), flow("b", ["home"], [], 1)], new Map())?.screenId, "home", "the first public flow");
  assert.equal(defaultWarmScreen([flow("a", ["dash"], ["member"])], new Map())?.screenId, "dash", "else the first flow");
  assert.equal(defaultWarmScreen([flow("a", [])], new Map()), null);
});

test("the default: every login by role, each role's landing screen, in the roles' order", () => {
  const flow = (id: string, screens: string[], roles: string[] = [], order = 0, variantRoles: string[] = []): Flow => ({ id, name: id, app: "web", screenIds: screens, targetScreen: screens.at(-1) ?? null, roles, variantRoles, order, removedAt: null, proposedBy: null, quarantined: false }) as unknown as Flow;
  const role = (id: string, apps: string[] = []): Account => ({ id, title: id[0].toUpperCase() + id.slice(1), apps, ready: false }) as unknown as Account;
  const roles = [role("public"), role("member"), role("admin")];
  const login = flow("login", ["login"]);
  const memberFlow = flow("member", ["sign-in", "dashboard"], ["member"], 1);
  const adminFlow = flow("admin", ["admin-panel"], ["admin"], 2);
  // Its own flow: the first screen that is not a login screen, the signed-out role left out.
  const own = defaultWarmScreens([login, memberFlow, adminFlow], new Map(), roles, "web");
  assert.deepEqual(own.picks.map((p) => [p.screenId, p.role, p.roleTitle, p.flowId]), [["dashboard", "member", "Member", "member"], ["admin-panel", "admin", "Admin", "admin"]]);
  assert.deepEqual(own.unreachable, []);
  // No flow of its own: a screen with the role as a variant on a flow of one other role (the owner's ticks win).
  const shared = flow("member", ["log-in", "dashboard", "billing"], ["member"], 1, ["member", "admin"]);
  assert.equal(defaultWarmScreens([login, shared], new Map(), roles, "web").picks[1].screenId, "dashboard", "the flow's vibeboard-roles");
  const ticks = new Map([["dashboard", { title: "Dashboard", flowId: "member", roles: ["member"] }], ["billing", { title: "Billing", flowId: "member", roles: ["member", "admin"] }]]);
  const variant = defaultWarmScreens([login, shared], ticks, roles, "web").picks[1];
  assert.deepEqual([variant.screenId, variant.role, variant.flowId], ["billing", "admin", "member"], "opened as admin over member");
  // A role limited to other apps is no pick; one nothing reaches is named.
  const limited = defaultWarmScreens([login, memberFlow], new Map(), [role("member"), role("admin", ["ios"])], "web");
  assert.deepEqual([limited.picks.map((p) => p.role), limited.unreachable], [["member"], []]);
  assert.deepEqual(defaultWarmScreens([login, memberFlow], new Map(), roles, "web").unreachable, ["Admin"]);
  // No roles, or none reachable: the login screen.
  assert.deepEqual(defaultWarmScreens([login, memberFlow], new Map(), [], "web").picks.map((p) => [p.screenId, p.role]), [["login", null]]);
  assert.deepEqual(defaultWarmScreens([login], new Map(), [role("admin")], "web").picks.map((p) => [p.screenId, p.role]), [["login", null]]);
});

test("warm screens: without roles the default is the login screen; PUT validates and saves the owner's choice", async () => {
  const { fx, runner } = await setup({ config: NO_ROLES });
  try {
    const status = () => runner.warmStatus(fx.project.id).screens.find((s) => s.app === "web")!;
    assert.deepEqual(status().chosen.map((c) => [c.screenId, c.role]), [["login", null]]);
    assert.deepEqual(status().defaults, status().chosen);
    assert.equal(status().isDefault, true);
    const code = (c: string) => (err: { status?: number; code?: string }) => err.status === 400 && err.code === c;
    assert.throws(() => runner.setWarmScreens(fx.project.id, { app: "nope", screens: [] }), code("unknown_app"));
    assert.throws(() => runner.setWarmScreens(fx.project.id, { app: "web", screens: ["nowhere"] }), code("unknown_screen"));
    assert.throws(() => runner.setWarmScreens(fx.project.id, { app: "web", screens: "home" }), code("invalid_body"));
    fx.board.updateFlow(fx.project.id, "e2e/home.spec.ts", { quarantined: true });
    assert.throws(() => runner.setWarmScreens(fx.project.id, { app: "web", screens: ["home"] }), code("unknown_screen"), "only a quarantined flow reaches it");
    fx.board.updateFlow(fx.project.id, "e2e/home.spec.ts", { quarantined: false });
    runner.setWarmScreens(fx.project.id, { app: "web", screens: ["home", "login"] });
    assert.deepEqual(status().chosen.map((c) => [c.screenId, c.flowId]), [["home", "e2e/home.spec.ts"], ["login", "e2e/login.spec.ts"]]);
    assert.equal(status().isDefault, false);
    // A chosen screen whose flow is gone is dropped, with a note.
    fx.board.updateFlow(fx.project.id, "e2e/home.spec.ts", { quarantined: true });
    assert.deepEqual(status().chosen.map((c) => c.screenId), ["login"]);
    assert.match(status().note ?? "", /no longer on the board/);
    runner.setWarmScreens(fx.project.id, { app: "web", screens: [] });
    assert.equal(status().isDefault, true);
    assert.equal(readFileSync(join(fx.project.root, "vibeboard.config.json"), "utf8").includes("warm"), false, "never in the config");
  } finally {
    await runner.stop();
    fx.cleanup();
  }
});

test("warm screens by role: the default per role with a note; PUT validates roles; old screen-only entries read back", async () => {
  const { fx, runner } = await setup({ config: ROLES_CONFIG });
  try {
    const status = () => runner.warmStatus(fx.project.id).screens.find((s) => s.app === "web")!;
    // member signs in on account.spec.ts; nothing reaches admin (no vibeboard-roles header): named in the note.
    assert.deepEqual(status().chosen.map((c) => [c.screenId, c.role, c.roleTitle]), [["account", "member", "Member"]]);
    assert.equal(status().isDefault, true);
    assert.equal(status().note, "Admin: no flow signs in as it");
    const code = (c: string) => (err: { status?: number; code?: string }) => err.status === 400 && err.code === c;
    assert.throws(() => runner.setWarmScreens(fx.project.id, { app: "web", screens: [{ screenId: "account", role: "nobody" }] }), code("unknown_role"));
    assert.throws(() => runner.setWarmScreens(fx.project.id, { app: "web", screens: [{ screenId: "home", role: "member" }] }), code("no_role_variants"), "a public flow cannot sign in");
    assert.throws(() => runner.setWarmScreens(fx.project.id, { app: "web", screens: [{ screenId: "account", role: 3 }] }), code("invalid_body"));
    // A role on a single-role flow of another role is a variant; repeats collapse ("account" is account as member).
    runner.setWarmScreens(fx.project.id, { app: "web", screens: [{ screenId: "account", role: "admin" }, "account", { screenId: "account", role: "member" }, { screenId: "home", role: null }] });
    assert.deepEqual(status().chosen.map((c) => [c.screenId, c.role]), [["account", "admin"], ["account", "member"], ["home", null]]);
    assert.deepEqual(status().defaults.map((c) => [c.screenId, c.role]), [["account", "member"]], "the default stays listed");
    assert.equal(status().isDefault, false);
    // Before roles, the kv held screen ids only: they read as the flow signs in.
    fx.ctx.db.prepare("UPDATE kv SET value = ? WHERE key = ?").run(JSON.stringify({ web: ["home", "account"] }), `warm-screens:${fx.project.id}`);
    assert.deepEqual(status().chosen.map((c) => [c.screenId, c.role]), [["home", null], ["account", "member"]]);
  } finally {
    await runner.stop();
    fx.cleanup();
  }
});

test("a variant pick opens as its role over the flow's; an unsaved role is skipped before a table; held sessions are told apart by role", async () => {
  const { fx, runner, fake } = await setup({ config: ROLES_CONFIG, webTables: 3 });
  try {
    signIn(fx, ROLES_CONFIG, "member");
    // admin has nothing saved: skipped without taking a table, though the flow's own role (member) is ready.
    const [skipped] = await runner.startWarmSessions({ projectId: fx.project.id, appKey: "web", checkout: fx.project.root, screens: [pick("account", "admin")] });
    assert.deepEqual([skipped.runId, skipped.reason, skipped.role], [null, "Account needs a sign-in for Admin", "admin"]);
    assert.deepEqual(leases(fx.ctx.db), []);

    signIn(fx, ROLES_CONFIG, "admin");
    const first = await runner.startWarmSessions({ projectId: fx.project.id, appKey: "web", checkout: fx.project.root, screens: [pick("account", "member"), pick("account", "admin")] });
    assert.equal(first.every((r) => r.runId), true, JSON.stringify(first));
    assert.notEqual(first[0].runId, first[1].runId, "the same screen as two roles: two devices");
    await Promise.all(first.map((r) => held(runner, r.runId!)));
    assert.deepEqual(openTarget(fx.ctx.db, first[0].runId!), { screenId: "account", shot: "account", title: "Account", warmRole: "member", warmRoleTitle: "Member" }, "its own role: no override");
    const variant = openTarget(fx.ctx.db, first[1].runId!);
    assert.deepEqual([variant?.role, variant?.base, variant?.warmRole], ["admin", "member", "admin"], "admin over member");
    const adminCall = fake.calls.find((c) => c.env.MEMBER_EMAIL === "admin@example.test");
    assert.ok(adminCall, "admin's sign-in under the flow's own names");
    const table = runner.tables().tables.find((t) => t.id === first[1].tableId)!;
    assert.deepEqual([table.warm?.roleTitle, table.lease?.holder.label], ["Admin", "warm · Account as Admin"]);

    // Again, in the other order: each pick keeps its own session, matched by screen and role.
    const again = await runner.startWarmSessions({ projectId: fx.project.id, appKey: "web", checkout: fx.project.root, screens: [pick("account", "admin"), pick("account", "member")] });
    assert.deepEqual(again.map((r) => r.runId), [first[1].runId, first[0].runId]);
  } finally {
    await runner.stop();
    fx.cleanup();
  }
});

test("a variant pick whose flow's own role has nothing saved is skipped before a table (the run would be blocked on it)", async () => {
  const { fx, runner } = await setup({ config: ROLES_CONFIG });
  try {
    signIn(fx, ROLES_CONFIG, "admin");
    const [res] = await runner.startWarmSessions({ projectId: fx.project.id, appKey: "web", checkout: fx.project.root, screens: [pick("account", "admin")] });
    assert.deepEqual([res.runId, res.tableId, res.reason], [null, null, "Account needs a sign-in for Member"]);
    assert.deepEqual(leases(fx.ctx.db), []);
    assert.deepEqual(runner.runs(fx.project.id, {}), [], "no run started");
  } finally {
    await runner.stop();
    fx.cleanup();
  }
});

test("without warm checkouts a warm-up holds a device at the login screen on the main checkout, headless", async () => {
  const { fx, runner, fake } = await setup({ config: NO_ROLES });
  try {
    await runner.prewarm({ projectId: fx.project.id });
    const status = await until(() => runner.warmStatus(fx.project.id), (s) => s.devices.some((d) => d.state === "ready"), "a device at the warm screen");
    assert.equal(status.slots.length, 0);
    assert.match(status.note ?? "", /main checkout as it is/);
    const device = status.devices[0];
    assert.equal(device.screenId, "login");
    assert.match(device.tableName ?? "", /web-1$/);
    const run = runner.run(device.runId!);
    assert.equal(run.trigger, "warm");
    assert.equal(run.checkout, fx.project.root);
    assert.equal(run.progress.step, WARM_READY_STEP);
    assert.equal(fake.calls[0].env.VIBEBOARD_OPEN_AT, "login");
    assert.match(readFileSync(join(runner.runDir(run), "vibeboard.playwright.config.mjs"), "utf8"), /headless: true/, "never a window");
    const table = runner.tables().tables.find((t) => t.id === device.tableId)!;
    assert.deepEqual(table.warm, { runId: run.id, screenId: "login", screenTitle: device.screenTitle, role: null, roleTitle: null });
    assert.equal(table.lease?.holder.label, `warm · ${device.screenTitle}`);
    assert.equal((await fx.ctx.services.projects.summary(fx.project.id)).runsActive, 0, "not counted as a run going on");
    assert.equal(runner.busyCheckout(fx.project.id, fx.project.root), false, "the owner never waits for it");
  } finally {
    await runner.stop();
    fx.cleanup();
  }
});

test("a sign-in with nothing saved skips that device with the reason", async () => {
  const { fx, runner } = await setup();
  try {
    const [res] = await runner.startWarmSessions({ projectId: fx.project.id, appKey: "web", checkout: fx.project.root, screens: [pick("account", "member")] });
    assert.equal(res.runId, null);
    assert.equal(res.reason, "Account needs a sign-in for Member");
    assert.deepEqual(leases(fx.ctx.db), []);
    assert.equal(fx.board.flows(fx.project.id).find((f) => f.id === "e2e/account.spec.ts")?.health.needsSignIn ?? null, null, "nothing written to the board");
  } finally {
    await runner.stop();
    fx.cleanup();
  }
});

test("scheduler: no warm session without a free table, warm sessions never end each other, a queued run ends one and takes its table", async () => {
  const { fx, runner } = await setup({ webTables: 2 });
  try {
    const first = await runner.startWarmSessions({ projectId: fx.project.id, appKey: "web", checkout: fx.project.root, screens: [pick("login"), pick("home")] });
    assert.deepEqual(first.map((r) => r.tableName?.replace(/^.*(web-\d)$/, "$1")), ["web-1", "web-2"], "table 1 → screen 1, table 2 → screen 2");
    await Promise.all(first.map((r) => held(runner, r.runId!)));
    // Every web table holds a warm session: another warm-up is skipped, never queued, and ends nobody.
    const again = await runner.startWarmSessions({ projectId: fx.project.id, appKey: "web", checkout: fx.project.root, screens: [pick("login")] });
    assert.equal(again[0].runId, first[0].runId, "the same screen on the same checkout keeps its session");
    const elsewhere = join(fx.ctx.home, "elsewhere");
    fx.repo.git("worktree", "add", "-q", "--detach", elsewhere);
    const other = await runner.startWarmSessions({ projectId: fx.project.id, appKey: "web", checkout: elsewhere, screens: [pick("home")] });
    assert.equal(other[0].runId, null);
    assert.equal(other[0].reason, "no free web table left: 2 tables, 1 warm screen");
    assert.deepEqual(runner.runs(fx.project.id, { active: true }).filter((r) => r.status === "queued"), []);
    for (const r of first) assert.equal(runner.run(r.runId!).status, "running");

    // A manual capture needs a web table: one warm session ends at once and the capture takes its table.
    const [capture] = await runner.capture({ projectId: fx.project.id, trigger: "manual", flowIds: ["e2e/home.spec.ts"], requestedBy: OWNER });
    const started = await until(() => runner.run(capture.id), (r) => r.status !== "queued", "the capture to start");
    const yielded = await until(() => first.map((r) => runner.run(r.runId!)).filter((r) => r.status === "cancelled"), (l) => l.length === 1, "one warm session to end");
    assert.match(yielded[0].error ?? "", /^Warm-up ended: a capture needs \S*web-\d\.$/);
    assert.equal(started.tableId, yielded[0].tableId, "the capture took the warm session's table");
    assert.equal(first.map((r) => runner.run(r.runId!)).filter((r) => r.status === "running").length, 1, "the other warm session stays");
    runner.cancel(capture.id);
    await runner.wait(capture.id);
  } finally {
    await runner.stop();
    fx.cleanup();
  }
});

test("a warm run on vibeboard's warm checkout runs there: no other slot, no sync", async () => {
  const config = { ...CONFIG, worktree: { install: "true" } } as unknown as VibeBoardConfig;
  const { fx, runner, fake } = await setup({ config });
  try {
    const slot = runner.warm.slotPath(fx.project.id, 0);
    fx.repo.git("worktree", "add", "-q", "--detach", slot);
    let acquired = 0;
    runner.warm.acquire = async () => {
      acquired++;
      throw new Error("a warm run must not take another slot");
    };
    const [res] = await runner.startWarmSessions({ projectId: fx.project.id, appKey: "web", checkout: slot, screens: [pick("login")] });
    const run = await held(runner, res.runId!);
    assert.equal(acquired, 0);
    assert.equal(run.checkout, slot);
    assert.equal(fake.calls[0].cwd, slot, "the flows run from the warm checkout");
    assert.match(readFileSync(join(runner.runDir(run), "run.log"), "utf8"), /no sync/);
    // Syncing the slot again (a capture takes it) ends the session on it first.
    runner.warm.beforeSync && (await runner.warm.beforeSync(slot));
    const ended = await runner.wait(run.id);
    assert.equal(ended.status, "cancelled");
    assert.match(ended.error ?? "", /^Warm-up ended: /);
  } finally {
    await runner.stop();
    fx.cleanup();
  }
});

test("a warm session ends by itself after devServers.idleMin with nobody using it; its run still names its screen and role", async () => {
  const { fx, runner } = await setup({ idleMin: 0.004 });
  try {
    signIn(fx, CONFIG, "member");
    const [res] = await runner.startWarmSessions({ projectId: fx.project.id, appKey: "web", checkout: fx.project.root, screens: [pick("account", "member")] });
    const ended = await runner.wait(res.runId!);
    assert.equal(ended.status, "cancelled");
    assert.match(ended.error ?? "", /^Warm-up ended: nobody used \S*web-1 for 1 min\.$/);
    assert.equal(runner.tables().tables.some((t) => t.warm), false, "the table is let go");
    assert.deepEqual(runner.runs(fx.project.id, {}).map((r) => r.warm), [{ screenTitle: "Account", roleTitle: "Member" }], "read back from the database");
    assert.deepEqual(ended.shotIds, []);
    assert.equal(existsSync(join(runner.runDir(ended), "flows.json")), false, "no flow health");
    assert.deepEqual(runner.runs(fx.project.id, { active: true }), [], "never queued again");
  } finally {
    await runner.stop();
    fx.cleanup();
  }
});

test("warm on send without warm checkouts opens no device: the main checkout is not the thread's fork", async () => {
  const { fx, runner, fake } = await setup();
  try {
    await runner.prewarm({ projectId: fx.project.id, sha: fx.repo.git("rev-parse", "HEAD"), app: "web" });
    assert.deepEqual(runner.warmStatus(fx.project.id).devices, []);
    assert.equal(fake.calls.length, 0);
    assert.deepEqual(leases(fx.ctx.db), []);
  } finally {
    await runner.stop();
    fx.cleanup();
  }
});

test("a device warm that fails (no table could be made) fails the warm row; it is not an app that cannot warm", async () => {
  const { fx, runner } = await setup();
  try {
    runner.startWarmSessions = async () => {
      throw new Error("Could not create a simulator: no iOS runtime");
    };
    await runner.prewarm({ projectId: fx.project.id });
    const status = runner.warmStatus(fx.project.id);
    assert.deepEqual(status.devices.map((d) => [d.screenId, d.role, d.state, d.reason]), [["account", "member", "skipped", "Could not create a simulator: no iOS runtime"]]);
    assert.deepEqual(warmPart(status), { state: "failed", reason: "Could not create a simulator: no iOS runtime", taskId: null });
  } finally {
    await runner.stop();
    fx.cleanup();
  }
});
