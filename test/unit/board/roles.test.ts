// Role variants as pure rules (src/board/roles.ts): which roles a screen is captured as, how a flow runs them, how a
// variant key reads, which role-named screens merge; and the `vibeboard-roles:` header discovery reads.
import assert from "node:assert/strict";
import { test } from "node:test";
import { baseRole, effectiveTicks, flowRolePlan, resolveVariant, roleMergeSuggestions, screenRoles, variantLabel } from "../../../src/board/roles.ts";
import type { MergeScreen, RoleFlow, RoleScreen } from "../../../src/board/roles.ts";
import { headerComments, parseFlowFile } from "../../../src/runner/discovery.ts";
import type { AppConfig, VibeBoardConfig } from "../../../src/shared/config.ts";

const flow = (over: Partial<RoleFlow> = {}): RoleFlow => ({ id: "e2e/billing.spec.ts", roles: ["admin"], variantRoles: [], targetScreen: "billing", ...over });
const screen = (over: Partial<RoleScreen> = {}): RoleScreen => ({ id: "billing", roles: null, primaryRole: null, ...over });

test("a flow has variants only when it signs in as exactly one role: that role is the base", () => {
  assert.equal(baseRole(flow()), "admin");
  assert.equal(baseRole(flow({ roles: [] })), null);
  assert.equal(baseRole(flow({ roles: ["admin", "member"] })), null);
  assert.equal(baseRole(null), null);
  assert.equal(screenRoles(screen(), flow({ roles: [] })), null);
  assert.deepEqual(effectiveTicks(screen(), flow({ roles: ["admin", "member"] })), []);
});

test("a screen's ticks: the owner's edit, else the flow's header, else the base; the primary leads", () => {
  assert.deepEqual(effectiveTicks(screen(), flow()), ["admin"]);
  assert.deepEqual(effectiveTicks(screen(), flow({ variantRoles: ["member", "admin"] })), ["member", "admin"]);
  assert.deepEqual(effectiveTicks(screen({ roles: ["admin", "viewer"] }), flow({ variantRoles: ["member"] })), ["admin", "viewer"]);

  assert.deepEqual(screenRoles(screen(), flow()), { base: "admin", primary: "admin", ticked: ["admin"], edited: false });
  assert.deepEqual(screenRoles(screen(), flow({ variantRoles: ["member", "admin"] })), { base: "admin", primary: "admin", ticked: ["admin", "member"], edited: false });
  // The primary is always captured, even when the ticks leave it out.
  assert.deepEqual(screenRoles(screen({ roles: ["member"], primaryRole: null }), flow()), { base: "admin", primary: "admin", ticked: ["admin", "member"], edited: true });
  assert.deepEqual(screenRoles(screen({ roles: ["admin", "member"], primaryRole: "member" }), flow()), { base: "admin", primary: "member", ticked: ["member", "admin"], edited: true });
});

test("a flow's run plan: the union of its screens' ticks, the target's primary; none when only the base runs", () => {
  assert.equal(flowRolePlan(flow(), [screen()]), null, "just the base: runs as today");
  assert.equal(flowRolePlan(flow({ roles: [], variantRoles: ["member"] }), [screen()]), null, "a public flow has no variants");
  assert.equal(flowRolePlan(flow({ roles: ["admin", "member"], variantRoles: ["member"] }), [screen()]), null, "nor does a flow of two roles");

  assert.deepEqual(flowRolePlan(flow({ variantRoles: ["admin", "member"] }), [screen()]), { flowId: "e2e/billing.spec.ts", base: "admin", primary: "admin", others: ["member"] });
  // A journey owning two screens: the ticks of both, the target screen's primary.
  const journey = flow({ targetScreen: "invoice" });
  const plan = flowRolePlan(journey, [screen({ roles: ["admin", "member"] }), screen({ id: "invoice", roles: ["admin", "viewer"], primaryRole: "viewer" })]);
  assert.deepEqual(plan, { flowId: "e2e/billing.spec.ts", base: "admin", primary: "viewer", others: ["admin", "member"] });
  // Only the primary changed: the flow runs as that role (on every device), not as the base.
  assert.deepEqual(flowRolePlan(flow(), [screen({ roles: ["member"], primaryRole: "member" })]), { flowId: "e2e/billing.spec.ts", base: "admin", primary: "member", others: [] });
  // The target named by an id the screen was renamed from.
  assert.equal(flowRolePlan(flow({ targetScreen: "old-billing" }), [{ ...screen({ roles: ["member"], primaryRole: "member" }), aliases: ["old-billing"] }])?.primary, "member");
});

test("variant keys read as a device and a role, and requests name them by device and role", () => {
  const app = { devices: ["desktop", "mobile"], runner: "playwright" } as unknown as AppConfig;
  assert.equal(variantLabel("", app), "desktop");
  assert.equal(variantLabel("mobile", app), "mobile");
  assert.equal(variantLabel("@member", app), "desktop as member");
  assert.equal(variantLabel("mobile@member", app), "mobile as member");
  assert.equal(variantLabel("@member", null), "as member", "an app with one device names only the role");
  assert.equal(variantLabel("", null), null);

  assert.equal(resolveVariant(app, "desktop"), "");
  assert.equal(resolveVariant(app, "mobile"), "mobile");
  assert.equal(resolveVariant(app, "desktop@member"), "@member");
  assert.equal(resolveVariant(app, "@Member"), "@member");
  assert.equal(resolveVariant(app, "Mobile@member"), "mobile@member");
  assert.equal(resolveVariant(app, "mobile@"), null);
  assert.equal(resolveVariant(app, "mobile@no_such"), null);
  assert.equal(resolveVariant(app, "not a device"), null);
});

test("merge suggestions: ids that differ by a role prefix and share a route; the accounts' first role is the base", () => {
  const s = (id: string, route: string | null, over: Partial<MergeScreen> = {}): MergeScreen => ({ id, app: "web", route, flowId: `e2e/${id}.spec.ts`, removedAt: null, aliases: [], ...over });
  const flows = [{ id: "e2e/dashboard.spec.ts", roles: ["owner"] }];
  const roles = ["owner", "member", "admin-acme", "admin"];
  const merges = roleMergeSuggestions(
    [
      s("member-dashboard", "/dashboard"),
      s("owner-dashboard", "/dashboard/"),
      s("member-settings", null),
      s("admin-settings", null),
      // Another route: not the same screen.
      s("member-billing", "/billing"),
      s("owner-billing", "/admin/billing"),
      // Nested role ids: the longest prefix wins ("admin-acme", not "admin").
      s("admin-acme-reports", "/reports"),
      s("member-reports", "/reports"),
      // A removed screen and another app's never join.
      s("owner-reports", "/reports", { removedAt: "2026-10-01T00:00:00.000Z" }),
      s("owner-settings", null, { app: "ios" }),
      s("dashboards", "/x"),
    ],
    flows,
    roles,
  );
  assert.deepEqual(merges, [
    { into: "dashboard", members: [{ screenId: "owner-dashboard", role: "owner" }, { screenId: "member-dashboard", role: "member" }], reason: "same route /dashboard" },
    { into: "reports", members: [{ screenId: "member-reports", role: "member" }, { screenId: "admin-acme-reports", role: "admin-acme" }], reason: "same route /reports" },
    { into: "settings", members: [{ screenId: "member-settings", role: "member" }, { screenId: "admin-settings", role: "admin" }], reason: "same name" },
  ]);
});

test("merge suggestions: a screen already named `into` joins as the base when its flow's role is known, else blocks", () => {
  const s = (id: string, flowId: string, aliases: string[] = []): MergeScreen => ({ id, app: "web", route: "/home", flowId, removedAt: null, aliases });
  const flows = [
    { id: "home.spec.ts", roles: ["admin"] },
    { id: "public.spec.ts", roles: [] },
    { id: "member-home.spec.ts", roles: ["member"] },
  ];
  const withAdmin = roleMergeSuggestions([s("member-home", "member-home.spec.ts"), s("home", "home.spec.ts")], flows, ["member", "admin"]);
  assert.deepEqual(withAdmin, [{ into: "home", members: [{ screenId: "home", role: "admin" }, { screenId: "member-home", role: "member" }], reason: "same route /home" }]);
  assert.deepEqual(roleMergeSuggestions([s("member-home", "member-home.spec.ts"), s("home", "public.spec.ts")], flows, ["member", "admin"]), [], "a public screen named home cannot take a role");
  assert.deepEqual(roleMergeSuggestions([s("member-home", "member-home.spec.ts"), s("admin-home", "x"), s("start", "x", ["home"])], flows, ["member", "admin"]), [], "home is another screen's old id");
  assert.deepEqual(roleMergeSuggestions([s("member-home", "member-home.spec.ts")], flows, ["member", "admin"]), [], "one screen alone is no merge");
});

test("discovery reads `vibeboard-roles:` into the flow's proposed roles, and signIn helpers into its roles", () => {
  assert.deepEqual(headerComments("// vibeboard-roles: Member, admin , member, not_a_role, 9x\nimport x;").variantRoles, ["member", "admin"]);
  assert.deepEqual(headerComments("# vibeboard-roles: viewer\nappId: x").variantRoles, ["viewer"]);
  assert.deepEqual(headerComments("// vibeboard-watch: src/**\n").variantRoles, []);

  const config = { version: 1, apps: { web: { platform: "web", runner: "playwright", flowsDir: "e2e" } } } as unknown as VibeBoardConfig;
  const text = [
    "// vibeboard-roles: admin, member",
    'import { test } from "@playwright/test";',
    'import { shot, signIn, expectAccess } from "./vibeboard";',
    'test("billing", async ({ page }) => {',
    '  await signIn(page, "admin", async (page, { email, password }) => { await page.getByLabel("Email").fill(email); });',
    '  await page.goto("/billing");',
    '  await expectAccess(page, page.getByRole("heading", { name: "Billing" }));',
    '  await shot(page, "billing");',
    "});",
  ].join("\n");
  const flowFile = parseFlowFile({ root: "/nowhere", appId: "web", app: config.apps.web as AppConfig, config, repoRelPath: "e2e/billing.spec.ts", text });
  assert.deepEqual(flowFile.variantRoles, ["admin", "member"]);
  assert.deepEqual(flowFile.roles, ["admin"], "the helper reads ADMIN_EMAIL for the flow");
  assert.deepEqual(
    flowFile.steps.map((step) => step.label),
    ["Sign in as admin", "Go to /billing", "Check access", "Screenshot billing"],
  );
});
