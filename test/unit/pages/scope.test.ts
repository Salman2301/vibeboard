import assert from "node:assert/strict";
import { test } from "node:test";
import type { Board, Flow } from "../../../src/shared/types.ts";
import { captureIndex, cleanInput, isCaptured, linkRoutes, routeTitle } from "../../../src/pages/frontier.ts";
import { applyScope, checkScopeInput, hideApps, narrowBoard, scopeScreens } from "../../../src/pages/scope.ts";
import { pageSlug, pageStatus, roleBands } from "../../../src/pages/service.ts";

const screens = [
  { id: "login", flowId: "auth", aliases: ["signin"] },
  { id: "home", flowId: "auth", aliases: [] },
  { id: "settings", flowId: "settings", aliases: [] },
  { id: "billing", flowId: "settings", aliases: [] },
  { id: "promo", flowId: "promo", aliases: [] },
];
const flows = [
  { id: "auth", screenIds: ["login", "home"] },
  // A flow passing through a screen whose home lane is another flow.
  { id: "settings", screenIds: ["home", "settings", "billing"] },
];

test("a scope is its screens (old ids resolved), the screens its flows take and the screens of its lanes", () => {
  assert.deepEqual([...scopeScreens({ screens: ["signin"], flows: [] }, screens, flows)], ["login"]);
  assert.deepEqual([...scopeScreens({ screens: [], flows: ["settings"] }, screens, flows)].sort(), ["billing", "home", "settings"]);
  assert.deepEqual([...scopeScreens({ screens: [], flows: [] }, screens, flows)], []);
});

test("scope edits: set replaces the given lists, add and remove change them", () => {
  const start = { screens: ["a"], flows: ["f"], reason: "why", by: "auto" as const };
  assert.deepEqual(applyScope(start, { screens: ["b"], mode: "set" }, "owner"), { screens: ["b"], flows: ["f"], reason: "why", by: "owner" });
  assert.deepEqual(applyScope(start, { screens: ["a", "c"], mode: "add" }, "agent").screens, ["a", "c"]);
  assert.deepEqual(applyScope(start, { flows: ["f"], reason: null, mode: "remove" }, "agent"), { screens: ["a"], flows: [], reason: null, by: "agent" });
});

test("scope input: unknown ids are named, removals of gone ids are fine", () => {
  const known = { screens: new Set(["a"]), flows: new Set(["f"]) };
  assert.throws(() => checkScopeInput({ screens: ["a", "zz"], mode: "add" }, known), /Unknown screen id\(s\): zz/);
  assert.throws(() => checkScopeInput({ flows: "f" }, known), /flows must be a list/);
  assert.throws(() => checkScopeInput({ mode: "replace" }, known), /mode must be/);
  assert.deepEqual(checkScopeInput({ screens: ["zz"], mode: "remove" }, known).screens, ["zz"]);
  assert.equal(checkScopeInput({ screens: ["a"], reason: "  " }, known).reason, null);
  assert.equal(checkScopeInput({ screens: ["a"] }, known).mode, "set");
});

const lane = (id: string, screenIds: string[]) => ({ flow: { id } as Flow, screenIds });

function board(): Board {
  const s = (id: string, app = "web") => ({ id, app }) as Board["screens"][number];
  return {
    sections: [
      { app: { id: "web", title: "Web", platform: "web", runner: "playwright" }, lanes: [lane("auth", ["login", "home"]), lane("settings", ["settings", "billing"])] },
      { app: { id: "issue-12", title: "Issue 12", platform: "web", runner: "playwright" }, lanes: [lane("promo", ["promo"])] },
    ],
    screens: [s("login"), s("home"), s("settings"), s("billing"), s("promo", "issue-12")],
    edges: [
      { from: "login", to: "home" },
      { from: "home", to: "settings" },
      { from: "settings", to: "billing" },
    ],
  } as Board;
}

test("narrowing drops screens, lanes, sections and arrows outside the scope; scoped lanes stay even when empty", () => {
  const narrowed = narrowBoard(board(), new Set(["home", "settings"]), new Set(["promo"]));
  assert.deepEqual(
    narrowed.sections.map((s) => [s.app.id, s.lanes.map((l) => [l.flow.id, l.screenIds])]),
    [
      [
        "web",
        [
          ["auth", ["home"]],
          ["settings", ["settings"]],
        ],
      ],
      ["issue-12", [["promo", []]]],
    ],
  );
  assert.deepEqual(
    narrowed.edges.map((e) => `${e.from}>${e.to}`),
    ["home>settings"],
  );
  assert.deepEqual(narrowBoard(board(), new Set()).sections, []);
});

test("explore pages hide the apps moved to work pages", () => {
  const hidden = hideApps(board(), ["issue-12"]);
  assert.deepEqual(
    hidden.sections.map((s) => s.app.id),
    ["web"],
  );
  assert.ok(!hidden.screens.some((s) => s.id === "promo"));
});

test("frontier input: routes normalized, app and role defaulted, titles from the route", () => {
  const ctx = { apps: ["web", "admin"], appOf: (id: string) => (id === "users" ? "admin" : null) };
  const item = cleanInput({ route: "/users/3f2b8c1e-9d4a-4e2b-8f3c-1a2b3c4d5e6f/edit?x=1", screen: "users", role: "Admin", priority: 140 }, ctx);
  assert.deepEqual(item, { app: "admin", role: "admin", route: "/users/:id/edit", title: "Edit", reason: null, priority: 100, fromScreen: null, screenId: "users" });
  assert.throws(() => cleanInput({ route: "/x" }, ctx), /Say which app/);
  assert.equal(routeTitle("/"), "Home");
  assert.equal(routeTitle("/orders/:id"), "Orders");
});

test("captured: the item's screen or a screen with its route has a pick on the page", () => {
  const index = captureIndex(
    [
      { id: "orders", route: "/orders/42", aliases: ["order-list"] },
      { id: "billing", route: null, aliases: [] },
    ],
    ["order-list"],
  );
  assert.equal(isCaptured({ screenId: null, route: "/orders/:id" }, index), true);
  assert.equal(isCaptured({ screenId: "orders", route: "/x" }, index), true);
  assert.equal(isCaptured({ screenId: "billing", route: "/billing" }, index), false);
});

test("link routes: same-origin paths only, never the screen itself, known routes or destructive ones", () => {
  const known = new Set(["/settings"]);
  assert.deepEqual(linkRoutes(["/home", "/settings", "/sign-out", "/users/7", "/users/8", "mailto:a@b.c", "//evil.dev/x", "https://x.dev/y"], { own: "/home?tab=2", known }), ["/users/:id"]);
});

test("page status comes from the PR, the tasks and the issue", () => {
  const work = { kind: "work" as const, pr: null, issue: null };
  assert.equal(pageStatus({ ...work, kind: "explore" }, []), "active");
  assert.equal(pageStatus(work, []), "active");
  assert.equal(pageStatus(work, [{ state: "working" }]), "active");
  assert.equal(pageStatus(work, [{ state: "applied" }, { state: "discarded" }]), "applied");
  assert.equal(pageStatus(work, [{ state: "discarded" }]), "discarded");
  assert.equal(pageStatus({ ...work, pr: { url: "", number: 1, state: "merged", checks: null } }, [{ state: "working" }]), "merged");
  assert.equal(pageStatus({ ...work, pr: { url: "", number: 1, state: "open", checks: null } }, [{ state: "discarded" }]), "active");
  assert.equal(pageStatus({ ...work, issue: { number: 1, url: "", title: "", state: "closed" } }, []), "closed");
  // Settled by the owner wins over a live task or an open PR; explore pages are never settled.
  assert.equal(pageStatus({ ...work, settledAt: "2026-10-29T00:00:00Z" }, [{ state: "working" }]), "settled");
  assert.equal(pageStatus({ ...work, pr: { url: "", number: 1, state: "open", checks: null }, settledAt: "2026-10-29T00:00:00Z" }, []), "settled");
  assert.equal(pageStatus({ ...work, kind: "explore", settledAt: "2026-10-29T00:00:00Z" }, []), "active");
});

test("role bands: the setup's order, public first when missing, then the roles flows use", () => {
  const admin = { id: "admin", title: "Admin", description: "", public: false, apps: ["web"], home: null, signIn: null, accountHint: null };
  assert.deepEqual(
    roleBands([], [
      { app: "web", roles: ["member"] },
      { app: "web", roles: [] },
      { app: "ios", roles: ["member", "admin"] },
    ]).map((r) => [r.id, r.apps]),
    [
      ["public", ["web"]],
      ["member", ["web", "ios"]],
      ["admin", ["ios"]],
    ],
  );
  assert.deepEqual(
    roleBands([admin], [{ app: "ios", roles: ["admin"] }]).map((r) => [r.id, r.apps]),
    [
      ["public", []],
      ["admin", ["web"]],
    ],
  );
});

test("page slugs from branches and titles", () => {
  assert.equal(pageSlug("release/2.0", "x"), "release-2.0");
  assert.equal(pageSlug("Fix the Sign-in button!", "x"), "fix-the-sign-in-button");
  assert.equal(pageSlug("—", "change"), "change");
});
