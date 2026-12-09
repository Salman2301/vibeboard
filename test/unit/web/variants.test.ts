// Role variants on the board (web/src/board/variants.ts and the variant-aware bits of devices.ts, geometry.ts and
// menus.ts): the key of a (device, role) pair, the card's role switcher, the viewer's two switchers, why a pair
// has no shot, labels that never show a raw "@member", the roles editor's rules and the merge suggestion.
import assert from "node:assert/strict";
import { test } from "node:test";
import type { AppInfo, BoardScreen, RoleMerge, ScreenDevice, ScreenRoles, Shot } from "../../../src/shared/types.ts";
import { deviceLabel, idOfStored, storedOf, withDevice } from "../../../web/src/board/devices.ts";
import { colOf, screenGeo, type ShotGeo } from "../../../web/src/board/geometry.ts";
import { screenActions } from "../../../web/src/board/menus.ts";
import {
  NOT_CAPTURED,
  OTHER_DEVICES,
  defaultKey,
  editorRoles,
  hasRoleSwitch,
  KEPT_FOR_COMMENTS,
  OWN_ROLE,
  rolesDraft,
  signsInTo,
  strayRoles,
  keyForRole,
  keyOn,
  keyParam,
  mergeId,
  mergeText,
  missingWhy,
  noAccessTitle,
  pairOf,
  roleChoices,
  roleName,
  roleOfKey,
  rolesChanged,
  rolesInput,
  shotAt,
  shownRole,
  toggleTick,
  variantGrid,
  variantLabel,
  viewerKey,
} from "../../../web/src/board/variants.ts";

const web: AppInfo = { id: "web", title: "Web", platform: "web", runner: "playwright", devices: ["desktop", "tablet", "mobile"] };
const ios: AppInfo = { id: "ios", title: "iOS", platform: "ios", runner: "maestro" };

/** Owner flow signs in as owner; member and admin ticked too; owner is the primary. */
const roles: ScreenRoles = { base: "owner", primary: "owner", ticked: ["owner", "member", "admin"], edited: false };

function shot(device: string, extra: Partial<Shot> = {}): Shot {
  return { id: `s-${device || "primary"}`, device, width: 1440, height: 900, access: null, ...extra } as Shot;
}

function on(s: Shot | null): ScreenDevice {
  return { current: s, versions: s ? 1 : 0, candidates: [], stale: false };
}

/** A screen with shots under these keys; `variants` null: no role variants. */
function screen(devices: Record<string, Shot | null>, variants: ScreenRoles | null = roles): Pick<BoardScreen, "current" | "before" | "devices" | "variants"> {
  const { "": primary = null, ...rest } = devices;
  return { current: primary, devices: Object.fromEntries(Object.entries(rest).map(([k, s]) => [k, on(s)])), variants: variants ?? undefined };
}

test("a (device, role) pair's key: no suffix for the flow's own role, the device part stays the device", () => {
  assert.equal(keyOn("", "owner", roles), "");
  assert.equal(keyOn("", "member", roles), "@member");
  assert.equal(keyOn("tablet", "member", roles), "tablet@member");
  assert.equal(keyOn("tablet", null, roles), "tablet");
  // Screens without variants: the device, and a role's key stays its own (comments pinned on it before the flow lost its variants).
  assert.equal(keyOn("tablet", null, undefined), "tablet");
  assert.equal(keyOn("tablet", OWN_ROLE, undefined), "tablet");
  assert.equal(keyOn("tablet", "member", undefined), "tablet@member");
  assert.equal(roleOfKey("@member", roles), "member");
  assert.equal(roleOfKey("tablet", roles), "owner");
  assert.equal(roleOfKey("tablet", undefined), null);
});

test("the default is the primary role on the primary device", () => {
  assert.equal(defaultKey(undefined), "");
  assert.equal(defaultKey(roles), "");
  assert.equal(defaultKey({ ...roles, primary: "member" }), "@member");
});

test("a card shows the role picked on it while it is ticked, else the primary", () => {
  assert.equal(shownRole(undefined, "member"), null);
  assert.equal(shownRole(roles, undefined), "owner");
  assert.equal(shownRole(roles, "member"), "member");
  assert.equal(shownRole(roles, "guest"), "owner");
  assert.equal(shownRole({ ...roles, ticked: ["owner"] }, "member"), "owner");
});

test("the switcher shows with two or more ticked roles only", () => {
  assert.equal(hasRoleSwitch(undefined), false);
  assert.equal(hasRoleSwitch({ ...roles, ticked: ["owner"] }), false);
  assert.equal(hasRoleSwitch(roles), true);
});

test("other devices run only the primary role: those pairs say so, anything else is not captured yet", () => {
  assert.equal(missingWhy("tablet", "member", roles), OTHER_DEVICES);
  assert.equal(missingWhy("", "member", roles), NOT_CAPTURED);
  assert.equal(missingWhy("tablet", "owner", roles), NOT_CAPTURED);
  // The primary moved to member: the flow's own role on another device is never captured either.
  assert.equal(missingWhy("tablet", null, { ...roles, primary: "member" }), OTHER_DEVICES);
  assert.equal(missingWhy("tablet", "member", undefined), NOT_CAPTURED);
});

test("the card's role switcher: ticked roles primary first, greyed out when no shown column has a shot", () => {
  const s = screen({ "": shot(""), "@member": shot("@member", { access: "none" }), tablet: shot("tablet") });
  const choices = roleChoices(s, ["", "tablet"], [{ id: "member", title: "Team member" }]);
  assert.deepEqual(
    choices.map((c) => [c.role, c.title, c.captured, c.why, c.noAccess]),
    [
      ["owner", "Owner", true, null, false],
      ["member", "Team member", true, null, true],
      ["admin", "Admin", false, NOT_CAPTURED, false],
    ],
  );
  // Only the tablet column shown: member runs on the primary device only.
  const tabletOnly = roleChoices(s, ["tablet"]);
  assert.deepEqual(
    tabletOnly.map((c) => [c.role, c.captured, c.why]),
    [
      ["owner", true, null],
      ["member", false, OTHER_DEVICES],
      ["admin", false, OTHER_DEVICES],
    ],
  );
  assert.deepEqual(roleChoices(screen({ "": shot("") }, { ...roles, ticked: ["owner"] }), [""]), []);
  assert.deepEqual(roleChoices(screen({ "": shot("") }, null), [""]), []);
});

test("the shot of a key: current, else a work page's before", () => {
  const before = shot("tablet", { id: "before" });
  const s = { current: null, before: null, devices: { tablet: { ...on(null), before } } };
  assert.equal(shotAt(s, "tablet")?.id, "before");
  assert.equal(shotAt(s, ""), null);
  assert.equal(shotAt(s, "@member"), null);
});

test("the viewer's grid: devices primary first, roles ticked then captured ones no longer ticked", () => {
  const grid = variantGrid(["", "mobile", "tablet", "@member", "@guest"], roles);
  assert.deepEqual(grid.devices, ["", "tablet", "mobile"]);
  assert.deepEqual(grid.roles, ["owner", "member", "admin", "guest"]);
  assert.deepEqual(variantGrid(["", "tablet"], undefined).roles, []);
  // A pair with no captures is greyed out with the reason.
  assert.deepEqual(pairOf(grid, "tablet", "member", roles), { key: "tablet@member", device: "tablet", role: "member", why: OTHER_DEVICES });
  assert.deepEqual(pairOf(grid, "", "member", roles), { key: "@member", device: "", role: "member", why: null });
  assert.equal(pairOf(grid, "", "admin", roles).why, NOT_CAPTURED);
});

test("switching role keeps the device when the role has it, else lands on its first device", () => {
  const grid = variantGrid(["", "tablet", "@member"], roles);
  assert.equal(keyForRole(grid, "member", "tablet", roles), "@member");
  assert.equal(keyForRole(grid, "owner", "tablet", roles), "tablet");
  assert.equal(keyForRole(grid, "admin", "tablet", roles), "@admin");
});

test("?device= in the viewer: a captured key in any spelling, else the default, else the primary", () => {
  const member = { ...roles, primary: "member" };
  const grid = variantGrid(["", "@member", "tablet@member"], member);
  assert.equal(viewerKey("tablet@member", grid, member), "tablet@member");
  assert.equal(viewerKey(null, grid, member), "@member");
  assert.equal(viewerKey("watch", grid, member), "@member");
  // The flow's own role on the primary device, spelled with its role so the link does not open the default.
  assert.equal(viewerKey("@owner", grid, member), "");
  assert.equal(keyParam("", member), "@owner");
  assert.equal(keyParam("", roles), null);
  assert.equal(keyParam("tablet@member", member), "tablet@member");
  assert.equal(viewerKey(keyParam("", member), grid, member), "");
  // No variants: as before roles.
  const plain = variantGrid(["", "tablet"], undefined);
  assert.equal(viewerKey("tablet", plain, undefined), "tablet");
  assert.equal(viewerKey(null, plain, undefined), "");
});

test("device labels never show a raw variant key", () => {
  assert.equal(deviceLabel("tablet"), "Tablet");
  assert.equal(deviceLabel("tablet@member"), "Tablet · as member");
  assert.equal(deviceLabel("@member"), "as member");
  assert.equal(deviceLabel(idOfStored(web, "@member")), "Desktop · as member");
  assert.equal(deviceLabel(idOfStored(ios, "@member")), "as member");
  assert.equal(idOfStored(web, ""), "desktop");
  assert.equal(idOfStored(web, "tablet@member"), "tablet@member");
  assert.equal(storedOf(web, "desktop@member"), "@member");
  assert.equal(storedOf(web, "tablet@member"), "tablet@member");
  assert.equal(storedOf(web, "desktop"), "");
});

test("a role variant's comment shows in its device's column", () => {
  // The primary device is shown already: nothing to check.
  assert.equal(withDevice(null, [web], web, "@member"), null);
  // Its tablet: the tablet gets checked.
  assert.deepEqual(withDevice(null, [web], web, "tablet@member"), ["desktop", "tablet"]);
  const geo = { cols: [{ stored: "" }, { stored: "tablet" }] } as unknown as ShotGeo;
  assert.equal(colOf(geo, "tablet@member").stored, "tablet");
  assert.equal(colOf(geo, "@member").stored, "");
});

test("a card is sized by the role it shows (default the primary), a pair never captured by the primary's", () => {
  const tall = shot("@member", { width: 390, height: 2400 });
  const base = shot("", { width: 390, height: 844 });
  const cols = [{ id: null, stored: "" }];
  const s = screen({ "": base, "@member": tall });
  assert.deepEqual(screenGeo(s, ios, cols).natural, { w: 390, h: 844 });
  assert.deepEqual(screenGeo(s, ios, cols, { role: "member" }).natural, { w: 390, h: 2400 });
  assert.deepEqual(screenGeo(screen({ "": base, "@member": tall }, { ...roles, primary: "member" }), ios, cols).natural, { w: 390, h: 2400 });
  // Not captured as admin: the primary role's size.
  assert.deepEqual(screenGeo(s, ios, cols, { role: "admin" }).natural, { w: 390, h: 844 });
  // The primary role not captured yet: the flow's own role's shot.
  assert.deepEqual(screenGeo(screen({ "": base }, { ...roles, primary: "member" }), ios, cols).natural, { w: 390, h: 844 });
});

test("role names, variant labels and the no-access explanation", () => {
  assert.equal(roleName("org-admin"), "Org admin");
  const titles = [{ id: "member", title: "Team member" }];
  assert.equal(variantLabel("@member", web, roles, titles), "Desktop · as Team member");
  // A screen with a role switcher names the role of a plain key too; one without, the device only.
  assert.equal(variantLabel("tablet", web, roles), "Tablet · as Owner");
  assert.equal(variantLabel("tablet", web, { ...roles, ticked: ["owner"] }), "Tablet");
  assert.equal(variantLabel("", ios, undefined), "");
  assert.equal(variantLabel("@member", ios, roles), "As Member");
  assert.equal(roleName("member", [{ id: "member", title: "Team member" }]), "Team member");
  assert.equal(noAccessTitle("Member"), "Signed in as Member, this screen is not reachable: this is what they see instead.");
});

test("the roles editor: accounts first, the last tick stays, the primary follows the ticks", () => {
  const accounts = [{ id: "member" }, { id: "admin", apps: [] }, { id: "owner", apps: ["web"] }];
  const list = editorRoles(accounts, { ...roles, ticked: ["owner", "guest"] }, "web");
  assert.deepEqual(list, ["member", "admin", "owner", "guest"]);
  // An account limited to another app is left out (the board refuses it), unless it is ticked already.
  const ops = [...accounts, { id: "ops", apps: ["web"] }];
  assert.deepEqual(editorRoles(ops, roles, "ios"), ["member", "admin", "owner"], "owner stays: it is the base");
  assert.deepEqual(editorRoles(ops, { ...roles, ticked: ["owner", "ops"] }, "ios"), ["member", "admin", "owner", "ops"]);
  assert.equal(signsInTo({ apps: ["web"] }, "ios"), false);
  assert.equal(signsInTo({ apps: [] }, "ios"), true);
  let d = { ticked: ["owner"], primary: "owner" };
  // The last ticked role can't be unticked.
  assert.deepEqual(toggleTick(d, "owner", list), d);
  d = toggleTick(d, "member", list);
  assert.deepEqual(d, { ticked: ["member", "owner"], primary: "owner" });
  // Unticking the primary hands it to the first one left.
  assert.deepEqual(toggleTick(d, "owner", list), { ticked: ["member"], primary: "member" });
  // Save: the primary is null when it is the flow's own role.
  assert.deepEqual(rolesInput({ ticked: ["member", "owner"], primary: "owner" }, roles), { roles: ["member", "owner"], primaryRole: null });
  assert.deepEqual(rolesInput({ ticked: ["member", "owner"], primary: "member" }, roles), { roles: ["member", "owner"], primaryRole: "member" });
  assert.equal(rolesChanged({ ticked: ["admin", "member", "owner"], primary: "owner" }, roles), false);
  assert.equal(rolesChanged({ ticked: ["member", "owner"], primary: "owner" }, roles), true);
  assert.equal(rolesChanged({ ticked: ["owner", "member", "admin"], primary: "member" }, roles), true);
  // A primary with no sign-in: the board shows the base first, the editor starts from the owner's pick.
  const unsigned: ScreenRoles = { base: "owner", primary: "owner", ticked: ["member"], edited: true, primaryNoSignIn: "member" };
  assert.deepEqual(rolesDraft(unsigned), { ticked: ["member"], primary: "member" });
  assert.equal(rolesChanged(rolesDraft(unsigned), unsigned), false);
});

test("a primary with no sign-in: the card shows the base first and offers both", () => {
  const unsigned: ScreenRoles = { base: "owner", primary: "owner", ticked: ["member"], edited: true, primaryNoSignIn: "member" };
  assert.equal(hasRoleSwitch(unsigned), true);
  assert.equal(defaultKey(unsigned), "");
  const s = screen({ "": shot(""), "@member": shot("@member") }, unsigned);
  assert.deepEqual(roleChoices(s, [""]).map((c) => [c.role, c.captured]), [["owner", true], ["member", true]]);
});

test("roles with comments pinned on them stay reachable: unticked ones, and any once the flow has no variants", () => {
  // Owner and member ticked; a comment on guest's view (unticked since) and one on a plain key.
  assert.deepEqual(strayRoles(["", "@guest", "tablet@guest", "@member", null], roles), ["guest"]);
  assert.equal(shownRole(roles, "guest"), "owner", "not offered without its pins");
  assert.equal(shownRole(roles, "guest", ["guest"]), "guest");
  const s = screen({ "": shot(""), "@guest": shot("@guest") });
  const choices = roleChoices(s, [""], [], ["guest"]);
  assert.deepEqual(choices.map((c) => [c.role, c.captured, c.stray]), [["owner", true, false], ["member", false, false], ["admin", false, false], ["guest", true, true]]);
  // Not captured on the columns shown: still clickable, for its comments.
  assert.deepEqual(roleChoices(s, ["tablet"], [], ["guest"]).at(-1)?.why, KEPT_FOR_COMMENTS);
  // One ticked role and a stray one: a switcher of two.
  assert.deepEqual(roleChoices(screen({ "": shot("") }, { ...roles, ticked: ["owner"] }), [""], [], ["guest"]).map((c) => c.role), ["owner", "guest"]);

  // The flow no longer has variants (it signs in as two roles now): "@member" comments keep their key.
  assert.deepEqual(strayRoles(["", "@member", "tablet"], undefined), ["member"]);
  assert.equal(shownRole(undefined, "member", ["member"]), "member");
  assert.equal(shownRole(undefined, OWN_ROLE, ["member"]), null);
  const plain = screen({ "": shot(""), "@member": shot("@member") }, null);
  assert.deepEqual(roleChoices(plain, [""], [], ["member"]).map((c) => [c.role, c.title, c.captured]), [[OWN_ROLE, "Default", true], ["member", "Member", true]]);
  assert.deepEqual(roleChoices(plain, [""]), [], "no pins on a role: no switcher");
  // The viewer: such keys get a role switcher too, the flow's own first.
  const grid = variantGrid(["", "@member"], undefined);
  assert.deepEqual(grid.roles, [OWN_ROLE, "member"]);
  assert.equal(viewerKey("@member", grid, undefined), "@member");
  assert.equal(keyForRole(grid, OWN_ROLE, "", undefined), "");
  assert.equal(keyForRole(grid, "member", "", undefined), "@member");
});

test("Roles… is in the owner's screen menu of a screen with variants, never in time travel or for guests", () => {
  const owner = { owner: true, canComment: true, readOnly: false, onBoard: true, hasShot: true, hasMap: true, canCapture: true, variants: true };
  assert.deepEqual(screenActions(owner).slice(-4), ["|", "recapture", "roles", "hide"]);
  assert.ok(!screenActions({ ...owner, variants: false }).includes("roles"));
  assert.ok(!screenActions({ ...owner, readOnly: true }).includes("roles"));
  assert.ok(!screenActions({ ...owner, owner: false }).includes("roles"));
  assert.ok(!screenActions({ ...owner, onBoard: false }).includes("roles"));
});

test("a merge suggestion's wording and identity", () => {
  const m: RoleMerge = { into: "dashboard", members: [{ screenId: "owner-dashboard", role: "owner" }, { screenId: "member-dashboard", role: "member" }], reason: "same route /dashboard" };
  assert.equal(mergeText(m), "owner-dashboard and member-dashboard look like one screen");
  assert.equal(mergeText({ ...m, members: [...m.members, { screenId: "admin-dashboard", role: "admin" }] }), "owner-dashboard, member-dashboard and admin-dashboard look like one screen");
  // Same screens in another order: the same suggestion (dismissing it sticks).
  assert.equal(mergeId(m), mergeId({ ...m, members: [...m.members].reverse() }));
});
