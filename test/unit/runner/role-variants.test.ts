// Role variants in a capture (docs/plans/screen-flows-and-store.md, decisions 9-10), through the runner service
// with a fake Playwright: the passes a run plan makes, each pass's remapped sign-in env, variants on the primary
// device only, outcomes tagged with their role, "no access" shots (expectAccess's annotation, or the heuristic
// for flows that never call it), and flow health counting the primary runs only. Plus open sessions as a role.
import assert from "node:assert/strict";
import { existsSync, readFileSync, writeFileSync } from "node:fs";
import { dirname, join } from "node:path";
import { test } from "node:test";
import type { IngestInput } from "../../../src/core/context.ts";
import { accountsFile, saveAccount } from "../../../src/runner/accounts.ts";
import type { FlowOutcome } from "../../../src/runner/flowrun.ts";
import { openTarget } from "../../../src/runner/open.ts";
import { realProcesses, type ExecResult, type ProcessAdapter } from "../../../src/runner/procs.ts";
import { passEnv, rolePasses, settleVariant } from "../../../src/runner/roles.ts";
import { RunnerServiceImpl } from "../../../src/runner/service.ts";
import type { FlowRolePlan, Run } from "../../../src/shared/types.ts";
import { BOARD_CONFIG, createBoardFixture, type BoardFixture } from "../../helpers/board.ts";
import { solidPng } from "../../helpers/ctx.ts";

// ------------------------------------------------------------------ the plan, env and verdicts on their own

const plan = (flowId: string, base: string, primary: string, others: string[]): [string, FlowRolePlan] => [flowId, { flowId, base, primary, others }];

test("passes: the default pass, primaries grouped by (base, primary), then one variant pass per (base, role)", () => {
  const plans = new Map([plan("a", "admin", "admin", ["member", "guest"]), plan("b", "admin", "member", ["admin"]), plan("c", "owner", "owner", ["member"])]);
  const { passes, notes } = rolePasses(["a", "b", "c", "d"], plans, (role) => role !== "guest");
  assert.deepEqual(
    passes.map((p) => [p.kind, p.base, p.role, p.flowIds]),
    [
      ["main", null, null, ["a", "c", "d"]],
      ["main", "admin", "member", ["b"]],
      ["variant", "admin", "member", ["a"]],
      ["variant", "admin", "admin", ["b"]],
      ["variant", "owner", "member", ["c"]],
    ],
  );
  assert.deepEqual(notes, ["flow a: no sign-in saved for guest: its guest variant is not captured"]);

  // A primary role without a sign-in: the flow runs as written.
  const fallback = rolePasses(["b"], plans, (role) => role === "admin");
  assert.deepEqual(fallback.passes.map((p) => [p.kind, p.role, p.flowIds]), [["main", null, ["b"]]], "and its base is not run twice");
  assert.match(fallback.notes[0], /no sign-in saved for its primary role member: it runs as admin/);
});

test("pass env: another role's sign-in under the base's names; only a remapped pass names the role signed in as", () => {
  const env = { ADMIN_EMAIL: "a@x.dev", ADMIN_PASSWORD: "admin-pw", MEMBER_EMAIL: "m@x.dev", MEMBER_PASSWORD: "member-pw", OTHER: "1" };
  const asMember = passEnv(env, { kind: "variant", base: "admin", role: "member", flowIds: ["a"] });
  assert.deepEqual(asMember, { ...env, ADMIN_EMAIL: "m@x.dev", ADMIN_PASSWORD: "member-pw", VIBEBOARD_ROLE: "member" });
  // The flows as written: signIn() keeps each session under the role it is called with. A default pass of flows that
  // all sign in as admin plus one whose role was not detected (signIn(page, role) in a loop) must not file that one's
  // member session as admin's.
  assert.equal(passEnv(env, { kind: "variant", base: "admin", role: "admin", flowIds: ["a"] }).VIBEBOARD_ROLE, "");
  assert.deepEqual(passEnv(env, { kind: "main", base: null, role: null, flowIds: ["billing", "team", "tour"] }), { ...env, VIBEBOARD_ROLE: "" });
});

test("a failed variant: no access when expectAccess fired, or by the heuristic; broken otherwise", () => {
  const failed = (extra: Partial<FlowOutcome> = {}): FlowOutcome => ({
    flowId: "f",
    status: "failed",
    files: [],
    failure: { step: "billing", stepIndex: 1, stepCount: 1, imagePath: "/run/fail.png", message: "boom" },
    attempts: 1,
    retried: false,
    role: "member",
    ...extra,
  });
  const fired = failed({ access: "none" });
  assert.equal(settleVariant(fired, { target: "billing", callsExpectAccess: true, primaryPassed: false, device: "" }), "no-access");
  assert.equal(fired.status, "passed");
  assert.deepEqual(fired.files, [{ name: "billing", path: "/run/fail.png", device: "", access: "none" }]);

  assert.equal(settleVariant(failed(), { target: "billing", callsExpectAccess: false, primaryPassed: true, device: "" }), "no-access", "the heuristic");
  assert.equal(settleVariant(failed(), { target: "billing", callsExpectAccess: true, primaryPassed: true, device: "" }), "broken", "failed before its expectAccess");
  assert.equal(settleVariant(failed(), { target: "billing", callsExpectAccess: false, primaryPassed: false, device: "" }), "broken", "the primary failed too");
  const noImage = failed({ failure: { step: "x", stepIndex: 0, stepCount: null, imagePath: null, message: "" } });
  assert.equal(settleVariant(noImage, { target: "billing", callsExpectAccess: false, primaryPassed: true, device: "" }), "broken", "nothing to show");
  const tookIt = failed({ files: [{ name: "billing", path: "/run/b.png" }] });
  assert.equal(settleVariant(tookIt, { target: "billing", callsExpectAccess: false, primaryPassed: true, device: "" }), "broken", "it reached the screen and broke after");
  assert.equal(settleVariant({ ...failed(), status: "cancelled" }, { target: "billing", callsExpectAccess: false, primaryPassed: true, device: "" }), "not-run");
});

// ------------------------------------------------------------------ a capture through the runner service

const BILLING = `import { test } from "@playwright/test";
import { expectAccess, shot, signIn } from "./vibeboard";
test("billing", async ({ page }, testInfo) => {
  await signIn(page, "admin", async (page, { email, password }) => {
    await page.goto("/login");
    await page.fill("#email", email ?? process.env.ADMIN_EMAIL);
    await page.fill("#password", password);
  });
  await page.goto("/billing");
  await expectAccess(page, page.getByRole("heading", { name: "Billing" }));
  await shot(page, testInfo, "billing");
});
`;

const TEAM = `import { test } from "@playwright/test";
import { shot } from "./vibeboard";
test("team", async ({ page }, testInfo) => {
  await page.goto("/login");
  await page.fill("#email", process.env.ADMIN_EMAIL ?? "");
  await page.fill("#password", process.env.ADMIN_PASSWORD ?? "");
  await page.goto("/team");
  await shot(page, testInfo, "team");
});
`;

const CONFIG = { ...BOARD_CONFIG, apps: { web: { ...BOARD_CONFIG.apps.web, devices: ["desktop", "mobile"] } } };
const OWNER = { kind: "owner" as const, name: "Owner" };
const MEMBER_PASSWORD = "member-secret-pw";

/** What a flow does as a role: shot its screen, stop at expectAccess (its annotation), or fail with a screenshot. */
type Behaviour = (role: string, spec: string) => "pass" | "denied" | "fail";

interface Call {
  env: Record<string, string | undefined>;
  devices: string[];
  specs: string[];
}

/** `playwright test` writing a report of the spec filters it was given, per device project, as `behave` says. */
function fakePlaywright(calls: Call[], behave: Behaviour): ProcessAdapter {
  return {
    ...realProcesses,
    async exec(file, args, opts = {}) {
      if (!/playwright|npx/.test(file) || !args.includes("test")) return realProcesses.exec(file, args, opts);
      const env = opts.env ?? {};
      const devices = Object.keys((JSON.parse(env.VIBEBOARD_CAPTURE ?? "{}") as { devices?: Record<string, unknown> }).devices ?? {});
      const specs = args.filter((a) => a.endsWith("\\.spec\\.ts$")).map((a) => a.replace(/\\/g, "").replace(/\$$/, ""));
      calls.push({ env: { ...env }, devices, specs });
      opts.onLine?.(`signing in with ${env.ADMIN_PASSWORD}`, "stdout");
      const out = dirname(env.PLAYWRIGHT_JSON_OUTPUT_NAME as string);
      // As signIn() has it: the role signed in as, else the one the flow is written with (these sign in as admin).
      const role = env.VIBEBOARD_ROLE || "admin";
      const suites = specs.map((spec) => {
        const name = spec.replace(/^.*\//, "").replace(/\.spec\.ts$/, "");
        const tests = devices.map((device) => {
          const png = (label: string) => {
            const path = join(out, `${role}-${device}-${name}-${label}.png`);
            writeFileSync(path, solidPng(8, 8, label === "fail" ? [200, 0, 0, 255] : [0, 0, 200, 255]));
            return path;
          };
          const what = behave(role, name);
          if (what === "pass") {
            return { projectName: `vibeboard@${device}`, status: "expected", results: [{ status: "passed", attachments: [{ name: `vibeboard:${name}`, path: png("shot"), contentType: "image/png" }] }] };
          }
          return {
            projectName: `vibeboard@${device}`,
            status: "unexpected",
            ...(what === "denied" ? { annotations: [{ type: "vibeboard-access", description: "none" }] } : {}),
            results: [{ status: "failed", attachments: [{ name: "screenshot", path: png("fail"), contentType: "image/png" }], errors: [{ message: `Error: ${what === "denied" ? "no access" : "timeout"}` }] }],
          };
        });
        return { file: spec, specs: [{ title: name, file: spec, tests }] };
      });
      writeFileSync(env.PLAYWRIGHT_JSON_OUTPUT_NAME as string, JSON.stringify({ suites }));
      const result: ExecResult = { code: 0, signal: null, stdout: "", stderr: "", timedOut: false, error: null };
      return result;
    },
  };
}

interface Setup {
  fx: BoardFixture;
  runner: RunnerServiceImpl;
  calls: Call[];
  ingested: IngestInput[];
}

async function setup(plans: [string, FlowRolePlan][], behave: Behaviour, files: Record<string, string> = { "e2e/billing.spec.ts": BILLING, "e2e/team.spec.ts": TEAM }): Promise<Setup> {
  const fx = await createBoardFixture(files);
  writeFileSync(join(fx.repo.root, "vibeboard.config.json"), `${JSON.stringify(CONFIG, null, 2)}\n`);
  fx.repo.git("commit", "-qam", "devices");
  const accounts = accountsFile(fx.ctx.home, fx.project.id);
  saveAccount(null, accounts, "admin", { email: "admin@example.com", password: "admin-secret-pw" });
  saveAccount(null, accounts, "member", { email: "member@example.com", password: MEMBER_PASSWORD });
  saveAccount(null, accounts, "guest", { email: "guest@example.com" });
  // The board's plan is its own concern (rolePlan); here it is what the test says.
  fx.board.rolePlan = (_projectId: string, flowIds: string[]) => new Map(plans.filter(([id]) => flowIds.includes(id)));
  const ingested: IngestInput[] = [];
  const ingest = fx.board.ingest.bind(fx.board);
  fx.board.ingest = async (input) => {
    ingested.push(input);
    return ingest(input);
  };
  const calls: Call[] = [];
  const runner = new RunnerServiceImpl(fx.ctx, { procs: fakePlaywright(calls, behave) });
  fx.ctx.services.runner = runner;
  await runner.refreshFlows(fx.project.id);
  return { fx, runner, calls, ingested };
}

async function capture(s: Setup): Promise<{ run: Run; log: string }> {
  const [queued] = await s.runner.capture({ projectId: s.fx.project.id, trigger: "manual", priority: "manual", requestedBy: OWNER });
  const run = await s.runner.wait(queued.id);
  return { run, log: readFileSync(join(s.runner.runDir(run), "run.log"), "utf8") };
}

const ingests = (s: Setup) => s.ingested.map((i) => ({ flow: i.flowId.replace(/^e2e\//, ""), role: i.role ?? null, files: i.files.map((f) => `${f.name}@${f.device ?? ""}${f.access ? `:${f.access}` : ""}`) }));

test("variants: each other role on the primary device with its sign-in remapped; no access is a shot, never a failing flow", async () => {
  const s = await setup([plan("e2e/billing.spec.ts", "admin", "admin", ["member", "guest"]), plan("e2e/team.spec.ts", "admin", "admin", ["member"])], (role, spec) =>
    role === "member" ? (spec === "billing" ? "denied" : "fail") : "pass",
  );
  try {
    const { run, log } = await capture(s);
    const runDir = s.runner.runDir(run);
    assert.equal(s.calls.length, 2, "the primary pass, then member's");
    const [main, member] = s.calls;
    assert.deepEqual([main.env.VIBEBOARD_ROLE, main.env.ADMIN_EMAIL, main.devices], ["", "admin@example.com", ["desktop", "mobile"]]);
    assert.deepEqual([member.env.VIBEBOARD_ROLE, member.env.ADMIN_EMAIL, member.env.ADMIN_PASSWORD, member.devices], ["member", "member@example.com", MEMBER_PASSWORD, ["desktop"]]);
    assert.equal(main.env.VIBEBOARD_AUTH_DIR, join(runDir, "auth"));
    assert.equal(member.env.VIBEBOARD_AUTH_DIR, join(runDir, "auth"), "one sign-in cache per run, a file per role");
    assert.equal(dirname(member.env.PLAYWRIGHT_JSON_OUTPUT_NAME as string), join(runDir, "roles", "variant-admin-as-member"), "each pass its own report");

    assert.deepEqual(ingests(s), [
      { flow: "billing.spec.ts", role: null, files: ["billing@"] },
      { flow: "billing.spec.ts", role: null, files: ["billing@mobile"] },
      { flow: "team.spec.ts", role: null, files: ["team@"] },
      { flow: "team.spec.ts", role: null, files: ["team@mobile"] },
      { flow: "billing.spec.ts", role: "member", files: ["billing@:none"] },
      { flow: "team.spec.ts", role: "member", files: ["team@:none"] },
    ]);
    const denied = s.ingested.at(-2)?.files[0];
    assert.match(denied?.path ?? "", /member-desktop-billing-fail\.png$/, "the failure screenshot stands for the screen");

    assert.equal(run.status, "passed", "variants never fail the run");
    const results = JSON.parse(readFileSync(join(runDir, "flows.json"), "utf8")) as { flowId: string }[];
    assert.equal(results.length, 4, "flow results are the primary runs'");
    for (const flow of s.fx.board.flows(s.fx.project.id)) assert.equal(flow.health.lastStatus, "passed", flow.id);

    assert.match(log, /flow e2e\/billing\.spec\.ts: no access as member/);
    assert.match(log, /flow e2e\/team\.spec\.ts: no access as member/);
    assert.match(log, /no sign-in saved for guest: its guest variant is not captured/);
    assert.match(log, /role variants: 2 captured \(2 no access\)/);
    assert.ok(!log.includes(MEMBER_PASSWORD), "the remapped password is redacted");
    assert.ok(!existsSync(join(runDir, "auth")), "the run's signed-in sessions end with it");
  } finally {
    await s.runner.stop();
    s.fx.cleanup();
  }
});

test("a primary role other than the base: every device as the primary, the base as a variant; a broken variant leaves health alone", async () => {
  const s = await setup([plan("e2e/billing.spec.ts", "admin", "member", ["admin"])], (role) => (role === "member" ? "pass" : "fail"), { "e2e/billing.spec.ts": BILLING });
  try {
    const { run, log } = await capture(s);
    assert.equal(s.calls.length, 2);
    const [main, admin] = s.calls;
    assert.deepEqual([main.env.VIBEBOARD_ROLE, main.env.ADMIN_EMAIL, main.devices], ["member", "member@example.com", ["desktop", "mobile"]]);
    assert.deepEqual([admin.env.VIBEBOARD_ROLE, admin.env.ADMIN_EMAIL, admin.devices], ["", "admin@example.com", ["desktop"]], "as written: signIn() names the session itself");
    assert.deepEqual(ingests(s), [
      { flow: "billing.spec.ts", role: "member", files: ["billing@"] },
      { flow: "billing.spec.ts", role: "member", files: ["billing@mobile"] },
    ], "the admin run broke before its expectAccess: no shot");
    assert.equal(run.status, "passed");
    const [flow] = s.fx.board.flows(s.fx.project.id);
    assert.equal(flow.health.lastStatus, "passed");
    assert.equal(flow.health.failure, null);
    assert.match(log, /flow e2e\/billing\.spec\.ts as admin: broke at billing \(on desktop\) before reaching its screen/);
    assert.match(log, /role variants: 0 captured, 1 broken/);
  } finally {
    await s.runner.stop();
    s.fx.cleanup();
  }
});

test("a capture that leaves out the primary device takes no variants", async () => {
  const s = await setup([plan("e2e/billing.spec.ts", "admin", "admin", ["member"])], () => "pass", { "e2e/billing.spec.ts": BILLING });
  try {
    const [queued] = await s.runner.capture({ projectId: s.fx.project.id, devices: ["mobile"], trigger: "manual", priority: "manual", requestedBy: OWNER });
    const run = await s.runner.wait(queued.id);
    assert.equal(s.calls.length, 1);
    assert.deepEqual(s.calls[0].devices, ["mobile"]);
    assert.match(readFileSync(join(s.runner.runDir(run), "run.log"), "utf8"), /role variants not captured: they are taken on Web's primary device/);
  } finally {
    await s.runner.stop();
    s.fx.cleanup();
  }
});

// ------------------------------------------------------------------ open a screen as a role

const BOTH = `import { test } from "@playwright/test";
import { shot } from "./vibeboard";
test("handover", async ({ page }, testInfo) => {
  await page.fill("#email", process.env.ADMIN_EMAIL ?? "");
  await page.fill("#email", process.env.MEMBER_EMAIL ?? "");
  await shot(page, testInfo, "handover");
});
`;

test("open as a role: its sign-in under the flow's own names; refused for a flow of several roles, an unknown role or one with nothing saved", async () => {
  const s = await setup([], () => "pass", { "e2e/billing.spec.ts": BILLING, "e2e/handover.spec.ts": BOTH });
  try {
    const opened = await s.runner.openScreen(s.fx.project.id, "billing", { role: "member" }, OWNER);
    assert.deepEqual(openTarget(s.fx.ctx.db, opened.id), { screenId: "billing", shot: "billing", role: "member", base: "admin" });
    await s.runner.wait(opened.id);
    const call = s.calls.at(-1);
    assert.deepEqual([call?.env.VIBEBOARD_ROLE, call?.env.ADMIN_EMAIL, call?.env.ADMIN_PASSWORD, call?.env.VIBEBOARD_OPEN_AT], ["member", "member@example.com", MEMBER_PASSWORD, "billing"]);

    const own = await s.runner.openScreen(s.fx.project.id, "billing", { role: "admin" }, OWNER);
    assert.equal(openTarget(s.fx.ctx.db, own.id)?.role, undefined, "the flow's own role needs no remap");
    await s.runner.wait(own.id);
    assert.equal(s.calls.at(-1)?.env.ADMIN_EMAIL, "admin@example.com");

    await assert.rejects(s.runner.openScreen(s.fx.project.id, "handover", { role: "admin" }, OWNER), (err: { status?: number; code?: string; message: string }) => err.status === 400 && err.code === "no_role_variants" && /signs in as 2 roles/.test(err.message));
    await assert.rejects(s.runner.openScreen(s.fx.project.id, "billing", { role: "nobody" }, OWNER), (err: { status?: number; code?: string }) => err.status === 400 && err.code === "unknown_role");
    await assert.rejects(s.runner.openScreen(s.fx.project.id, "billing", { role: "guest" }, OWNER), (err: { status?: number; code?: string }) => err.status === 409 && err.code === "needs_sign_in");
  } finally {
    await s.runner.stop();
    s.fx.cleanup();
  }
});
