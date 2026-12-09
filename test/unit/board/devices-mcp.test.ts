// Everything else that reads screens, per device: the board's MCP tools (board_overview, get_screen, get_shot,
// compare_shots, screen_text) and the prompt variables name the device and pick that device's shots; a project
// without devices reads as before.
import assert from "node:assert/strict";
import { mkdtempSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { test } from "node:test";
import { ImageStore } from "../../../src/board/images.ts";
import { registerBoardMcp } from "../../../src/board/mcp.ts";
import { registerMapsMcp } from "../../../src/board/maps-mcp.ts";
import type { DiscoveredFlow, IngestInput, McpCallCtx, McpToolResult } from "../../../src/core/context.ts";
import { PromptVarsBuilder } from "../../../src/tasks/vars.ts";
import type { Project } from "../../../src/shared/types.ts";
import { BOARD_CONFIG, createBoardFixture, type BoardFixture } from "../../helpers/board.ts";
import { solidPng } from "../../helpers/ctx.ts";
import { FakeMcp } from "../comments/fixtures.ts";

const RED: [number, number, number, number] = [220, 30, 30, 255];
const BLUE: [number, number, number, number] = [30, 30, 220, 255];
const GREEN: [number, number, number, number] = [30, 200, 30, 255];

const HOME: DiscoveredFlow = { path: "e2e/home.spec.ts", app: "web", name: "Home", watch: [], roles: [], screens: [{ name: "home", screenId: "home", via: null }] };

const WITH_DEVICES = { ...BOARD_CONFIG, apps: { web: { ...BOARD_CONFIG.apps.web, devices: ["desktop", "mobile"] } } };

function pngFile(rgba: [number, number, number, number], w = 8, h = 8): string {
  const path = join(mkdtempSync(join(tmpdir(), "vibeboard-png-")), "shot.png");
  writeFileSync(path, solidPng(w, h, rgba));
  return path;
}

async function ingest(fx: BoardFixture, files: IngestInput["files"]) {
  return fx.board.ingest({ projectId: fx.project.id, runId: "run_1", app: "web", flowId: HOME.path, git: await fx.git.state(fx.project.id), trigger: "manual", taskId: null, tainted: false, files });
}

function call(fx: BoardFixture): McpCallCtx {
  return {
    cwd: null,
    clientName: "test",
    project: () => ({ id: fx.project.id, slug: fx.project.slug, name: fx.project.name }) as Project,
    task: () => null,
    progress() {},
    log() {},
    signal: new AbortController().signal,
    author: { kind: "agent", name: "Claude", threadId: "thread-1" },
  } as unknown as McpCallCtx;
}

function tools(fx: BoardFixture) {
  const mcp = new FakeMcp();
  registerBoardMcp(mcp, { ctx: fx.ctx, projects: fx.ctx.services.projects as never, board: fx.board, images: new ImageStore(fx.ctx.home) });
  registerMapsMcp(fx.ctx, mcp, fx.maps);
  return async (name: string, args: Record<string, unknown>): Promise<McpToolResult> => {
    const tool = mcp.tools.get(name);
    assert.ok(tool, `tool ${name}`);
    return tool.handler(args, call(fx));
  };
}

const textOf = (r: McpToolResult): string => (r.content[0]?.type === "text" ? r.content[0].text : "");

/** A board with home on desktop (the primary, stored as "") and on mobile. */
async function twoDevices() {
  const fx = await createBoardFixture();
  // Adding the project writes the fixture's config: the devices come in as an edit of it.
  writeFileSync(join(fx.project.root, "vibeboard.config.json"), `${JSON.stringify(WITH_DEVICES, null, 2)}\n`);
  (fx.ctx.services.projects as unknown as { reloadConfig(id: string): void }).reloadConfig(fx.project.id);
  await fx.board.syncFlows(fx.project.id, [HOME]);
  const desktop = (await ingest(fx, [{ name: "home", path: pngFile(RED, 16, 10) }])).shots[0];
  const mobile = (await ingest(fx, [{ name: "home", path: pngFile(BLUE, 6, 12), device: "mobile" }])).shots[0];
  return { fx, desktop, mobile };
}

test("board_overview names the primary device and lists the others' versions", async () => {
  const { fx, desktop, mobile } = await twoDevices();
  try {
    const run = tools(fx);
    const view = (await run("board_overview", {})).structuredContent as { apps: { devices?: string[]; lanes: { screens: Record<string, unknown>[] }[] }[] };
    assert.deepEqual(view.apps[0].devices, ["desktop", "mobile"]);
    const home = view.apps[0].lanes[0].screens[0];
    assert.equal(home.device, "desktop");
    assert.equal(home.shotId, desktop.id);
    assert.deepEqual(home.devices, { mobile: { version: 1, versions: 1, shotId: mobile.id, tries: undefined, stale: undefined } });
  } finally {
    fx.cleanup();
  }
});

test("get_screen shows one device: its current shot, versions and the devices it was captured on", async () => {
  const { fx, desktop, mobile } = await twoDevices();
  try {
    const run = tools(fx);
    const first = await run("get_screen", { screen: "home", include_image: false });
    const plain = first.structuredContent as { device?: string; current: { shotId: string }; devices: Record<string, { shotId: string | null }> };
    assert.equal(plain.device, "desktop");
    assert.equal(plain.current.shotId, desktop.id);
    assert.deepEqual(plain.devices, { desktop: { version: 1, shotId: desktop.id }, mobile: { version: 1, shotId: mobile.id } });

    const onMobile = await run("get_screen", { screen: "home", device: "mobile", include_image: false });
    const data = onMobile.structuredContent as { device?: string; current: { shotId: string; size: string }; versions: unknown[] };
    assert.match(textOf(onMobile), /^Home \(home\) on mobile, v1\./);
    assert.equal(data.device, "mobile");
    assert.equal(data.current.shotId, mobile.id);
    assert.equal(data.current.size, "6x12");
    assert.equal(data.versions.length, 1);
    // The primary device by name is the screen's own fields.
    assert.equal(((await run("get_screen", { screen: "home", device: "desktop", include_image: false })).structuredContent as { current: { shotId: string } }).current.shotId, desktop.id);

    const never = await run("get_screen", { screen: "home", device: "tablet", include_image: false });
    assert.match(textOf(never), /on tablet, never captured/);
    const bad = await run("get_screen", { screen: "home", device: "Not a device!" });
    assert.equal(bad.isError, true);
    assert.match(textOf(bad), /captures desktop, mobile/);
  } finally {
    fx.cleanup();
  }
});

test("get_shot says the device; compare_shots warns when the devices differ", async () => {
  const { fx, desktop, mobile } = await twoDevices();
  try {
    const run = tools(fx);
    const shot = await run("get_shot", { shot_id: mobile.id, include_image: false });
    assert.equal((shot.structuredContent as { device?: string }).device, "mobile");
    assert.match(textOf(shot), /on mobile/);
    assert.equal(((await run("get_shot", { shot_id: desktop.id, include_image: false })).structuredContent as { device?: string }).device, "desktop");

    const across = await run("compare_shots", { a: desktop.id, b: mobile.id });
    assert.match(textOf(across), /different devices \(desktop, mobile\)/);
    assert.deepEqual((across.structuredContent as { devices?: unknown }).devices, { a: "desktop", b: "mobile" });
  } finally {
    fx.cleanup();
  }
});

test("screen_text picks the device's shot", async () => {
  const { fx } = await twoDevices();
  try {
    const run = tools(fx);
    // Neither shot has an element map here: the answer still says which device it looked at.
    assert.match(textOf(await run("screen_text", { screen: "home", device: "mobile" })), /has no element map/);
    assert.match(textOf(await run("screen_text", { screen: "home", device: "tablet" })), /never captured on tablet/);
    assert.equal((await run("screen_text", { screen: "home", device: "??" })).isError, true);
  } finally {
    fx.cleanup();
  }
});

test("without devices the board tools read as before: no device fields", async () => {
  const fx = await createBoardFixture();
  try {
    await fx.board.syncFlows(fx.project.id, [HOME]);
    await ingest(fx, [{ name: "home", path: pngFile(RED) }]);
    const run = tools(fx);
    const view = (await run("board_overview", {})).structuredContent as { apps: { devices?: string[]; lanes: { screens: Record<string, unknown>[] }[] }[] };
    const home = view.apps[0].lanes[0].screens[0];
    assert.equal(view.apps[0].devices, undefined);
    assert.equal(home.device, undefined);
    assert.equal(home.devices, undefined);
    const screen = await run("get_screen", { screen: "home", include_image: false });
    assert.equal((screen.structuredContent as { device?: string; devices?: unknown }).device, undefined);
    assert.equal((screen.structuredContent as { devices?: unknown }).devices, undefined);
    assert.match(textOf(screen), /^Home \(home\), v1\./);
  } finally {
    fx.cleanup();
  }
});

test("prompt variables: the regression's before is the same device's previous version, and the screen names its device", async () => {
  const { fx, desktop, mobile } = await twoDevices();
  try {
    writeFileSync(join(fx.project.root, "src/app.ts"), "export const v = 2;\n");
    const v2 = (await ingest(fx, [{ name: "home", path: pngFile(GREEN, 6, 12), device: "mobile" }])).shots[0];
    const vars = new PromptVarsBuilder(fx.ctx);
    const after = fx.board.shot(v2.id);
    assert.equal((await vars.previousVersion(fx.project.id, after))?.id, mobile.id, "mobile v1, not desktop v1");
    assert.equal(await vars.previousVersion(fx.project.id, fx.board.shot(desktop.id)), null);
    const task = { id: "tsk_1", number: 1, branch: null, targetBranch: "main" };
    const regression = (await vars.regressionVars(fx.project, task, after, "")) as { screen: { device: string }; before: { version: number } };
    assert.equal(regression.screen.device, "mobile");
    assert.equal(regression.before.version, 1);
    const primary = (await vars.screenVars(fx.project.id, "home", 1, fx.board.shot(desktop.id))).screen as { device: string };
    assert.equal(primary.device, "desktop");
  } finally {
    fx.cleanup();
  }
});
