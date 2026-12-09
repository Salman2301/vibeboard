import assert from "node:assert/strict";
import { mkdtempSync, readFileSync, statSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { test } from "node:test";
import type { VibeBoardConfig } from "../../../src/shared/config.ts";
import { accountEnv, accountEnvNames, accountsFile, listAccounts, missingAccounts, removeAccount, rolesUsedBy, saveAccount } from "../../../src/runner/accounts.ts";
import { validateConfig } from "../../../src/board/config-file.ts";
import { errorTail } from "../../../src/runner/procs.ts";

const config = {
  version: 1,
  apps: { mobile: { title: "Mobile", platform: "ios", runner: "maestro", flowsDir: ".maestro", inputs: ["src/**"] } },
  accounts: { member: { title: "Member", description: "Unlocked gym member", apps: ["mobile"] }, "gym-owner": { title: "Gym owner" } },
} as unknown as VibeBoardConfig;

const file = () => accountsFile(mkdtempSync(join(tmpdir(), "vibeboard-accounts-")), "prj_1");

test("env names: upper case, dashes as underscores", () => {
  assert.deepEqual(accountEnvNames("gym-owner"), { email: "GYM_OWNER_EMAIL", password: "GYM_OWNER_PASSWORD" });
});

test("config roles are listed without credentials until saved", () => {
  const f = file();
  const list = listAccounts(config, f);
  assert.deepEqual(list.map((a) => [a.id, a.source, a.ready]), [["member", "config", false], ["gym-owner", "config", false]]);
  assert.equal(list[0].description, "Unlocked gym member");
  assert.deepEqual(accountEnv(config, f), { env: {}, secrets: [] });
});

test("saving credentials: a 0600 file, env for flows, the password only as a secret", () => {
  const f = file();
  const saved = saveAccount(config, f, "member", { email: " m@example.com ", password: "hunter22" });
  assert.equal(saved.ready, true);
  assert.equal(saved.email, "m@example.com");
  assert.equal("password" in saved, false);
  assert.equal(statSync(f).mode & 0o777, 0o600);
  assert.deepEqual(accountEnv(config, f), { env: { MEMBER_EMAIL: "m@example.com", MEMBER_PASSWORD: "hunter22" }, secrets: ["hunter22"] });
  // Omitting the password keeps it; "" removes it.
  saveAccount(config, f, "member", { email: "n@example.com" });
  assert.equal(accountEnv(config, f).env.MEMBER_PASSWORD, "hunter22");
  assert.equal(saveAccount(config, f, "member", { password: "" }).ready, false);
});

test("roles added on the board, validation and removal", () => {
  const f = file();
  saveAccount(config, f, "coach", { title: "Coach", description: "Trainer at the gym" });
  assert.deepEqual(listAccounts(config, f).map((a) => [a.id, a.source]), [["member", "config"], ["gym-owner", "config"], ["coach", "local"]]);
  assert.throws(() => saveAccount(config, f, "Bad Id", {}), /Role ids/);
  assert.throws(() => saveAccount(config, f, "coach", { apps: ["tv"] }), /Unknown app/);
  assert.throws(() => saveAccount(config, f, "coach", { password: "abc" }), /shorter than 4/);
  removeAccount(config, f, "coach");
  assert.equal(listAccounts(config, f).some((a) => a.id === "coach"), false);
  // A config role stays listed, only its saved part goes.
  saveAccount(config, f, "member", { email: "m@example.com", password: "hunter22" });
  removeAccount(config, f, "member");
  assert.equal(listAccounts(config, f).find((a) => a.id === "member")?.email, null);
  assert.throws(() => removeAccount(config, f, "nobody"), /No role/);
});

test("a broken accounts file is reported, not ignored", () => {
  const f = file();
  saveAccount(config, f, "member", { email: "m@example.com" });
  writeFileSync(f, "{ nope");
  assert.throws(() => listAccounts(config, f), /not valid JSON/);
});

test("flows: which roles they use, and why one cannot sign in", () => {
  const f = file();
  saveAccount(config, f, "member", { email: "m@example.com", password: "hunter22" });
  const list = listAccounts(config, f);
  const flow = "- runFlow:\n    file: sign-in.yaml\n    env:\n      EMAIL: ${MEMBER_EMAIL}\n      PASSWORD: ${MEMBER_PASSWORD}\n";
  assert.deepEqual(rolesUsedBy(flow, list).map((a) => a.id), ["member"]);
  assert.equal(missingAccounts(flow, list), null);
  assert.match(missingAccounts("page.fill('#e', process.env.GYM_OWNER_EMAIL!)", list) ?? "", /no sign-in saved for "Gym owner" \(gym-owner\)/);
  // Other *_EMAIL variables are not roles.
  assert.equal(missingAccounts("inputText: ${NEW_EMAIL}", list), null);
  assert.equal(missingAccounts("inputText: ${XMEMBER_EMAIL}", list), null);
});

test("credentials in vibeboard.config.json are refused", () => {
  const errors = validateConfig({ ...config, accounts: { member: { email: "m@example.com", password: "x" } } });
  assert.ok(errors.some((e) => /credentials do not belong in the config/.test(e)));
  assert.deepEqual(validateConfig(config), []);
  assert.ok(validateConfig({ ...config, accounts: { Member: {} } }).some((e) => /role ids/.test(e)));
});

test("errorTail: the cause first, npm and node warnings dropped", () => {
  const out = [
    'npm warn Unknown project config "shamefully-hoist". This will stop working in the next major version of npm.',
    'npm warn Unknown project config "public-hoist-pattern".',
    'npm error npx canceled due to missing packages and no YES option: ["playwright@1.64.1"]',
    "npm error A complete log of this run can be found in: /x.log",
  ].join("\n");
  const tail = errorTail(out, 6);
  assert.equal(tail[0], 'npm error npx canceled due to missing packages and no YES option: ["playwright@1.64.1"]');
  assert.equal(tail.length, 2);
  assert.deepEqual(errorTail("(node:1) [DEP0205] DeprecationWarning: x\nall good", 4), ["all good"]);
  assert.deepEqual(errorTail("line a\nError: boom\nline c", 4), ["Error: boom", "line a", "line c"]);
  assert.equal(readFileSync(new URL("../../../src/runner/pw-bridge.mjs", import.meta.url), "utf8").includes("registerHooks"), true);
});

test("children never inherit ELECTRON_RUN_AS_NODE from vibeboard", async () => {
  const { cleanEnv } = await import("../../../src/runner/procs.ts");
  assert.deepEqual(cleanEnv({ A: "1", ELECTRON_RUN_AS_NODE: "1", B: undefined }), { A: "1" });
  const before = process.env.ELECTRON_RUN_AS_NODE;
  process.env.ELECTRON_RUN_AS_NODE = "1";
  try {
    assert.equal("ELECTRON_RUN_AS_NODE" in cleanEnv(undefined), false);
  } finally {
    if (before === undefined) delete process.env.ELECTRON_RUN_AS_NODE;
    else process.env.ELECTRON_RUN_AS_NODE = before;
  }
});

test("flows waiting for a sign-in: which roles, read from the flow files", async () => {
  const { blockedFlows, signInBlock } = await import("../../../src/runner/accounts.ts");
  const f = file();
  saveAccount(config, f, "member", { email: "m@example.com", password: "hunter22" });
  const list = listAccounts(config, f);
  const block = signInBlock("process.env.GYM_OWNER_EMAIL; process.env.MEMBER_EMAIL", list);
  assert.deepEqual(block?.roles, ["gym-owner"]);
  const dir = mkdtempSync(join(tmpdir(), "vibeboard-flows-"));
  writeFileSync(join(dir, "owner.spec.ts"), "await page.fill('#email', process.env.GYM_OWNER_EMAIL!);");
  writeFileSync(join(dir, "member.yaml"), "- inputText: ${MEMBER_EMAIL}");
  const blocked = blockedFlows(
    [
      { flowId: "owner.spec.ts", file: join(dir, "owner.spec.ts") },
      { flowId: "member.yaml", file: join(dir, "member.yaml") },
      { flowId: "gone.yaml", file: join(dir, "gone.yaml") },
    ],
    list,
  );
  assert.deepEqual([...blocked.keys()], ["owner.spec.ts"]);
  // A flow that signs in through vibeboard's helper never names GYM_OWNER_EMAIL: its signIn() call is the role use.
  writeFileSync(join(dir, "settings.spec.ts"), 'await signIn(page, "gym-owner", async (page, { email, password }) => {});');
  writeFileSync(join(dir, "home.spec.ts"), 'await signIn(page, "member", login); const label = "gym-owner";');
  assert.deepEqual(
    [...blockedFlows([{ flowId: "settings.spec.ts", file: join(dir, "settings.spec.ts") }, { flowId: "home.spec.ts", file: join(dir, "home.spec.ts") }], list).keys()],
    ["settings.spec.ts"],
  );
  assert.deepEqual(rolesUsedBy("await logInAs('gym-owner')", list).map((a) => a.id), ["gym-owner"]);
  assert.deepEqual(rolesUsedBy('signInAsGymOwner(page, "gym-owner-2")', list), [], "another role id that starts the same is not this one");
  // Every role saved: nothing is read or held back.
  saveAccount(config, f, "gym-owner", { email: "o@example.com", password: "hunter33" });
  assert.equal(blockedFlows([{ flowId: "owner.spec.ts", file: join(dir, "owner.spec.ts") }], listAccounts(config, f)).size, 0);
});

test("old 'sign in' failures do not count against a flow's health", async () => {
  const { computeHealth } = await import("../../../src/runner/health.ts");
  const health = computeHealth([]);
  assert.equal(health.needsSignIn, null);
  assert.equal(health.failure, null);
});
