// Adversarial edge cases of the warm-up (decision 38 of docs/plans/core-flow-redesign.md) that the other warm tests
// do not cover: the default picks per role, the login heuristic, saved choices as the board changes, the PUT's
// validation, the base branch, the warm slots, the scheduler and the onboarding row. A test named with a bug id
// (L1, L2, ...) guards a bug the testers found (now fixed).
import assert from "node:assert/strict";
import { execFileSync } from "node:child_process";
import { existsSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { test } from "node:test";
import type { McpCallCtx, SettingsService } from "../../../src/core/context.ts";
import { registerRunnerMcp } from "../../../src/runner/mcp.ts";
import { FakeMcp } from "../comments/fixtures.ts";
import { defaultSettings } from "../../../src/platform/settings.ts";
import { accountsFile, saveAccount } from "../../../src/runner/accounts.ts";
import { baseRef, resolveBase } from "../../../src/runner/base.ts";
import { realProcesses, type ExecResult, type ProcessAdapter } from "../../../src/runner/procs.ts";
import { RunnerServiceImpl } from "../../../src/runner/service.ts";
import { insertRun, leases } from "../../../src/runner/store.ts";
import { WarmCheckouts } from "../../../src/runner/warm.ts";
import { defaultWarmScreen, defaultWarmScreens, flowFor, liveFlows, setWarmScreens, warmChoice, warmScreensOf, type WarmRoles } from "../../../src/runner/warmscreens.ts";
import { warmPart } from "../../../src/setup/onboarding.ts";
import type { AppConfig, VibeBoardConfig } from "../../../src/shared/config.ts";
import type { WarmDevice, WarmScreenPick, WarmScreens, WarmSlotStatus, WarmStatus } from "../../../src/shared/station.ts";
import type { Account, Flow, Run } from "../../../src/shared/types.ts";
import { BOARD_CONFIG, createBoardFixture, type BoardFixture } from "../../helpers/board.ts";
import { createTempRepo, createTestCtx } from "../../helpers/ctx.ts";
import { onAbort } from "../../helpers/abort.ts";
import { gitIn, identity, isolateGit } from "../../helpers/git.ts";

isolateGit();

// ------------------------------------------------------------------ fixtures for the pure parts

type Screens = Map<string, { title: string; flowId: string; roles?: string[] | null }>;

function flow(id: string, screens: string[], opts: { roles?: string[]; order?: number; variantRoles?: string[]; app?: string; target?: string | null; quarantined?: boolean; removedAt?: string | null; proposedBy?: string | null } = {}): Flow {
  return {
    id,
    name: id,
    app: opts.app ?? "web",
    screenIds: screens,
    targetScreen: opts.target === undefined ? (screens.at(-1) ?? null) : opts.target,
    roles: opts.roles ?? [],
    variantRoles: opts.variantRoles ?? [],
    order: opts.order ?? 0,
    removedAt: opts.removedAt ?? null,
    proposedBy: opts.proposedBy ?? null,
    quarantined: opts.quarantined ?? false,
  } as unknown as Flow;
}

const role = (id: string, apps: string[] = [], title?: string): Account => ({ id, title: title ?? id[0].toUpperCase() + id.slice(1), apps, ready: true }) as unknown as Account;
const picksOf = (r: { picks: WarmScreenPick[] }) => r.picks.map((p) => [p.screenId, p.role, p.flowId]);
const titled = (entries: [string, string, string?][]): Screens => new Map(entries.map(([id, title, flowId]) => [id, { title, flowId: flowId ?? "" }]));

// ------------------------------------------------------------------ defaultWarmScreens: every login by role

test("default: picks follow the roles' order (listAccounts), not the board order of the flows", () => {
  const live = liveFlows([flow("member", ["m-dash"], { roles: ["member"], order: 0 }), flow("admin", ["a-dash"], { roles: ["admin"], order: 1 })], "web");
  const res = defaultWarmScreens(live, new Map(), [role("admin"), role("public"), role("member")], "web");
  assert.deepEqual(picksOf(res), [["a-dash", "admin", "admin"], ["m-dash", "member", "member"]]);
});

test("default: the signed-out role is never a pick, even when listed first; with only it, the login default", () => {
  const live = [flow("login", ["login"]), flow("member", ["dash"], { roles: ["member"], order: 1 })];
  assert.deepEqual(picksOf(defaultWarmScreens(live, new Map(), [role("public"), role("member")], "web")), [["dash", "member", "member"]]);
  const onlyPublic = defaultWarmScreens(live, new Map(), [role("public")], "web");
  assert.deepEqual(picksOf(onlyPublic), [["login", null, "login"]]);
  assert.deepEqual(onlyPublic.unreachable, [], "the signed-out role is never named as unreachable");
});

test("default: a role limited to this app is a pick; one limited to another app is neither a pick nor unreachable", () => {
  const live = [flow("member", ["dash"], { roles: ["member"] }), flow("driver", ["route"], { roles: ["driver"], order: 1, app: "web" })];
  const res = defaultWarmScreens(live, new Map(), [role("member", ["web"]), role("driver", ["ios"]), role("ops", ["ios"])], "web");
  assert.deepEqual(picksOf(res), [["dash", "member", "member"]]);
  assert.deepEqual(res.unreachable, []);
  // The same roles for the ios app: driver and ops count there, member does not.
  const ios = defaultWarmScreens([flow("driver", ["route"], { roles: ["driver"], app: "ios" })], new Map(), [role("member", ["web"]), role("driver", ["ios"]), role("ops", ["ios"])], "ios");
  assert.deepEqual([picksOf(ios), ios.unreachable], [[["route", "driver", "driver"]], ["Ops"]]);
});

test("default: a role whose own flow takes only a login screen warms there as the role (its first screen)", () => {
  const res = defaultWarmScreens([flow("member", ["sign-in"], { roles: ["member"] })], new Map(), [role("member")], "web");
  assert.deepEqual(picksOf(res), [["sign-in", "member", "member"]]);
});

test("L2: default: of several own flows, the one with a landing screen wins over an earlier one that only signs in", () => {
  // Decision 38: "each role's landing screen". The member's first flow only reaches the sign-in screen; the second
  // reaches the dashboard. Holding the member's device at a login screen is not a signed-in device.
  const live = liveFlows([flow("member-login", ["sign-in"], { roles: ["member"], order: 0 }), flow("member-dash", ["sign-in", "dashboard"], { roles: ["member"], order: 1 })], "web");
  const res = defaultWarmScreens(live, new Map(), [role("member")], "web");
  assert.deepEqual(picksOf(res), [["dashboard", "member", "member-dash"]]);
});

test("default: of several own flows with landing screens, the first in board order wins", () => {
  const live = liveFlows([flow("member-b", ["log-in", "orders"], { roles: ["member"], order: 5 }), flow("member-a", ["log-in", "dashboard"], { roles: ["member"], order: 2 })], "web");
  assert.deepEqual(picksOf(defaultWarmScreens(live, new Map(), [role("member")], "web")), [["dashboard", "member", "member-a"]]);
});

test("default: a flow's target screen (not among its screens) counts as one of its screens", () => {
  const res = defaultWarmScreens([flow("member", ["log-in"], { roles: ["member"], target: "inbox" })], new Map(), [role("member")], "web");
  assert.deepEqual(picksOf(res), [["inbox", "member", "member"]]);
});

test("default variants: the owner's screen ticks win over the flow's vibeboard-roles, even when they tick nobody", () => {
  const live = [flow("member", ["log-in", "dashboard", "billing"], { roles: ["member"], variantRoles: ["member", "admin"] })];
  const roles = [role("member"), role("admin")];
  // No ticks (null): the flow's vibeboard-roles say admin sees the dashboard.
  assert.deepEqual(picksOf(defaultWarmScreens(live, new Map(), roles, "web"))[1], ["dashboard", "admin", "member"]);
  // Ticked to nobody on the dashboard ([]), admin on billing: billing.
  const ticks: Screens = new Map([["dashboard", { title: "Dashboard", flowId: "member", roles: [] }], ["billing", { title: "Billing", flowId: "member", roles: ["admin"] }]]);
  assert.deepEqual(picksOf(defaultWarmScreens(live, ticks, roles, "web"))[1], ["billing", "admin", "member"]);
  // Ticked to nobody anywhere: admin is unreachable, though vibeboard-roles name it.
  const none: Screens = new Map([["dashboard", { title: "Dashboard", flowId: "member", roles: [] }], ["billing", { title: "Billing", flowId: "member", roles: ["member"] }]]);
  const res = defaultWarmScreens(live, none, roles, "web");
  assert.deepEqual([picksOf(res).length, res.unreachable], [1, ["Admin"]]);
});

test("default variants: never over a public flow or one of several roles, never at a login screen", () => {
  const roles = [role("member"), role("admin")];
  const pub = flow("browse", ["home"], { variantRoles: ["admin"] });
  const multi = flow("handover", ["handover"], { roles: ["member", "admin"], order: 1, variantRoles: ["admin"] });
  const res = defaultWarmScreens([pub, multi], new Map(), roles, "web");
  assert.deepEqual(res.unreachable, ["Member", "Admin"]);
  assert.deepEqual(picksOf(res), [["home", null, "browse"]], "no role reachable: the login default (else the first public screen)");
  // A ticked login screen is no landing screen for a variant.
  const ticks: Screens = new Map([["log-in", { title: "Log in", flowId: "member", roles: ["admin"] }]]);
  const loginOnly = defaultWarmScreens([flow("member", ["log-in"], { roles: ["member"] })], ticks, roles, "web");
  assert.deepEqual(loginOnly.unreachable, ["Admin"]);
});

test("default variants: the first single-role flow in board order with a ticked screen wins", () => {
  const roles = [role("member"), role("guest"), role("admin")];
  const live = liveFlows([flow("guest", ["g-home"], { roles: ["guest"], order: 3, variantRoles: ["admin"] }), flow("member", ["m-home"], { roles: ["member"], order: 1, variantRoles: ["admin"] })], "web");
  const admin = defaultWarmScreens(live, new Map(), roles, "web").picks.find((p) => p.role === "admin");
  assert.deepEqual([admin?.screenId, admin?.flowId], ["m-home", "member"]);
});

test("default: unreachable roles are named by title in the roles' order, and in the status note; zero roles: the login default with no note", async () => {
  const ctx = createTestCtx();
  try {
    const flows = [flow("login", ["login"]), flow("member", ["dash"], { roles: ["member"], order: 1 })];
    const roles = [role("ops", [], "Operations"), role("member"), role("admin")];
    const ws = warmScreensOf({ db: ctx.db, projectId: "p1", appKey: "web", app: APP, flows, screens: new Map(), accounts: roles });
    assert.deepEqual(ws.chosen.map((c) => [c.screenId, c.role]), [["dash", "member"]]);
    assert.equal(ws.note, "Operations: no flow signs in as it; Admin: no flow signs in as it");
    const zero = warmScreensOf({ db: ctx.db, projectId: "p1", appKey: "web", app: APP, flows, screens: new Map(), accounts: [] });
    assert.deepEqual([zero.chosen.map((c) => [c.screenId, c.role]), zero.note, zero.isDefault], [[["login", null]], null, true]);
    const nothing = warmScreensOf({ db: ctx.db, projectId: "p1", appKey: "web", app: APP, flows: [], screens: new Map(), accounts: roles });
    // P6: the roles nothing reaches are still named when no screen can be warmed.
    assert.deepEqual([nothing.chosen, nothing.note], [[], "No flow reaches a screen yet; Operations: no flow signs in as it; Member: no flow signs in as it; Admin: no flow signs in as it"]);
  } finally {
    ctx.cleanup();
  }
});

test("default: quarantined, removed, proposed and other apps' flows never give a pick (only live flows count)", async () => {
  const ctx = createTestCtx();
  try {
    const roles = [role("member"), role("admin")];
    const flows = [
      flow("login", ["login"], { order: 0 }),
      flow("m-q", ["m-dash"], { roles: ["member"], order: 1, quarantined: true }),
      flow("m-gone", ["m-old"], { roles: ["member"], order: 2, removedAt: "2026-11-01T00:00:00Z" }),
      flow("a-draft", ["a-dash"], { roles: ["admin"], order: 3, proposedBy: "t1" }),
      flow("a-ios", ["a-ios"], { roles: ["admin"], order: 4, app: "ios" }),
    ];
    const ws = warmScreensOf({ db: ctx.db, projectId: "p1", appKey: "web", app: APP, flows, screens: new Map(), accounts: roles });
    assert.deepEqual(ws.chosen.map((c) => [c.screenId, c.role]), [["login", null]]);
    // P6: admin's only flow is proposed by a thread in review: the note says so.
    assert.equal(ws.note, "Member: no flow signs in as it; Admin: only a proposed flow signs in as it");
    // A quarantined public login flow is no login default either: the first live flow's first screen.
    const noLogin = warmScreensOf({ db: ctx.db, projectId: "p1", appKey: "web", app: APP, flows: [flow("login", ["login"], { quarantined: true }), flow("browse", ["home"], { order: 1 })], screens: new Map(), accounts: [] });
    assert.deepEqual(noLogin.chosen.map((c) => c.screenId), ["home"]);
  } finally {
    ctx.cleanup();
  }
});

// ------------------------------------------------------------------ the login heuristic (LOGIN in warmscreens.ts)

/** Which screen the login default picks: `id` (titled `title`) when it looks like a login screen, else "home". */
function loginPick(id: string, title?: string): string | undefined {
  const screens: Screens = title ? titled([[id, title, "b"]]) : new Map();
  return defaultWarmScreen([flow("a", ["home"]), flow("b", [id], { order: 1 })], screens)?.screenId;
}

const LOGINS: [string, string | undefined][] = [
  ["s1", "Sign in"],
  ["s2", "Log in"],
  ["s3", "Login"],
  ["s4", "Sign In"],
  ["login", undefined],
  ["sign-in", undefined],
  ["signin", undefined],
  ["log_in", undefined],
  ["sign_in_screen", undefined],
  ["02_login", undefined],
];
for (const [id, title] of LOGINS) {
  test(`login heuristic: ${title ? `"${title}"` : `id ${id}`} is a login screen`, () => {
    assert.equal(loginPick(id, title), id);
  });
}

test("login heuristic: \"Sign up\" (and sign-up) is not a login screen", () => {
  assert.equal(loginPick("x1", "Sign up"), "home");
  assert.equal(loginPick("sign-up"), "home");
});

// Each of these is a screen whose title only contains "sign in", "log in" or "auth" inside other words.
const NOT_LOGINS: [string, string][] = [
  ["setup-sign-ins", "Setup sign ins"],
  ["authors", "Authors"],
  ["oauth-settings", "OAuth settings"],
  ["author-profile", "Author profile"],
  ["blog-index", "Blog index"],
  ["catalog-index", "Catalog index"],
  ["designing", "Designing"],
];
for (const [id, title] of NOT_LOGINS) {
  test(`L1: login heuristic: "${title}" (${id}) is not a login screen`, () => {
    assert.equal(loginPick(id, title), "home", `${title} was taken for the login screen`);
  });
}

test("L1: the vibeboard project (no roles) warms at its first screen, not at \"Setup sign ins\"", () => {
  const screens = titled([["projects", "Projects", "home"], ["setup", "Setup", "setup-sign-ins"], ["setup-sign-ins", "Setup sign ins", "setup-sign-ins"]]);
  const live = [flow("home", ["projects"]), flow("setup-sign-ins", ["setup", "setup-sign-ins"], { order: 1 })];
  const res = defaultWarmScreens(live, screens, [], "web");
  assert.deepEqual(picksOf(res), [["projects", null, "home"]]);
});

test("L1: a role's landing screen titled \"Authors\" is not skipped as a login screen", () => {
  const screens = titled([["sign-in", "Sign in", "member"], ["authors", "Authors", "member"], ["settings", "Settings", "member"]]);
  const res = defaultWarmScreens([flow("member", ["sign-in", "authors", "settings"], { roles: ["member"] })], screens, [role("member")], "web");
  assert.deepEqual(picksOf(res), [["authors", "member", "member"]]);
});

test("K1/P4: login heuristic: camel-cased ids and \"Auth\" alone are login screens; resets, errors, sign-up, after sign-in and its success screen are not", () => {
  assert.equal(loginPick("loginScreen"), "loginScreen");
  assert.equal(loginPick("x2", "Auth"), "x2");
  assert.equal(loginPick("auth-login"), "auth-login");
  for (const [id, title] of [["a1", "Auth reset password"], ["a2", "Auth login wrong password"], ["a3", "Auth login validation errors"], ["a4", "Chat home after sign in"], ["a5", "Forgot password? Sign in"], ["a6", "Sign up"], ["a7", "Register"], ["login-success", ""], ["a8", "Sign in successful"], ["a9", "Login done"], ["a10", "Sign-in completed"]]) {
    assert.equal(loginPick(id, title), "home", `${title} was taken for the login screen`);
  }
});

test("K1/P4: a role's landing skips every sign-in screen (its errors too), and is the screen after sign in", () => {
  const screens = titled([["auth-login", "Auth login", "m"], ["auth-login-validation-errors", "Auth login validation errors", "m"], ["auth-login-wrong-password", "Auth login wrong password", "m"], ["chat-home-after-sign-in", "Chat home after sign in", "m"]]);
  const res = defaultWarmScreens([flow("m", ["auth-login", "auth-login-validation-errors", "auth-login-wrong-password", "chat-home-after-sign-in"], { roles: ["member"] })], screens, [role("member")], "web");
  assert.deepEqual(picksOf(res), [["chat-home-after-sign-in", "member", "m"]]);
});

test("P8: a pick says which of its roles have no sign-in saved, by title (a variant: its role's and the flow's own)", () => {
  const roles = [{ ...role("member"), ready: false }, role("admin")];
  const res = defaultWarmScreens([flow("member", ["log-in", "dash"], { roles: ["member"], variantRoles: ["member", "admin"] })], new Map(), roles, "web");
  assert.deepEqual(res.picks.map((p) => [p.role, p.needsSignIn ?? []]), [["member", ["Member"]], ["admin", ["Member"]]]);
});

// ------------------------------------------------------------------ saved choices as the board changes

const APP = { title: "Web", platform: "web", runner: "playwright", flowsDir: "e2e" } as unknown as AppConfig;
const CONFIG = { version: 1, apps: { web: APP, admin: { ...APP, title: "Admin app" } } } as unknown as VibeBoardConfig;

function saved(ctx: ReturnType<typeof createTestCtx>, value: unknown) {
  ctx.db.prepare("INSERT INTO kv (key, value, updated_at) VALUES (?, ?, ?) ON CONFLICT(key) DO UPDATE SET value = excluded.value").run("warm-screens:p1", typeof value === "string" ? value : JSON.stringify(value), "2026-11-08T00:00:00Z");
}

const BOARD = [flow("login", ["login"]), flow("member", ["log-in", "dashboard", "billing"], { roles: ["member"], order: 1 }), flow("handover", ["handover"], { roles: ["member", "admin"], order: 2 })];
const ROLES: WarmRoles = [role("public"), role("member"), role("admin")];
const statusOf = (ctx: ReturnType<typeof createTestCtx>, opts: { flows?: Flow[]; accounts?: WarmRoles; screens?: Screens } = {}) =>
  warmScreensOf({ db: ctx.db, projectId: "p1", appKey: "web", app: APP, flows: opts.flows ?? BOARD, screens: opts.screens ?? new Map(), accounts: opts.accounts ?? ROLES });
const chosen = (ws: WarmScreens) => ws.chosen.map((c) => [c.screenId, c.role]);

test("saved choice: old plain ids and new picks of the same device collapse, in first-seen order; empty or junk entries are ignored", () => {
  const ctx = createTestCtx();
  try {
    saved(ctx, { web: ["dashboard", { screenId: "dashboard", role: "member" }, "", null, 3, { screenId: "" }, { screenId: "login", role: "public" }, "login", { screenId: "dashboard", role: "admin" }] });
    const ws = statusOf(ctx);
    assert.deepEqual(chosen(ws), [["dashboard", "member"], ["login", null], ["dashboard", "admin"]]);
    assert.equal(ws.isDefault, false);
    assert.equal(ws.note, null);
  } finally {
    ctx.cleanup();
  }
});

test("saved choice: a kv value that is not JSON, not an object, or not a list per app reads as no choice", () => {
  const ctx = createTestCtx();
  try {
    for (const junk of ["{not json", "[1,2]", "\"web\"", JSON.stringify({ web: "dashboard" }), JSON.stringify({ web: null })]) {
      saved(ctx, junk);
      assert.equal(statusOf(ctx).isDefault, true, junk);
    }
  } finally {
    ctx.cleanup();
  }
});

test("saved choice: a screen dropped from the board is left out with a note; the rest keep their order", () => {
  const ctx = createTestCtx();
  try {
    saved(ctx, { web: [{ screenId: "gone", role: null }, { screenId: "billing", role: "admin" }, { screenId: "dashboard", role: "member" }] });
    const ws = statusOf(ctx, { screens: titled([["gone", "Old page", "x"]]) });
    assert.deepEqual(chosen(ws), [["billing", "admin"], ["dashboard", "member"]]);
    assert.equal(ws.note, "Old page is no longer on the board: dropped");
  } finally {
    ctx.cleanup();
  }
});

test("saved choice: every pick dropped falls back to the default, with the dropped note", () => {
  const ctx = createTestCtx();
  try {
    saved(ctx, { web: ["gone-a", "gone-b"] });
    const ws = statusOf(ctx);
    assert.equal(ws.isDefault, true);
    assert.deepEqual(chosen(ws), [["dashboard", "member"]], "member's landing screen; admin has no variant");
    assert.match(ws.note ?? "", /^Gone a, Gone b are no longer on the board: dropped; Admin: no flow signs in as it$/);
  } finally {
    ctx.cleanup();
  }
});

test("L3: saved choice: a pick as a role that no longer exists is dropped with a note, not kept as a device that can never sign in", () => {
  const ctx = createTestCtx();
  try {
    saved(ctx, { web: [{ screenId: "dashboard", role: "admin" }, { screenId: "dashboard", role: "member" }] });
    // The admin role was deleted (Setup → Sign-ins): it is no longer among the accounts.
    const ws = statusOf(ctx, { accounts: [role("public"), role("member")] });
    assert.deepEqual(chosen(ws), [["dashboard", "member"]], "the admin pick is not kept");
    assert.match(ws.note ?? "", /admin/i, "the owner is told it was dropped");
  } finally {
    ctx.cleanup();
  }
});

test("L4: saved choice: a pick whose flow no longer signs in as its role is dropped with that reason, not \"no longer on the board\"", () => {
  const ctx = createTestCtx();
  try {
    saved(ctx, { web: [{ screenId: "dashboard", role: "member" }, { screenId: "login", role: null }] });
    // The member flow now signs in as two roles: Dashboard is still on the board, but cannot be opened as Member alone.
    const flows = [flow("login", ["login"]), flow("member", ["log-in", "dashboard"], { roles: ["member", "admin"], order: 1 })];
    const ws = statusOf(ctx, { flows, screens: titled([["dashboard", "Dashboard", "member"]]) });
    assert.deepEqual(chosen(ws), [["login", null]]);
    assert.ok(ws.note, "a note");
    assert.doesNotMatch(ws.note ?? "", /no longer on the board/, `misleading note: ${ws.note}`);
  } finally {
    ctx.cleanup();
  }
});

test("saved choice: an app removed from the config keeps no status row; saving another app leaves its entry alone", () => {
  const ctx = createTestCtx();
  try {
    saved(ctx, { gone: ["login"], web: ["login"] });
    setWarmScreens({ db: ctx.db, projectId: "p1", config: CONFIG, flows: BOARD, accounts: ROLES, app: "web", screens: [{ screenId: "dashboard", role: "admin" }] });
    assert.deepEqual(warmChoice(ctx.db, "p1"), { gone: [{ screenId: "login", role: null }], web: [{ screenId: "dashboard", role: "admin" }] });
  } finally {
    ctx.cleanup();
  }
});

test("flowFor: a role pick prefers the flow of exactly that role over the home flow; no role: the home flow", () => {
  const screens = titled([["landing", "Landing", "browse"]]);
  const live = [flow("browse", ["landing"]), flow("admin", ["landing", "panel"], { roles: ["admin"], order: 1 }), flow("member", ["landing", "dash"], { roles: ["member"], order: 2 })];
  assert.equal(flowFor(live, screens, "landing", "member")?.id, "member");
  assert.equal(flowFor(live, screens, "landing", "guest")?.id, "admin", "a variant over the first single-role flow");
  assert.equal(flowFor(live, screens, "landing", null)?.id, "browse");
});

test("L7: the default picks, saved as they are (the dialog's Save), come back the same: a public login screen first captured in a role's lane", () => {
  const ctx = createTestCtx();
  try {
    // "Sign in" was first shot in the member flow (its home lane); the public login flow reaches it too, so it is the
    // login default, replayed signed out through the login flow.
    const screens = titled([["sign-in", "Sign in", "member"]]);
    const flows = [flow("member", ["sign-in", "dash"], { roles: ["member"], order: 1 }), flow("login", ["sign-in"], { order: 0 })];
    const before = statusOf(ctx, { flows, screens, accounts: [] });
    assert.deepEqual(before.chosen.map((c) => [c.screenId, c.role, c.flowId]), [["sign-in", null, "login"]]);
    put(ctx, before.chosen.map((c) => ({ screenId: c.screenId, role: c.role })), { flows, accounts: [] });
    const after = statusOf(ctx, { flows, screens, accounts: [] });
    assert.deepEqual(after.chosen.map((c) => [c.screenId, c.role, c.flowId]), [["sign-in", null, "login"]], "the signed-out login device became a member device");
  } finally {
    ctx.cleanup();
  }
});

test("L7: a screen whose home lane signs in as a role, but that a public flow also reaches, can be warmed signed out", () => {
  const ctx = createTestCtx();
  try {
    // Landing was first captured in the member flow (its home), and the public browse flow reaches it too.
    const screens = titled([["landing", "Landing", "member"]]);
    const flows = [flow("member", ["landing", "dash"], { roles: ["member"] }), flow("browse", ["landing"], { order: 1 })];
    setWarmScreens({ db: ctx.db, projectId: "p1", config: CONFIG, flows, accounts: ROLES, app: "web", screens: [{ screenId: "landing", role: null }] });
    const ws = statusOf(ctx, { flows, screens });
    assert.deepEqual(chosen(ws), [["landing", null]], "asked signed out, opened as member");
    assert.equal(ws.chosen[0].flowId, "browse");
  } finally {
    ctx.cleanup();
  }
});

// ------------------------------------------------------------------ setWarmScreens: the PUT's validation

const put = (ctx: ReturnType<typeof createTestCtx>, screens: unknown, opts: { app?: unknown; flows?: Flow[]; accounts?: WarmRoles } = {}) =>
  setWarmScreens({ db: ctx.db, projectId: "p1", config: CONFIG, flows: opts.flows ?? BOARD, accounts: opts.accounts ?? ROLES, app: opts.app === undefined ? "web" : opts.app, screens });
const code = (c: string) => (err: { status?: number; code?: string }) => err.status === 400 && err.code === c;

test("PUT validation: malformed bodies and entries are invalid_body; nothing is saved", () => {
  const ctx = createTestCtx();
  try {
    for (const bad of [null, "login", { login: true }, [null], [3], [""], ["   "], [{}], [{ screenId: "" }], [{ screenId: "  " }], [{ screenId: 4 }], [{ screenId: "login", role: 7 }], [{ screenId: "login", role: {} }], [["login"]]]) {
      assert.throws(() => put(ctx, bad), code("invalid_body"), JSON.stringify(bad));
    }
    assert.deepEqual(warmChoice(ctx.db, "p1"), {});
  } finally {
    ctx.cleanup();
  }
});

test("L9: PUT validation: the app must be one of the config's own apps (not an Object.prototype name)", () => {
  const ctx = createTestCtx();
  try {
    for (const app of [undefined, null, 3, "", "nope", "__proto__", "toString"]) assert.throws(() => put(ctx, [], { app: app === undefined ? null : app }), code("unknown_app"), String(app));
  } finally {
    ctx.cleanup();
  }
});

test("PUT validation: unknown screens, and screens only another app's or a dead flow reaches, are unknown_screen", () => {
  const ctx = createTestCtx();
  try {
    const flows = [...BOARD, flow("ios-home", ["ios-only"], { app: "admin" }), flow("dead", ["dead-screen"], { order: 9, quarantined: true })];
    assert.throws(() => put(ctx, ["nowhere"], { flows }), code("unknown_screen"));
    assert.throws(() => put(ctx, ["ios-only"], { flows }), code("unknown_screen"));
    assert.throws(() => put(ctx, ["dead-screen"], { flows }), code("unknown_screen"));
    // One bad pick refuses the whole list.
    assert.throws(() => put(ctx, ["login", "nowhere"], { flows }), code("unknown_screen"));
    assert.deepEqual(warmChoice(ctx.db, "p1"), {});
  } finally {
    ctx.cleanup();
  }
});

test("PUT validation: an unknown role is unknown_role; a role on a public or a multi-role flow is no_role_variants", () => {
  const ctx = createTestCtx();
  try {
    assert.throws(() => put(ctx, [{ screenId: "dashboard", role: "nobody" }]), code("unknown_role"));
    assert.throws(() => put(ctx, [{ screenId: "dashboard", role: "admin" }], { accounts: [] }), code("unknown_role"), "no roles at all");
    assert.throws(() => put(ctx, [{ screenId: "login", role: "member" }]), code("no_role_variants"));
    assert.throws(() => put(ctx, [{ screenId: "handover", role: "member" }]), code("no_role_variants"));
    // As written: a multi-role flow is fine with no role.
    put(ctx, [{ screenId: "handover", role: null }]);
    assert.deepEqual(warmChoice(ctx.db, "p1").web, [{ screenId: "handover", role: null }]);
  } finally {
    ctx.cleanup();
  }
});

test("PUT: ids are trimmed, repeats collapse (a plain id on a single-role flow is that role), an empty list goes back to the default", () => {
  const ctx = createTestCtx();
  try {
    put(ctx, [" dashboard ", { screenId: "dashboard", role: " member " }, { screenId: "dashboard", role: "" }, { screenId: "billing", role: "admin" }]);
    assert.deepEqual(warmChoice(ctx.db, "p1").web, [{ screenId: "dashboard", role: "member" }, { screenId: "billing", role: "admin" }]);
    assert.equal(statusOf(ctx).isDefault, false);
    put(ctx, []);
    assert.equal("web" in warmChoice(ctx.db, "p1"), false);
    assert.equal(statusOf(ctx).isDefault, true);
  } finally {
    ctx.cleanup();
  }
});

test("L5: PUT: role \"public\" (signed out) on a flow that must sign in is refused, not saved as the flow's role", () => {
  const ctx = createTestCtx();
  try {
    assert.throws(() => put(ctx, [{ screenId: "dashboard", role: "public" }]), (err: { status?: number }) => err.status === 400, "asked signed out, but the dashboard is only reached signed in");
  } finally {
    ctx.cleanup();
  }
});

test("L6: PUT: a role limited to another app cannot be a pick of this app", () => {
  const ctx = createTestCtx();
  try {
    // driver signs in to the ios app only (Account.apps): a web device as driver has nothing to sign in with.
    const accounts = [...ROLES, role("driver", ["admin"])];
    assert.throws(() => put(ctx, [{ screenId: "dashboard", role: "driver" }], { accounts }), (err: { status?: number }) => err.status === 400);
  } finally {
    ctx.cleanup();
  }
});

// ------------------------------------------------------------------ resolveBase: the latest main

/** An upstream repo and a clone of it (origin, main tracking origin/main). */
function cloned() {
  const upstream = createTempRepo({ "app.ts": "export const v = 1;\n" });
  const dir = mkdtempSync(join(tmpdir(), "vibeboard-base-edge-"));
  const root = join(dir, "clone");
  execFileSync("git", ["clone", "-q", upstream.root, root], { env: process.env, stdio: "ignore" });
  identity(root);
  return {
    upstream,
    root,
    owner: () => [gitIn(root, "for-each-ref", "--format=%(refname) %(objectname)", "refs/heads", "refs/remotes"), gitIn(root, "status", "--porcelain=v1", "--branch"), gitIn(root, "stash", "list")].join("\n--\n"),
    cleanup: () => (upstream.cleanup(), rmSync(dir, { recursive: true, force: true })),
  };
}

const resolveAt = (root: string, branch = "main", procs: ProcessAdapter = realProcesses, signal?: AbortSignal) => resolveBase({ procs, root, projectId: "prj_e", branch, signal });

/** The real git, with `fetch` answered by `onFetch` (and every call recorded). */
function recording(onFetch?: (args: string[]) => ExecResult | null): { procs: ProcessAdapter; calls: { args: string[]; timeoutMs?: number; env?: Record<string, string | undefined> }[] } {
  const calls: { args: string[]; timeoutMs?: number; env?: Record<string, string | undefined> }[] = [];
  const procs: ProcessAdapter = {
    ...realProcesses,
    async exec(file, args, opts = {}) {
      calls.push({ args, timeoutMs: opts.timeoutMs, env: opts.env });
      if (file === "git" && args[0] === "fetch" && onFetch) {
        const res = onFetch(args);
        if (res) return res;
      }
      return realProcesses.exec(file, args, opts);
    },
  };
  return { procs, calls };
}

test("base: diverged local and remote: the local tip with a note (P1: the owner's commits hold the board's flows); nothing of the owner's moves", async () => {
  const r = cloned();
  try {
    r.upstream.write("app.ts", "export const v = 2;\n");
    r.upstream.git("commit", "-qam", "remote work");
    const remote = r.upstream.git("rev-parse", "HEAD");
    writeFileSync(join(r.root, "local.ts"), "local\n");
    gitIn(r.root, "add", "local.ts");
    gitIn(r.root, "commit", "-qm", "local work");
    // Staged and unstaged edits, and an untracked file, in the owner's checkout.
    writeFileSync(join(r.root, "app.ts"), "export const v = 9;\n");
    writeFileSync(join(r.root, "staged.ts"), "s\n");
    gitIn(r.root, "add", "staged.ts");
    writeFileSync(join(r.root, "untracked.ts"), "u\n");
    const before = r.owner();
    const local = gitIn(r.root, "rev-parse", "main");
    const base = await resolveAt(r.root);
    assert.deepEqual([base.sha, base.source, base.note], [local, "local", "your main and origin's have diverged (1 ahead, 1 behind): using yours; pull to warm at theirs too"]);
    assert.equal(gitIn(r.root, "rev-parse", baseRef("prj_e")), remote, "the fetched tip is still kept in vibeboard's own ref");
    assert.equal(r.owner(), before, "branches, remote-tracking refs, index, tree and stash untouched");
    assert.equal(readFileSync(join(r.root, "app.ts"), "utf8"), "export const v = 9;\n");
  } finally {
    r.cleanup();
  }
});

test("base: the local branch behind the remote: the remote's tip (a fast-forward), local main not moved", async () => {
  const r = cloned();
  try {
    const local = gitIn(r.root, "rev-parse", "main");
    r.upstream.git("commit", "-q", "--allow-empty", "-m", "two");
    r.upstream.git("commit", "-q", "--allow-empty", "-m", "three");
    const tip = r.upstream.git("rev-parse", "HEAD");
    const base = await resolveAt(r.root);
    assert.deepEqual([base.sha, base.source, base.note], [tip, "remote", null]);
    assert.equal(gitIn(r.root, "rev-parse", "main"), local);
    assert.equal(gitIn(r.root, "rev-parse", "origin/main"), local, "origin/main is not updated either");
  } finally {
    r.cleanup();
  }
});

test("base: the remote rewound (force-pushed back): vibeboard's ref follows it, and local main (containing it) wins", async () => {
  const r = cloned();
  try {
    r.upstream.git("commit", "-q", "--allow-empty", "-m", "two");
    await resolveAt(r.root);
    const first = gitIn(r.root, "rev-parse", baseRef("prj_e"));
    r.upstream.git("reset", "-q", "--hard", "HEAD~1");
    const rewound = r.upstream.git("rev-parse", "HEAD");
    const base = await resolveAt(r.root);
    assert.notEqual(first, rewound);
    assert.equal(gitIn(r.root, "rev-parse", baseRef("prj_e")), rewound, "a forced update of vibeboard's own ref");
    assert.equal(base.sha, gitIn(r.root, "rev-parse", "main"), "local main == the rewound tip: same commit");
  } finally {
    r.cleanup();
  }
});

test("base: the fetch is non-interactive, has its 60 s timeout, writes no FETCH_HEAD and no remote-tracking ref", async () => {
  const r = cloned();
  try {
    const { procs, calls } = recording();
    await resolveAt(r.root, "main", procs);
    const fetch = calls.find((c) => c.args[0] === "fetch");
    assert.ok(fetch);
    assert.equal(fetch.timeoutMs, 60_000);
    assert.equal(fetch.env?.GIT_TERMINAL_PROMPT, "0");
    for (const flag of ["--no-write-fetch-head", "--refmap=", "--no-tags"]) assert.ok(fetch.args.includes(flag), flag);
    assert.equal(fetch.args.at(-1), `+refs/heads/main:${baseRef("prj_e")}`);
    for (const c of calls) assert.ok(!["checkout", "switch", "reset", "merge", "pull", "update-ref", "branch", "stash", "add", "commit"].includes(c.args[0]), `git ${c.args.join(" ")}`);
  } finally {
    r.cleanup();
  }
});

test("base: a fetch that times out: the local tip with a note; an earlier fetched ref is not used", async () => {
  const r = cloned();
  try {
    r.upstream.git("commit", "-q", "--allow-empty", "-m", "two");
    await resolveAt(r.root);
    const { procs } = recording(() => ({ code: null, signal: "SIGTERM", stdout: "", stderr: "", timedOut: true, error: null }));
    const base = await resolveAt(r.root, "main", procs);
    assert.deepEqual(base, { branch: "main", sha: gitIn(r.root, "rev-parse", "main"), source: "local", note: "could not fetch origin: using local main" });
  } finally {
    r.cleanup();
  }
});

test("base: a branch only on the remote: its tip, and no local branch is made", async () => {
  const r = cloned();
  try {
    r.upstream.git("checkout", "-q", "-b", "develop");
    r.upstream.git("commit", "-q", "--allow-empty", "-m", "dev");
    const tip = r.upstream.git("rev-parse", "HEAD");
    const base = await resolveAt(r.root, "develop");
    assert.deepEqual([base.sha, base.source], [tip, "remote"]);
    assert.throws(() => gitIn(r.root, "rev-parse", "--verify", "-q", "refs/heads/develop"));
  } finally {
    r.cleanup();
  }
});

test("base: the branch's configured upstream (another remote and branch name) is the one fetched", async () => {
  const r = cloned();
  try {
    const other = createTempRepo({ "x.ts": "x\n" }, "trunk");
    try {
      const tip = other.git("rev-parse", "HEAD");
      gitIn(r.root, "remote", "add", "upstream", other.root);
      gitIn(r.root, "config", "branch.main.remote", "upstream");
      gitIn(r.root, "config", "branch.main.merge", "refs/heads/trunk");
      const base = await resolveAt(r.root);
      assert.deepEqual([base.sha, base.source], [tip, "remote"]);
      assert.throws(() => gitIn(r.root, "rev-parse", "--verify", "-q", "refs/remotes/upstream/trunk"), "no remote-tracking ref made");
    } finally {
      other.cleanup();
    }
  } finally {
    r.cleanup();
  }
});

test("base: no such branch, and the fetch fails: the error names the git failure", async () => {
  const r = cloned();
  try {
    await assert.rejects(resolveAt(r.root, "release/9"), (err: Error) => /No branch release\/9 to warm at/.test(err.message) && /fetching it from origin failed \(.+\)/.test(err.message));
  } finally {
    r.cleanup();
  }
});

test("base: names git could read as an option or range are refused before any git runs", async () => {
  for (const bad of ["-x", "a..b", "/abs", "a//b", "a b", "main;rm"]) {
    const { procs, calls } = recording();
    await assert.rejects(resolveAt("/nonexistent", bad, procs), /not a branch name/, bad);
    assert.equal(calls.length, 0, bad);
  }
});

test("base: stopped (the slot is taken) before the fetch returns: an error, no base", async () => {
  const r = cloned();
  try {
    const abort = new AbortController();
    const { procs } = recording(() => {
      abort.abort();
      return { code: 1, signal: null, stdout: "", stderr: "aborted", timedOut: false, error: null };
    });
    await assert.rejects(resolveAt(r.root, "main", procs, abort.signal), /stopped/);
  } finally {
    r.cleanup();
  }
});

// ------------------------------------------------------------------ WarmCheckouts: beforeSync, yieldSlot, prefer

function slotRepo() {
  const repo = createTempRepo({ ".gitignore": "node_modules/\n", "app.ts": "export const v = 1;\n" });
  const home = mkdtempSync(join(tmpdir(), "vibeboard-warm-edge-"));
  const a = repo.git("rev-parse", "HEAD");
  repo.write("app.ts", "export const v = 2;\n");
  repo.git("commit", "-qam", "two");
  const b = repo.git("rev-parse", "HEAD");
  return { repo, home, a, b, cleanup: () => (repo.cleanup(), rmSync(home, { recursive: true, force: true })) };
}

test("warm slots: a warm-up at a commit one slot already has takes that slot, with no sync and no session ended", async () => {
  const s = slotRepo();
  try {
    const warm = new WarmCheckouts(s.home, realProcesses);
    const synced: string[] = [];
    warm.beforeSync = async (path) => void synced.push(path);
    const base = { projectId: "p1", mainRoot: s.repo.root, source: s.repo.root, slots: 2, log: () => {} };
    const one = await warm.acquire({ ...base, sha: s.a, ref: "main", yieldSlot: () => {} });
    const two = await warm.acquire({ ...base, sha: s.b, ref: "thread fork", yieldSlot: () => {} });
    one!.release();
    two!.release();
    assert.equal(synced.length, 2);
    // Warm on send at b: slot 1 (already at b), though slot 0 was warmed longer ago.
    const again = await warm.acquire({ ...base, sha: s.b, ref: "thread fork", yieldSlot: () => {} });
    assert.equal(again!.path, two!.path);
    again!.release();
    // A main warm-up (resolveSha): the slot last synced to main is preferred and, at the same commit, left as it is.
    const main = await warm.acquire({ ...base, resolveSha: async () => s.a, ref: "main", preferRef: "main", yieldSlot: () => {} });
    assert.equal(main!.path, one!.path);
    main!.release();
    assert.equal(synced.length, 2, "no teardown of the sessions held on either slot");
  } finally {
    s.cleanup();
  }
});

test("warm slots: beforeSync runs before the code moves (the sessions see their own code) and is awaited", async () => {
  const s = slotRepo();
  try {
    const warm = new WarmCheckouts(s.home, realProcesses);
    const base = { projectId: "p1", mainRoot: s.repo.root, source: s.repo.root, slots: 1, log: () => {} };
    (await warm.acquire({ ...base, sha: s.a, ref: "main" }))!.release();
    const seen: string[] = [];
    warm.beforeSync = async (path) => {
      await new Promise((r) => setTimeout(r, 50));
      seen.push(readFileSync(join(path, "app.ts"), "utf8"));
    };
    const lease = await warm.acquire({ ...base, sha: s.b, ref: "main" });
    assert.deepEqual(seen, ["export const v = 1;\n"]);
    assert.equal(readFileSync(join(lease!.path, "app.ts"), "utf8"), "export const v = 2;\n");
    lease!.release();
  } finally {
    s.cleanup();
  }
});

test("warm slots: a beforeSync that throws fails the acquire, frees the slot and forgets its commit", async () => {
  const s = slotRepo();
  try {
    const warm = new WarmCheckouts(s.home, realProcesses);
    const base = { projectId: "p1", mainRoot: s.repo.root, source: s.repo.root, slots: 1, log: () => {} };
    (await warm.acquire({ ...base, sha: s.a, ref: "main" }))!.release();
    warm.beforeSync = async () => {
      throw new Error("could not end the sessions");
    };
    await assert.rejects(warm.acquire({ ...base, sha: s.b, ref: "main" }), /could not end the sessions/);
    assert.deepEqual(warm.slots("p1", 1).map((x) => [x.busy, x.sha, x.ref]), [[false, null, null]]);
    // The slot is still at a on disk: the next warm-up at a syncs it again (its sha was forgotten), safely.
    warm.beforeSync = null;
    const lease = await warm.acquire({ ...base, sha: s.a, ref: "main" });
    assert.equal(readFileSync(join(lease!.path, "app.ts"), "utf8"), "export const v = 1;\n");
    lease!.release();
  } finally {
    s.cleanup();
  }
});

test("warm slots: a run with every slot held by warm-ups asks them to let go and gets a slot when one does; warm-ups never ask each other", async () => {
  const s = slotRepo();
  try {
    const warm = new WarmCheckouts(s.home, realProcesses);
    const base = { projectId: "p1", mainRoot: s.repo.root, source: s.repo.root, slots: 1, log: () => {} };
    let asked = 0;
    let lease: Awaited<ReturnType<WarmCheckouts["acquire"]>> = null;
    lease = await warm.acquire({ ...base, sha: s.a, ref: "main", yieldSlot: () => void (asked++, lease?.release()) });
    assert.ok(lease);
    assert.equal(warm.prewarming(lease.path), true);
    // Another warm-up: never waits, never asks.
    assert.equal(await warm.acquire({ ...base, sha: s.b, ref: "thread fork", yieldSlot: () => {} }), null);
    assert.equal(asked, 0);
    // A run: asks, and takes the slot once let go.
    const run = await warm.acquire({ ...base, waitMs: 5_000 });
    assert.equal(asked, 1);
    assert.ok(run);
    assert.equal(warm.prewarming(run.path), false, "the run holds it now");
    assert.equal(warm.slots("p1", 1)[0].ref, null, "a run's snapshot is no ref");
    run.release();
  } finally {
    s.cleanup();
  }
});

test("warm slots: a run with warm-ups that do not let go gives up after waitMs (null), it is not blocked forever", async () => {
  const s = slotRepo();
  try {
    const warm = new WarmCheckouts(s.home, realProcesses);
    const base = { projectId: "p1", mainRoot: s.repo.root, source: s.repo.root, slots: 1, log: () => {} };
    const held = await warm.acquire({ ...base, sha: s.a, yieldSlot: () => {} });
    const started = Date.now();
    assert.equal(await warm.acquire({ ...base, waitMs: 400 }), null);
    assert.ok(Date.now() - started >= 350);
    held!.release();
  } finally {
    s.cleanup();
  }
});

// ------------------------------------------------------------------ the scheduler: warm sessions on free tables only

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
  "e2e/admin.spec.ts": spec("admin", "await page.fill('#email', process.env.ADMIN_EMAIL ?? '');\n  "),
};
const SVC_CONFIG = { ...BOARD_CONFIG, accounts: { member: { title: "Member" }, admin: { title: "Admin" } } } as unknown as VibeBoardConfig;
const OWNER = { kind: "owner" as const, name: "Owner" };

/** `playwright test` held until stopped (open/warm sessions write "ready"); every other process is real. */
function fakePlaywright(): ProcessAdapter {
  return {
    ...realProcesses,
    async exec(file, args, opts = {}) {
      if (!/playwright|npx/.test(file) || !args.includes("test")) return realProcesses.exec(file, args, opts);
      const dir = opts.env?.VIBEBOARD_OPEN_DIR as string | undefined;
      if (dir) writeFileSync(join(dir, "ready"), new Date().toISOString());
      return new Promise((resolve) => {
        const timer = setInterval(() => {
          if (dir && existsSync(join(dir, "stop"))) finish(1);
        }, 20);
        const finish = (code: number | null) => {
          clearInterval(timer);
          resolve({ code, signal: code === null ? "SIGTERM" : null, stdout: "", stderr: "", timedOut: false, error: null });
        };
        onAbort(opts.signal, () => finish(null));
      });
    },
  };
}

async function service(opts: { webTables?: number; config?: VibeBoardConfig; files?: Record<string, string> } = {}): Promise<{ fx: BoardFixture; runner: RunnerServiceImpl }> {
  const fx = await createBoardFixture(opts.files ?? FILES, opts.config ?? SVC_CONFIG);
  const base = defaultSettings();
  const settings = { ...base, tables: { ...base.tables, maxPerPlatform: { web: opts.webTables ?? 2 } }, devServers: { ...base.devServers, idleMin: 10 } };
  fx.ctx.services.settings = { get: () => settings, update: () => settings } as unknown as SettingsService;
  const runner = new RunnerServiceImpl(fx.ctx, { procs: fakePlaywright() });
  fx.ctx.services.runner = runner;
  await runner.refreshFlows(fx.project.id);
  return { fx, runner };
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

const pickAt = (screenId: string, role: string | null = null): WarmScreenPick => ({ screenId, title: screenId[0].toUpperCase() + screenId.slice(1), flowId: `e2e/${screenId}.spec.ts`, flowName: screenId, role, roleTitle: role ? role[0].toUpperCase() + role.slice(1) : null });
const signIn = (fx: BoardFixture, r: string) => saveAccount(SVC_CONFIG, accountsFile(fx.ctx.home, fx.project.id), r, { email: `${r}@example.test`, password: `${r}-secret` });
const held = (runner: RunnerServiceImpl, id: string) => until(() => runner.run(id), (r: Run) => r.interactive, `${id} to be held`);

test("scheduler: the same pick twice in one warm-up opens one device, not two", async () => {
  const { fx, runner } = await service({ webTables: 2 });
  try {
    const res = await runner.startWarmSessions({ projectId: fx.project.id, appKey: "web", checkout: fx.project.root, screens: [pickAt("login"), pickAt("login")] });
    assert.ok(res[0].runId);
    assert.equal(res[1].runId, res[0].runId, "the second is the session the first opened");
    assert.equal(leases(fx.ctx.db).length, 1);
  } finally {
    await runner.stop();
    fx.cleanup();
  }
});

test("scheduler: a pick whose flow is no longer on the board, or cannot open as its role, is skipped before a table", async () => {
  const { fx, runner } = await service({ webTables: 2 });
  try {
    signIn(fx, "member");
    const res = await runner.startWarmSessions({
      projectId: fx.project.id,
      appKey: "web",
      checkout: fx.project.root,
      screens: [{ ...pickAt("gone"), flowName: "Gone" }, pickAt("home", "member")],
    });
    const home = fx.board.flows(fx.project.id).find((f) => f.id === "e2e/home.spec.ts")!.name;
    assert.deepEqual(res.map((r) => [r.runId, r.reason]), [[null, "Gone is no longer on the board"], [null, `${home} signs in signed out: Home cannot be opened as Member`]]);
    assert.deepEqual(leases(fx.ctx.db), []);
  } finally {
    await runner.stop();
    fx.cleanup();
  }
});

test("scheduler: a table held by a task's lease between captures is not free for a warm session", async () => {
  const { fx, runner } = await service({ webTables: 1 });
  try {
    // The task's capture takes web-1 and keeps a lease on it after (between captures).
    const [capture] = await runner.capture({ projectId: fx.project.id, trigger: "manual", flowIds: ["e2e/home.spec.ts"], requestedBy: OWNER });
    await until(() => runner.run(capture.id), (r) => r.status === "running", "the capture to start");
    const res = await runner.startWarmSessions({ projectId: fx.project.id, appKey: "web", checkout: fx.project.root, screens: [pickAt("login")] });
    assert.equal(res[0].runId, null);
    assert.equal(res[0].reason, "no free web table left: 1 table, 1 warm screen");
    assert.equal(runner.run(capture.id).status, "running", "the real run is never ended for a warm session");
    runner.cancel(capture.id);
    await runner.wait(capture.id);
  } finally {
    await runner.stop();
    fx.cleanup();
  }
});

test("scheduler: shouldYield: a warm session's table counts as free for a waiting run, so an auto run does not give its table up", async () => {
  const { fx, runner } = await service({ webTables: 1 });
  try {
    const [w] = await runner.startWarmSessions({ projectId: fx.project.id, appKey: "web", checkout: fx.project.root, screens: [pickAt("login")] });
    await held(runner, w.runId!);
    // A manual run waiting (inserted as queued, not scheduled) for the web platform.
    const waiting = { ...runner.run(w.runId!), id: "run_waiting", trigger: "manual", priority: "manual", status: "queued", interactive: false, tableId: null, startedAt: null } as unknown as Run;
    insertRun(fx.ctx.db, waiting, null);
    const yields = (runner as unknown as { shouldYield(s: { run: Pick<Run, "priority" | "platform"> }): boolean }).shouldYield({ run: { priority: "auto", platform: "web" } });
    assert.equal(yields, false, "the waiting run takes the warm table instead");
    fx.ctx.db.prepare("DELETE FROM runs WHERE id = ?").run("run_waiting");
  } finally {
    await runner.stop();
    fx.cleanup();
  }
});

test("scheduler: a warm session is counted nowhere as work going on (runsActive, busyCheckout), but is listed as an active run", async () => {
  const { fx, runner } = await service({ webTables: 1 });
  try {
    const [w] = await runner.startWarmSessions({ projectId: fx.project.id, appKey: "web", checkout: fx.project.root, screens: [pickAt("login")] });
    await held(runner, w.runId!);
    assert.equal((await fx.ctx.services.projects.summary(fx.project.id)).runsActive, 0);
    assert.equal(runner.busyCheckout(fx.project.id, fx.project.root), false);
    const active = runner.runs(fx.project.id, { active: true });
    assert.deepEqual(active.map((r) => r.trigger), ["warm"], "the web filters it (useActiveRuns, BoardPage)");
    assert.equal(active[0].warm?.screenTitle, "Login");
    // An agent's list_runs names it as a warm-up, so it is never taken for a capture to wait on.
    const mcp = new FakeMcp();
    registerRunnerMcp(mcp, runner, fx.ctx);
    const mc = { cwd: null, clientName: "test", project: () => fx.project, task: () => null, progress() {}, log() {}, signal: new AbortController().signal, author: { kind: "agent", name: "Claude" } } as unknown as McpCallCtx;
    const listed = await mcp.tools.get("list_runs")!.handler({ active: true }, mc);
    const text = (listed.content[0] as { text: string }).text;
    assert.match(text, /· warm-up at Login, not a capture ·/);
    assert.doesNotMatch(text, /flow\(s\)/);
  } finally {
    await runner.stop();
    fx.cleanup();
  }
});

test("P5: three web apps on two web tables: the reason counts every warm screen asking for them", async () => {
  const web = BOARD_CONFIG.apps.web;
  const config = { ...BOARD_CONFIG, apps: { web, tablet: { ...web, title: "Tablet", flowsDir: "tablet-e2e" }, mobile: { ...web, title: "Mobile", flowsDir: "mobile-e2e" } } } as unknown as VibeBoardConfig;
  const files = { "e2e/login.spec.ts": spec("login"), "tablet-e2e/tablet.spec.ts": spec("tablet"), "mobile-e2e/mobile.spec.ts": spec("mobile") };
  const { fx, runner } = await service({ webTables: 2, config, files });
  try {
    await runner.prewarm({ projectId: fx.project.id });
    const status = await until(() => runner.warmStatus(fx.project.id), (s) => s.devices.length >= 3 && s.devices.every((d) => d.state !== "starting"), "the warm devices");
    assert.deepEqual(status.devices.map((d) => [d.app, d.state === "ready" ? "ready" : d.reason]), [["web", "ready"], ["tablet", "ready"], ["mobile", "no free web table left: 2 tables, 3 warm screens"]]);
    // Skipped only for want of a table: Setup step 5 is done with the two held, not failed.
    assert.equal(status.devices.find((d) => d.app === "mobile")?.noTable, true);
    assert.equal(warmPart(status).state, "done");
  } finally {
    await runner.stop();
    fx.cleanup();
  }
});

test("P2/P8: a pick whose flow the warm checkout lacks says its missing sign-in first (by role title), then that the flow is not committed", async () => {
  const { fx, runner } = await service({ webTables: 2 });
  const elsewhere = mkdtempSync(join(tmpdir(), "vibeboard-warm-slot-"));
  try {
    const account = { ...pickAt("account", "member"), flowName: "account" };
    const first = await runner.startWarmSessions({ projectId: fx.project.id, appKey: "web", checkout: elsewhere, screens: [account] });
    assert.equal(first[0].reason, "Account needs a sign-in for Member");
    signIn(fx, "member");
    const name = fx.board.flows(fx.project.id).find((f) => f.id === "e2e/account.spec.ts")!.name;
    const second = await runner.startWarmSessions({ projectId: fx.project.id, appKey: "web", checkout: elsewhere, screens: [account] });
    assert.equal(second[0].reason, `${name} (e2e/account.spec.ts) is not in the warm checkout: commit it to main to warm at Account`);
    assert.deepEqual(leases(fx.ctx.db), []);
  } finally {
    await runner.stop();
    fx.cleanup();
    rmSync(elsewhere, { recursive: true, force: true });
  }
});

test("L10: a warm-up at the base ends the earlier base warm-up's sessions on another slot, even at a pick it keeps; never another checkout's", async () => {
  const { fx, runner } = await service({ webTables: 2 });
  const slot = mkdtempSync(join(tmpdir(), "vibeboard-warm-slot-"));
  try {
    const [old] = await runner.startWarmSessions({ projectId: fx.project.id, appKey: "web", checkout: fx.project.root, screens: [pickAt("login")] });
    await held(runner, old.runId!);
    // A warm-up of a thread's fork elsewhere (not among `others`) is left alone.
    await runner.endStaleWarm({ projectId: fx.project.id, checkout: slot, apps: [{ appKey: "web", keep: [{ screenId: "login", role: null }] }] });
    assert.equal(runner.run(old.runId!).status, "running");
    await runner.endStaleWarm({ projectId: fx.project.id, checkout: slot, apps: [{ appKey: "web", keep: [{ screenId: "login", role: null }] }], others: [fx.project.root] });
    const ended = runner.run(old.runId!);
    assert.equal(ended.status, "cancelled");
    assert.equal(ended.error, "Warm-up ended: a new warm-up replaced it.");
    assert.deepEqual(leases(fx.ctx.db), []);
  } finally {
    await runner.stop();
    fx.cleanup();
    rmSync(slot, { recursive: true, force: true });
  }
});

test("L8: two web apps, roles filling the tables: the second app still gets a device, so the warm row can be done", async () => {
  // Decision 38 / onboarding: step 5 is done when every app that can warm has a device ready. The first app's role
  // picks take every web table, so the second app's only pick finds none and the row fails forever.
  const config = { ...SVC_CONFIG, apps: { web: BOARD_CONFIG.apps.web, site: { ...BOARD_CONFIG.apps.web, title: "Site", flowsDir: "site-e2e" } } } as unknown as VibeBoardConfig;
  const files = { ...FILES, "site-e2e/landing.spec.ts": spec("landing") };
  const { fx, runner } = await service({ webTables: 2, config, files });
  try {
    signIn(fx, "member");
    signIn(fx, "admin");
    await runner.prewarm({ projectId: fx.project.id });
    const status = await until(() => runner.warmStatus(fx.project.id), (s) => s.devices.length >= 3 && s.devices.every((d) => d.state !== "starting"), "the warm devices");
    const byApp = (app: string) => status.devices.filter((d) => d.app === app);
    assert.ok(byApp("site").some((d) => d.state === "ready"), `site: ${JSON.stringify(byApp("site").map((d) => [d.state, d.reason]))}`);
    assert.equal(warmPart(status).state, "done", JSON.stringify(warmPart(status)));
  } finally {
    await runner.stop();
    fx.cleanup();
  }
});

test("L10: after the owner changes the warm screens, Prepare opens the new picks; a stale session of the old pick does not keep the table", async () => {
  // The owner's request: the warm screens are fully editable. With one web table held at the old pick (Login), the
  // new pick (Home) is skipped for "no free web table left" until the old session idles out (devServers.idleMin).
  const { fx, runner } = await service({ webTables: 1, config: BOARD_CONFIG, files: { "e2e/home.spec.ts": spec("home"), "e2e/login.spec.ts": spec("login") } });
  try {
    await runner.prewarm({ projectId: fx.project.id });
    await until(() => runner.warmStatus(fx.project.id).devices, (d) => d.some((x) => x.screenId === "login" && x.state === "ready"), "login held");
    runner.setWarmScreens(fx.project.id, { app: "web", screens: ["home"] });
    await runner.prewarm({ projectId: fx.project.id });
    const devices = await until(() => runner.warmStatus(fx.project.id).devices, (d) => d.some((x) => x.screenId === "home" && x.state !== "starting"), "the home pick tried");
    const home = devices.find((d) => d.screenId === "home")!;
    assert.equal(home.state, "ready", `home: ${home.state} (${home.reason})`);
  } finally {
    await runner.stop();
    fx.cleanup();
  }
});

// ------------------------------------------------------------------ the onboarding row

const SHA = "abc1234def5678";
const BASE = { branch: "main", sha: SHA, source: "remote" as const, note: null };
const slot = (over: Partial<WarmSlotStatus> = {}): WarmSlotStatus => ({ slot: 0, path: "/w/0", sha: SHA, ref: "main", installKey: "k", devServers: [], busy: false, ready: true, step: null, ...over });
const device = (over: Partial<WarmDevice> = {}): WarmDevice => ({ app: "web", platform: "web", tableId: "t1", tableName: "web-1", screenId: "login", screenTitle: "Login", role: null, roleTitle: null, state: "ready", step: null, reason: null, runId: "r1", ...over });
const screensFor = (apps: string[]): WarmScreens[] => apps.map((app) => ({ app, platform: "web", title: app, chosen: [{ screenId: "login", title: "Login", flowId: "f", flowName: "F", role: null, roleTitle: null }], isDefault: true, defaults: [], note: null }));
const status = (over: Partial<WarmStatus> = {}): WarmStatus => ({ slots: [slot()], base: BASE, note: null, error: null, screens: screensFor(["web"]), devices: [device()], ...over });

test("warm row: a slot synced to a thread's fork (at the base's sha) is not the slot at the base", () => {
  assert.equal(warmPart(status({ slots: [slot({ ref: "thread fork" })] })).state, "todo");
  assert.equal(warmPart(status({ slots: [slot({ ref: "thread fork" }), slot({ slot: 1, path: "/w/1" })] })).state, "done", "another slot is at the base");
});

test("warm row: one ready device per app is enough; another of its picks failing does not fail the row", () => {
  const s = status({ devices: [device({ screenTitle: "Dashboard", role: "member", roleTitle: "Member" }), device({ tableName: null, tableId: null, runId: null, screenTitle: "Admin", role: "admin", roleTitle: "Admin", state: "skipped", reason: "no free web table left: 1 table, 2 warm screens" })] });
  assert.deepEqual(warmPart(s), { state: "done", reason: "main @abc1234 · web-1 at Dashboard as Member", taskId: null });
});

test("warm row: two apps: running while the second starts, failed with its reason when it cannot open, done when both hold one", () => {
  const two = screensFor(["web", "site"]);
  assert.equal(warmPart(status({ screens: two, devices: [device(), device({ app: "site", state: "starting", step: "Replaying", tableName: "web-2" })] })).state, "running");
  assert.deepEqual(warmPart(status({ screens: two, devices: [device(), device({ app: "site", state: "failed", reason: "Timed out at Landing", tableName: "web-2" })] })), { state: "failed", reason: "Timed out at Landing", taskId: null });
  assert.equal(warmPart(status({ screens: two, devices: [device(), device({ app: "site", tableName: "web-2" })] })).state, "done");
  // The second app has not been warmed at all yet: still to do, not done.
  assert.equal(warmPart(status({ screens: two, devices: [device()] })).state, "todo");
});

test("warm row: a device that ended (yielded to a run, or idle) is not ready; the last error shows once nothing is in progress", () => {
  assert.equal(warmPart(status({ devices: [device({ state: "ended", reason: "Warm-up ended: a capture needs web-1." })] })).state, "todo");
  assert.deepEqual(warmPart(status({ slots: [slot({ ready: false })], error: "warm checkout: git checkout failed", devices: [] })), { state: "failed", reason: "warm checkout: git checkout failed", taskId: null });
  // While a slot prepares, a stale error does not show.
  assert.equal(warmPart(status({ slots: [slot({ busy: true, ready: false, step: "Installing dependencies" })], error: "old", devices: [] })).state, "running");
});

test("warm row: a device of an app with no warm screen (no flows yet) does not block, the slot alone is enough", () => {
  const s = status({ screens: [{ app: "web", platform: "web", title: "Web", chosen: [], isDefault: true, defaults: [], note: "No flow reaches a screen yet" }], devices: [device({ screenId: "", screenTitle: "", state: "skipped", runId: null, reason: "No flow reaches a screen yet" })] });
  assert.equal(warmPart(s).state, "done");
});
