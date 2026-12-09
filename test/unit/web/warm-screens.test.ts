// The warm screens dialog's model (web/src/setup/warmScreens.ts): live flows only, each screen once under the flow
// the daemon replays to reach it, the toggles per role, pick order, labels, and the "Opens at" line.
import assert from "node:assert/strict";
import { test } from "node:test";
import type { Flow } from "../../../src/shared/types.ts";
import { draftOf, opensAtText, pickIndex, pickLabel, togglePick, warmScreenGroups, type ScreenIndex, type WarmRole } from "../../../web/src/setup/warmScreens.ts";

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

const screens: ScreenIndex = new Map([
  ["home", { title: "Home", flowId: "home.spec.ts" }],
  ["sign-in", { title: "Sign in", flowId: "login.spec.ts" }],
  ["dashboard", { title: "Dashboard", flowId: "dash.spec.ts" }],
]);

const roles: WarmRole[] = [
  { id: "public", title: "Signed out", apps: [], ready: true },
  { id: "member", title: "Member", apps: [], ready: true },
  { id: "admin", title: "Admin", apps: [], ready: false },
  { id: "driver", title: "Driver", apps: ["ios"], ready: true },
];

test("groups list live flows of the app in order, each screen once under its home flow, with a toggle per role it opens as", () => {
  const flows = [
    flow("dash.spec.ts", { name: "Dashboard", order: 2, screenIds: ["sign-in", "dashboard"], roles: ["member"] }),
    flow("login.spec.ts", { name: "Sign in", order: 1, screenIds: ["sign-in"] }),
    flow("home.spec.ts", { name: "Home", order: 0, screenIds: ["home"] }),
    flow("handover.spec.ts", { name: "Handover", order: 6, screenIds: ["handover"], roles: ["member", "admin"] }),
    flow("gone.spec.ts", { order: 3, screenIds: ["x"], removedAt: "2026-11-02T00:00:00Z" }),
    flow("draft.spec.ts", { order: 4, screenIds: ["y"], proposedBy: "t1" }),
    flow("flaky.spec.ts", { order: 5, screenIds: ["z"], quarantined: true }),
    flow("ios.yaml", { app: "ios", screenIds: ["home"] }),
  ];
  const groups = warmScreenGroups(flows, screens, "web", roles);
  assert.deepEqual(groups.map((g) => [g.flowId, g.kind, g.screens.map((s) => s.id)]), [
    ["home.spec.ts", "public", ["home"]],
    ["login.spec.ts", "public", ["sign-in"]],
    ["dash.spec.ts", "role", ["dashboard"]],
    ["handover.spec.ts", "roles", ["handover"]],
  ]);
  const opts = (i: number) => groups[i].screens[0].options.map((o) => [o.role, o.label, o.own, o.noSignIn]);
  assert.deepEqual(opts(0), [[null, "Signed out", true, false]], "a public flow: signed out only");
  // A single-role flow: its own role, then the other roles of the app (not the signed-out one, not an iOS-only one).
  assert.deepEqual(opts(2), [["member", "Member", true, false], ["admin", "Admin", false, true]]);
  assert.deepEqual(opts(3), [[null, "As Member and Admin", true, false]], "several roles: as the flow signs in");
  // Sign in sits in a public lane, but the member flow reaches it too: signed out, or as each role.
  assert.deepEqual(opts(1), [[null, "Signed out", true, false], ["member", "Member", true, false], ["admin", "Admin", false, true]]);
});

test("a screen reached by a public flow and a role flow offers each role, so a default through the role flow can be picked again", () => {
  const index: ScreenIndex = new Map([
    ["landing", { title: "Landing", flowId: "browse" }],
    ["orders", { title: "Orders", flowId: "member-orders" }],
  ]);
  const flows = [
    flow("browse", { order: 0, screenIds: ["landing"] }),
    flow("member-orders", { order: 1, screenIds: ["landing", "orders"], roles: ["member"] }),
    flow("handover", { order: 2, screenIds: ["landing"], roles: ["member", "admin"] }),
  ];
  const groups = warmScreenGroups(flows, index, "web", roles);
  assert.deepEqual(groups.map((g) => [g.flowId, g.kind, g.screens.map((s) => s.id)]), [["browse", "public", ["landing"]], ["member-orders", "role", ["orders"]]], "each screen once, under its home lane");
  const landing = groups[0].screens[0].options.map((o) => [o.role, o.own]);
  assert.deepEqual(landing, [[null, true], ["member", true], ["admin", false]], "Landing as Member (the default) has its toggle");
  // Only public and multi-role flows reach it: one toggle, as the home flow signs in.
  const noRole = warmScreenGroups([flows[0], flows[2]], index, "web", roles);
  assert.deepEqual(noRole[0].screens[0].options.map((o) => o.role), [null]);
});

test("a new pick goes last; the same screen may be picked as several roles; an untick keeps the others in order", () => {
  const a = { screenId: "dashboard", role: "member" };
  const b = { screenId: "dashboard", role: "admin" };
  const c = { screenId: "home", role: null };
  assert.deepEqual(togglePick([a], b, true), [a, b]);
  assert.deepEqual(togglePick([a, b, c], a, false), [b, c]);
  assert.deepEqual(togglePick([a, b], a, true), [b, a]);
  assert.equal(pickIndex([a, b, c], { screenId: "dashboard", role: "admin" }), 1);
  assert.equal(pickIndex([a, b], { screenId: "dashboard", role: null }), -1);
});

const pick = (title: string, role: string | null = null, roleTitle: string | null = null) => ({ screenId: title.toLowerCase(), title, flowId: "f", flowName: "F", role, roleTitle });

test("labels: a pick with a role is the screen as that role; the dialog starts with the picks in use", () => {
  assert.equal(pickLabel({ screenId: "dashboard", role: "admin" }, screens, roles), "Dashboard as Admin");
  assert.equal(pickLabel({ screenId: "home", role: null }, screens, roles), "Home");
  assert.equal(pickLabel({ screenId: "02_admin-panel", role: "ops" }, screens, roles), "Admin panel as ops", "unknown titles and roles fall back");
  assert.deepEqual(draftOf({ chosen: [pick("Dashboard", "member", "Member")] }), [{ screenId: "dashboard", role: "member" }]);
});

test("the Opens at line names the picks with their roles, or says why there are none", () => {
  assert.equal(opensAtText({ chosen: [pick("Dashboard", "member", "Member"), pick("Admin panel", "admin", "Admin")], note: null }), "Dashboard as Member, Admin panel as Admin");
  assert.equal(opensAtText({ chosen: [pick("Login"), pick("Members")], note: null }), "Login, Members");
  assert.equal(opensAtText({ chosen: [], note: "No flow reaches a screen yet" }), "No flow reaches a screen yet");
  assert.equal(opensAtText({ chosen: [], note: null }), "No screen yet");
});
