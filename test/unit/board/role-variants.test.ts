// Role variants on the board (docs/plans/screen-flows-and-store.md, decisions 8-12): a variant run's shots go under
// "<device>@<role>" keys with versions of their own, "no access" is a comparable state, the owner ticks a screen's
// roles, and role-named screens merge into one screen with role variants.
import assert from "node:assert/strict";
import { mkdtempSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { test } from "node:test";
import { ImageStore } from "../../../src/board/images.ts";
import { registerBoardMcp } from "../../../src/board/mcp.ts";
import type { ProjectsServiceImpl } from "../../../src/board/projects.ts";
import { registerBoardRoutes } from "../../../src/board/routes.ts";
import { CommentStore } from "../../../src/comments/store.ts";
import { accountsFile, saveAccount } from "../../../src/runner/accounts.ts";
import type { DiscoveredFlow, IngestInput } from "../../../src/core/context.ts";
import type { VibeBoardConfig } from "../../../src/shared/config.ts";
import { BOARD_CONFIG, createBoardFixture, type BoardFixture } from "../../helpers/board.ts";
import { solidPng } from "../../helpers/ctx.ts";
import { FakeMcp, FakeRouter, OWNER_VIEWER, mcpCall, rejectsWith, requestCtx, type Fixture } from "../comments/fixtures.ts";

const RED: [number, number, number, number] = [220, 30, 30, 255];
const BLUE: [number, number, number, number] = [30, 30, 220, 255];
const GREEN: [number, number, number, number] = [30, 200, 30, 255];

/** The demo app with role accounts (in the accounts list's order) and three devices. */
const CONFIG = {
  ...BOARD_CONFIG,
  apps: { web: { ...(BOARD_CONFIG.apps.web as object), devices: ["desktop", "tablet", "mobile"] } },
  accounts: { owner: { title: "Owner" }, admin: { title: "Admin" }, member: { title: "Member" }, viewer: { title: "Viewer" } },
} as unknown as VibeBoardConfig;

const BILLING: DiscoveredFlow = { path: "e2e/billing.spec.ts", app: "web", name: "Billing", watch: [], roles: ["admin"], variantRoles: ["admin", "member"], screens: [{ name: "billing", screenId: "billing", via: null }] };
const HOME: DiscoveredFlow = { path: "e2e/home.spec.ts", app: "web", name: "Home", watch: [], roles: [], screens: [{ name: "home", screenId: "home", via: null }] };

function pngFile(rgba: [number, number, number, number], w = 8, h = 8): string {
  const path = join(mkdtempSync(join(tmpdir(), "vibeboard-png-")), "shot.png");
  writeFileSync(path, solidPng(w, h, rgba));
  return path;
}

async function ingest(fx: BoardFixture, flowId: string, files: IngestInput["files"], extra: Partial<IngestInput> = {}) {
  return fx.board.ingest({ projectId: fx.project.id, runId: "run_1", app: "web", flowId, git: await fx.git.state(fx.project.id), trigger: "manual", taskId: null, tainted: false, files, ...extra });
}

/** The app's inputs change (a new git state), so changed pixels are a new version rather than flaky. */
function editInputs(fx: BoardFixture, n: number): void {
  writeFileSync(join(fx.project.root, "src/app.ts"), `export const v = ${n};\n`);
}

/** Board changes the service announces, as (reason, screens). */
function watchChanges(fx: BoardFixture): { reason: string; screens: string[] }[] {
  const seen: { reason: string; screens: string[] }[] = [];
  (fx.board as unknown as { deps: { changed: (p: unknown, reason: string, ids?: string[]) => void } }).deps.changed = (_p, reason, ids) => void seen.push({ reason, screens: ids ?? [] });
  return seen;
}

const status = (fn: () => unknown): number | null => {
  try {
    fn();
    return null;
  } catch (err) {
    return (err as { status?: number }).status ?? -1;
  }
};

test("a variant run's shots go under the role's keys, each with its own versions; the base role keeps plain keys", async () => {
  const fx = await createBoardFixture({}, CONFIG);
  try {
    await fx.board.syncFlows(fx.project.id, [BILLING]);
    const admin = await ingest(fx, BILLING.path, [{ name: "billing", path: pngFile(RED) }]);
    const asAdmin = await ingest(fx, BILLING.path, [{ name: "billing", path: pngFile(RED) }], { role: "admin" });
    const member = await ingest(fx, BILLING.path, [{ name: "billing", path: pngFile(BLUE) }], { role: "member" });
    const memberTablet = await ingest(fx, BILLING.path, [{ name: "billing", path: pngFile(BLUE, 6, 10), device: "tablet" }], { role: "Member" });
    assert.equal(admin.shots[0].device, "");
    assert.equal(asAdmin.shots[0].id, admin.shots[0].id, "running as the base role confirms the plain history");
    assert.equal(member.shots[0].device, "@member");
    assert.equal(member.shots[0].version, 1);
    assert.equal(memberTablet.shots[0].device, "tablet@member");
    assert.equal(memberTablet.shots[0].version, 1);

    editInputs(fx, 2);
    const member2 = await ingest(fx, BILLING.path, [{ name: "billing", path: pngFile(GREEN) }], { role: "member" });
    assert.equal(member2.shots[0].version, 2);
    assert.equal(fx.board.shot(admin.shots[0].id).state, "current", "a variant's new version supersedes only its own key");
    const seqs = fx.ctx.db.prepare("SELECT version_seq, device_seqs FROM screens WHERE project_id = ? AND id = 'billing'").get(fx.project.id) as { version_seq: number; device_seqs: string };
    assert.deepEqual({ v: seqs.version_seq, seqs: JSON.parse(seqs.device_seqs) }, { v: 1, seqs: { "@member": 2, "tablet@member": 1 } });

    const screen = (await fx.board.board(fx.project.id)).screens.find((s) => s.id === "billing");
    assert.equal(screen?.current?.id, admin.shots[0].id);
    assert.deepEqual(Object.keys(screen?.devices ?? {}).sort(), ["@member", "tablet@member"]);
    assert.equal(screen?.devices["@member"].current?.id, member2.shots[0].id);
    assert.equal(screen?.devices["@member"].versions, 2);
    assert.deepEqual(screen?.variants, { base: "admin", primary: "admin", ticked: ["admin", "member"], edited: false });
    const detail = await fx.board.screen(fx.project.id, "billing");
    assert.deepEqual(detail.devices["@member"].versions.map((s) => s.version), [1, 2]);
    assert.deepEqual(detail.variants?.ticked, ["admin", "member"]);
  } finally {
    fx.cleanup();
  }
});

test("no access is a comparable state: a flip is a new version (never confirmed, never flaky), unexpected on commits", async () => {
  const fx = await createBoardFixture({}, CONFIG);
  try {
    await fx.board.syncFlows(fx.project.id, [BILLING]);
    const png = pngFile(BLUE);
    const ok = await ingest(fx, BILLING.path, [{ name: "billing", path: png }], { role: "member" });
    assert.equal(ok.shots[0].access, null);
    // The same pixels, the same inputs, but the role lost access: a version, not a confirmation.
    const none = await ingest(fx, BILLING.path, [{ name: "billing", path: png, access: "none" }], { role: "member", trigger: "commit" });
    assert.equal(none.newVersions, 1);
    assert.equal(none.shots[0].version, 2);
    assert.equal(none.shots[0].access, "none");
    assert.equal(none.shots[0].unexpected, true, "a commit run that flips access is flagged");
    assert.equal(fx.board.shot(ok.shots[0].id).state, "superseded");
    // The same "no access" picture again confirms it.
    const again = await ingest(fx, BILLING.path, [{ name: "billing", path: png, access: "none" }], { role: "member" });
    assert.equal(again.shots[0].id, none.shots[0].id);
    // Other pixels with the same inputs would be noise, but access came back: a version.
    const back = await ingest(fx, BILLING.path, [{ name: "billing", path: pngFile(GREEN) }], { role: "member" });
    assert.deepEqual(back.flaky, []);
    assert.equal(back.shots[0].version, 3);
    assert.equal(back.shots[0].access, null);
    const screen = (await fx.board.board(fx.project.id)).screens.find((s) => s.id === "billing");
    assert.equal(screen?.devices["@member"].current?.id, back.shots[0].id);
  } finally {
    fx.cleanup();
  }
});

test("the owner ticks a screen's roles and its primary role: validated, saved, announced, and planned for the flow", async () => {
  const fx = await createBoardFixture({}, CONFIG);
  try {
    await fx.board.syncFlows(fx.project.id, [BILLING, HOME]);
    const changes = watchChanges(fx);
    const id = fx.project.id;
    assert.deepEqual(fx.board.rolePlan(id, [BILLING.path, HOME.path]).get(BILLING.path), { flowId: BILLING.path, base: "admin", primary: "admin", others: ["member"] });
    assert.equal(fx.board.rolePlan(id, [BILLING.path, HOME.path]).has(HOME.path), false, "a public flow has no variants");

    const saved = fx.board.setScreenRoles(id, "billing", { roles: ["admin", "member", "viewer"], primaryRole: "member" });
    assert.deepEqual([saved.roles, saved.primaryRole], [["admin", "member", "viewer"], "member"]);
    assert.deepEqual(changes, [{ reason: "roles", screens: ["billing"] }]);
    assert.deepEqual(fx.board.rolePlan(id, [BILLING.path]).get(BILLING.path), { flowId: BILLING.path, base: "admin", primary: "member", others: ["admin", "viewer"] });
    // Member has no sign-in saved: the runs capture as admin (runner/roles.ts), so the board shows admin first and keeps the pick.
    let screen = (await fx.board.board(id)).screens.find((s) => s.id === "billing");
    assert.deepEqual(screen?.variants, { base: "admin", primary: "admin", ticked: ["member", "admin", "viewer"], edited: true, primaryNoSignIn: "member" });
    saveAccount(CONFIG, accountsFile(fx.ctx.home, id), "member", { email: "m@x.dev", password: "member-pw" });
    screen = (await fx.board.board(id)).screens.find((s) => s.id === "billing");
    assert.deepEqual(screen?.variants, { base: "admin", primary: "member", ticked: ["member", "admin", "viewer"], edited: true });

    assert.equal(status(() => fx.board.setScreenRoles(id, "billing", { roles: [], primaryRole: null })), 400);
    assert.equal(status(() => fx.board.setScreenRoles(id, "billing", { roles: ["admin", "nobody"], primaryRole: null })), 400);
    assert.equal(status(() => fx.board.setScreenRoles(id, "billing", { roles: ["admin", "member"], primaryRole: "viewer" })), 400);
    assert.equal(status(() => fx.board.setScreenRoles(id, "billing", { roles: "admin" as unknown as string[], primaryRole: null })), 400);
    assert.equal(status(() => fx.board.setScreenRoles(id, "home", { roles: ["admin"], primaryRole: null })), 400, "a public flow's screen has no variants");
    assert.equal(status(() => fx.board.setScreenRoles(id, "nowhere", { roles: null, primaryRole: null })), 404);
    // Null follows the flow's header again; the primary may be any of its roles.
    const reset = fx.board.setScreenRoles(id, "billing", { roles: null, primaryRole: "member" });
    assert.deepEqual([reset.roles, reset.primaryRole], [null, "member"]);
    assert.deepEqual(fx.board.setScreenRoles(id, "home", { roles: null, primaryRole: null }).roles, null, "clearing is always allowed");
  } finally {
    fx.cleanup();
  }
});

test("role-named screens merge into one screen: shots under role keys, comments, arrows and old ids follow; twice is once", async () => {
  const fx = await createBoardFixture({}, CONFIG);
  try {
    const owner: DiscoveredFlow = { path: "e2e/owner-dashboard.spec.ts", app: "web", name: "Owner", watch: [], roles: ["owner"], screens: [{ name: "home", screenId: "home", via: null }, { name: "owner-dashboard", screenId: "owner-dashboard", via: "Dashboard" }] };
    const member: DiscoveredFlow = { path: "e2e/member-dashboard.spec.ts", app: "web", name: "Member", watch: [], roles: ["member"], screens: [{ name: "home", screenId: "home", via: null }, { name: "member-dashboard", screenId: "member-dashboard", via: "Dashboard" }] };
    await fx.board.syncFlows(fx.project.id, [owner, member]);
    const id = fx.project.id;
    const o1 = await ingest(fx, owner.path, [{ name: "owner-dashboard", path: pngFile(RED) }]);
    editInputs(fx, 2);
    const o2 = await ingest(fx, owner.path, [{ name: "owner-dashboard", path: pngFile(GREEN) }, { name: "owner-dashboard", path: pngFile(RED, 4, 9), device: "mobile" }]);
    const m1 = await ingest(fx, member.path, [{ name: "member-dashboard", path: pngFile(BLUE) }, { name: "member-dashboard", path: pngFile(BLUE, 6, 10), device: "tablet" }]);
    assert.deepEqual([o1.shots[0].version, o2.shots[0].version, m1.shots[0].version], [1, 2, 1]);
    fx.ctx.db.prepare("UPDATE screens SET route = '/dashboard' WHERE project_id = ? AND id IN ('owner-dashboard', 'member-dashboard')").run(id);

    const store = new CommentStore(fx.ctx.db);
    const author = { kind: "owner" as const, name: "Alex" };
    const base = { projectId: id, x: 10, y: 10, text: "t", author, approval: "approved" as const, annotations: [], attachmentIds: [], target: null, at: new Date().toISOString() };
    store.insertComment({ ...base, id: "cmt_member", screenId: "member-dashboard", shotId: m1.shots[1].id }, 1);
    store.insertComment({ ...base, id: "cmt_owner", screenId: "owner-dashboard", shotId: o2.shots[0].id }, 2);

    const merges = fx.board.roleMerges(id);
    assert.deepEqual(merges, [{ into: "dashboard", members: [{ screenId: "owner-dashboard", role: "owner" }, { screenId: "member-dashboard", role: "member" }], reason: "same route /dashboard" }]);
    const changes = watchChanges(fx);
    const result = fx.board.mergeRoleScreens(id, merges[0]);
    assert.deepEqual(result, {
      into: "dashboard",
      moved: [
        { screenId: "owner-dashboard", shots: 3, comments: 1 },
        { screenId: "member-dashboard", shots: 2, comments: 1 },
      ],
    });
    assert.equal(changes.length, 1);
    assert.equal(changes[0].reason, "merge-roles");

    // One screen, the old ids its aliases; the member row is gone so its id resolves to the merged screen.
    const rows = fx.ctx.db.prepare("SELECT id, aliases, version_seq, device_seqs FROM screens WHERE project_id = ? AND id LIKE '%dashboard%' ORDER BY id").all(id) as { id: string; aliases: string; version_seq: number; device_seqs: string }[];
    assert.deepEqual(
      rows.map((r) => ({ id: r.id, aliases: JSON.parse(r.aliases), v: r.version_seq, seqs: JSON.parse(r.device_seqs) })),
      [{ id: "dashboard", aliases: ["owner-dashboard", "member-dashboard"], v: 2, seqs: { mobile: 1, "@member": 1, "tablet@member": 1 } }],
    );
    assert.equal(fx.board.resolveScreen(id, "member-dashboard"), "dashboard");
    assert.equal(fx.board.resolveScreen(id, "owner-dashboard"), "dashboard");
    assert.deepEqual([fx.board.shot(o2.shots[0].id).device, fx.board.shot(o2.shots[0].id).version], ["", 2]);
    assert.deepEqual([fx.board.shot(m1.shots[0].id).screenId, fx.board.shot(m1.shots[0].id).device, fx.board.shot(m1.shots[0].id).version], ["dashboard", "@member", 1]);
    assert.equal(fx.board.shot(m1.shots[1].id).device, "tablet@member");
    assert.deepEqual([store.comment("cmt_member")?.screenId, store.comment("cmt_member")?.device], ["dashboard", "tablet@member"]);
    assert.equal(store.comment("cmt_owner")?.screenId, "dashboard");
    const edges = fx.ctx.db.prepare("SELECT from_screen, to_screen FROM edges WHERE project_id = ? ORDER BY flow_id").all(id) as { from_screen: string; to_screen: string }[];
    assert.deepEqual(edges.map((e) => `${e.from_screen}->${e.to_screen}`), ["home->dashboard", "home->dashboard"]);

    const screen = (await fx.board.board(id)).screens.find((s) => s.id === "dashboard");
    assert.equal(screen?.current?.id, o2.shots[0].id);
    assert.deepEqual(Object.keys(screen?.devices ?? {}).sort(), ["@member", "mobile", "tablet@member"]);
    assert.equal(screen?.openComments, 2);
    assert.deepEqual(fx.board.roleMerges(id), [], "nothing left to suggest");

    // Applying the task again (a retry) finds nothing to move.
    assert.deepEqual(fx.board.mergeRoleScreens(id, merges[0]), { into: "dashboard", moved: [] });
    assert.equal((fx.ctx.db.prepare("SELECT COUNT(*) AS n FROM shots WHERE project_id = ? AND screen_id = 'dashboard'").get(id) as { n: number }).n, 5);
  } finally {
    fx.cleanup();
  }
});

test("merging into a screen that exists: it keeps its history, a member's older versions go before the key's own", async () => {
  const fx = await createBoardFixture({}, CONFIG);
  try {
    const dashboard: DiscoveredFlow = { path: "e2e/dashboard.spec.ts", app: "web", name: "Dashboard", watch: [], roles: ["owner"], variantRoles: ["owner", "member"], screens: [{ name: "dashboard", screenId: "dashboard", via: null }] };
    const member: DiscoveredFlow = { path: "e2e/member-dashboard.spec.ts", app: "web", name: "Member", watch: [], roles: ["member"], screens: [{ name: "member-dashboard", screenId: "member-dashboard", via: null }] };
    await fx.board.syncFlows(fx.project.id, [dashboard, member]);
    const id = fx.project.id;
    const own = await ingest(fx, dashboard.path, [{ name: "dashboard", path: pngFile(RED) }]);
    // The merged flow already ran as member once: "@member" has a v1 of its own.
    const asMember = await ingest(fx, dashboard.path, [{ name: "dashboard", path: pngFile(GREEN) }], { role: "member" });
    const old = await ingest(fx, member.path, [{ name: "member-dashboard", path: pngFile(BLUE) }]);
    assert.deepEqual([own.shots[0].version, asMember.shots[0].version, old.shots[0].version], [1, 1, 1]);

    const merges = fx.board.roleMerges(id);
    assert.deepEqual(merges.map((m) => m.members), [[{ screenId: "dashboard", role: "owner" }, { screenId: "member-dashboard", role: "member" }]]);
    const result = fx.board.mergeRoleScreens(id, merges[0]);
    assert.deepEqual(result, { into: "dashboard", moved: [{ screenId: "member-dashboard", shots: 1, comments: 0 }] });
    // The old member history is older: it keeps v1, the merged flow's own member capture moves up to v2 and stays current.
    assert.deepEqual([fx.board.shot(old.shots[0].id).device, fx.board.shot(old.shots[0].id).version, fx.board.shot(old.shots[0].id).state], ["@member", 1, "superseded"]);
    assert.deepEqual([fx.board.shot(asMember.shots[0].id).version, fx.board.shot(asMember.shots[0].id).state, fx.board.shot(own.shots[0].id).device], [2, "current", ""]);
    const seqs = fx.ctx.db.prepare("SELECT device_seqs FROM screens WHERE project_id = ? AND id = 'dashboard'").get(id) as { device_seqs: string };
    assert.deepEqual(JSON.parse(seqs.device_seqs), { "@member": 2 });
    const screen = (await fx.board.board(id)).screens.find((s) => s.id === "dashboard");
    assert.equal(screen?.devices["@member"].current?.id, asMember.shots[0].id);
    // The next member capture is v3 of that key.
    editInputs(fx, 3);
    const next = await ingest(fx, dashboard.path, [{ name: "dashboard", path: pngFile(BLUE, 5, 5) }], { role: "member" });
    assert.equal(next.shots[0].version, 3);

    assert.equal(status(() => fx.board.mergeRoleScreens(id, { into: "", members: [], reason: "" })), 400);
    assert.equal(status(() => fx.board.mergeRoleScreens(id, { into: "x", members: [{ screenId: "a", role: "member" }, { screenId: "b", role: "member" }], reason: "" })), 400);
    assert.equal(status(() => fx.board.mergeRoleScreens(id, { into: "nothing-here", members: [{ screenId: "gone", role: "member" }], reason: "" })), 404);
  } finally {
    fx.cleanup();
  }
});

test("merging into a key the merged screen has already: its versions move up after the member's, and the sequence goes on from there", async () => {
  const fx = await createBoardFixture({}, CONFIG);
  try {
    const dashboard: DiscoveredFlow = { path: "e2e/dashboard.spec.ts", app: "web", name: "Dashboard", watch: [], roles: ["owner"], variantRoles: ["owner", "member"], screens: [{ name: "dashboard", screenId: "dashboard", via: null }] };
    const member: DiscoveredFlow = { path: "e2e/member-dashboard.spec.ts", app: "web", name: "Member", watch: [], roles: ["member"], screens: [{ name: "member-dashboard", screenId: "member-dashboard", via: null }] };
    await fx.board.syncFlows(fx.project.id, [dashboard, member]);
    const id = fx.project.id;
    await ingest(fx, dashboard.path, [{ name: "dashboard", path: pngFile(RED) }]);
    const asMember = await ingest(fx, dashboard.path, [{ name: "dashboard", path: pngFile(GREEN) }], { role: "member" });
    await ingest(fx, member.path, [{ name: "member-dashboard", path: pngFile(BLUE) }]);
    editInputs(fx, 2);
    const old2 = await ingest(fx, member.path, [{ name: "member-dashboard", path: pngFile(BLUE, 6, 6) }]);
    assert.equal(old2.shots[0].version, 2);

    fx.board.mergeRoleScreens(id, { into: "dashboard", members: [{ screenId: "dashboard", role: "owner" }, { screenId: "member-dashboard", role: "member" }], reason: "same name" });
    assert.deepEqual([fx.board.shot(old2.shots[0].id).version, fx.board.shot(asMember.shots[0].id).version], [2, 3]);
    const seqs = fx.ctx.db.prepare("SELECT device_seqs FROM screens WHERE project_id = ? AND id = 'dashboard'").get(id) as { device_seqs: string };
    assert.deepEqual(JSON.parse(seqs.device_seqs), { "@member": 3 }, "two moved in before the key's one version");
    editInputs(fx, 3);
    const next = await ingest(fx, dashboard.path, [{ name: "dashboard", path: pngFile(RED, 5, 5) }], { role: "member" });
    assert.equal(next.shots[0].version, 4, "no version number is skipped");
  } finally {
    fx.cleanup();
  }
});

test("a removed screen that had the merged name is set aside: never suggested, never folded into the merged screen", async () => {
  const fx = await createBoardFixture({}, CONFIG);
  try {
    const before: DiscoveredFlow = { path: "e2e/dashboard.spec.ts", app: "web", name: "Dashboard", watch: [], roles: ["owner"], screens: [{ name: "dashboard", screenId: "dashboard", via: null }] };
    const owner: DiscoveredFlow = { path: "e2e/owner-dashboard.spec.ts", app: "web", name: "Owner", watch: [], roles: ["owner"], screens: [{ name: "owner-dashboard", screenId: "owner-dashboard", via: null }] };
    const member: DiscoveredFlow = { path: "e2e/member-dashboard.spec.ts", app: "web", name: "Member", watch: [], roles: ["member"], screens: [{ name: "member-dashboard", screenId: "member-dashboard", via: null }] };
    const id = fx.project.id;
    await fx.board.syncFlows(id, [before]);
    const olds = [];
    for (const [n, color] of [RED, GREEN, BLUE].entries()) {
      editInputs(fx, 10 + n);
      olds.push((await ingest(fx, before.path, [{ name: "dashboard", path: pngFile(color, 4 + n, 4) }])).shots[0]);
    }
    assert.equal(olds[2].version, 3);
    // The flow was replaced by one per role: "dashboard" is removed, its last version still current.
    await fx.board.syncFlows(id, [owner, member]);
    const o = await ingest(fx, owner.path, [{ name: "owner-dashboard", path: pngFile(RED) }]);
    const m = await ingest(fx, member.path, [{ name: "member-dashboard", path: pngFile(BLUE) }]);
    assert.deepEqual(fx.board.roleMerges(id), [], "the name is a removed screen's");

    const result = fx.board.mergeRoleScreens(id, { into: "dashboard", members: [{ screenId: "owner-dashboard", role: "owner" }, { screenId: "member-dashboard", role: "member" }], reason: "same name" });
    assert.equal(result.into, "dashboard");
    assert.deepEqual([fx.board.shot(o.shots[0].id).screenId, fx.board.shot(o.shots[0].id).version, fx.board.shot(o.shots[0].id).state], ["dashboard", 1, "current"]);
    assert.deepEqual([fx.board.shot(m.shots[0].id).device, fx.board.shot(m.shots[0].id).version], ["@member", 1]);
    assert.deepEqual(olds.map((s) => [fx.board.shot(s.id).screenId, fx.board.shot(s.id).version]), [["dashboard.removed", 1], ["dashboard.removed", 2], ["dashboard.removed", 3]]);
    const rows = fx.ctx.db.prepare("SELECT id, removed_at, version_seq FROM screens WHERE project_id = ? AND id LIKE 'dashboard%' ORDER BY id").all(id) as { id: string; removed_at: string | null; version_seq: number }[];
    assert.deepEqual(rows.map((r) => [r.id, r.removed_at !== null, r.version_seq]), [["dashboard", false, 1], ["dashboard.removed", true, 3]]);
    // The new flow takes the merged screen: its current shot is the owner's, and the next capture is v2.
    const merged: DiscoveredFlow = { ...before, variantRoles: ["owner", "member"] };
    await fx.board.syncFlows(id, [merged]);
    const screen = (await fx.board.board(id)).screens.find((s) => s.id === "dashboard");
    assert.equal(screen?.current?.id, o.shots[0].id);
    editInputs(fx, 20);
    assert.equal((await ingest(fx, merged.path, [{ name: "dashboard", path: pngFile(GREEN, 7, 7) }])).shots[0].version, 2);
    // Twice is once.
    assert.deepEqual(fx.board.mergeRoleScreens(id, { into: "dashboard", members: [{ screenId: "owner-dashboard", role: "owner" }, { screenId: "member-dashboard", role: "member" }], reason: "same name" }).moved, []);
  } finally {
    fx.cleanup();
  }
});

test("merging after the new flow's sync made the merged screen: the base member's history goes in under plain keys", async () => {
  const fx = await createBoardFixture({}, CONFIG);
  try {
    const owner: DiscoveredFlow = { path: "e2e/owner-dashboard.spec.ts", app: "web", name: "Owner", watch: [], roles: ["owner"], screens: [{ name: "owner-dashboard", screenId: "owner-dashboard", via: null }] };
    const member: DiscoveredFlow = { path: "e2e/member-dashboard.spec.ts", app: "web", name: "Member", watch: [], roles: ["member"], screens: [{ name: "member-dashboard", screenId: "member-dashboard", via: null }] };
    const merged: DiscoveredFlow = { path: "e2e/dashboard.spec.ts", app: "web", name: "Dashboard", watch: [], roles: ["owner"], variantRoles: ["owner", "member"], screens: [{ name: "dashboard", screenId: "dashboard", via: null }] };
    const id = fx.project.id;
    await fx.board.syncFlows(id, [owner, member]);
    const o = await ingest(fx, owner.path, [{ name: "owner-dashboard", path: pngFile(RED) }]);
    const m = await ingest(fx, member.path, [{ name: "member-dashboard", path: pngFile(BLUE) }]);
    // The task's flows are in: the role flows are gone and the merged flow's screen exists, empty.
    await fx.board.syncFlows(id, [merged]);

    const result = fx.board.mergeRoleScreens(id, { into: "dashboard", members: [{ screenId: "owner-dashboard", role: "owner" }, { screenId: "member-dashboard", role: "member" }], reason: "same name" });
    assert.deepEqual(result.moved.map((x) => [x.screenId, x.shots]), [["owner-dashboard", 1], ["member-dashboard", 1]]);
    assert.deepEqual([fx.board.shot(o.shots[0].id).screenId, fx.board.shot(o.shots[0].id).device, fx.board.shot(o.shots[0].id).version], ["dashboard", "", 1]);
    assert.deepEqual([fx.board.shot(m.shots[0].id).device, fx.board.shot(m.shots[0].id).version], ["@member", 1]);
    const screen = (await fx.board.board(id)).screens.find((s) => s.id === "dashboard");
    assert.equal(screen?.current?.id, o.shots[0].id);
    assert.equal(screen?.devices["@member"].current?.id, m.shots[0].id);
    assert.deepEqual(screen?.variants, { base: "owner", primary: "owner", ticked: ["owner", "member"], edited: false });
    assert.deepEqual(screen?.aliases, ["owner-dashboard", "member-dashboard"]);
    // The next capture continues the plain history.
    editInputs(fx, 4);
    const next = await ingest(fx, merged.path, [{ name: "dashboard", path: pngFile(GREEN) }]);
    assert.equal(next.shots[0].version, 2);
  } finally {
    fx.cleanup();
  }
});

test("the badges speak for the key the card shows first: the primary role on the primary device", async () => {
  const fx = await createBoardFixture({}, CONFIG);
  try {
    const id = fx.project.id;
    await fx.board.syncFlows(id, [BILLING]);
    saveAccount(CONFIG, accountsFile(fx.ctx.home, id), "member", { email: "m@x.dev", password: "member-pw" });
    // Admin's view was captured before roles were set; then the owner shows member only, and member is captured.
    await ingest(fx, BILLING.path, [{ name: "billing", path: pngFile(RED) }]);
    fx.board.setScreenRoles(id, "billing", { roles: ["member"], primaryRole: "member" });
    editInputs(fx, 2);
    await ingest(fx, BILLING.path, [{ name: "billing", path: pngFile(BLUE) }], { role: "member" });
    const screen = (await fx.board.board(id)).screens.find((s) => s.id === "billing");
    assert.equal(screen?.badges.includes("stale"), false, "member's shot is fresh: no Stale chip on a card that shows member");
    assert.deepEqual(screen?.staleBecause, []);
    assert.equal(screen?.primaryStale, true, "admin's view (key \"\") is stale all the same");
    assert.equal(screen?.devices["@member"]?.stale, false);
    // Back to the flow's own role: the badges are key ""'s again, and primaryStale is not needed.
    fx.board.setScreenRoles(id, "billing", { roles: null, primaryRole: null });
    const plain = (await fx.board.board(id)).screens.find((s) => s.id === "billing");
    assert.equal(plain?.badges.includes("stale"), true);
    assert.equal(plain?.primaryStale, undefined);
  } finally {
    fx.cleanup();
  }
});

test("an unexpected change of the flow's own role links to it by name when the card shows another role first", async () => {
  const fx = await createBoardFixture({}, CONFIG);
  try {
    const id = fx.project.id;
    await fx.board.syncFlows(id, [BILLING]);
    saveAccount(CONFIG, accountsFile(fx.ctx.home, id), "member", { email: "m@x.dev", password: "member-pw" });
    fx.board.setScreenRoles(id, "billing", { roles: ["admin", "member"], primaryRole: "member" });
    const links: string[] = [];
    (fx.ctx.services as unknown as { notify: { notify: (n: { link?: string }) => unknown } }).notify = { notify: (n) => links.push(n.link ?? "") };
    await ingest(fx, BILLING.path, [{ name: "billing", path: pngFile(RED) }], { trigger: "commit" });
    editInputs(fx, 2);
    const changed = await ingest(fx, BILLING.path, [{ name: "billing", path: pngFile(GREEN) }], { trigger: "commit" });
    assert.equal(changed.shots[0].unexpected, true);
    assert.deepEqual(links, [`/p/${encodeURIComponent(fx.project.slug)}/board?screen=billing&v=2&device=%40admin`], "not the viewer's default (member)");
  } finally {
    fx.cleanup();
  }
});

test("routes and MCP: the owner sets a screen's roles (400 on bad input) and lists merges; get_screen shows the variants", async () => {
  const fx = await createBoardFixture({}, CONFIG);
  try {
    await fx.board.syncFlows(fx.project.id, [BILLING]);
    saveAccount(CONFIG, accountsFile(fx.ctx.home, fx.project.id), "member", { email: "m@x.dev", password: "member-pw" });
    await ingest(fx, BILLING.path, [{ name: "billing", path: pngFile(RED) }]);
    await ingest(fx, BILLING.path, [{ name: "billing", path: pngFile(BLUE), access: "none" }], { role: "member" });
    const projects = fx.ctx.services.projects as ProjectsServiceImpl;
    const images = new ImageStore(fx.ctx.home);
    const router = new FakeRouter();
    registerBoardRoutes(router, { ctx: fx.ctx, projects, git: fx.git, board: fx.board, images });
    const route = (method: string, path: string) => router.routes.find((r) => r.method === method && r.path === path);
    const put = route("PUT", "/api/p/:project/screens/:screen/roles");
    const merges = route("GET", "/api/p/:project/role-merges");
    assert.equal(put?.access, "owner");
    assert.equal(merges?.access, "owner");
    const fixture = { ctx: fx.ctx } as unknown as Fixture;
    const call = (body: unknown) => put?.handler(requestCtx(fixture, { viewer: OWNER_VIEWER, params: { project: fx.project.id, screen: "billing" }, body }));
    const saved = (await call({ roles: ["admin", "member"], primaryRole: "member" })) as { roles: string[]; primaryRole: string };
    assert.deepEqual([saved.roles, saved.primaryRole], [["admin", "member"], "member"]);
    await rejectsWith(Promise.resolve().then(() => call({ roles: "admin", primaryRole: null })), 400);
    await rejectsWith(Promise.resolve().then(() => call({ roles: [1], primaryRole: null })), 400);
    await rejectsWith(Promise.resolve().then(() => call({ roles: null, primaryRole: 3 })), 400);
    assert.deepEqual(await merges?.handler(requestCtx(fixture, { viewer: OWNER_VIEWER, params: { project: fx.project.id } })), []);

    const mcp = new FakeMcp();
    registerBoardMcp(mcp, { ctx: fx.ctx, projects, board: fx.board, images });
    const mc = mcpCall({ ctx: fx.ctx, projectId: fx.project.id } as unknown as Fixture);
    const got = await mcp.tools.get("get_screen")?.handler({ screen: "billing", include_image: false }, mc);
    const data = got?.structuredContent as { variants: unknown; devices: Record<string, { noAccess?: boolean }> };
    assert.deepEqual(data.variants, { base: "admin", primary: "member", ticked: ["member", "admin"], edited: true, captured: ["desktop as admin", "desktop as member"], noAccess: ["desktop as member"] });
    assert.equal(data.devices["desktop as member"].noAccess, true);
    const asMember = await mcp.tools.get("get_screen")?.handler({ screen: "billing", role: "member", include_image: false }, mc);
    assert.equal((asMember?.structuredContent as { device: string }).device, "desktop as member");
    assert.equal((asMember?.structuredContent as { current: { noAccess?: boolean } }).current.noAccess, true);
    const set = await mcp.tools.get("set_screen_roles")?.handler({ screen: "billing", roles: null }, mc);
    assert.equal(set?.isError, undefined);
    assert.deepEqual((set?.structuredContent as { roles: unknown; variants: { ticked: string[] } }).variants.ticked, ["admin", "member"]);
    const bad = await mcp.tools.get("set_screen_roles")?.handler({ screen: "billing", roles: ["nobody"] }, mc);
    assert.equal(bad?.isError, true);
  } finally {
    fx.cleanup();
  }
});

test("sync keeps a flow's proposed roles (its vibeboard-roles header) and follows edits of it", async () => {
  const fx = await createBoardFixture({}, CONFIG);
  try {
    await fx.board.syncFlows(fx.project.id, [BILLING]);
    assert.deepEqual(fx.board.flows(fx.project.id).find((f) => f.id === BILLING.path)?.variantRoles, ["admin", "member"]);
    await fx.board.syncFlows(fx.project.id, [{ ...BILLING, variantRoles: ["admin", "member", "viewer"] }]);
    assert.deepEqual(fx.board.flows(fx.project.id).find((f) => f.id === BILLING.path)?.variantRoles, ["admin", "member", "viewer"]);
    assert.deepEqual((await fx.board.board(fx.project.id)).screens.find((s) => s.id === "billing")?.variants?.ticked, ["admin", "member", "viewer"]);
    await fx.board.syncFlows(fx.project.id, [{ ...BILLING, variantRoles: undefined }]);
    assert.deepEqual(fx.board.flows(fx.project.id).find((f) => f.id === BILLING.path)?.variantRoles, []);
    assert.deepEqual((await fx.board.board(fx.project.id)).screens.find((s) => s.id === "billing")?.variants?.ticked, ["admin"]);
  } finally {
    fx.cleanup();
  }
});
