// The frontier dedupes by route (docs/plans/screen-flows-and-store.md decision 13): the role is a variant hint, not
// part of the key. A report of a route the page has as another role merges into that item, its role added to the
// item's reason once, instead of becoming a second item.
import assert from "node:assert/strict";
import { test } from "node:test";
import { asReportOf, cleanInput, sameRouteItem, withRoleHint } from "../../../src/pages/frontier.ts";
import type { FrontierItem } from "../../../src/shared/types.ts";
import { setup } from "./fixtures.ts";

const item = (over: Partial<FrontierItem>): FrontierItem =>
  ({ id: "fr_1", projectId: "prj_1", pageId: "pg_main", app: "web", role: "admin", route: "/settings/billing", title: "Billing", reason: "Admins manage plans", priority: 60, source: "agent", fromScreen: null, screenId: null, state: "open", taskId: null, createdAt: "2026-11-01T00:00:00Z", updatedAt: "x", ...over }) as FrontierItem;

const context = { apps: ["web", "mobile"], appOf: () => null };

test("a route reported as another role finds the page's item for that route", () => {
  const items = [
    item({ id: "fr_1" }),
    item({ id: "fr_2", route: "/settings/profile", title: "Profile" }),
    item({ id: "fr_3", app: "mobile" }),
  ];
  const member = cleanInput({ route: "/settings/billing/", app: "web", role: "Member", reason: "Members see the plan" }, context);
  assert.equal(sameRouteItem(items, member)?.id, "fr_1", "same app and route, whatever the role");
  assert.equal(sameRouteItem(items, { ...member, app: "mobile" })?.id, "fr_3");
  assert.equal(sameRouteItem(items, { ...member, route: "/settings/team" }), null, "a new route is a new item");
});

test("the same role's own item wins, then an open item before a queued or dismissed one", () => {
  const items = [
    item({ id: "fr_dismissed", role: "viewer", state: "dismissed", createdAt: "2026-10-01T00:00:00Z" }),
    item({ id: "fr_queued", role: "owner", state: "queued", createdAt: "2026-10-02T00:00:00Z" }),
    item({ id: "fr_open", role: "admin", state: "open", createdAt: "2026-10-03T00:00:00Z" }),
  ];
  assert.equal(sameRouteItem(items, { app: "web", role: "viewer", route: "/settings/billing" })?.id, "fr_dismissed", "a role's own item, as before");
  assert.equal(sameRouteItem(items, { app: "web", role: "member", route: "/settings/billing" })?.id, "fr_open");
  assert.equal(sameRouteItem(items.slice(0, 2), { app: "web", role: "member", route: "/settings/billing" })?.id, "fr_queued");
});

test("a report as another role keeps the item's role and title and adds the role to its reason once", () => {
  const existing = item({});
  const member = cleanInput({ route: "/settings/billing", app: "web", role: "member", title: "Plan", reason: "Members see the plan", priority: 80 }, context);
  const merged = asReportOf(existing, member);
  assert.equal(merged.role, "admin", "the stored key stays the item's own: no second row");
  assert.equal(merged.title, "Billing");
  assert.equal(merged.reason, "Admins manage plans (also as member)");
  assert.equal(merged.priority, 80, "priority still merges as usual");
  const again = asReportOf({ ...existing, reason: merged.reason }, member);
  assert.equal(again.reason, "Admins manage plans (also as member)", "once");
  const viewer = asReportOf({ ...existing, reason: merged.reason }, { ...member, role: "viewer" });
  assert.equal(viewer.reason, "Admins manage plans (also as member, viewer)");
  const own = cleanInput({ route: "/settings/billing", app: "web", role: "admin", reason: "Plans and invoices" }, context);
  assert.deepEqual(asReportOf(existing, own), own, "the same role merges as before");
});

test("the role hint fits the reason's limit and works without a reason", () => {
  assert.equal(withRoleHint(null, "member"), "(also as member)");
  assert.equal(withRoleHint("", "member"), "(also as member)");
  assert.equal(withRoleHint("(also as member)", "viewer"), "(also as member, viewer)");
  const long = withRoleHint("x".repeat(500), "member");
  assert.equal(long.length, 500);
  assert.ok(long.endsWith(" (also as member)"));
});

test("the page service merges a route reported as another role into its item; link crawls add no hint", () => {
  const f = setup();
  try {
    const base = f.pages.basePage("p1");
    const [admin] = f.pages.reportFrontier("p1", base.id, [{ route: "/settings/billing", role: "admin", title: "Billing", reason: "Admins manage plans", priority: 40 }], "agent");
    const [merged] = f.pages.reportFrontier("p1", base.id, [{ route: "/settings/billing/", role: "member", title: "Plan", reason: "Members see the plan", priority: 70 }], "agent");
    assert.equal(merged.id, admin.id, "one item per route");
    assert.equal(merged.role, "admin");
    assert.equal(merged.title, "Billing");
    assert.equal(merged.reason, "Admins manage plans (also as member)");
    assert.equal(merged.priority, 70);
    assert.equal(f.pages.frontier("p1", base.id).length, 1);

    f.pages.noteLinks("p1", { pageId: null, app: "web", screenId: "home", route: "/home", links: ["/settings/billing", "/reports"], roles: ["viewer"] });
    const items = f.pages.frontier("p1", base.id);
    assert.deepEqual(items.map((i) => [i.route, i.role]).sort(), [["/reports", "viewer"], ["/settings/billing", "admin"]], "a link to a known route is no new item");
    assert.equal(items.find((i) => i.route === "/settings/billing")?.reason, "Admins manage plans (also as member)", "and adds no hint");
  } finally {
    f.cleanup();
  }
});
