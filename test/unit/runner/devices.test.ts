// Capture devices in the runner: the config's devices and capture blocks, what a run captures and tells the
// shot runtime (VIBEBOARD_CAPTURE), the devices a run was asked for, and a flow's health over its devices.
import assert from "node:assert/strict";
import { test } from "node:test";
import { validateConfig } from "../../../src/board/config-file.ts";
import { capturePlan, captureEnv, mergeDevices, runDevices, setRunDevices } from "../../../src/runner/devices.ts";
import { computeHealth, healthOf, type FlowResult } from "../../../src/runner/health.ts";
import { openTarget, setOpenTarget } from "../../../src/runner/open.ts";
import { SHOT_RUNTIME } from "../../../src/runner/playwright.ts";
import type { AppConfig, VibeBoardConfig } from "../../../src/shared/config.ts";
import { appDevices, DEVICE_PRESETS, deviceIdsOf, storedDevice } from "../../../src/shared/devices.ts";
import { createTestCtx } from "../../helpers/ctx.ts";

const web = (extra: Record<string, unknown> = {}) => ({ title: "Web", platform: "web", runner: "playwright", flowsDir: "e2e", inputs: ["src/**"], ...extra });
const config = (app: Record<string, unknown>, top: Record<string, unknown> = {}) => ({ version: 1, apps: { web: app }, ...top });

test("config: devices are presets or custom sizes, unique, on Playwright apps; capture has hide and maxScreens", () => {
  assert.deepEqual(validateConfig(config(web({ devices: ["desktop", "tablet", "mobile"], capture: { hide: ["#chat"], maxScreens: 4 } }), { capture: { hide: [".promo"] } })), []);
  assert.deepEqual(validateConfig(config(web({ devices: ["desktop", { id: "wide", viewport: { width: 1920, height: 1080 }, deviceScaleFactor: 2, isMobile: false, hasTouch: false }] }))), []);
  assert.deepEqual(validateConfig(config(web())), [], "no devices: one device, as before");

  const errors = (app: Record<string, unknown>, top?: Record<string, unknown>) => validateConfig(config(app, top)).join("\n");
  assert.match(errors(web({ devices: [] })), /devices must be a non-empty list/);
  assert.match(errors(web({ devices: ["phone"] })), /unknown device "phone" \(presets: desktop, tablet, mobile/);
  assert.match(errors(web({ devices: ["mobile", "mobile"] })), /device "mobile" is listed twice/);
  assert.match(errors(web({ devices: [{ id: "Big Screen", viewport: { width: 10, height: 10 } }] })), /id must be lower-case/);
  assert.match(errors(web({ devices: [{ id: "big", viewport: { width: 0, height: 10 } }] })), /viewport must be \{ "width", "height" \}/);
  assert.match(errors(web({ devices: [{ id: "big", viewport: { width: 10, height: 10 }, userAgent: "x" }] })), /userAgent: devices never set one/);
  assert.match(errors(web({ devices: [{ id: "big", viewport: { width: 10, height: 10 }, isMobile: "yes", colour: 1 }] })), /isMobile must be true or false[\s\S]*unknown key "colour"/);
  assert.match(errors({ ...web({ devices: ["mobile"] }), platform: "ios", runner: "maestro" }), /only Playwright apps are captured per device/);
  assert.match(errors(web({ capture: { hide: ["ok", " "] } })), /apps\.web\.capture\.hide must be a list of CSS selectors/);
  assert.match(errors(web(), { capture: { maxScreens: 0 } }), /capture\.maxScreens must be a whole number of screen heights from 1 to 100/);
  assert.match(errors(web(), { capture: { fold: 2 } }), /unknown key "fold"/);
});

test("devices: presets never carry a userAgent; the first device is the primary, stored as ''", () => {
  for (const d of DEVICE_PRESETS) assert.deepEqual(Object.keys(d).sort(), ["deviceScaleFactor", "hasTouch", "id", "isMobile", "viewport"]);
  assert.deepEqual(DEVICE_PRESETS.map((d) => d.id), ["desktop", "tablet", "mobile"]);

  const app = web({ devices: ["desktop", "mobile", { id: "wide", viewport: { width: 1920, height: 1080 } }] }) as AppConfig;
  assert.deepEqual(appDevices(app)?.map((d) => d.id), ["desktop", "mobile", "wide"]);
  assert.deepEqual(appDevices(app)?.[2], { id: "wide", viewport: { width: 1920, height: 1080 }, deviceScaleFactor: 1, isMobile: false, hasTouch: false });
  assert.equal(storedDevice(app, "desktop"), "");
  assert.equal(storedDevice(app, "mobile"), "mobile");
  assert.equal(storedDevice(web() as AppConfig, "desktop"), "", "an app without devices stores every shot as the primary");

  assert.equal(appDevices(web() as AppConfig), null);
  assert.deepEqual(deviceIdsOf(web() as AppConfig), ["desktop"], "a Playwright app without devices has one, desktop");
  assert.deepEqual(deviceIdsOf({ runner: "maestro" } as AppConfig), []);
  assert.deepEqual(appDevices(web({ devices: ["mobile", "desktop"] }) as AppConfig)?.[0].id, "mobile", "the order is the app's: its first is the primary");
});

test("a run's capture plan: hides of the config, the app and this machine; the app's cut; the devices asked for", () => {
  const cfg = config(web(), { capture: { hide: [".promo", "#chat"], maxScreens: 6 } }) as unknown as VibeBoardConfig;
  const app = web({ devices: ["desktop", "tablet", "mobile"], capture: { hide: ["#chat", "#cookie"], maxScreens: 3 } }) as AppConfig;
  const plan = capturePlan({ config: cfg, app, localHide: [" .beta-banner ", ""] });
  assert.deepEqual(plan.hide, [".promo", "#chat", "#cookie", ".beta-banner"]);
  assert.equal(plan.maxScreens, 3);
  assert.equal(plan.primary, "desktop");
  assert.deepEqual(plan.devices?.map((d) => d.id), ["desktop", "tablet", "mobile"]);

  const some = capturePlan({ config: cfg, app, only: ["mobile", "desktop"] });
  assert.deepEqual(some.devices?.map((d) => d.id), ["desktop", "mobile"], "in the app's order");
  assert.equal(some.primary, "desktop", "the primary stays the app's first, captured or not");
  assert.deepEqual(capturePlan({ config: cfg, app, only: ["gone"] }).devices?.length, 3, "a device the config dropped since: all of them");

  const env = JSON.parse(captureEnv(some) ?? "null");
  assert.deepEqual(env.hide, [".promo", "#chat", "#cookie"]);
  assert.equal(env.maxScreens, 3);
  assert.deepEqual(Object.keys(env.devices), ["desktop", "mobile"]);
  assert.deepEqual(env.devices.mobile, DEVICE_PRESETS[2]);

  // A project with nothing configured: no VIBEBOARD_CAPTURE at all (today's captures).
  const plain = capturePlan({ config: config(web()) as unknown as VibeBoardConfig, app: web() as AppConfig });
  assert.deepEqual(plain, { devices: null, primary: null, hide: [], maxScreens: null });
  assert.equal(captureEnv(plain), null);
  assert.equal(capturePlan({ config: cfg, app: web() as AppConfig }).maxScreens, 6, "the project's cut when the app has none");
});

test("the shot runtime takes its device from the project name (<project>@<device>)", async () => {
  const { captureSettings } = (await import(SHOT_RUNTIME)) as { captureSettings: (env: Record<string, string>, project?: string) => { hide: string[]; maxScreens: number; device: unknown } };
  const mobile = DEVICE_PRESETS[2];
  const env = { VIBEBOARD_CAPTURE: JSON.stringify({ hide: ["#chat"], devices: { desktop: DEVICE_PRESETS[0], mobile } }) };
  assert.deepEqual(captureSettings(env, "chromium@mobile").device, mobile);
  assert.deepEqual(captureSettings(env, "vibeboard@desktop").device, DEVICE_PRESETS[0]);
  assert.equal(captureSettings(env, "chromium").device, null, "not a device project");
  assert.equal(captureSettings(env, "chromium@tablet").device, null, "a device it was not told about");
  assert.equal(captureSettings(env).device, null, "a testInfo without a project");
  assert.ok(captureSettings(env, "chromium@mobile").hide.includes("#chat"));
  assert.deepEqual(captureSettings({ VIBEBOARD_CAPTURE: JSON.stringify({ device: mobile }) }, "chromium").device, mobile, "a single device still works");
});

test("the devices a run was asked for are kept per run; merged runs capture every device either asked for", () => {
  const ctx = createTestCtx();
  try {
    assert.equal(runDevices(ctx.db, "run_1"), null, "nothing stored: all of the app's");
    setRunDevices(ctx.db, "run_1", ["mobile"]);
    assert.deepEqual(runDevices(ctx.db, "run_1"), ["mobile"]);
    setRunDevices(ctx.db, "run_1", null);
    assert.equal(runDevices(ctx.db, "run_1"), null);
    assert.deepEqual(mergeDevices(["mobile"], ["desktop", "mobile"]), ["mobile", "desktop"]);
    assert.equal(mergeDevices(["mobile"], null), null);

    setOpenTarget(ctx.db, "run_2", { screenId: "cart", shot: "cart", device: "mobile" });
    assert.deepEqual(openTarget(ctx.db, "run_2"), { screenId: "cart", shot: "cart", device: "mobile" });
    setOpenTarget(ctx.db, "run_3", { screenId: "cart", shot: "cart" });
    assert.deepEqual(openTarget(ctx.db, "run_3"), { screenId: "cart", shot: "cart" }, "the primary: no device");
  } finally {
    ctx.cleanup();
  }
});

const result = (status: "passed" | "failed", at: string, device?: string, extra: Partial<FlowResult> = {}): FlowResult => ({
  runId: `run_${at}`,
  status,
  retried: false,
  inputsKey: "k",
  head: `h${at}`,
  at: `2026-01-0${at}T00:00:00.000Z`,
  failure: status === "failed" ? { step: `checkout${device ? ` (on ${device})` : ""}`, stepIndex: 1, stepCount: 1, imageUrl: null, message: "boom" } : null,
  ...(device !== undefined ? { device } : {}),
  ...extra,
});

test("a flow's health counts per device: passing on desktop and failing on mobile is failing, named", () => {
  // Newest first, as flowHistory gives them.
  const history = [result("passed", "3", ""), result("failed", "3", "mobile"), result("passed", "2", ""), result("failed", "2", "mobile"), result("passed", "1", ""), result("passed", "1", "mobile")];
  const health = healthOf(history, ["", "mobile"]);
  assert.equal(health.lastStatus, "failed");
  assert.equal(health.lastRunId, "run_3");
  assert.equal(health.consecutiveFailures, 2, "mobile's streak, not interleaved with desktop's passes");
  assert.equal(health.passRate, 1 / 3);
  assert.equal(health.failure?.step, "checkout (on mobile)");
  assert.equal(health.failure?.since, "h2");
  assert.equal(health.flaky, false);

  // A narrowed run (capture --device desktop) does not clear mobile's failure: still failing.
  const narrowed = [result("passed", "3", ""), result("passed", "2", ""), result("failed", "2", "mobile")];
  const stillFailing = healthOf(narrowed, ["", "mobile"]);
  assert.equal(stillFailing.lastStatus, "failed");
  assert.equal(stillFailing.lastRunId, "run_3");
  assert.equal(stillFailing.failure?.step, "checkout (on mobile)");
  assert.equal(stillFailing.consecutiveFailures, 1);
  const recovered = [result("passed", "3", "mobile"), result("passed", "2", ""), result("failed", "2", "mobile")];
  assert.equal(healthOf(recovered, ["", "mobile"]).lastStatus, "passed");

  // Legacy results (no device) are the primary's; devices dropped from the config no longer count.
  const legacy = [result("passed", "2"), result("failed", "1", "tablet")];
  assert.equal(healthOf(legacy, [""]).failure, null);
  assert.equal(healthOf(legacy, [""]).passRate, 1);
  const plain = [result("failed", "2"), result("passed", "1")];
  assert.deepEqual(healthOf(plain), computeHealth(plain), "one device: the health it always had");
});
