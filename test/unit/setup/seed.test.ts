// Auto-seed with AI (src/setup/seed.ts): starting a seed generates the passwords into seed.env (0600) and
// needs confirm, no production data without a configured local environment and no other open seed task.
// submit_accounts takes {role, email} only from the running seed task's own worktree, reads each password
// from seed.env, saves them with the Sign-ins card's own store and never answers, logs or keeps a password
// elsewhere. The seed prompt's variables carry roles, emails, env names and the env file, never a password.
import assert from "node:assert/strict";
import { existsSync, readFileSync, statSync, writeFileSync } from "node:fs";
import { dirname, join } from "node:path";
import { test } from "node:test";
import { fileURLToPath } from "node:url";
import type { McpCallCtx, McpRegistry, McpToolDef, Services } from "../../../src/core/context.ts";
import { HttpError } from "../../../src/core/context.ts";
import { accountsFile, listAccounts, saveAccount } from "../../../src/runner/accounts.ts";
import { parseSeedAccounts, readSeedEnv, registerSeedMcp, SeedService, seedEnvFile, seedFile, seedPassword, writeSeedEnv } from "../../../src/setup/seed.ts";
import type { VibeBoardConfig } from "../../../src/shared/config.ts";
import { seedBlocked, seedOpenReason, seedResultLine, seedRoles, type SeedLocalEnv } from "../../../src/shared/seed.ts";
import type { Author, Project, ProjectSetup, SetupRole, Task, TaskKind, TaskState } from "../../../src/shared/types.ts";
import { renderTemplate } from "../../../src/tasks/template.ts";
import { PromptVarsBuilder } from "../../../src/tasks/vars.ts";
import { createTestCtx } from "../../helpers/ctx.ts";

const owner: Author = { kind: "owner", name: "Owner" };
const project = { id: "prj_1", slug: "demo", name: "Demo", root: "/tmp/demo", baseBranch: "main", updatedAt: "2026-10-01T00:00:00.000Z" } as Project;
const other = { ...project, id: "prj_2", slug: "other", name: "Other" } as Project;
const config = { version: 1, apps: { web: { title: "Web", platform: "web", runner: "playwright", flowsDir: "e2e" } } } as unknown as VibeBoardConfig;
const PASSWORD = "Zq8!vT3#pLm9xW2@kR7s";

const role = (id: string, title: string, extra: Partial<SetupRole> = {}): SetupRole => ({ id, title, description: `${title}s`, public: false, apps: [], home: "/home", signIn: "email + password at /login", accountHint: null, ...extra });

function harness(opts: { productionData?: boolean; localEnv?: SeedLocalEnv | null; launchFails?: boolean } = {}) {
  const tasks: Task[] = [];
  const launched: { kind: TaskKind; projectId: string }[] = [];
  const setup: ProjectSetup = {
    projectId: project.id,
    state: "ready",
    initTaskId: null,
    proposal: null,
    roles: [{ ...role("public", "Public"), public: true }, role("admin", "Admin"), role("member", "Member", { accountHint: "prisma/seed.ts" })],
    environments: [],
    budget: 20,
    productionData: opts.productionData ?? false,
    confirmedAt: "2026-10-01T00:00:00.000Z",
    updatedAt: "2026-10-01T00:00:00.000Z",
  };
  const services = {
    projects: {
      get: (ref: string) => {
        for (const p of [project, other]) if (ref === p.id || ref === p.slug) return p;
        throw new HttpError(404, "Unknown project", "unknown_project");
      },
      config: () => config,
      list: () => [project, other],
    },
    tasks: {
      get: (id: string) => {
        const t = tasks.find((x) => x.id === id);
        if (!t) throw new HttpError(404, "Unknown task", "unknown_task");
        return t;
      },
      list: (projectId: string) => tasks.filter((t) => t.projectId === projectId),
      launch: async (projectId: string, kind: TaskKind) => {
        if (opts.launchFails) throw new HttpError(503, "T3 is down", "t3_down");
        launched.push({ kind, projectId });
        return addTask(kind, "sending", projectId);
      },
    },
    setup: { get: () => setup },
  } as unknown as Partial<Services>;
  const ctx = createTestCtx(services);
  const addTask = (kind: TaskKind, state: TaskState = "working", projectId = project.id): Task => {
    const t = { id: `tsk_${tasks.length + 1}`, number: tasks.length + 1, kind, state, projectId, title: "Seed sign-ins for Demo", thread: null } as unknown as Task;
    tasks.push(t);
    return t;
  };
  const seed = new SeedService(ctx, () => opts.localEnv ?? null);
  const envFile = seedEnvFile(ctx.home, project.id);
  /** What start() writes: the generated sign-ins, read back as {ADMIN_PASSWORD: …}. */
  const generate = () => {
    writeSeedEnv(envFile, seedRoles(setup));
    return readSeedEnv(envFile);
  };
  return { ctx, seed, setup, tasks, addTask, launched, envFile, generate, file: accountsFile(ctx.home, project.id) };
}

const accounts = [
  { role: "admin", email: "admin@vibeboard.test" },
  { role: "member", email: "member@vibeboard.test" },
];

const code = (c: string) => (e: unknown) => e instanceof HttpError && e.code === c;

test("parseSeedAccounts checks roles and emails, takes no password and never quotes an unknown value", () => {
  assert.deepEqual(parseSeedAccounts([{ role: " admin ", email: " a@b.test " }], ["admin"]), [{ role: "admin", email: "a@b.test" }]);
  for (const bad of [null, [], "x", {}]) assert.throws(() => parseSeedAccounts(bad, ["admin"]), code("invalid_accounts"));
  const cases: unknown[][] = [
    [{ role: "owner", email: "o@b.test" }],
    [{ role: "public", email: "p@b.test" }],
    [{ role: "admin", email: "a@b.test" }, { role: "admin", email: "b@b.test" }],
    [{ role: "admin", email: "not-an-email" }],
    // A password is refused (vibeboard generated them), and a password put in the role field is not repeated.
    [{ role: "admin", email: "a@b.test", password: PASSWORD }],
    [{ role: PASSWORD, email: "a@b.test" }],
    [{ role: "admin", email: PASSWORD }],
  ];
  for (const input of cases) {
    assert.throws(
      () => parseSeedAccounts(input, ["admin", "member"]),
      (e: unknown) => e instanceof HttpError && e.code === "invalid_accounts" && !e.message.includes(PASSWORD) && !e.message.includes(PASSWORD.slice(0, 8)),
      JSON.stringify(input).slice(0, 80),
    );
  }
  // Generated passwords: long, random, shell and dotenv safe.
  const a = seedPassword();
  assert.match(a, /^[A-Za-z][A-Za-z0-9_-]{26,}$/);
  assert.notEqual(a, seedPassword());
});

test("submit saves the sign-ins with the Sign-ins store (0600), remembers the roles only, and answers without passwords", () => {
  const h = harness();
  try {
    // A role the owner saved already keeps its title.
    saveAccount(config, h.file, "admin", { title: "Administrator" });
    const task = h.addTask("seed");
    // No seed.env (the task did not start through start()): nothing is saved.
    assert.throws(() => h.seed.submit(task.id, accounts), code("seed_env_missing"));
    const env = h.generate();
    assert.equal(statSync(h.envFile).mode & 0o777, 0o600);
    assert.equal(env.get("ADMIN_EMAIL"), "admin@vibeboard.test");
    const pw = env.get("ADMIN_PASSWORD") as string;
    const pw2 = env.get("MEMBER_PASSWORD") as string;
    assert.ok(pw.length >= 20 && pw2.length >= 20 && pw !== pw2);
    const out = h.seed.submit(task.id, accounts);
    assert.deepEqual(out, { saved: [{ role: "admin", email: "admin@vibeboard.test" }, { role: "member", email: "member@vibeboard.test" }], missing: [] });
    assert.ok(!JSON.stringify(out).includes(pw) && !JSON.stringify(out).includes(pw2));
    const list = listAccounts(config, h.file);
    const admin = list.find((a) => a.id === "admin");
    const member = list.find((a) => a.id === "member");
    assert.equal(admin?.title, "Administrator");
    assert.equal(admin?.ready, true);
    assert.equal(member?.title, "Member");
    assert.equal(member?.email, "member@vibeboard.test");
    assert.equal(member?.hasPassword, true);
    assert.equal(statSync(h.file).mode & 0o777, 0o600);
    // The stored password is the generated one; seed.json and the logs have no credentials.
    assert.equal(JSON.parse(readFileSync(h.file, "utf8")).roles.member.password, pw2);
    const remembered = readFileSync(seedFile(h.ctx.home, project.id), "utf8");
    assert.ok(!remembered.includes(pw) && !remembered.includes(pw2) && !remembered.includes("@vibeboard.test"));
    const status = h.seed.status(project.id);
    assert.deepEqual(status.result?.roles, ["admin", "member"]);
    assert.equal(status.task?.id, task.id);
    assert.deepEqual(status.roles.map((r) => r.email), ["admin@vibeboard.test", "member@vibeboard.test"]);
    assert.equal(seedResultLine(status.result as NonNullable<typeof status.result>), "Seeded 2 accounts: admin, member");
    assert.ok(h.ctx.events.some((e) => e.type === "setup.changed"));
    // Some roles only: the answer says which still have none.
    const again = h.seed.submit(task.id, accounts.slice(0, 1));
    assert.deepEqual(again.missing, ["member"]);
    // A changed seed.env (a password made short): refused, nothing saved over.
    writeFileSync(h.envFile, "ADMIN_EMAIL=admin@vibeboard.test\nADMIN_PASSWORD=short\n");
    assert.throws(() => h.seed.submit(task.id, accounts.slice(0, 1)), (e: unknown) => code("seed_env_missing")(e) && !(e as Error).message.includes("short\n"));
    assert.equal(JSON.parse(readFileSync(h.file, "utf8")).roles.admin.password, pw);
    // The task is closed: the card's next look removes seed.env.
    (task as { state: TaskState }).state = "applied";
    h.generate();
    h.seed.status(project.id);
    assert.equal(existsSync(h.envFile), false);
  } finally {
    h.ctx.cleanup();
  }
});

test("submit takes sign-ins only from the project's running seed task", () => {
  const h = harness();
  try {
    const ask = h.addTask("ask");
    assert.throws(() => h.seed.submit(ask.id, accounts), code("not_seed_task"));
    const done = h.addTask("seed", "discarded");
    assert.throws(() => h.seed.submit(done.id, accounts), code("task_closed"));
    const old = h.addTask("seed", "review");
    h.addTask("seed", "working");
    assert.throws(() => h.seed.submit(old.id, accounts), code("stale_seed_task"));
    const current = h.tasks.at(-1) as Task;
    assert.throws(() => h.seed.submit(current.id, accounts, { projectId: other.id }), code("wrong_project"));
    assert.equal(listAccounts(config, h.file).length, 0);
  } finally {
    h.ctx.cleanup();
  }
});

test("production data: no seed without a configured local environment", async () => {
  const h = harness({ productionData: true });
  try {
    assert.match(h.seed.status(project.id).blocked ?? "", /production data/);
    await assert.rejects(h.seed.start(project.id, { confirm: true }, owner), code("seed_blocked"));
    // Production switched on while a seed ran: its hand-in is refused too.
    const task = h.addTask("seed");
    assert.throws(() => h.seed.submit(task.id, accounts), code("seed_blocked"));
    assert.equal(listAccounts(config, h.file).length, 0);
  } finally {
    h.ctx.cleanup();
  }
  assert.match(seedBlocked({ roles: [role("admin", "Admin")], productionData: true }, { description: "compose.yaml", configured: false }) ?? "", /no local environment configured/);
  assert.equal(seedBlocked({ roles: [role("admin", "Admin")], productionData: true }, { description: "compose.yaml", configured: true }), null);
  // The local environment's own Seed rule (its env points at this machine) holds for production data too; not for the rest.
  assert.match(seedBlocked({ roles: [role("admin", "Admin")], productionData: true }, { description: "compose.yaml", configured: true, targetProblem: "localEnv.env DATABASE_URL does not point at this machine" }) ?? "", /DATABASE_URL does not point/);
  assert.equal(seedBlocked({ roles: [role("admin", "Admin")], productionData: false }, { description: "compose.yaml", configured: true, targetProblem: "localEnv.env is empty" }), null);
  assert.match(seedBlocked({ roles: [role("admin", "Admin")], productionData: false, state: "proposed", proposal: { productionData: true } as ProjectSetup["proposal"] }, null) ?? "", /production data/);
  assert.match(seedBlocked({ roles: [{ ...role("public", "Public"), public: true }], productionData: false }, null) ?? "", /No signed-in roles/);
  const local = harness({ productionData: true, localEnv: { description: "Docker compose (compose.yaml)", configured: true } });
  try {
    assert.equal(local.seed.status(project.id).blocked, null);
    const task = await local.seed.start(project.id, { confirm: true }, owner);
    assert.equal(task.kind, "seed");
    assert.ok(readSeedEnv(local.envFile).get("MEMBER_PASSWORD"));
    assert.equal(local.seed.submit(task.id, accounts).saved.length, 2);
  } finally {
    local.ctx.cleanup();
  }
});

test("start needs confirm, writes seed.env, and refuses while the newest seed task is open (as the card)", async () => {
  const h = harness();
  try {
    await assert.rejects(h.seed.start(project.id, {}, owner), code("confirm_required"));
    assert.equal(h.launched.length, 0);
    assert.equal(existsSync(h.envFile), false);
    const first = await h.seed.start(project.id, { confirm: true }, owner);
    assert.deepEqual(h.launched, [{ kind: "seed", projectId: project.id }]);
    assert.equal(statSync(h.envFile).mode & 0o777, 0o600);
    const generated = readFileSync(h.envFile, "utf8");
    // Running, then done but not applied or discarded: no second task, no new passwords, a reason to show.
    for (const state of ["sending", "no-changes", "review", "pr-open"] as TaskState[]) {
      (first as { state: TaskState }).state = state;
      await assert.rejects(h.seed.start(project.id, { confirm: true }, owner), code("seed_running"));
      assert.match(seedOpenReason(first) ?? "", state === "sending" ? /seeding the sign-ins already/ : /apply or discard it/);
    }
    assert.equal(h.launched.length, 1);
    assert.equal(readFileSync(h.envFile, "utf8"), generated);
    // Discarded: a new task with fresh passwords.
    (first as { state: TaskState }).state = "discarded";
    assert.equal(seedOpenReason(first), null);
    const second = await h.seed.start(project.id, { confirm: true }, owner);
    assert.notEqual(second.id, first.id);
    assert.notEqual(readFileSync(h.envFile, "utf8"), generated);
  } finally {
    h.ctx.cleanup();
  }
  // The launch fails: its passwords go with it.
  const down = harness({ launchFails: true });
  try {
    await assert.rejects(down.seed.start(project.id, { confirm: true }, owner), code("t3_down"));
    assert.equal(existsSync(down.envFile), false);
  } finally {
    down.ctx.cleanup();
  }
});

function seedTool(seed: SeedService): McpToolDef {
  let def: McpToolDef | null = null;
  const registry = { tool: (d: McpToolDef) => (def = d), resource() {}, prompt() {}, resourceUpdated() {}, listChanged() {} } as unknown as McpRegistry;
  registerSeedMcp(registry, seed);
  assert.ok(def);
  return def;
}

function mcpCtx(h: ReturnType<typeof harness>, cwdTask: Task | null): McpCallCtx {
  return {
    cwd: null,
    clientName: "test",
    project: (arg?: unknown) => (typeof arg === "string" ? (h.ctx.services.projects.get(arg) as Project) : project),
    task: (arg?: unknown) => (typeof arg === "string" && arg ? h.tasks.find((t) => t.id === arg) ?? null : cwdTask),
    progress() {},
    log() {},
    signal: new AbortController().signal,
    author: { kind: "agent", name: "Agent" },
  };
}

test("submit_accounts: only from the seed task's own worktree, and the answer never holds a password", async () => {
  const h = harness();
  try {
    const tool = seedTool(h.seed);
    assert.equal(tool.name, "submit_accounts");
    const schema = JSON.stringify(tool.inputSchema);
    assert.doesNotMatch(schema, /"password"/);
    const seedTask = h.addTask("seed");
    const env = h.generate();
    // No task worktree behind the caller (an HTTP client), even naming the seed task: refused.
    const outside = await tool.handler({ accounts, task_id: seedTask.id }, mcpCtx(h, null));
    assert.equal(outside.isError, true);
    assert.match(JSON.stringify(outside.content), /own worktree/);
    assert.equal(listAccounts(config, h.file).length, 0);
    const ok = await tool.handler({ accounts, task_id: seedTask.id }, mcpCtx(h, seedTask));
    assert.equal(ok.isError, undefined);
    const answer = JSON.stringify(ok);
    for (const [name, pw] of env) if (name.endsWith("_PASSWORD")) assert.ok(!answer.includes(pw), answer);
    assert.match(answer, /admin \(admin@vibeboard\.test\)/);
    assert.equal(listAccounts(config, h.file).filter((a) => a.ready).length, 2);

    // Another task's worktree naming the seed task's id: refused.
    const ask = h.addTask("ask");
    const foreign = await tool.handler({ accounts, task_id: seedTask.id }, mcpCtx(h, ask));
    assert.equal(foreign.isError, true);
    assert.match(JSON.stringify(foreign.content), /its own sign-ins/);
    // A task that is not a seed task: refused, and the error has no password.
    const notSeed = await tool.handler({ accounts }, mcpCtx(h, ask));
    assert.equal(notSeed.isError, true);
    assert.ok(!JSON.stringify(notSeed).includes(PASSWORD));
    // No task at all.
    const none = await tool.handler({ accounts }, mcpCtx(h, null));
    assert.equal(none.isError, true);
    // Bad input: the error names the field, never the value.
    const bad = await tool.handler({ accounts: [{ role: PASSWORD, email: "nope", password: PASSWORD }] }, mcpCtx(h, seedTask));
    assert.equal(bad.isError, true);
    assert.ok(!JSON.stringify(bad).includes(PASSWORD));
    // Another project's id: refused.
    const wrong = await tool.handler({ accounts, project: other.slug }, mcpCtx(h, seedTask));
    assert.equal(wrong.isError, true);
  } finally {
    h.ctx.cleanup();
  }
});

const SEED_MD = join(dirname(fileURLToPath(import.meta.url)), "../../../src/tasks/prompts/seed.md");

test("seed prompt variables: signed-in roles with suggested emails and env names, the local environment, no credentials", () => {
  const h = harness({ productionData: true });
  try {
    saveAccount(config, h.file, "member", { email: "m@example.com", password: PASSWORD });
    const vars = new PromptVarsBuilder(h.ctx).seedVars(project, { id: "tsk_9", number: 9, branch: "vibeboard/seed-sign-ins-9", targetBranch: "main" }, "use the admin API", { description: "Docker compose (compose.yaml); env DATABASE_URL", configured: true });
    const roles = vars.roles as Record<string, unknown>[];
    assert.deepEqual(
      roles.map((r) => [r.id, r.email, r.emailVar, r.passwordVar, r.hasAccount]),
      [
        ["admin", "admin@vibeboard.test", "ADMIN_EMAIL", "ADMIN_PASSWORD", false],
        ["member", "member@vibeboard.test", "MEMBER_EMAIL", "MEMBER_PASSWORD", true],
      ],
    );
    assert.equal(vars.localEnv, "Docker compose (compose.yaml); env DATABASE_URL");
    assert.equal(vars.request, "use the admin API");
    assert.ok(vars.productionData);
    assert.ok(!JSON.stringify(vars).includes(PASSWORD));
    const text = renderTemplate(readFileSync(SEED_MD, "utf8"), vars);
    assert.match(text, /Admin \(admin\)/);
    assert.match(text, /Email: member@vibeboard\.test/);
    assert.match(text, /ADMIN_EMAIL, ADMIN_PASSWORD, MEMBER_EMAIL, MEMBER_PASSWORD\)/);
    assert.equal(vars.envFile, seedEnvFile(h.ctx.home, project.id));
    assert.match(text, /submit_accounts, from this worktree \(task_id tsk_9\)/);
    assert.ok(text.includes(`set -a; . "${vars.envFile as string}"; set +a;`));
    assert.match(text, /one `\{ role, email \}` per role/);
    assert.match(text, /The local environment vibeboard knows for this project: Docker compose/);
    assert.match(text, /Run nothing against it/);
    assert.match(text, /The owner adds: use the admin API/);
    assert.ok(!text.includes("{{"), "every tag rendered");
    assert.ok(!text.includes(PASSWORD));
    // Without production data or a local environment: the hosted-database stop rule instead.
    h.setup.productionData = false;
    const plain = renderTemplate(readFileSync(SEED_MD, "utf8"), new PromptVarsBuilder(h.ctx).seedVars(project, { id: "tsk_9", number: 9, branch: null, targetBranch: "main" }, "", null));
    assert.doesNotMatch(plain, /local environment vibeboard knows/);
    assert.match(plain, /hosted or live/);
  } finally {
    h.ctx.cleanup();
  }
});
