// A spec that hands its journey to a helper (`positions(board(page, testInfo, "mobile"))` from "./flows", whose
// screenshots are named at run time): its steps are the helper's, its screenshot steps match the screens its runs
// took, its target is the last of them, and the screen opens from the task worktree that proposes the flow.
import assert from "node:assert/strict";
import { existsSync, mkdirSync, mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { dirname, join } from "node:path";
import { test } from "node:test";
import { matchTaken } from "../../../src/board/sync.ts";
import type { DiscoveredFlow, TasksService } from "../../../src/core/context.ts";
import { parseFlowFile } from "../../../src/runner/discovery.ts";
import { realProcesses, type ProcessAdapter } from "../../../src/runner/procs.ts";
import { RunnerServiceImpl } from "../../../src/runner/service.ts";
import type { AppConfig, VibeBoardConfig } from "../../../src/shared/config.ts";
import type { FlowStep, Task } from "../../../src/shared/types.ts";
import { createBoardFixture } from "../../helpers/board.ts";
import { solidPng } from "../../helpers/ctx.ts";

const WEB: AppConfig = { title: "Web", platform: "web", runner: "playwright", flowsDir: "e2e", inputs: [] };
const CONFIG = { version: 1, apps: { web: WEB }, screens: { map: {} } } as unknown as VibeBoardConfig;

const SPEC = `// vibeboard: Positions
import { test } from "@playwright/test";
import { board, positions } from "./flows";

test("positions", async ({ page }, testInfo) => positions(board(page, testInfo, "mobile")));
`;

const FLOWS = `import { expect, type Page, type TestInfo } from "@playwright/test";
import { shot } from "./vibeboard";
import { settled } from "./helpers";

export function board(page: Page, testInfo: TestInfo, prefix: string) {
  const named = (name: string) => (prefix ? \`\${prefix}-\${name}\` : name);
  return { page, snap: (name: string) => shot(page, testInfo, named(name)) };
}

async function openList(page: Page, path: string): Promise<void> {
  await page.goto(path);
  await settled(page);
}

export async function positions(b: { page: Page; snap(name: string): Promise<void> }): Promise<void> {
  const { page } = b;
  await openList(page, "/app/items");
  await page.getByRole("tab", { name: "Positions" }).click();
  await b.snap("positions");
  await page.getByRole("button", { name: "Edit" }).click();
  await b.snap("position-edit");
}
`;

const HELPERS = `import type { Page } from "@playwright/test";
export async function settled(page: Page): Promise<void> {
  await page.evaluate(() => document.fonts.ready);
}
`;

function repoWith(files: Record<string, string>): { root: string; cleanup: () => void } {
  const root = mkdtempSync(join(tmpdir(), "vibeboard-helper-flows-"));
  for (const [path, content] of Object.entries(files)) {
    mkdirSync(dirname(join(root, path)), { recursive: true });
    writeFileSync(join(root, path), content);
  }
  return { root, cleanup: () => rmSync(root, { recursive: true, force: true }) };
}

const brief = (steps: FlowStep[]): string[] => steps.map((s) => `${s.kind}: ${s.label}`);

test("a spec's helper is read as its steps: literal arguments bound, snap() wrappers as screenshots, quiet helpers left out", () => {
  const { root, cleanup } = repoWith({ "e2e/positions.spec.ts": SPEC, "e2e/flows.ts": FLOWS, "e2e/helpers.ts": HELPERS });
  try {
    const flow = parseFlowFile({ root, appId: "web", app: WEB, config: CONFIG, repoRelPath: "e2e/positions.spec.ts", text: SPEC });
    assert.deepEqual(brief(flow.steps), [
      "goto: Go to /app/items",
      'tap: Click "Positions"',
      "shot: Screenshot positions",
      'tap: Click "Edit"',
      "shot: Screenshot position-edit",
    ]);
    assert.ok(flow.steps.every((s) => s.file === "e2e/flows.ts" && typeof s.line === "number"), "steps say where in the helper they are");
    assert.equal(flow.steps[0].url, "/app/items");
    assert.deepEqual(flow.screens, [], "the names are built at run time: the file alone does not say which screens it takes");
    assert.deepEqual(flow.deps.sort(), ["e2e/flows.ts", "e2e/helpers.ts"]);
  } finally {
    cleanup();
  }
});

test("screenshot steps of a flow named at run time match the screens its runs took (a prefix added at run time)", () => {
  const steps: FlowStep[] = [
    { kind: "shot", label: "Screenshot positions", screenId: "positions" },
    { kind: "shot", label: "Screenshot edit", screenId: "edit" },
    { kind: "shot", label: "Screenshot other", screenId: "other" },
  ];
  const matched = matchTaken(steps, ["mobile-positions", "mobile-edit", "mobile-other", "tablet-positions-x"]);
  assert.deepEqual(
    matched.map((s) => s.screenId),
    ["mobile-positions", "mobile-edit", "mobile-other"],
  );
  assert.equal(matchTaken([{ kind: "shot", label: "x", screenId: "other" }], ["mobile-other", "tablet-other"])[0].screenId, "other", "ambiguous: left as written");
});

test("a proposed flow named at run time gets its target from its runs and opens from the task's worktree", async () => {
  const fx = await createBoardFixture();
  const worktree = join(fx.ctx.home, "task-7");
  const calls: string[][] = [];
  const procs: ProcessAdapter = {
    ...realProcesses,
    async exec(file, args, opts = {}) {
      if (!/playwright|npx/.test(file) || !args.includes("test")) return realProcesses.exec(file, args, opts);
      calls.push(args);
      return { code: 1, signal: null, stdout: "", stderr: "", timedOut: false, error: null };
    },
  };
  const runner = new RunnerServiceImpl(fx.ctx, { procs });
  fx.ctx.services.runner = runner;
  try {
    fx.repo.git("worktree", "add", "-q", "--detach", worktree);
    for (const [path, text] of Object.entries({ "e2e/positions.spec.ts": SPEC, "e2e/flows.ts": FLOWS, "e2e/helpers.ts": HELPERS })) {
      mkdirSync(dirname(join(worktree, path)), { recursive: true });
      writeFileSync(join(worktree, path), text);
    }
    const tasks: Record<string, Partial<Task>> = { tsk_7: { id: "tsk_7", state: "review", worktreePath: worktree } };
    fx.ctx.services.tasks = { get: (id: string) => tasks[id] as Task } as unknown as TasksService;
    const parsed = parseFlowFile({ root: worktree, appId: "web", app: WEB, config: CONFIG, repoRelPath: "e2e/positions.spec.ts", text: SPEC });
    const { errors: _e, subflows: _s, ...discovered } = parsed;
    await fx.board.syncFlows(fx.project.id, [discovered as DiscoveredFlow], { taskId: "tsk_7", flowIds: [discovered.path] });

    // Its runs took the screens under their run-time names.
    const png = join(mkdtempSync(join(tmpdir(), "vibeboard-png-")), "shot.png");
    writeFileSync(png, solidPng(8, 8, [200, 30, 30, 255]));
    await fx.board.ingest({
      projectId: fx.project.id, runId: "run_1", app: "web", flowId: discovered.path, git: await fx.git.state(fx.project.id, worktree),
      trigger: "manual", taskId: "tsk_7", tainted: false,
      files: [{ name: "mobile-positions", path: png }, { name: "mobile-position-edit", path: png }],
    });
    await fx.board.syncFlows(fx.project.id, [discovered as DiscoveredFlow], { taskId: "tsk_7", flowIds: [discovered.path] });
    const flow = fx.board.flows(fx.project.id).find((f) => f.id === discovered.path)!;
    assert.equal(flow.targetScreen, "mobile-position-edit", "the last screen it shoots");
    assert.deepEqual(flow.steps.filter((s) => s.kind === "shot").map((s) => s.screenId), ["mobile-positions", "mobile-position-edit"]);

    assert.ok(!existsSync(join(fx.project.root, discovered.path)), "the flow exists only in the task's worktree");
    const run = await runner.openScreen(fx.project.id, "mobile-positions", {}, { kind: "owner", name: "Owner" });
    assert.equal(run.checkout, worktree, "opened from the task's worktree");
    runner.cancel(run.id);
    await runner.wait(run.id);
  } finally {
    await runner.stop();
    fx.cleanup();
  }
});

const SETTINGS_MAIN = `// vibeboard: Settings
import { test } from "@playwright/test";
import { shot } from "./vibeboard";

test("settings", async ({ page }, testInfo) => {
  await page.goto("/app/settings");
  await shot(page, testInfo, "settings");
});
`;

const SETTINGS_TASK = SETTINGS_MAIN.replace(
  `await shot(page, testInfo, "settings");`,
  `await shot(page, testInfo, "settings");\n  await page.getByRole("button", { name: "Invite" }).click();\n  await shot(page, testInfo, "invite-employee");`,
);

test("a screen only a task has shot (its flow on main does not reach it yet) opens from that task's worktree", async () => {
  const fx = await createBoardFixture({ "e2e/settings.spec.ts": SETTINGS_MAIN });
  const worktree = join(fx.ctx.home, "task-8");
  const procs: ProcessAdapter = {
    ...realProcesses,
    async exec(file, args, opts = {}) {
      if (!/playwright|npx/.test(file) || !args.includes("test")) return realProcesses.exec(file, args, opts);
      return { code: 1, signal: null, stdout: "", stderr: "", timedOut: false, error: null };
    },
  };
  const runner = new RunnerServiceImpl(fx.ctx, { procs });
  fx.ctx.services.runner = runner;
  try {
    fx.repo.git("worktree", "add", "-q", "--detach", worktree);
    writeFileSync(join(worktree, "e2e/settings.spec.ts"), SETTINGS_TASK);
    const at = new Date().toISOString();
    fx.ctx.db
      .prepare("INSERT INTO tasks (id, project_id, number, kind, title, mode, target_branch, state, worktree_path, launch_key, created_at, updated_at) VALUES ('tsk_8', ?, 8, 'comment', 'Invite', 'worktree', 'main', 'review', ?, 'k8', ?, ?)")
      .run(fx.project.id, worktree, at, at);
    const tasks: Record<string, Partial<Task>> = { tsk_8: { id: "tsk_8", state: "review", worktreePath: worktree } };
    fx.ctx.services.tasks = { get: (id: string) => tasks[id] as Task } as unknown as TasksService;
    const parsed = parseFlowFile({ root: fx.project.root, appId: "web", app: WEB, config: CONFIG, repoRelPath: "e2e/settings.spec.ts", text: SETTINGS_MAIN });
    const { errors: _e, subflows: _s, ...discovered } = parsed;
    await fx.board.syncFlows(fx.project.id, [discovered as DiscoveredFlow]);

    const png = (rgb: [number, number, number]) => {
      const path = join(mkdtempSync(join(tmpdir(), "vibeboard-png-")), "shot.png");
      writeFileSync(path, solidPng(8, 8, [...rgb, 255]));
      return path;
    };
    const base = { projectId: fx.project.id, app: "web", flowId: discovered.path, trigger: "manual" as const, tainted: false };
    await fx.board.ingest({ ...base, runId: "run_main", git: await fx.git.state(fx.project.id), taskId: null, files: [{ name: "settings", path: png([200, 30, 30]) }] });
    const tried = await fx.board.ingest({
      ...base, runId: "run_task", git: await fx.git.state(fx.project.id, worktree), taskId: "tsk_8",
      files: [{ name: "settings", path: png([200, 30, 30]) }, { name: "invite-employee", path: png([30, 30, 200]) }],
    });
    fx.board.assignIteration(tried.shots.map((s) => s.id), "tsk_8", 1, "Try 1");
    await fx.board.syncFlows(fx.project.id, [discovered as DiscoveredFlow]);

    const invite = await runner.openScreen(fx.project.id, "invite-employee", {}, { kind: "owner", name: "Owner" });
    assert.equal(invite.checkout, worktree, "the screen is only in the task: opened from its worktree");
    runner.cancel(invite.id);
    await runner.wait(invite.id);
    const settings = await runner.openScreen(fx.project.id, "settings", {}, { kind: "owner", name: "Owner" });
    assert.equal(settings.checkout, fx.project.root, "a screen on main opens from the main checkout");
    runner.cancel(settings.id);
    await runner.wait(settings.id);
  } finally {
    await runner.stop();
    fx.cleanup();
  }
});

test("P3: a sign-in helper called with no role signs in as the one role its body reads (ADMIN_EMAIL): the flow is that role's", () => {
  const spec = `// vibeboard: Agencies
import { test } from "@playwright/test";
import { agencies } from "./flows";

test("agencies", async ({ page }, testInfo) => agencies(page, testInfo));
`;
  const flows = `import type { Page, TestInfo } from "@playwright/test";
import { shot } from "./vibeboard";
import { signIn } from "./helpers";

export async function agencies(page: Page, testInfo: TestInfo): Promise<void> {
  await signIn(page);
  await page.goto("/agencies");
  await shot(page, testInfo, "agencies-list");
}
`;
  const helpers = `import type { Page } from "@playwright/test";
export async function signIn(page: Page): Promise<void> {
  await page.goto("/signin");
  await page.fill("#email", process.env.ADMIN_EMAIL ?? "");
  await page.fill("#password", process.env.ADMIN_PASSWORD ?? "");
  await page.click("button[type=submit]");
}
`;
  const { root, cleanup } = repoWith({ "e2e/agencies.spec.ts": spec, "e2e/flows.ts": flows, "e2e/helpers.ts": helpers });
  try {
    const flow = parseFlowFile({ root, appId: "web", app: WEB, config: CONFIG, repoRelPath: "e2e/agencies.spec.ts", text: spec });
    assert.deepEqual(flow.roles, ["admin"]);
    assert.deepEqual(brief(flow.steps).slice(0, 1), ["sign-in: Sign in as admin"]);
    // A helper reading several roles' variables does not say which one: no role.
    const both = helpers.replace('process.env.ADMIN_PASSWORD ?? ""', 'process.env.ADMIN_PASSWORD ?? process.env.MEMBER_PASSWORD ?? ""');
    const { root: root2, cleanup: cleanup2 } = repoWith({ "e2e/agencies.spec.ts": spec, "e2e/flows.ts": flows, "e2e/helpers.ts": both });
    try {
      assert.deepEqual(parseFlowFile({ root: root2, appId: "web", app: WEB, config: CONFIG, repoRelPath: "e2e/agencies.spec.ts", text: spec }).roles, []);
    } finally {
      cleanup2();
    }
  } finally {
    cleanup();
  }
});
