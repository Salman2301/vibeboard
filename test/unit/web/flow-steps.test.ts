// A screen's way in on the board (web/src/board/screenSteps.ts, src/shared/flowsteps.ts): the steps of its flow up
// to its screenshot (in its own test), a goto's path matched to a screen's route, the steps that link to other
// screens of the board, the duplicate-target badge, and what Split into per-screen flows writes.
import assert from "node:assert/strict";
import { test } from "node:test";
import type { FlowStep } from "../../../src/shared/types.ts";
import { splitCount, splitPlan } from "../../../src/shared/flowsteps.ts";
import { duplicateNote, routeScore, screenAtPath, stepsTo, urlPath, wayIn, type ScreenRoute } from "../../../web/src/board/screenSteps.ts";

const journey: FlowStep[] = [
  { kind: "launch", label: "Open the app" },
  { kind: "sign-in", label: "Sign in as admin", role: "admin" },
  { kind: "shot", label: "Screenshot home", screenId: "home", line: 8 },
  { kind: "tap", label: 'Tap "Settings"' },
  { kind: "shot", label: "Screenshot settings", screenId: "settings", line: 10 },
  { kind: "goto", label: "Go to /billing", url: "/billing" },
  { kind: "shot", label: "Screenshot billing", screenId: "billing", line: 12 },
];

const screens: ScreenRoute[] = [
  { id: "home", aliases: [], app: "web", route: "/" },
  { id: "settings", aliases: ["prefs"], app: "web", route: "/settings" },
  { id: "billing", aliases: [], app: "web", route: "/billing" },
  { id: "user", aliases: [], app: "web", route: "/users/:id" },
  { id: "admin-dashboard", aliases: [], app: "web", route: "/dashboard" },
  { id: "member-dashboard", aliases: [], app: "web", route: "/dashboard" },
  { id: "mobile-settings", aliases: [], app: "ios", route: "/settings" },
  { id: "gone", aliases: [], app: "web", route: "/gone", removedAt: "2026-01-01T00:00:00Z" },
];

test("stepsTo cuts a journey flow right after the screen's first shot", () => {
  const cut = stepsTo(journey, ["settings"]);
  assert.deepEqual(
    cut.steps.map((s) => s.label),
    ["Open the app", "Sign in as admin", "Screenshot home", 'Tap "Settings"', "Screenshot settings"],
  );
  assert.equal(cut.target, 4);
  assert.equal(cut.after, 2);
});

test("stepsTo keeps every step of a flow per screen, and matches an alias", () => {
  const own: FlowStep[] = [
    { kind: "goto", label: "Go to /settings", url: "/settings" },
    { kind: "shot", label: "Screenshot prefs", screenId: "prefs" },
  ];
  assert.deepEqual(stepsTo(own, ["settings", "prefs"]), { steps: own, target: 1, after: 0 });
});

test("stepsTo keeps to the shot's own test in a spec of several: each starts on a fresh page", () => {
  const spec: FlowStep[] = [
    { kind: "goto", label: "Go to /", url: "/", test: 1 },
    { kind: "shot", label: "Screenshot home", screenId: "home", test: 1 },
    { kind: "goto", label: "Go to /", url: "/", test: 2 },
    { kind: "tap", label: 'Click "Settings"', test: 2 },
    { kind: "shot", label: "Screenshot settings", screenId: "settings", test: 2 },
    { kind: "tap", label: 'Click "Save"', test: 2 },
    { kind: "goto", label: "Go to /billing", url: "/billing", test: 3 },
  ];
  const cut = stepsTo(spec, ["settings"]);
  assert.deepEqual(
    cut.steps.map((s) => s.label),
    ["Go to /", 'Click "Settings"', "Screenshot settings"],
  );
  assert.equal(cut.target, 2);
  assert.equal(cut.after, 1, "what its own test does after the shot");
  const way = wayIn({ steps: spec, screenIds: ["home", "settings"] }, { id: "settings", aliases: [], app: "web" }, screens);
  assert.deepEqual(
    way.steps.map((s) => [s.n, s.target, s.link]),
    [
      [1, false, "home"],
      [2, false, null],
      [3, true, null],
    ],
    "no link to home's shot in the test before",
  );
});

test("stepsTo lists the whole flow when no shot names the screen", () => {
  const cut = stepsTo(journey, ["elsewhere"]);
  assert.equal(cut.steps.length, journey.length);
  assert.equal(cut.target, -1);
  assert.equal(cut.after, 0);
  assert.deepEqual(stepsTo([], ["home"]), { steps: [], target: -1, after: 0 });
});

test("urlPath takes the path of a goto: origin, query, hash and trailing slash dropped", () => {
  assert.equal(urlPath("/settings"), "/settings");
  assert.equal(urlPath("/settings/?tab=1#top"), "/settings");
  assert.equal(urlPath("http://localhost:3000/users/42?x=1"), "/users/42");
  assert.equal(urlPath("https://example.com"), "/");
  assert.equal(urlPath("${baseURL}/billing"), "/billing");
  assert.equal(urlPath("{{BASE_URL}}/billing"), "/billing");
  assert.equal(urlPath("$BASE_URL/billing"), "/billing");
  assert.equal(urlPath("settings/profile"), "/settings/profile");
  assert.equal(urlPath("myapp://settings/profile"), "/settings/profile");
  assert.equal(urlPath("  "), null);
  assert.equal(urlPath("localhost:3000/x"), null);
  assert.equal(urlPath("a b"), null);
});

test("routeScore matches literal segments, parameters and catch-alls, literal first", () => {
  assert.ok(routeScore("/settings/profile", "/settings/profile") > routeScore("/settings/profile", "/settings/:tab"));
  assert.ok(routeScore("/settings/profile", "/settings/:tab") > routeScore("/settings/profile", "/settings/*"));
  assert.ok(routeScore("/users/42", "/users/[id]") >= 0);
  assert.ok(routeScore("/users/42", "/users/{id}") >= 0);
  assert.ok(routeScore("/docs/a/b", "/docs/[...slug]") >= 0);
  assert.ok(routeScore("/", "/") > routeScore("/", "*"));
  assert.equal(routeScore("/settings", "/billing"), -1);
  assert.equal(routeScore("/settings/x", "/settings"), -1);
  assert.equal(routeScore("/settings", "/settings/:tab"), -1);
  // A segment the flow fills in at run time is a parameter, never a literal.
  assert.ok(routeScore("/users/${id}", "/users/:id") >= 0);
  assert.equal(routeScore("/users/${id}", "/users/me"), -1);
});

test("screenAtPath picks the best route of the app, skipping removed screens", () => {
  assert.equal(screenAtPath("/settings", screens, { app: "web" }), "settings");
  assert.equal(screenAtPath("/settings", screens, { app: "ios" }), "mobile-settings");
  assert.equal(screenAtPath("/users/7", screens, { app: "web" }), "user");
  assert.equal(screenAtPath("/gone", screens, { app: "web" }), null);
  assert.equal(screenAtPath("/nowhere", screens, { app: "web" }), null);
  // Two screens on one route: the flow's own one, else the first on the board.
  assert.equal(screenAtPath("/dashboard", screens, { app: "web" }), "admin-dashboard");
  assert.equal(screenAtPath("/dashboard", screens, { app: "web", prefer: new Set(["member-dashboard"]) }), "member-dashboard");
});

test("wayIn numbers the steps, marks the target and links the steps that land on other screens", () => {
  const way = wayIn({ steps: journey, screenIds: ["home", "settings", "billing"] }, { id: "billing", aliases: [], app: "web" }, screens);
  assert.equal(way.found, true);
  assert.equal(way.after, 0);
  assert.deepEqual(
    way.steps.map((s) => [s.n, s.step.kind, s.target, s.link]),
    [
      [1, "launch", false, null],
      [2, "sign-in", false, null],
      [3, "shot", false, "home"],
      [4, "tap", false, null],
      [5, "shot", false, "settings"],
      // A goto to the screen's own route is not a link: the list is about that screen.
      [6, "goto", false, null],
      [7, "shot", true, null],
    ],
  );
});

test("wayIn links a pass-through shot named by an alias, and only to screens on the board", () => {
  const steps: FlowStep[] = [
    { kind: "shot", label: "Screenshot prefs", screenId: "prefs" },
    { kind: "shot", label: "Screenshot ghost", screenId: "ghost" },
    { kind: "goto", label: "Go to /settings", url: "http://localhost:3000/settings" },
    { kind: "shot", label: "Screenshot home", screenId: "home" },
  ];
  const way = wayIn({ steps, screenIds: [] }, { id: "home", aliases: [], app: "web" }, screens);
  assert.deepEqual(
    way.steps.map((s) => s.link),
    ["settings", null, "settings", null],
  );
  assert.equal(way.steps[3]!.target, true);
});

test("wayIn of a flow without steps (older data) is empty", () => {
  const way = wayIn({ steps: [], screenIds: ["home"] }, { id: "home", aliases: [], app: "web" }, screens);
  assert.deepEqual(way, { steps: [], found: false, after: 0 });
});

test("duplicateNote speaks of the viewed screen only when it is the flow's target", () => {
  const flows = new Map([["e2e/settings.spec.ts", { name: "Settings" }]]);
  const titleOf = (id: string) => ({ settings: "Settings page" })[id] ?? id;
  const dup = { duplicateOf: "e2e/settings.spec.ts", targetScreen: "settings" };
  assert.equal(duplicateNote({ duplicateOf: null, targetScreen: "settings" }, { id: "settings", aliases: [], app: "web" }, flows, titleOf), null);
  assert.equal(duplicateNote(dup, { id: "settings", aliases: [], app: "web" }, flows, titleOf)?.label, "Duplicate of Settings");
  assert.match(duplicateNote(dup, { id: "prefs", aliases: ["settings"], app: "web" }, flows, titleOf)?.title ?? "", /targets this screen too/);
  // It owns menu, on its way: the badge is about its target.
  const onMenu = duplicateNote(dup, { id: "menu", aliases: [], app: "web" }, flows, titleOf);
  assert.equal(onMenu?.label, "Settings page belongs to Settings");
  assert.doesNotMatch(onMenu?.title ?? "", /targets this screen/);
});

test("splitPlan: a split writes a flow for each screen no applied flow (or the task's own) targets already", () => {
  const f = (id: string, screenIds: string[], targetScreen: string | null, extra: { proposedBy?: string; removedAt?: string } = {}) => ({ id, screenIds, targetScreen, proposedBy: extra.proposedBy ?? null, removedAt: extra.removedAt ?? null });
  const journey = f("journey", ["home", "settings", "profile", "home"], "home");
  const flows = [journey, f("home", ["home"], "home"), f("draft", ["profile"], "profile", { proposedBy: "tsk_2" }), f("gone", ["settings"], "settings", { removedAt: "x" })];
  const plan = splitPlan(journey, flows);
  assert.deepEqual(
    plan.map((p) => [p.screenId, p.targetedBy?.id ?? null]),
    [
      ["home", "home"],
      ["settings", null],
      ["profile", null],
    ],
  );
  assert.equal(splitCount(plan), 2);
  assert.equal(splitPlan(journey, flows, "tsk_2")[2]?.targetedBy?.id, "draft", "the splitting task's own proposal");
  // A flow per screen that passes a screen another flow targets: nothing to split.
  const settings = f("settings", ["dashboard", "settings"], "settings");
  assert.equal(splitCount(splitPlan(settings, [settings, f("dashboard", ["dashboard"], "dashboard")])), 1);
});
