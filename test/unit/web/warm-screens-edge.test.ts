// Edge cases of the warm screens dialog's model (web/src/setup/warmScreens.ts) against the daemon's rules
// (src/runner/warmscreens.ts): every default pick the daemon shows can be ticked in the dialog, toggles and order,
// and screens whose home lane is not live. A test named with a bug id (L7) fails because the app is wrong.
import assert from "node:assert/strict";
import { test } from "node:test";
import { defaultWarmScreens, liveFlows } from "../../../src/runner/warmscreens.ts";
import type { Account, Flow } from "../../../src/shared/types.ts";
import { pickIndex, pickLabel, pickNoSignIn, samePick, togglePick, warmScreenGroups, type ScreenIndex, type WarmRole } from "../../../web/src/setup/warmScreens.ts";

function flow(id: string, over: Partial<Flow> = {}): Flow {
  return {
    id,
    projectId: "p1",
    app: "web",
    path: id,
    name: id,
    watch: [],
    proposedBy: null,
    order: 0,
    quarantined: false,
    health: { lastRunId: null, lastStatus: null, lastRunAt: null, passRate: null, flaky: false, failure: null, consecutiveFailures: 0, needsSignIn: null },
    screenIds: [],
    roles: [],
    targetScreen: null,
    duplicateOf: null,
    steps: [],
    deps: [],
    variantRoles: [],
    addedAt: "2026-11-01T00:00:00Z",
    removedAt: null,
    ...over,
  };
}

const roles: WarmRole[] = [
  { id: "public", title: "Signed out", apps: [], ready: true },
  { id: "member", title: "Member", apps: [], ready: true },
  { id: "admin", title: "Admin", apps: [], ready: false },
];
const accounts = roles as unknown as Account[];

/** The toggles of a screen in the dialog: [role, own]. */
function toggles(flows: Flow[], screens: ScreenIndex, id: string): [string | null, boolean][] {
  for (const g of warmScreenGroups(flows, screens, "web", roles)) {
    const s = g.screens.find((x) => x.id === id);
    if (s) return s.options.map((o) => [o.role, o.own]);
  }
  return [];
}

test("toggles: role undefined and null are the same pick; turning off a pick that is not there changes nothing", () => {
  const a = { screenId: "home", role: null };
  assert.equal(samePick(a, { screenId: "home", role: undefined as unknown as null }), true);
  assert.deepEqual(togglePick([a], { screenId: "home", role: undefined as unknown as null }, true), [a], "no duplicate");
  assert.deepEqual(togglePick([a], { screenId: "dash", role: "member" }, false), [a]);
  assert.equal(pickIndex([], a), -1);
});

test("order: table numbers follow the toggles' order; removing the first moves the others up", () => {
  let list = togglePick([], { screenId: "a", role: "member" }, true);
  list = togglePick(list, { screenId: "b", role: null }, true);
  list = togglePick(list, { screenId: "a", role: "admin" }, true);
  assert.deepEqual(list.map((p) => pickIndex(list, p) + 1), [1, 2, 3]);
  list = togglePick(list, { screenId: "a", role: "member" }, false);
  assert.deepEqual(list, [{ screenId: "b", role: null }, { screenId: "a", role: "admin" }]);
});

test("labels: a known pick uses the daemon's titles; an unknown role falls back to its id", () => {
  const screens: ScreenIndex = new Map([["dash", { title: "Dashboard", flowId: "m" }]]);
  const known = [{ screenId: "dash", title: "Dash (daemon)", flowId: "m", flowName: "M", role: "member", roleTitle: "Members" }];
  assert.equal(pickLabel({ screenId: "dash", role: "member" }, screens, roles, known), "Dash (daemon) as Members");
  assert.equal(pickLabel({ screenId: "dash", role: "ghost" }, screens, roles, known), "Dashboard as ghost");
});

test("groups: a screen whose home lane is quarantined sits under the live flow that reaches it", () => {
  const screens: ScreenIndex = new Map([["inbox", { title: "Inbox", flowId: "flaky" }]]);
  const flows = [flow("flaky", { screenIds: ["inbox"], quarantined: true }), flow("browse", { order: 1, screenIds: ["home", "inbox"] })];
  const groups = warmScreenGroups(flows, screens, "web", roles);
  assert.deepEqual(groups.map((g) => [g.flowId, g.screens.map((s) => s.id)]), [["browse", ["home", "inbox"]]]);
});

test("groups: a repeated screen in a flow is listed once", () => {
  const groups = warmScreenGroups([flow("loop", { screenIds: ["a", "b", "a"], targetScreen: "a" })], new Map(), "web", roles);
  assert.deepEqual(groups[0].screens.map((s) => s.id), ["a", "b"]);
});

test("every default pick the daemon shows has a toggle in the dialog (own and variant picks)", () => {
  const screens: ScreenIndex = new Map([["dash", { title: "Dashboard", flowId: "member" }], ["billing", { title: "Billing", flowId: "member" }]]);
  const flows = [flow("login", { screenIds: ["login"] }), flow("member", { order: 1, screenIds: ["log-in", "dash", "billing"], roles: ["member"], variantRoles: ["member", "admin"] })];
  const { picks } = defaultWarmScreens(liveFlows(flows, "web"), screens, accounts, "web");
  assert.deepEqual(picks.map((p) => [p.screenId, p.role]), [["dash", "member"], ["dash", "admin"]]);
  for (const p of picks) assert.ok(toggles(flows, screens, p.screenId).some(([r]) => r === p.role), `${p.screenId} as ${p.role}`);
});

test("L7: a screen first shot in a role's lane that a public flow also reaches offers \"Signed out\"", () => {
  // The login default (signed out, through the public login flow) must be a toggle, or the dialog shows it as a
  // pick with a Default badge that no toggle turns back on, and Save turns it into a member device.
  const screens: ScreenIndex = new Map([["sign-in", { title: "Sign in", flowId: "member" }]]);
  const flows = [flow("login", { screenIds: ["sign-in"] }), flow("member", { order: 1, screenIds: ["sign-in", "dash"], roles: ["member"] })];
  const { picks } = defaultWarmScreens(liveFlows(flows, "web"), new Map([["sign-in", { title: "Sign in", flowId: "member" }]]), [], "web");
  assert.deepEqual(picks.map((p) => [p.screenId, p.role, p.flowId]), [["sign-in", null, "login"]], "the daemon's default");
  assert.ok(toggles(flows, screens, "sign-in").some(([r]) => r === null), `toggles: ${JSON.stringify(toggles(flows, screens, "sign-in"))}`);
});

test("U4/P8: a variant toggle is marked when the flow's own role has no sign-in; the picked list reads the same mark", () => {
  // Dashboard is reached by the member flow only; admin is ready, member is not.
  const ready: WarmRole[] = [
    { id: "member", title: "Member", apps: [], ready: false },
    { id: "admin", title: "Admin", apps: [], ready: true },
  ];
  const screens: ScreenIndex = new Map([["dash", { title: "Dashboard", flowId: "member" }]]);
  const flows = [flow("member", { screenIds: ["dash"], roles: ["member"] })];
  const groups = warmScreenGroups(flows, screens, "web", ready);
  const opts = groups[0].screens[0].options.map((o) => [o.role, o.noSignIn]);
  assert.deepEqual(opts, [["member", true], ["admin", true]], "admin over member's flow needs member's sign-in too");
  assert.equal(pickNoSignIn(groups, { screenId: "dash", role: "admin" }), true);
  // With member's sign-in saved, admin's variant is ready.
  const both = warmScreenGroups(flows, screens, "web", ready.map((r) => ({ ...r, ready: true })));
  assert.equal(pickNoSignIn(both, { screenId: "dash", role: "admin" }), false);
  assert.equal(pickNoSignIn(both, { screenId: "nowhere", role: null }), false);
});

test("a role that signs in to other apps only gets no chip, even on its own flow (the daemon refuses it on save)", () => {
  const scoped: WarmRole[] = [...roles, { id: "staff", title: "Staff", apps: ["admin-app"], ready: true }];
  const flows = [flow("staff", { screenIds: ["desk"], roles: ["staff"] }), flow("member", { screenIds: ["desk", "feed"], roles: ["member"], order: 1 })];
  const screens: ScreenIndex = new Map([["desk", { title: "Desk", flowId: "staff" }], ["feed", { title: "Feed", flowId: "member" }]]);
  const desk = warmScreenGroups(flows, screens, "web", scoped).flatMap((g) => g.screens).find((s) => s.id === "desk");
  assert.ok(desk);
  assert.deepEqual(desk.options.map((o) => o.role).filter(Boolean).sort(), ["admin", "member"]);
});
