// Role variants end to end, with the real board and a fake Playwright (docs/plans/screen-flows-and-store.md,
// decisions 8-12): a flow's `vibeboard-roles:` header is read by discovery and kept by sync (flows.variant_roles),
// the board's rolePlan turns it into a run plan, the runner runs the flow as its own role on every device and as
// the other ticked role on the primary device with that role's sign-in under the flow's own env names, ingest
// stores the variant under "@<role>" with its access, and the board view shows it with the screen's roles. The
// owner's ticks (setScreenRoles) change the next capture's plan, and the web's card logic reads the board's answer
// (role switcher, default variant, no-access lock). The runner's own tests stub the plan and the board's own tests
// feed ingest by hand: this one checks the seams between them.
import assert from "node:assert/strict";
import { readFileSync, writeFileSync } from "node:fs";
import { dirname, join } from "node:path";
import { test } from "node:test";
import { accountsFile, saveAccount } from "../../../src/runner/accounts.ts";
import { realProcesses, type ExecResult, type ProcessAdapter } from "../../../src/runner/procs.ts";
import { RunnerServiceImpl } from "../../../src/runner/service.ts";
import type { BoardScreen, Run } from "../../../src/shared/types.ts";
import { defaultKey, keyOn, missingWhy, OTHER_DEVICES, roleChoices, shotAt } from "../../../web/src/board/variants.ts";
import { BOARD_CONFIG, createBoardFixture } from "../../helpers/board.ts";
import { solidPng } from "../../helpers/ctx.ts";

// The flow as the prompts ask for it: one flow for the screen, signed in as its base role through the helper, the
// roles worth seeing it as in its header, and expectAccess() right before the target shot.
const BILLING = `// vibeboard-roles: admin, member
import { test } from "@playwright/test";
import { expectAccess, shot, signIn } from "./vibeboard";
import { login } from "./login";
test("billing", async ({ page }, testInfo) => {
  await signIn(page, "admin", login);
  await page.goto("/billing");
  await expectAccess(page, page.getByRole("heading", { name: "Billing" }));
  await shot(page, testInfo, "billing");
});
`;

const CONFIG = { ...BOARD_CONFIG, apps: { web: { ...BOARD_CONFIG.apps.web, devices: ["desktop", "mobile"] } } };
const OWNER = { kind: "owner" as const, name: "Owner" };

/** What the app shows a role: the billing page, or a refusal at expectAccess (its "vibeboard-access" annotation). */
type Shows = (role: string) => "billing" | "denied";

interface Call {
  role: string;
  adminEmail: string;
  devices: string[];
}

/** `playwright test` writing a report per device project: each role's page in its own colour, as `shows` says. */
function fakePlaywright(calls: Call[], shows: Shows): ProcessAdapter {
  const colour: Record<string, [number, number, number, number]> = { admin: [0, 0, 200, 255], member: [0, 160, 0, 255] };
  return {
    ...realProcesses,
    async exec(file, args, opts = {}) {
      if (!/playwright|npx/.test(file) || !args.includes("test")) return realProcesses.exec(file, args, opts);
      const env = opts.env ?? {};
      const devices = Object.keys((JSON.parse(env.VIBEBOARD_CAPTURE ?? "{}") as { devices?: Record<string, unknown> }).devices ?? {});
      // As signIn() has it: the role signed in as, else the one the flow is written with (admin).
      const role = env.VIBEBOARD_ROLE || "admin";
      calls.push({ role, adminEmail: env.ADMIN_EMAIL ?? "", devices });
      const out = dirname(env.PLAYWRIGHT_JSON_OUTPUT_NAME as string);
      const tests = devices.map((device) => {
        const png = (label: string, rgba: [number, number, number, number]) => {
          const path = join(out, `${role}-${device}-${label}.png`);
          writeFileSync(path, solidPng(8, 8, rgba));
          return path;
        };
        if (shows(role) === "billing") {
          return { projectName: `vibeboard@${device}`, status: "expected", results: [{ status: "passed", attachments: [{ name: "vibeboard:billing", path: png("billing", colour[role] ?? [9, 9, 9, 255]), contentType: "image/png" }] }] };
        }
        return {
          projectName: `vibeboard@${device}`,
          status: "unexpected",
          annotations: [{ type: "vibeboard-access", description: "none" }],
          results: [{ status: "failed", attachments: [{ name: "screenshot", path: png("denied", [200, 0, 0, 255]), contentType: "image/png" }], errors: [{ message: "Error: no access: the Billing heading is not shown" }] }],
        };
      });
      // The spec as the runner filtered it (a path regex), as its report names it.
      const spec = args.filter((a) => a.endsWith("\\.spec\\.ts$")).map((a) => a.replace(/\\/g, "").replace(/\$$/, ""))[0];
      writeFileSync(env.PLAYWRIGHT_JSON_OUTPUT_NAME as string, JSON.stringify({ suites: [{ file: spec, specs: [{ title: "billing", file: spec, tests }] }] }));
      const result: ExecResult = { code: 0, signal: null, stdout: "", stderr: "", timedOut: false, error: null };
      return result;
    },
  };
}

test("a single-role flow with two ticked roles: header -> plan -> passes -> '' and '@member' shots -> board variants; the owner's ticks steer the next capture", async () => {
  const fx = await createBoardFixture({ "e2e/billing.spec.ts": BILLING, "e2e/login.ts": "export async function login() {}\n" });
  writeFileSync(join(fx.repo.root, "vibeboard.config.json"), `${JSON.stringify(CONFIG, null, 2)}\n`);
  fx.repo.git("add", "-A");
  fx.repo.git("commit", "-qm", "devices");
  const accounts = accountsFile(fx.ctx.home, fx.project.id);
  saveAccount(null, accounts, "admin", { email: "admin@example.com", password: "admin-secret-pw" });
  saveAccount(null, accounts, "member", { email: "member@example.com", password: "member-secret-pw" });
  let shows: Shows = () => "billing";
  const calls: Call[] = [];
  const runner = new RunnerServiceImpl(fx.ctx, { procs: fakePlaywright(calls, (role) => shows(role)) });
  fx.ctx.services.runner = runner;
  const capture = async (): Promise<Run> => {
    const [queued] = await runner.capture({ projectId: fx.project.id, trigger: "manual", priority: "manual", requestedBy: OWNER });
    return runner.wait(queued.id);
  };
  const billing = async (): Promise<BoardScreen> => {
    const board = await fx.board.board(fx.project.id);
    const screen = board.screens.find((s) => s.id === "billing");
    assert.ok(screen, "billing is on the board");
    return screen;
  };
  const keys = (): string[] => (fx.ctx.db.prepare("SELECT DISTINCT device FROM shots WHERE project_id = ? AND screen_id = 'billing' ORDER BY device").all(fx.project.id) as { device: string }[]).map((r) => r.device);
  try {
    await runner.refreshFlows(fx.project.id);
    const [flow] = fx.board.flows(fx.project.id);
    assert.deepEqual([flow.id, flow.roles, flow.variantRoles, flow.targetScreen], ["e2e/billing.spec.ts", ["admin"], ["admin", "member"], "billing"], "the header and the signIn() role, as sync keeps them");
    assert.deepEqual([...fx.board.rolePlan(fx.project.id, [flow.id]).values()], [{ flowId: flow.id, base: "admin", primary: "admin", others: ["member"] }]);

    // 1. Admin on every device, member on the primary device with its sign-in under ADMIN_*.
    const first = await capture();
    assert.equal(first.status, "passed", readFileSync(join(runner.runDir(first), "run.log"), "utf8"));
    assert.deepEqual(calls.map((c) => [c.role, c.adminEmail, c.devices]), [
      ["admin", "admin@example.com", ["desktop", "mobile"]],
      ["member", "member@example.com", ["desktop"]],
    ]);
    assert.deepEqual(keys(), ["", "@member", "mobile"], "the base role keeps plain keys; member is a variant of the primary device");
    let screen = await billing();
    assert.deepEqual(screen.variants, { base: "admin", primary: "admin", ticked: ["admin", "member"], edited: false });
    assert.deepEqual(Object.keys(screen.devices ?? {}).sort(), ["@member", "mobile"]);
    const member = screen.devices?.["@member"]?.current;
    assert.ok(member, "member's shot is the variant's current one");
    assert.equal(member.version, 1);
    assert.notEqual(member.access, "none");
    assert.equal(screen.current?.version, 1, "admin's desktop shot is the screen's own");
    assert.equal(fx.board.flows(fx.project.id)[0].health.lastStatus, "passed");

    // 2. Member loses access: expectAccess() fires, the failure screenshot is member's next version, "no access".
    shows = (role) => (role === "member" ? "denied" : "billing");
    const second = await capture();
    assert.equal(second.status, "passed", "a variant never fails the run");
    screen = await billing();
    const denied = screen.devices?.["@member"]?.current;
    assert.deepEqual([denied?.version, denied?.access], [2, "none"]);
    assert.equal(screen.current?.version, 1, "admin's pixels did not move: confirmed, not a new version");
    const detail = await fx.board.screen(fx.project.id, "billing");
    assert.deepEqual(detail.devices["@member"]?.versions.map((sh) => [sh.version, sh.access ?? null]), [[1, null], [2, "none"]], "the version viewer's history of the variant");
    assert.deepEqual(detail.variants, screen.variants);
    assert.equal(fx.board.flows(fx.project.id)[0].health.lastStatus, "passed", "no access is not a failing flow");
    assert.deepEqual(
      roleChoices(screen, ["", "mobile"]).map((c) => [c.role, c.captured, c.noAccess]),
      [
        ["admin", true, false],
        ["member", true, true],
      ],
      "the card's switcher: member locked as no access",
    );

    // 3. The owner makes member the primary role: member on every device, admin (the base) on the primary device.
    fx.board.setScreenRoles(fx.project.id, "billing", { roles: ["admin", "member"], primaryRole: "member" });
    assert.deepEqual([...fx.board.rolePlan(fx.project.id, [flow.id]).values()], [{ flowId: flow.id, base: "admin", primary: "member", others: ["admin"] }]);
    shows = () => "billing";
    calls.length = 0;
    await capture();
    assert.deepEqual(calls.map((c) => [c.role, c.adminEmail, c.devices]), [
      ["member", "member@example.com", ["desktop", "mobile"]],
      ["admin", "admin@example.com", ["desktop"]],
    ]);
    assert.deepEqual(keys(), ["", "@member", "mobile", "mobile@member"], "the primary role on another device is mobile@member");
    screen = await billing();
    assert.deepEqual(screen.variants, { base: "admin", primary: "member", ticked: ["member", "admin"], edited: true });
    assert.deepEqual([screen.devices?.["@member"]?.current?.version, screen.devices?.["@member"]?.current?.access ?? null], [3, null], "member can reach it again: a new version");
    const v = screen.variants;
    assert.equal(defaultKey(v), "@member", "the card opens on the primary role");
    assert.ok(shotAt(screen, keyOn("mobile", "member", v)), "member on mobile");
    assert.ok(shotAt(screen, keyOn("", "admin", v)), "admin on the primary device");
    assert.equal(shotAt(screen, keyOn("mobile", "admin", v))?.version, 1, "admin's mobile shot from before is still there");
    assert.equal(missingWhy("tablet", "admin", v), OTHER_DEVICES);

    // 4. The owner unticks member and follows the flow's own role: the flow runs exactly as before roles.
    fx.board.setScreenRoles(fx.project.id, "billing", { roles: ["admin"], primaryRole: null });
    assert.equal(fx.board.rolePlan(fx.project.id, [flow.id]).size, 0, "no plan: nothing but the base to run");
    calls.length = 0;
    await capture();
    assert.deepEqual(calls.map((c) => [c.role, c.adminEmail, c.devices]), [["admin", "admin@example.com", ["desktop", "mobile"]]]);
  } finally {
    await runner.stop();
    fx.cleanup();
  }
});
