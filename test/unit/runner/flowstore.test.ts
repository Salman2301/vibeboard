import assert from "node:assert/strict";
import { mkdirSync, mkdtempSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { test } from "node:test";
import type { AppConfig, VibeBoardConfig } from "../../../src/shared/config.ts";
import { discoverAll } from "../../../src/runner/discovery.ts";
import { flowFileAt, flowIdOf, mergeStoreApps, readStoreApps } from "../../../src/runner/flowstore.ts";

const FLOW = "appId: com.example.shop\n---\n- runFlow: vibeboard/launch.yaml\n- takeScreenshot: chat-history-drawer\n";
const LAUNCH = "appId: com.example.shop\n---\n- launchApp\n";

function storeFixture(): string {
  const dir = mkdtempSync(join(tmpdir(), "vibeboard-store-"));
  mkdirSync(join(dir, "mobile", "vibeboard"), { recursive: true });
  writeFileSync(join(dir, "mobile", "chat-history-drawer.yaml"), FLOW);
  writeFileSync(join(dir, "mobile", "vibeboard", "launch.yaml"), LAUNCH);
  writeFileSync(join(dir, "apps.json"), JSON.stringify({ apps: { mobile: { title: "Mobile app", platform: "ios", runner: "maestro", inputs: ["mobile/**"], exclude: ["vibeboard/**"] } } }));
  return dir;
}

function repoConfig(): VibeBoardConfig {
  return { version: 1, apps: {} as Record<string, AppConfig> } as unknown as VibeBoardConfig;
}

test("store apps get a virtual flowsDir and an absolute flowStore folder", () => {
  const dir = storeFixture();
  const { apps, error } = readStoreApps(dir);
  assert.equal(error, null);
  assert.equal(apps.mobile.flowsDir, "vibeboard-store/mobile");
  assert.equal(apps.mobile.flowStore, join(dir, "mobile"));
});

test("store flow ids resolve to the store folder, repo flow ids to the checkout", () => {
  const dir = storeFixture();
  const app = readStoreApps(dir).apps.mobile;
  assert.equal(flowFileAt("/repo", app, "vibeboard-store/mobile/chat-history-drawer.yaml"), join(dir, "mobile", "chat-history-drawer.yaml"));
  const repoApp: AppConfig = { ...app, flowsDir: "mobile/.maestro", flowStore: undefined };
  assert.equal(flowFileAt("/repo", repoApp, "mobile/.maestro/x.yaml"), join("/repo", "mobile/.maestro/x.yaml"));
  assert.equal(flowIdOf("/repo", app, join(dir, "mobile", "vibeboard", "launch.yaml")), "vibeboard-store/mobile/vibeboard/launch.yaml");
});

test("discovery reads store flows and skips the launch subflow", async () => {
  const dir = storeFixture();
  const config = mergeStoreApps(repoConfig(), readStoreApps(dir).apps);
  const flows = await discoverAll("/nonexistent-checkout", config);
  assert.deepEqual(flows.map((f) => f.path), ["vibeboard-store/mobile/chat-history-drawer.yaml"]);
  assert.deepEqual(flows[0].screens.map((s) => s.screenId), ["chat-history-drawer"]);
});

test("a broken store file reports its error instead of adding apps", () => {
  const dir = mkdtempSync(join(tmpdir(), "vibeboard-store-bad-"));
  writeFileSync(join(dir, "apps.json"), "{ nope");
  const { apps, error } = readStoreApps(dir);
  assert.deepEqual(apps, {});
  assert.match(error ?? "", /not valid JSON/);
});
