// The local-env routes over LocalEnvServiceImpl with a fake runner: every route owner only (a guest is refused),
// status with compose ps, up/down/seed in the background one at a time, confirm for down and seed, the production
// data guard on seed, the capture env switch, output redaction, logs, and "Set up with AI" launching an ask task.
import assert from "node:assert/strict";
import { join } from "node:path";
import { test } from "node:test";
import { HttpError } from "../../../src/core/context.ts";
import type { Services } from "../../../src/core/context.ts";
import { checkAccess } from "../../../src/daemon/router.ts";
import { localEnvForCapture, localEnvSummary } from "../../../src/localenv/index.ts";
import { registerLocalEnvRoutes } from "../../../src/localenv/routes.ts";
import type { LocalEnvRunner, RunResult } from "../../../src/localenv/run.ts";
import { LocalEnvServiceImpl, parseComposePs } from "../../../src/localenv/service.ts";
import type { VibeBoardConfig } from "../../../src/shared/config.ts";
import type { LocalEnvStatus } from "../../../src/shared/localenv.ts";
import type { RequestCtx } from "../../../src/core/context.ts";
import type { Project, Viewer } from "../../../src/shared/types.ts";
import { createTempRepo, createTestCtx } from "../../helpers/ctx.ts";
import { accountsFile, saveAccount } from "../../../src/runner/accounts.ts";
import { FakeRouter } from "../comments/fixtures.ts";

const OWNER: Viewer = { role: "owner", name: "Owner", guestId: null, projectIds: "all", canComment: true };
const GUEST: Viewer = { role: "guest", name: "Guest", guestId: "g1", projectIds: ["p1"], canComment: true };

const ok = (stdout: string): RunResult => ({ code: 0, output: stdout, stdout, timedOut: false, truncated: false });

const PS = '{"Name":"app-db-1","Service":"db","State":"running","Status":"Up 2 minutes (healthy)","Health":"healthy","Publishers":[{"URL":"0.0.0.0","TargetPort":5432,"PublishedPort":54329,"Protocol":"tcp"}]}\n';

type Call = { file: string; args: string[]; env?: Record<string, string>; cwd: string };
type FakeRunner = LocalEnvRunner & { calls: Call[] };

function fakeDocker(extra: (file: string, args: string[]) => RunResult | null = () => null): FakeRunner {
  const calls: Call[] = [];
  const run: LocalEnvRunner = async (file, args, opts) => {
    calls.push({ file, args, env: opts.env, cwd: opts.cwd });
    const hit = extra(file, args);
    if (hit) return hit;
    const key = `${file} ${args.join(" ")}`;
    if (key === "docker --version") return ok("Docker version 27.3.1, build ce12230");
    if (key.startsWith("docker info")) return ok('{"ServerVersion":"27.3.1","OperatingSystem":"Docker Desktop","Name":"docker-desktop"}');
    if (key.startsWith("docker compose version")) return ok("2.29.7");
    if (key === "docker context show") return ok("desktop-linux");
    if (key.includes(" ps --all --format json")) return ok(PS);
    if (key.includes(" logs ")) return ok("db-1  | ready to accept connections\ndb-1  | password=hunter22\n");
    return ok("done\n");
  };
  return Object.assign(run, { calls });
}

function setup(opts: { config?: Partial<VibeBoardConfig>; productionData?: boolean; run?: FakeRunner; exec?: LocalEnvRunner; files?: Record<string, string>; proposalOnly?: boolean } = {}) {
  const repo = createTempRepo(opts.files ?? { "compose.yaml": "services:\n  db:\n    image: postgres:16\n", "package.json": JSON.stringify({ scripts: { "db:seed": "node seed.js" } }) });
  const project = { id: "p1", slug: "demo", name: "Demo", root: repo.root, baseBranch: "main" } as unknown as Project;
  const config: VibeBoardConfig = { version: 1, apps: { web: { title: "Web", platform: "web", runner: "playwright", flowsDir: "e2e", inputs: ["src/**"] } }, ...opts.config };
  const launched: { kind: string; text: string; worktree?: boolean }[] = [];
  const ctx = createTestCtx({
    projects: { get: (id: string) => (id === "p1" || id === "demo" ? project : (() => { throw new HttpError(404, "Unknown project"); })()), config: () => config } as unknown as Services["projects"],
    setup: {
      get: () => {
        const roles = [{ id: "admin", title: "Admin", description: "Runs the gym", public: false, apps: [], home: null, signIn: "email + password", accountHint: null }];
        return opts.proposalOnly ? { productionData: false, roles: [], proposal: { roles } } : { productionData: opts.productionData === true, roles };
      },
    } as unknown as Services["setup"],
    tasks: {
      launch: async (_p: string, kind: string, args: { text: string; worktree?: boolean }) => {
        launched.push({ kind, text: args.text, worktree: args.worktree });
        return { id: "tsk_1", number: 7, state: "sending" };
      },
      get: () => ({ id: "tsk_1", number: 7, state: "working" }),
    } as unknown as Services["tasks"],
  });
  const run = opts.run ?? fakeDocker();
  const service = new LocalEnvServiceImpl(ctx, { run: opts.exec ?? run, platform: "darwin" });
  ctx.services.localEnv = service;
  const router = new FakeRouter();
  registerLocalEnvRoutes(router, service);
  const call = async <T>(method: string, path: string, init: { body?: unknown; query?: Record<string, string>; viewer?: Viewer } = {}): Promise<T> => {
    const route = router.route(method, `/api/p/:project/local-env${path}`);
    const rc = {
      params: { project: "p1" },
      query: new URLSearchParams(init.query ?? {}),
      viewer: init.viewer ?? OWNER,
      body: async () => init.body,
      project: () => project,
    } as unknown as RequestCtx;
    checkAccess(route.access, rc);
    return (await route.handler(rc)) as T;
  };
  return { ctx, service, router, run, project, config, launched, repo, call, cleanup: () => (repo.cleanup(), ctx.cleanup()) };
}

test("every local-env route is owner only; a guest is refused", async () => {
  const fx = setup();
  try {
    assert.equal(fx.router.routes.length, 7);
    for (const r of fx.router.routes) assert.equal(r.access, "owner", `${r.method} ${r.path}`);
    await assert.rejects(fx.call("GET", "", { viewer: GUEST }), (e: unknown) => e instanceof HttpError && e.status === 403 && e.code === "owner_only");
    await assert.rejects(fx.call("POST", "/up", { viewer: GUEST }), (e: unknown) => e instanceof HttpError && e.code === "owner_only");
    assert.equal(fx.run.calls.filter((c) => c.file === "/bin/sh").length, 0, "the guest ran nothing");
  } finally {
    fx.cleanup();
  }
});

test("status: docker, the detected stack and compose ps", async () => {
  const fx = setup();
  try {
    const s = await fx.call<LocalEnvStatus>("GET", "");
    assert.equal(s.docker.running, true);
    assert.equal(s.docker.runtime, "docker-desktop");
    assert.equal(s.source, "detected");
    assert.equal(s.plan.up, "docker compose -f compose.yaml up -d");
    assert.equal(s.plan.seed, "npm run db:seed");
    assert.deepEqual(s.services.map((x) => [x.service, x.state, x.ports]), [["db", "running", "0.0.0.0:54329->5432/tcp"]]);
    assert.equal(s.useForCaptures, false);
    assert.ok(fx.run.calls.every((c) => c.cwd === fx.repo.root || c.args[0] === "--version" || c.file === "docker"));
  } finally {
    fx.cleanup();
  }
});

test("status: a docker compose ps that times out says Docker is not answering, not that the stack is down", async () => {
  const fx = setup({ run: fakeDocker((file, args) => (file === "docker" && args.includes("ps") ? { code: null, output: "", stdout: "", timedOut: true, truncated: false } : null)) });
  try {
    const s = await fx.call<LocalEnvStatus>("GET", "");
    assert.deepEqual(s.services, []);
    assert.equal(s.servicesUnknown, "Docker is not answering (docker compose ps timed out)");
  } finally {
    fx.cleanup();
  }
});

test("callers that a recent answer will do for share one docker compose ps; an action or a plain status asks again", async () => {
  const fx = setup();
  const asked = () => fx.run.calls.filter((c) => c.file === "docker" && c.args.includes("ps")).length;
  try {
    const [a, b] = await Promise.all([fx.service.status("p1", { recent: true }), fx.service.status("p1", { recent: true })]);
    assert.deepEqual(a.services, b.services);
    assert.equal(a.services[0].state, "running");
    assert.equal(asked(), 1);
    await fx.service.status("p1");
    assert.equal(asked(), 2);
    await fx.service.status("p1", { recent: true });
    assert.equal(asked(), 2);
    await fx.call("POST", "/up");
    for (let i = 0; i < 200 && (await fx.service.status("p1", { recent: true })).running; i++) await new Promise((r) => setTimeout(r, 5));
    const before = asked();
    await fx.service.status("p1", { recent: true });
    assert.equal(asked(), before);
    assert.ok(before > 2, "asked again once the stack was started");
  } finally {
    fx.cleanup();
  }
});

test("up runs in the project root, in the background, one action at a time", async () => {
  let release: () => void = () => {};
  const gate = new Promise<void>((r) => (release = r));
  const run = fakeDocker();
  const slow: LocalEnvRunner = async (file, args, opts) => {
    if (file === "/bin/sh") await gate;
    return run(file, args, opts);
  };
  const fx = setup({ run, exec: slow });
  try {
    const started = await fx.call<LocalEnvStatus>("POST", "/up");
    assert.equal(started.running?.action, "up");
    await assert.rejects(fx.call("POST", "/up"), (e: unknown) => e instanceof HttpError && e.status === 409 && e.code === "local_env_busy");
    release();
    await fx.service.idle("p1");
    const after = await fx.call<LocalEnvStatus>("GET", "");
    assert.equal(after.running, null);
    assert.equal(after.last?.action, "up");
    assert.equal(after.last?.ok, true);
    const sh = run.calls.find((c) => c.file === "/bin/sh");
    assert.deepEqual(sh?.args, ["-c", "docker compose -f compose.yaml up -d"]);
    assert.equal(sh?.cwd, fx.repo.root);
    // The first stack that starts is what captures use; an owner's own choice is kept after that.
    assert.equal(after.useForCaptures, true);
    await fx.call("PUT", "/use", { body: { use: false } });
    await fx.call("POST", "/up");
    await fx.service.idle("p1");
    assert.equal((await fx.call<LocalEnvStatus>("GET", "")).useForCaptures, false);
  } finally {
    fx.cleanup();
  }
});

test("down and seed need confirm; seed gets the config's env and its output is redacted", async () => {
  const run = fakeDocker((file) => (file === "/bin/sh" ? ok("created admin@local.test password: s3cretpass\nDATABASE_URL=postgres://u:pw@localhost:54329/app\n") : null));
  const fx = setup({ run, config: { localEnv: { seed: "npm run db:seed", env: { DATABASE_URL: "postgres://u:pw@localhost:54329/app" } } } });
  try {
    await assert.rejects(fx.call("POST", "/down", { body: {} }), (e: unknown) => e instanceof HttpError && e.code === "confirm_required");
    await assert.rejects(fx.call("POST", "/seed", { body: { confirm: "yes" } }), (e: unknown) => e instanceof HttpError && e.code === "confirm_required");
    await fx.call("POST", "/seed", { body: { confirm: true } });
    await fx.service.idle("p1");
    const sh = run.calls.find((c) => c.file === "/bin/sh");
    // The config's env only (an npm repo: nothing for pnpm).
    assert.deepEqual(sh?.env, { DATABASE_URL: "postgres://u:pw@localhost:54329/app" });
    const s = await fx.call<LocalEnvStatus>("GET", "");
    assert.equal(s.last?.action, "seed");
    assert.doesNotMatch(s.last?.output ?? "", /s3cretpass/);
    assert.doesNotMatch(s.last?.output ?? "", /u:pw@/);
    await fx.call("POST", "/down", { body: { confirm: true } });
    await fx.service.idle("p1");
    assert.equal((await fx.call<LocalEnvStatus>("GET", "")).last?.action, "down");
  } finally {
    fx.cleanup();
  }
});

test("seed gets the saved sign-ins it is to create (<ROLE>_EMAIL, <ROLE>_PASSWORD), with the password kept out of its output", async () => {
  const run = fakeDocker((file) => (file === "/bin/sh" ? ok("made member@vibeboard.test / pw-member-123\n") : null));
  const fx = setup({ run, config: { localEnv: { seed: "npm run db:seed", env: { DATABASE_URL: "postgres://u:pw@localhost:54329/app" } } } });
  try {
    saveAccount(fx.config, accountsFile(fx.ctx.home, "p1"), "member", { email: "member@vibeboard.test", password: "pw-member-123" });
    await fx.call("POST", "/seed", { body: { confirm: true } });
    await fx.service.idle("p1");
    const sh = fx.run.calls.find((c) => c.file === "/bin/sh");
    assert.equal(sh?.env?.MEMBER_EMAIL, "member@vibeboard.test");
    assert.equal(sh?.env?.MEMBER_PASSWORD, "pw-member-123");
    assert.equal(sh?.env?.DATABASE_URL, "postgres://u:pw@localhost:54329/app");
    assert.doesNotMatch((await fx.call<LocalEnvStatus>("GET", "")).last?.output ?? "", /pw-member-123/);
  } finally {
    fx.cleanup();
  }
});

test("seed is refused with production data unless the local env is the target", async () => {
  const fx = setup({ productionData: true });
  const refused = (code: string) => (e: unknown) => e instanceof HttpError && e.status === 409 && e.code === code;
  try {
    await assert.rejects(fx.call("POST", "/seed", { body: { confirm: true } }), refused("production_data"));
    // The switch alone is not enough: with no localEnv.env the seed would run on the app's own .env.
    await fx.call("PUT", "/use", { body: { use: true } });
    await assert.rejects(fx.call("POST", "/seed", { body: { confirm: true } }), refused("production_data"));
    const s = await fx.call<LocalEnvStatus>("GET", "");
    assert.match(s.seedProblem ?? "", /localEnv\.env/);
    // An env that sets no database URL, or one that points elsewhere, is refused too.
    fx.config.localEnv = { env: { NODE_ENV: "test" } };
    await assert.rejects(fx.call("POST", "/seed", { body: { confirm: true } }), refused("production_data"));
    fx.config.localEnv = { env: { DATABASE_URL: "postgres://u:pw@db.prod.example.com:5432/app" } };
    await assert.rejects(fx.call("POST", "/seed", { body: { confirm: true } }), (e: unknown) => refused("production_data")(e) && !String((e as Error).message).includes("pw@"));
    fx.config.localEnv = { env: { DATABASE_URL: "postgres://u:pw@localhost:54329/app" } };
    assert.equal((await fx.call<LocalEnvStatus>("GET", "")).seedProblem, null);
    await fx.call("POST", "/seed", { body: { confirm: true } });
    await fx.service.idle("p1");
    assert.equal((await fx.call<LocalEnvStatus>("GET", "")).last?.ok, true);
    assert.equal(fx.run.calls.filter((c) => c.file === "/bin/sh").length, 1, "only the last seed ran");
  } finally {
    fx.cleanup();
  }
});

test("seed without production data still needs localEnv.env pointing at this machine", async () => {
  const fx = setup();
  try {
    await assert.rejects(fx.call("POST", "/seed", { body: { confirm: true } }), (e: unknown) => e instanceof HttpError && e.status === 409 && e.code === "local_env_required");
    assert.equal(fx.run.calls.filter((c) => c.file === "/bin/sh").length, 0);
  } finally {
    fx.cleanup();
  }
});

test("two actions at once: the second is busy even while Docker is still being asked", async () => {
  let release: () => void = () => {};
  const gate = new Promise<void>((r) => (release = r));
  const run = fakeDocker();
  const slowInfo: LocalEnvRunner = async (file, args, opts) => {
    if (file === "docker" && args[0] === "info") await gate;
    return run(file, args, opts);
  };
  const fx = setup({ run, exec: slowInfo });
  try {
    const first = fx.call<LocalEnvStatus>("POST", "/up");
    const second = fx.call<LocalEnvStatus>("POST", "/up");
    await assert.rejects(second, (e: unknown) => e instanceof HttpError && e.status === 409 && e.code === "local_env_busy");
    release();
    await first;
    await fx.service.idle("p1");
    assert.equal(run.calls.filter((c) => c.file === "/bin/sh").length, 1, "compose up ran once");
  } finally {
    fx.cleanup();
  }
});

test("a refused start frees the slot", async () => {
  const run = fakeDocker((file, args) => (file === "docker" && args[0] === "info" ? { code: 1, output: "Cannot connect to the Docker daemon", stdout: "", timedOut: false, truncated: false } : null));
  const fx = setup({ run });
  try {
    await assert.rejects(fx.call("POST", "/up"), (e: unknown) => e instanceof HttpError && e.code === "docker_unavailable");
    await assert.rejects(fx.call("POST", "/up"), (e: unknown) => e instanceof HttpError && e.code === "docker_unavailable", "not local_env_busy");
    assert.equal((await fx.call<LocalEnvStatus>("GET", "")).running, null);
  } finally {
    fx.cleanup();
  }
});

test("docker not running: up is refused with the start hint", async () => {
  const run = fakeDocker((file, args) => (file === "docker" && args[0] === "info" ? { code: 1, output: "Cannot connect to the Docker daemon", stdout: "", timedOut: false, truncated: false } : null));
  const fx = setup({ run });
  try {
    const s = await fx.call<LocalEnvStatus>("GET", "");
    assert.equal(s.docker.running, false);
    assert.deepEqual(s.services, []);
    await assert.rejects(fx.call("POST", "/up"), (e: unknown) => e instanceof HttpError && e.code === "docker_unavailable");
  } finally {
    fx.cleanup();
  }
});

test("captures get the config's env only while the local env is in use", async () => {
  const fx = setup({ config: { localEnv: { env: { DATABASE_URL: "postgres://localhost:54329/app" } } } });
  try {
    assert.deepEqual(localEnvForCapture(fx.ctx, "p1", fx.config), {}, "off by default");
    await fx.call("PUT", "/use", { body: { use: true } });
    assert.deepEqual(localEnvForCapture(fx.ctx, "p1", fx.config), { DATABASE_URL: "postgres://localhost:54329/app" });
    await fx.call("PUT", "/use", { body: { use: null } });
    assert.deepEqual(localEnvForCapture(fx.ctx, "p1", { ...fx.config, localEnv: { ...fx.config.localEnv, enabled: true } }), { DATABASE_URL: "postgres://localhost:54329/app" }, "localEnv.enabled when this machine has no switch");
    await assert.rejects(fx.call("PUT", "/use", { body: { use: "on" } }), (e: unknown) => e instanceof HttpError && e.status === 400);
    const summary = localEnvSummary(fx.ctx, "p1");
    assert.equal(summary?.configured, true);
    assert.equal(summary?.canSeed, true);
    assert.match(summary?.description ?? "", /compose\.yaml/);
    assert.doesNotMatch(summary?.description ?? "", /54329/, "no env values in the description");
  } finally {
    fx.cleanup();
  }
});

test("captures get vibeboard's own Postgres URL once it is in use, though the config has no localEnv", async () => {
  const fx = setup({ files: { "package.json": JSON.stringify({ dependencies: { postgres: "3" } }), ".env.example": "POSTGRES_URL=\n" } });
  try {
    assert.deepEqual(localEnvForCapture(fx.ctx, "p1", fx.config), {}, "off until Start or the switch");
    await fx.call("PUT", "/use", { body: { use: true } });
    assert.match(localEnvForCapture(fx.ctx, "p1", fx.config).POSTGRES_URL ?? "", /^postgres:\/\/postgres:postgres@127\.0\.0\.1:\d+\/postgres$/);
  } finally {
    fx.cleanup();
  }
});

test("a SQLite app's captures get its database file and secrets without a switch: there is nothing to start", async () => {
  const fx = setup({ files: { "package.json": JSON.stringify({ dependencies: { "@prisma/client": "5" } }), "prisma/schema.prisma": 'datasource db {\n  provider = "sqlite"\n  url = env("DATABASE_URL")\n}\n', ".env.example": 'DATABASE_URL="file:./data.db"\nSESSION_SECRET="s3cret"\n' } });
  try {
    const env = localEnvForCapture(fx.ctx, "p1", fx.config);
    assert.equal(env.DATABASE_URL, `file:${join(fx.repo.root, "prisma", "data.db")}`);
    assert.equal(env.SESSION_SECRET, "s3cret");
    await fx.call("PUT", "/use", { body: { use: false } });
    assert.deepEqual(localEnvForCapture(fx.ctx, "p1", fx.config), {}, "the owner's switch still wins");
  } finally {
    fx.cleanup();
  }
});

test("logs: tail N lines, redacted", async () => {
  const fx = setup();
  try {
    const res = await fx.call<{ output: string }>("GET", "/logs", { query: { lines: "50" } });
    assert.match(res.output, /ready to accept connections/);
    assert.doesNotMatch(res.output, /hunter22/);
    const call = fx.run.calls.find((c) => c.args.includes("logs"));
    assert.deepEqual(call?.args.slice(-3), ["--no-color", "--tail", "50"]);
  } finally {
    fx.cleanup();
  }
});

test("Set up with AI launches one ask task with the localenv prompt", async () => {
  const fx = setup();
  try {
    const task = await fx.call<{ id: string }>("POST", "/setup-task", { body: {} });
    assert.equal(task.id, "tsk_1");
    assert.equal(fx.launched.length, 1);
    assert.equal(fx.launched[0].kind, "ask");
    assert.equal(fx.launched[0].worktree, true, "its own worktree whatever the task mode");
    const text = fx.launched[0].text;
    assert.match(text, /^Set up a local environment for Demo/);
    assert.match(text, /Compose file compose\.yaml/);
    assert.match(text, /Admin \(admin\)/);
    assert.match(text, /Never touch production/);
    assert.doesNotMatch(text, /\{\{/);
    // A second click while it runs gets the same task.
    await fx.call("POST", "/setup-task", { body: {} });
    assert.equal(fx.launched.length, 1);
    assert.equal((await fx.call<LocalEnvStatus>("GET", "")).setupTaskId, "tsk_1");
  } finally {
    fx.cleanup();
  }
});

test("Set up with AI before the proposal is confirmed seeds the proposal's roles, on ports it picked free", async () => {
  const fx = setup({ proposalOnly: true });
  try {
    await fx.call("POST", "/setup-task", { body: {} });
    const text = fx.launched[0].text;
    assert.match(text, /Admin \(admin\)/);
    assert.match(text, /host ports from 5\d{4} up/);
  } finally {
    fx.cleanup();
  }
});

test("compose ps: line-delimited and array output", () => {
  assert.equal(parseComposePs(PS).length, 1);
  assert.deepEqual(parseComposePs('[{"Name":"a-1","Service":"a","State":"exited","Status":"Exited (0)","Ports":""}]').map((s) => s.state), ["exited"]);
  assert.deepEqual(parseComposePs(""), []);
});
