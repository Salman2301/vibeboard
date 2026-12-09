// The board's devices (web/src/board/devices.ts): ?devices= parsing and order (desktop → tablet → mobile),
// the device columns a card gets, the default view (each app's primary device), and comment links.
import assert from "node:assert/strict";
import { test } from "node:test";
import type { AppInfo, BoardScreen, Shot } from "../../../src/shared/types.ts";
import {
  appDeviceIds,
  boardDevices,
  columnShot,
  columnsFor,
  defaultDevices,
  deviceLabel,
  formatDevices,
  idOfStored,
  isPrimaryOnly,
  orderDevices,
  parseDevices,
  partlyShown,
  primaryDevice,
  screenOn,
  storedOf,
  toggleDevice,
  unexpectedOn,
  withDevice,
} from "../../../web/src/board/devices.ts";

const web: AppInfo = { id: "web", title: "Web", platform: "web", runner: "playwright", devices: ["desktop", "tablet", "mobile"] };
const plain: AppInfo = { id: "site", title: "Site", platform: "web", runner: "playwright" };
const ios: AppInfo = { id: "ios", title: "iOS", platform: "ios", runner: "maestro" };
const kiosk: AppInfo = { id: "kiosk", title: "Kiosk", platform: "web", runner: "playwright", devices: ["mobile", "kiosk", "desktop"] };

test("devices are ordered desktop → tablet → mobile, custom ones after in their own order", () => {
  assert.deepEqual(orderDevices(["mobile", "desktop", "tablet"]), ["desktop", "tablet", "mobile"]);
  assert.deepEqual(orderDevices(["watch", "mobile", "kiosk", "desktop", "mobile"]), ["desktop", "mobile", "watch", "kiosk"]);
  assert.deepEqual(boardDevices([web, kiosk, ios]), ["desktop", "tablet", "mobile", "kiosk"]);
});

test("?devices= keeps the known devices in board order; nothing known is the default", () => {
  const known = boardDevices([web]);
  assert.deepEqual(parseDevices("mobile,desktop", known), ["desktop", "mobile"]);
  assert.deepEqual(parseDevices(" Mobile , mobile,tv", known), ["mobile"]);
  assert.equal(parseDevices("tv", known), null);
  assert.equal(parseDevices("", known), null);
  assert.equal(parseDevices(null, known), null);
});

test("the default is each app's primary device, and it leaves the URL alone", () => {
  assert.equal(primaryDevice(web), "desktop");
  assert.equal(primaryDevice(plain), "desktop", "a Playwright app without devices is desktop");
  assert.equal(primaryDevice(ios), null);
  assert.equal(primaryDevice(kiosk), "mobile");
  assert.deepEqual(appDeviceIds(ios), []);
  assert.deepEqual(defaultDevices([web, ios, kiosk]), ["desktop", "mobile"]);
  assert.equal(formatDevices(["desktop"], [web]), null);
  assert.equal(formatDevices(["mobile", "desktop"], [web]), "desktop,mobile");
  assert.equal(formatDevices([], [web]), null);
});

test("toggling never unchecks the last device", () => {
  assert.deepEqual(toggleDevice(["desktop"], "mobile"), ["desktop", "mobile"]);
  assert.deepEqual(toggleDevice(["desktop", "mobile"], "desktop"), ["mobile"]);
  assert.deepEqual(toggleDevice(["mobile"], "mobile"), ["mobile"]);
  assert.deepEqual(toggleDevice(["mobile"], "tablet"), ["tablet", "mobile"]);
});

test("a card shows the checked devices its app has, else its primary device", () => {
  assert.deepEqual(columnsFor(web, null), [{ id: "desktop", stored: "" }]);
  assert.deepEqual(columnsFor(web, ["mobile", "desktop"]), [
    { id: "desktop", stored: "" },
    { id: "mobile", stored: "mobile" },
  ]);
  assert.deepEqual(columnsFor(web, ["mobile"]), [{ id: "mobile", stored: "mobile" }]);
  assert.deepEqual(columnsFor(ios, ["mobile"]), [{ id: null, stored: "" }], "apps without devices keep their one shot");
  assert.deepEqual(columnsFor(plain, ["tablet"]), [{ id: "desktop", stored: "" }]);
  // The primary device of this app is mobile: stored as "".
  assert.deepEqual(columnsFor(kiosk, ["desktop", "mobile"]), [
    { id: "desktop", stored: "desktop" },
    { id: "mobile", stored: "" },
  ]);
  assert.equal(storedOf(kiosk, "mobile"), "");
  assert.equal(idOfStored(kiosk, ""), "mobile");
  assert.equal(idOfStored(kiosk, "kiosk"), "kiosk");
});

test("only the primary-only view keeps saved positions", () => {
  assert.equal(isPrimaryOnly([web, ios], null), true);
  assert.equal(isPrimaryOnly([web, ios], ["desktop"]), true);
  assert.equal(isPrimaryOnly([web, ios], ["desktop", "mobile"]), false);
  assert.equal(isPrimaryOnly([web], ["mobile"]), false);
  assert.equal(isPrimaryOnly([plain, ios], ["mobile"]), true, "no app has a mobile device: nothing changes");
});

test("a comment on a device that is not shown adds it to the checked devices", () => {
  assert.equal(withDevice(null, [web], web, ""), null);
  assert.deepEqual(withDevice(null, [web], web, "mobile"), ["desktop", "mobile"]);
  assert.deepEqual(withDevice(["tablet"], [web], web, "mobile"), ["tablet", "mobile"]);
  assert.deepEqual(withDevice(["mobile"], [web], web, ""), ["desktop", "mobile"]);
  assert.equal(withDevice(["desktop", "mobile"], [web], web, "mobile"), null);
  assert.equal(withDevice(null, [web], web, "watch"), null, "a device the app no longer has");
});

test("a pin started on a device the card does not show checks it, so the draft has its column", () => {
  // The version viewer switched to Mobile on a desktop-only board: the draft pin is on "mobile".
  const apps = [web, ios];
  const next = withDevice(["desktop"], apps, web, "mobile");
  assert.deepEqual(next, ["desktop", "mobile"]);
  const shown = parseDevices(formatDevices(next!, apps), boardDevices(apps));
  assert.deepEqual(columnsFor(web, shown).map((c) => c.stored), ["", "mobile"]);
  // A pin on a shown column (the board's own, the default view's primary) changes nothing.
  assert.equal(withDevice(["desktop"], apps, web, ""), null);
  assert.equal(withDevice(null, apps, ios, ""), null, "an app without devices has its one column");
});

test("a screen on a device: the primary's fields or its devices entry", () => {
  const shot = { id: "s1" } as Shot;
  const mobile = { id: "s2" } as Shot;
  const screen = { current: shot, versions: 3, candidates: [], badges: ["stale"], devices: { mobile: { current: mobile, versions: 1, candidates: [], stale: false } } } as unknown as BoardScreen;
  assert.deepEqual(screenOn(screen, ""), { current: shot, versions: 3, candidates: [], stale: true });
  assert.equal(screenOn(screen, "mobile")?.current, mobile);
  assert.equal(screenOn(screen, "tablet"), null);
  assert.equal(deviceLabel("mobile"), "Mobile");
  assert.equal(deviceLabel("kiosk"), "Kiosk");
  assert.equal(deviceLabel(null), "");
});

// A desktop-primary app beside a mobile-primary app that also has desktop: the default (each app's primary)
// is desktop + mobile on the board, but checking both shows two columns on the second app.
const phoneFirst: AppInfo = { id: "m", title: "Mobile site", platform: "web", runner: "playwright", devices: ["mobile", "desktop"] };

test("on a mixed board, checking the default devices on every app is a view of its own", () => {
  const apps = [plain, phoneFirst];
  assert.deepEqual(defaultDevices(apps), ["desktop", "mobile"]);
  assert.deepEqual(columnsFor(phoneFirst, null), [{ id: "mobile", stored: "" }]);
  assert.deepEqual(columnsFor(phoneFirst, ["desktop", "mobile"]), [
    { id: "desktop", stored: "desktop" },
    { id: "mobile", stored: "" },
  ]);
  assert.equal(formatDevices(["desktop", "mobile"], apps), "desktop,mobile");
  assert.deepEqual(parseDevices(formatDevices(["mobile", "desktop"], apps), boardDevices(apps)), ["desktop", "mobile"]);
  assert.equal(formatDevices(["mobile"], [phoneFirst]), null, "one app on its primary device is the default");
  assert.equal(formatDevices(["desktop"], apps), "desktop", "the mobile-first app shows desktop");
  assert.equal(isPrimaryOnly(apps, ["desktop", "mobile"]), false);
});

test("on a mixed board, the default view marks the devices an app has but does not show", () => {
  const apps = [plain, phoneFirst];
  assert.deepEqual(partlyShown(apps, null), ["desktop"], "the mobile-first app has desktop but shows mobile");
  assert.deepEqual(partlyShown(apps, ["desktop", "mobile"]), [], "a checked list shows on every app that has it");
  assert.deepEqual(partlyShown([web, ios], null), []);
  assert.deepEqual(partlyShown([web, kiosk], null), ["desktop", "mobile"]);
  // Toggling from the default: unchecking mobile shows desktop on both; checking it again shows both on the second.
  assert.equal(formatDevices(toggleDevice(defaultDevices(apps), "mobile"), apps), "desktop");
  assert.equal(formatDevices(toggleDevice(["desktop"], "mobile"), apps), "desktop,mobile");
  assert.equal(formatDevices(toggleDevice(defaultDevices(apps), "desktop"), apps), null, "mobile alone: each app's primary again");
});

test("on a mixed board, a comment on the second device of a mobile-first app shows it in the link", () => {
  const apps = [plain, phoneFirst];
  const next = withDevice(null, apps, phoneFirst, "desktop");
  assert.deepEqual(next, ["desktop", "mobile"]);
  assert.equal(formatDevices(next!, apps), "desktop,mobile");
  assert.ok(columnsFor(phoneFirst, parseDevices(formatDevices(next!, apps), boardDevices(apps))).some((c) => c.stored === "desktop"));
  assert.equal(withDevice(null, apps, phoneFirst, ""), null, "its primary shows already");
  assert.equal(withDevice(null, apps, plain, ""), null);
});


test("on a work page every device column shows the card's side; a device without a before shows nothing", () => {
  const before = { id: "b" } as Shot;
  const after = { id: "a" } as Shot;
  const mBefore = { id: "mb" } as Shot;
  const mAfter = { id: "ma" } as Shot;
  const screen = {
    current: after,
    before,
    versions: 2,
    candidates: [],
    badges: [],
    devices: { mobile: { current: mAfter, versions: 1, candidates: [], stale: false, before: mBefore }, tablet: { current: { id: "ta" } as Shot, versions: 1, candidates: [], stale: false, before: null } },
  } as unknown as BoardScreen;
  assert.equal(columnShot(screen, "", "before"), before);
  assert.equal(columnShot(screen, "mobile", "before"), mBefore);
  assert.equal(columnShot(screen, "tablet", "before"), null);
  assert.equal(columnShot(screen, "mobile", "after"), mAfter);
  assert.equal(columnShot(screen, "mobile", null), mAfter);
  assert.equal(columnShot(screen, "", null), after);
  assert.equal(columnShot(screen, "kiosk", "after"), null);
});

test("an unexpected change waits for the owner's call on each device: the primary by its badge, others by their current shot", () => {
  const primary = { id: "p", unexpected: true, intended: null } as Shot;
  const open = { id: "m", unexpected: true, intended: null } as Shot;
  const called = { id: "t", unexpected: true, intended: false } as Shot;
  const screen = {
    current: primary,
    badges: ["unexpected"],
    devices: { mobile: { current: open, versions: 2, candidates: [], stale: false }, tablet: { current: called, versions: 2, candidates: [], stale: false }, desktop: { current: null, versions: 0, candidates: [], stale: false } },
  } as unknown as BoardScreen;
  assert.equal(unexpectedOn(screen, ""), primary);
  assert.equal(unexpectedOn(screen, "mobile"), open);
  assert.equal(unexpectedOn(screen, "tablet"), null, "sent to T3 already");
  assert.equal(unexpectedOn(screen, "desktop"), null);
  assert.equal(unexpectedOn({ ...screen, badges: [] }, ""), null, "the primary's call clears its badge");
});
