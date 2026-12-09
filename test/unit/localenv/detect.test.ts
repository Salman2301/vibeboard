// detectStack on temp repos (compose, Supabase, Prisma, scripts, env examples), the localEnv config check and
// the plan: the config over detection, env from the config only.
import assert from "node:assert/strict";
import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { dirname, join } from "node:path";
import { test } from "node:test";
import { validateConfig } from "../../../src/board/config-file.ts";
import { checkLocalEnv, planOf, pointsHere, seedTargetProblem } from "../../../src/localenv/config.ts";
import { classifyScript, detectStack, foregroundComposeUp, localKeys } from "../../../src/localenv/detect.ts";

function repo(files: Record<string, string>): { root: string; cleanup: () => void } {
  const root = mkdtempSync(join(tmpdir(), "vibeboard-localenv-"));
  for (const [path, content] of Object.entries(files)) {
    mkdirSync(dirname(join(root, path)), { recursive: true });
    writeFileSync(join(root, path), content);
  }
  return { root, cleanup: () => rmSync(root, { recursive: true, force: true }) };
}

const BASE_CONFIG = { version: 1, apps: { web: { platform: "web", runner: "playwright", flowsDir: "e2e", inputs: ["src/**"] } } };

test("compose at the root, prisma with a seed, scripts and env example", () => {
  const r = repo({
    "compose.yaml": "services:\n  db:\n    image: postgres:16\n",
    "docker/docker-compose.yml": "services: {}\n",
    "prisma/schema.prisma": "datasource db { provider = \"postgresql\" url = env(\"DATABASE_URL\") }\n",
    "prisma/seed.ts": "// seed\n",
    "pnpm-lock.yaml": "",
    "package.json": JSON.stringify({ scripts: { dev: "next dev", "db:migrate": "prisma migrate dev", "db:seed": "tsx prisma/seed.ts", build: "next build" } }),
    ".env.example": "# local\nDATABASE_URL=\"postgres://postgres:postgres@localhost:5432/app\"\nSTRIPE_KEY=sk_test_x\nREDIS_URL=redis://127.0.0.1:6379 # cache\n",
  });
  try {
    const d = detectStack(r.root);
    assert.deepEqual(d.compose, ["compose.yaml", "docker/docker-compose.yml"]);
    assert.equal(d.prisma?.schema, "prisma/schema.prisma");
    assert.equal(d.prisma?.seed, "prisma/seed.ts");
    assert.deepEqual(d.scripts.map((s) => [s.name, s.kind, s.run]), [["db:migrate", "migrate", "pnpm run db:migrate"], ["db:seed", "seed", "pnpm run db:seed"]]);
    assert.deepEqual(d.envExample?.keys.map((k) => k.key), ["DATABASE_URL", "REDIS_URL"]);
    assert.equal(d.envExample?.keys[1].value, "redis://127.0.0.1:6379");
    assert.deepEqual(d.proposal, { compose: ["compose.yaml"], up: "docker compose -f compose.yaml up -d", down: "docker compose -f compose.yaml down", seed: "pnpm run db:migrate && pnpm run db:seed" });
    assert.ok(d.notes.some((n) => n.includes("Several compose files")));
  } finally {
    r.cleanup();
  }
});

test("supabase local stack", () => {
  const r = repo({ "supabase/config.toml": 'project_id = "x"\n[api]\nenabled = true\nport = 54331\n[db]\nport = 54332\n', "supabase/seed.sql": "insert into x values (1);\n" });
  try {
    const d = detectStack(r.root);
    assert.deepEqual(d.supabase, { config: "supabase/config.toml", apiPort: 54331 });
    assert.equal(d.proposal.up, "npx supabase start");
    assert.equal(d.proposal.down, "npx supabase stop");
    assert.equal(d.proposal.seed, "npx supabase db reset");
  } finally {
    r.cleanup();
  }
});

test("devcontainer compose and an empty repo", () => {
  const a = repo({ ".devcontainer/compose.yml": "services: {}\n" });
  const b = repo({ "README.md": "# hi\n" });
  try {
    assert.deepEqual(detectStack(a.root).compose, [".devcontainer/compose.yml"]);
    const empty = detectStack(b.root);
    assert.deepEqual(empty.proposal, {});
    assert.equal(planOf(null, empty).source, "none");
  } finally {
    a.cleanup();
    b.cleanup();
  }
});

test("script classification and local env keys", () => {
  assert.equal(classifyScript("db:up", "docker compose up -d"), "up");
  assert.equal(classifyScript("services:stop", "docker compose stop"), "down");
  assert.equal(classifyScript("start", "next start"), null, "the app's own start is not the stack");
  assert.equal(classifyScript("seed", "node scripts/seed.js"), "seed");
  assert.equal(classifyScript("db:reset", "prisma migrate reset --force"), "reset");
  assert.equal(classifyScript("anything", "docker-compose -f docker/dev.yml up"), "up");
  assert.deepEqual(localKeys("export API=http://localhost:3000\nPROD=https://example.com\n"), [{ key: "API", value: "http://localhost:3000" }]);
});

test("localEnv config check", () => {
  const errs = (v: unknown) => {
    const e: string[] = [];
    checkLocalEnv(v, e);
    return e;
  };
  assert.deepEqual(errs({ enabled: true, compose: ["compose.yaml"], up: "docker compose up -d", seed: "npm run db:seed", env: { DATABASE_URL: "postgres://localhost/app" } }), []);
  assert.match(errs("yes")[0], /must be an object/);
  assert.match(errs({ enabled: "yes" })[0], /enabled must be true or false/);
  assert.match(errs({ compose: ["../outside.yml"] })[0], /inside the repo/);
  assert.match(errs({ compose: "compose.yaml" })[0], /list of compose files/);
  assert.match(errs({ seed: "" })[0], /seed must be a shell command/);
  assert.match(errs({ env: { "BAD-NAME": "x" } })[0], /not an env var name/);
  assert.match(errs({ env: { PORT: 5432 } })[0], /must be a string/);
  assert.match(errs({ volumes: true })[0], /unknown key "volumes"/);
  // Through the config's own validation.
  assert.deepEqual(validateConfig({ ...BASE_CONFIG, localEnv: { enabled: false } }), []);
  assert.ok(validateConfig({ ...BASE_CONFIG, localEnv: { enabled: 1 } }).some((e) => e.includes("localEnv.enabled")));
});

test("the plan: config over detection, env only from the config", () => {
  const r = repo({ "compose.yaml": "services: {}\n", ".env.example": "DATABASE_URL=postgres://localhost:5432/app\n" });
  try {
    const d = detectStack(r.root);
    const detected = planOf(null, d);
    assert.equal(detected.source, "detected");
    assert.equal(detected.plan.up, "docker compose -f compose.yaml up -d");
    assert.deepEqual(detected.plan.env, {}, "example values are never applied on their own");
    const configured = planOf({ compose: ["docker/dev.yaml", "docker/extra file.yaml"], seed: "make seed", env: { DATABASE_URL: "postgres://localhost:54329/app" } }, d);
    assert.equal(configured.source, "config");
    assert.equal(configured.plan.up, "docker compose -f docker/dev.yaml -f 'docker/extra file.yaml' up -d");
    assert.equal(configured.plan.down, "docker compose -f docker/dev.yaml -f 'docker/extra file.yaml' down");
    assert.equal(configured.plan.seed, "make seed");
    assert.deepEqual(configured.plan.env, { DATABASE_URL: "postgres://localhost:54329/app" });
    assert.equal(planOf({ up: "make up" }, d).plan.up, "make up");
  } finally {
    r.cleanup();
  }
});

test("a foreground compose up script is never the Start command", () => {
  assert.equal(foregroundComposeUp("docker compose up"), true);
  assert.equal(foregroundComposeUp("docker-compose -f docker/dev.yml up --build"), true);
  assert.equal(foregroundComposeUp("docker compose up -d"), false);
  assert.equal(foregroundComposeUp("docker compose -f compose.yaml up --wait"), false);
  assert.equal(foregroundComposeUp("docker compose up --build --detach && npm run db:migrate"), false);
  assert.equal(foregroundComposeUp("npx supabase start"), false);
  const r = repo({ "compose.yaml": "services: {}\n", "package.json": JSON.stringify({ scripts: { "db:up": "docker compose up" } }) });
  const bare = repo({ "package.json": JSON.stringify({ scripts: { "db:up": "docker compose -f infra/dc.yml up" } }) });
  try {
    const d = detectStack(r.root);
    assert.equal(d.scripts[0]?.kind, "up", "still listed");
    assert.equal(d.proposal.up, "docker compose -f compose.yaml up -d");
    assert.ok(d.notes.some((n) => n.includes("foreground")));
    const b = detectStack(bare.root);
    assert.equal(b.proposal.up, undefined);
    assert.ok(b.notes.some((n) => n.includes("add -d")));
  } finally {
    r.cleanup();
    bare.cleanup();
  }
});

test("script names with shell characters are quoted in the command", () => {
  const r = repo({ "package.json": JSON.stringify({ scripts: { "db:seed;touch pwned": "node seed.js", "db:migrate": "prisma migrate deploy" } }) });
  try {
    const d = detectStack(r.root);
    assert.deepEqual(d.scripts.map((s) => s.run), ["npm run 'db:seed;touch pwned'", "npm run db:migrate"]);
    assert.equal(d.proposal.seed, "npm run db:migrate && npm run 'db:seed;touch pwned'");
  } finally {
    r.cleanup();
  }
});

test("seed target: localEnv.env must exist and point at this machine", () => {
  assert.equal(pointsHere("postgres://u:p@localhost:54329/app"), true);
  assert.equal(pointsHere("postgresql://127.0.0.1/app"), true);
  assert.equal(pointsHere("postgres://u:p@[::1]:5432/app"), true);
  assert.equal(pointsHere("http://host.docker.internal:54321"), true);
  assert.equal(pointsHere("file:./dev.db"), true);
  assert.equal(pointsHere("localhost:6379"), true);
  assert.equal(pointsHere("postgres://u:p@db.prod.example.com:5432/app"), false);
  assert.equal(pointsHere("db.example.com"), false);
  assert.match(seedTargetProblem({}, false) ?? "", /localEnv\.env .* is empty/);
  assert.equal(seedTargetProblem({ DATABASE_URL: "postgres://localhost:54329/app", NEXT_PUBLIC_SUPABASE_URL: "http://127.0.0.1:54321", STRIPE_KEY: "sk_test" }, true), null);
  const remote = seedTargetProblem({ DATABASE_URL: "postgres://u:hunter22@db.prod.example.com/app", DIRECT_URL: "postgres://localhost/app" }, false) ?? "";
  assert.match(remote, /DATABASE_URL does not point at this machine/);
  assert.doesNotMatch(remote, /hunter22|prod\.example/, "names keys, never values");
  assert.match(seedTargetProblem({ PGHOST: "rds.amazonaws.com" }, false) ?? "", /PGHOST/);
  assert.equal(seedTargetProblem({ NODE_ENV: "test" }, false), null, "no database URL: allowed without production data");
  assert.match(seedTargetProblem({ NODE_ENV: "test" }, true) ?? "", /no database URL/);
  assert.equal(seedTargetProblem({ UPGRADE_URL: "https://example.com/upgrade" }, true) !== null, true, "production data needs a database URL");
});
