// The split-flow job (Split into per-screen flows): it takes a journey flow of two screens or more that no other
// (applied) flow targets, and its prompt lists the screens in order with the file each one's own flow goes in, the
// journey's steps (each test of a spec marked) and the files it runs.
import assert from "node:assert/strict";
import { readFileSync } from "node:fs";
import { test } from "node:test";
import type { RequestCtx, Router } from "../../../src/core/context.ts";
import { HttpError } from "../../../src/core/context.ts";
import type { Flow } from "../../../src/shared/types.ts";
import { registerTaskRoutes } from "../../../src/tasks/routes.ts";
import { renderTemplate } from "../../../src/tasks/template.ts";
import { flowSuffix } from "../../../src/tasks/vars.ts";
import { owner, taskHarness } from "../../helpers/task-harness.ts";

const flow = (over: Partial<Flow>): Flow =>
  ({ app: "web", name: "Flow", screenIds: [], roles: [], targetScreen: null, duplicateOf: null, steps: [], deps: [], watch: [], quarantined: false, proposedBy: null, removedAt: null, ...over }) as Flow;

const JOURNEY = flow({
  id: "e2e/settings-journey.spec.ts",
  path: "e2e/settings-journey.spec.ts",
  name: "Settings journey",
  screenIds: ["home", "settings", "settings-profile"],
  roles: ["admin"],
  targetScreen: "settings-profile",
  steps: [
    { kind: "sign-in", label: "Sign in as admin", role: "admin", file: "e2e/sign-in.ts" },
    { kind: "shot", label: "Screenshot home", screenId: "home" },
    { kind: "tap", label: 'Tap "Settings"' },
    { kind: "shot", label: "Screenshot settings", screenId: "settings" },
    { kind: "tap", label: 'Tap "Profile"' },
    { kind: "shot", label: "Screenshot settings-profile", screenId: "settings-profile" },
  ],
  deps: ["e2e/sign-in.ts"],
});

const FLOWS: Flow[] = [
  JOURNEY,
  // Home has its own flow already: the split writes none for it.
  flow({ id: "e2e/home.spec.ts", path: "e2e/home.spec.ts", name: "Home", screenIds: ["home"], targetScreen: "home" }),
  flow({ id: "e2e/other.spec.ts", path: "e2e/other.spec.ts", name: "Other", screenIds: ["other"], targetScreen: "other" }),
  flow({ id: "e2e/gone.spec.ts", path: "e2e/gone.spec.ts", name: "Gone", screenIds: ["a", "b"], removedAt: "x" }),
  // A journey already named after its last screen.
  flow({ id: "e2e/profile.spec.ts", path: "e2e/profile.spec.ts", name: "Profile", screenIds: ["account", "profile"], targetScreen: "profile" }),
  // Another task's proposal for settings: it may be discarded, so the split still writes settings a flow.
  flow({ id: "e2e/settings-draft.spec.ts", path: "e2e/settings-draft.spec.ts", name: "Settings draft", screenIds: ["settings"], targetScreen: "settings", proposedBy: "tsk_other" }),
  // Two screens, but home has its own flow: what is left is a flow for one screen already.
  flow({ id: "e2e/billing.spec.ts", path: "e2e/billing.spec.ts", name: "Billing", screenIds: ["home", "billing"], targetScreen: "billing" }),
];

function harness(opts: { connected?: boolean } = {}) {
  const h = taskHarness(opts);
  Object.assign(h.ctx.services.board, { flows: () => FLOWS });
  return h;
}

test("split-flow sends the journey's path, its screens in order with their new files, its steps and the files it runs", async () => {
  const h = harness({ connected: true });
  try {
    const task = await h.tasks.launch(h.project.id, "split-flow", { flowId: JOURNEY.id }, owner);
    assert.equal(task.kind, "split-flow");
    assert.equal(task.flowId, JOURNEY.id, "the journey is the task's flow, captured at the turn's end while it exists");
    assert.equal(task.title, "Split flow: Settings journey");
    assert.equal(h.launches.length, 1);
    const prompt = (h.launches[0] as { prompt: string }).prompt;
    assert.match(prompt, /^Split a journey flow of Demo into one flow per screen \(vibeboard task #1, task id tsk_/);
    assert.match(prompt, /Flow: Settings journey — e2e\/settings-journey\.spec\.ts \(app Web, playwright\), signed in as admin\n/);
    assert.match(prompt, /It takes 3 screens, in order:\n1\. home: e2e\/home\.spec\.ts targets it already, write no flow for it\n2\. settings → e2e\/settings\.spec\.ts\n3\. settings-profile → e2e\/settings-profile\.spec\.ts\n/);
    assert.match(prompt, /Its steps, as the board reads them:\n1\. Sign in as admin \(in e2e\/sign-in\.ts\)\n2\. Screenshot home\n3\. Tap "Settings"\n/);
    assert.match(prompt, /Files it runs:\n- e2e\/sign-in\.ts\n/);
    assert.match(prompt, /SAME screen id/);
    assert.match(prompt, /delete e2e\/settings-journey\.spec\.ts/);
    assert.match(prompt, /add_flow, then capture \(task_id tsk_\w+\) and wait_run/);
    assert.match(prompt, /Do not commit, push or merge/);
    assert.match(prompt, /export async function login\(page, \{ email, password \}\)`\), which each spec imports and hands to the vibeboard helper: `await signIn\(page, "<role>", login\)`/, "a Playwright app shares the sign-in through the helper");
    assert.doesNotMatch(prompt, /shared\/sign-in\.yaml/, "no Maestro advice for a Playwright flow");
    assert.doesNotMatch(prompt, /\{\{|\}\}/);
  } finally {
    h.cleanup();
  }
});

test("a journey named after one of its screens stays as that screen's flow instead of being deleted", async () => {
  const h = harness({ connected: true });
  try {
    await h.tasks.launch(h.project.id, "split-flow", { flowId: "e2e/profile.spec.ts" }, owner);
    const prompt = (h.launches[0] as { prompt: string }).prompt;
    assert.match(prompt, /1\. account → e2e\/account\.spec\.ts\n2\. profile → e2e\/profile\.spec\.ts \(this file: rewrite it to end at this screen\)\n/);
    assert.match(prompt, /e2e\/profile\.spec\.ts stays as its screen's own flow/);
    assert.doesNotMatch(prompt, /delete e2e\/profile\.spec\.ts/);
    assert.match(prompt, /Flow: Profile — e2e\/profile\.spec\.ts \(app Web, playwright\)\n/, "a public flow: signed in as no role");
  } finally {
    h.cleanup();
  }
});

test("split-flow needs a flow that exists and takes two screens or more", async () => {
  const h = harness();
  try {
    const refused = (code: string) => (e: HttpError) => e instanceof HttpError && e.status === 400 && e.code === code;
    await assert.rejects(h.tasks.launch(h.project.id, "split-flow", {}, owner), refused("flow_required"));
    await assert.rejects(h.tasks.launch(h.project.id, "split-flow", { flowId: "e2e/nope.spec.ts" }, owner), refused("unknown_flow"));
    await assert.rejects(h.tasks.launch(h.project.id, "split-flow", { flowId: "e2e/gone.spec.ts" }, owner), refused("unknown_flow"));
    await assert.rejects(h.tasks.launch(h.project.id, "split-flow", { flowId: "e2e/other.spec.ts" }, owner), refused("single_screen"));
    await assert.rejects(h.tasks.launch(h.project.id, "split-flow", { flowId: "e2e/billing.spec.ts" }, owner), (e: HttpError) => refused("single_screen")(e) && /one screen no other flow targets/.test(e.message));
    assert.equal(h.tasks.list(h.project.id).length, 0, "no task was created");
  } finally {
    h.cleanup();
  }
});

test("a screen counts as targeted by an applied flow, or by one the splitting task proposed itself", () => {
  const h = harness();
  try {
    const task = { id: "tsk_other", number: 3, branch: null, targetBranch: "main" };
    const vars = h.core.vars.splitFlowVars(h.project, task, JOURNEY, "") as { screens: { id: string; targetedBy: string }[] };
    assert.deepEqual(
      vars.screens.map((s) => [s.id, s.targetedBy]),
      [
        ["home", "e2e/home.spec.ts"],
        ["settings", "e2e/settings-draft.spec.ts"],
        ["settings-profile", ""],
      ],
    );
  } finally {
    h.cleanup();
  }
});

test("a spec of several tests marks where each next test starts afresh in the steps", () => {
  const h = harness();
  try {
    const steps = [
      { kind: "goto" as const, label: "Go to /", test: 1 },
      { kind: "shot" as const, label: "Screenshot home", screenId: "home", test: 1 },
      { kind: "goto" as const, label: "Go to /", test: 2 },
      { kind: "shot" as const, label: "Screenshot settings", screenId: "settings", test: 2 },
    ];
    const task = { id: "tsk_1", number: 1, branch: null, targetBranch: "main" };
    const vars = h.core.vars.splitFlowVars(h.project, task, { ...JOURNEY, steps }, "") as { steps: { label: string; freshTest: boolean }[] };
    assert.deepEqual(
      vars.steps.map((s) => s.freshTest),
      [false, false, true, false],
    );
    const template = readFileSync(new URL("../../../src/tasks/prompts/split-flow.md", import.meta.url), "utf8");
    assert.match(renderTemplate(template, vars), /2\. Screenshot home\n3\. \(next test, on a fresh page\) Go to \/\n/);
  } finally {
    h.cleanup();
  }
});

test("HTTP launches split-flow with a flowId", async () => {
  const h = harness();
  try {
    const routes = new Map<string, (rc: RequestCtx) => unknown>();
    const router = new Proxy({}, { get: (_t, verb: string) => (path: string, handler: (rc: RequestCtx) => unknown) => routes.set(`${verb.toUpperCase()} ${path}`, handler) }) as unknown as Router;
    registerTaskRoutes(router, h.tasks, h.core.prompts);
    const post = routes.get("POST /api/p/:project/tasks") as (rc: RequestCtx) => Promise<{ kind: string; flowId: string | null }>;
    const rc = (body: unknown) => ({ project: () => h.project, body: async () => body, viewer: { role: "owner", name: "Owner" }, params: {}, query: new URLSearchParams() }) as unknown as RequestCtx;
    const task = await post(rc({ kind: "split-flow", flowId: JOURNEY.id }));
    assert.equal(task.kind, "split-flow");
    assert.equal(task.flowId, JOURNEY.id);
  } finally {
    h.cleanup();
  }
});

test("a Maestro split shares the sign-in through a subflow and names the new files .yaml", () => {
  const template = readFileSync(new URL("../../../src/tasks/prompts/split-flow.md", import.meta.url), "utf8");
  const text = renderTemplate(template, {
    project: { name: "Demo" },
    task: { id: "tsk_1", number: 2, target: "main" },
    vibeboard: { cli: "vibeboard capture --task tsk_1" },
    flow: { path: ".maestro/journey.yaml", name: "Journey", roles: "" },
    app: { title: "Mobile", runner: "maestro" },
    screens: [
      { id: "home", file: ".maestro/home.yaml", targetedBy: "" },
      { id: "settings", file: ".maestro/settings.yaml", targetedBy: "" },
    ],
    screenCount: 2,
    steps: [],
    deps: [],
    maestro: true,
    playwright: false,
    helpers: { launchPath: ".maestro/vibeboard/launch.yaml", launchYaml: "appId: x" },
    accounts: [],
    memory: [],
  });
  assert.match(text, /\(app Mobile, maestro\)\nIt takes 2 screens/, "no roles: nothing about signing in");
  assert.match(text, /1\. home → \.maestro\/home\.yaml\n2\. settings → \.maestro\/settings\.yaml\n/);
  assert.doesNotMatch(text, /Its steps|Files it runs/, "no steps or files read: the agent reads the flow");
  assert.match(text, /shared\/sign-in\.yaml/);
  assert.match(text, /`- takeScreenshot: <screen-id>`/);
  assert.match(text, /The Maestro launch subflow \(\.maestro\/vibeboard\/launch\.yaml\)/);
  assert.doesNotMatch(text, /signIn\(page/);
});

test("the new flows take the journey's own suffix, so the same discovery globs find them", () => {
  assert.equal(flowSuffix("e2e/settings-journey.spec.ts", "playwright"), ".spec.ts");
  assert.equal(flowSuffix("tests/checkout.test.ts", "playwright"), ".test.ts");
  assert.equal(flowSuffix(".maestro/home/today.yaml", "maestro"), ".yaml");
  assert.equal(flowSuffix(".maestro/v1.2-home.yml", "maestro"), ".yml");
  assert.equal(flowSuffix("flows/journey", "maestro"), ".yaml", "no suffix: the runner's usual one");
  assert.equal(flowSuffix("flows/journey", "playwright"), ".spec.ts");
});
