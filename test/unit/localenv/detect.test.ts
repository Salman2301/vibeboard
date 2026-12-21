// detectStack on temp repos (compose, Supabase, Prisma, scripts, env examples), the localEnv config check and
// the plan: the config over detection, env from the config (or from vibeboard's own Postgres) only.
import assert from "node:assert/strict";
import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { dirname, join } from "node:path";
import { test } from "node:test";
import { validateConfig } from "../../../src/board/config-file.ts";
import { absoluteFileUrl, checkLocalEnv, planOf, pointsHere, seedTargetProblem, sqliteDirs } from "../../../src/localenv/config.ts";
import { classifyScript, detectStack, foregroundComposeUp, localKeys, managedPostgres, djangoSqliteSettings, managedMongoName, managedContainers } from "../../../src/localenv/detect.ts";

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

test("a Postgres app with no compose file gets vibeboard's own container, and its URL under the app's key", () => {
  const r = repo({
    "package.json": JSON.stringify({ scripts: { "db:migrate": "drizzle-kit migrate", "db:seed": "npx tsx lib/db/seed.ts" }, dependencies: { postgres: "^3.4.5", "drizzle-orm": "^0.43.1" } }),
    ".env.example": "POSTGRES_URL=postgresql://***\nAUTH_SECRET=***\n",
  });
  const plain = repo({ "package.json": JSON.stringify({ dependencies: { pg: "^8" } }) });
  try {
    const d = detectStack(r.root);
    const db = managedPostgres(r.root, "POSTGRES_URL");
    assert.match(db.container, /^vibeboard-vibeboard-localenv-[a-z0-9-]+-postgres$/);
    assert.ok(db.port >= 55000 && db.port < 55900);
    assert.equal(managedPostgres(r.root, "POSTGRES_URL").port, db.port, "the same checkout keeps its port");
    assert.equal(d.proposal.up, db.up);
    assert.match(db.up, /docker start .* \|\| docker run -d .* -p 127\.0\.0\.1:\d+:5432 postgres:17 -c ssl=on /, "the Debian image with its snakeoil cert: apps that ask for sslmode=require still connect");
    assert.equal(d.proposal.down, `docker stop ${db.container}`);
    assert.deepEqual(d.proposal.env, { POSTGRES_URL: `postgres://postgres:postgres@127.0.0.1:${db.port}/postgres` });
    assert.equal(d.proposal.seed, "pnpm run db:migrate && pnpm run db:seed".replace(/pnpm run/g, "npm run"));
    assert.ok(d.notes.some((n) => n.includes("vibeboard's own Postgres")));
    // The plan applies that env (vibeboard runs the container), and the config's own env wins.
    assert.deepEqual(planOf(null, d).plan.env, d.proposal.env);
    assert.deepEqual(planOf({ env: { POSTGRES_URL: "postgres://me@localhost:5432/x" } }, d).plan.env, { POSTGRES_URL: "postgres://me@localhost:5432/x" });
    // With the repo's own start command, none of it applies.
    assert.deepEqual(planOf({ up: "make db" }, d).plan.env, {});
    // No env example: DATABASE_URL.
    assert.deepEqual(Object.keys(detectStack(plain.root).proposal.env ?? {}), ["DATABASE_URL"]);
  } finally {
    r.cleanup();
    plain.cleanup();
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

test("a catch-all setup script that builds the app is neither the migrate nor the seed step", () => {
  assert.equal(classifyScript("setup", "npm run build && prisma migrate deploy && prisma generate --sql && playwright install"), null);
  assert.equal(classifyScript("db:migrate", "npm run build && prisma migrate deploy"), "migrate", "named after the step: kept");
  assert.equal(classifyScript("setup", "prisma migrate deploy"), "migrate");
});

test("a SQLite app needs nothing started: its database URL becomes one absolute file and its secrets get local values", () => {
  const r = repo({
    "package.json": JSON.stringify({ dependencies: { "@prisma/client": "5" } }),
    "prisma/schema.prisma": 'datasource db {\n  provider = "sqlite"\n  url = env("DATABASE_URL")\n}\n',
    ".env.example": 'DATABASE_URL="file:./data.db?connection_limit=1"\nSESSION_SECRET="super-duper-s3cret"\nSTRIPE_KEY=\n',
  });
  try {
    const d = detectStack(r.root);
    assert.equal(d.proposal.up, undefined);
    assert.deepEqual(d.proposal.env, { DATABASE_URL: `file:${join(r.root, "prisma", "data.db")}?connection_limit=1`, SESSION_SECRET: "super-duper-s3cret" });
    assert.ok(!d.notes.some((n) => /No compose file/.test(n)));
    const { plan, source } = planOf(null, d, r.root);
    assert.equal(source, "detected");
    assert.deepEqual(plan.env, d.proposal.env);
    assert.equal(seedTargetProblem(plan.env, false), null, "a file database points here: no warning");
    // A relative file URL in the config resolves next to the Prisma schema, the same for every checkout.
    assert.equal(planOf({ env: { DATABASE_URL: "file:./other.db" } }, d, r.root).plan.env.DATABASE_URL, `file:${join(r.root, "prisma", "other.db")}`);
  } finally {
    r.cleanup();
  }
});

test("absolute file URLs: relative paths resolve under the base; absolute paths, other schemes and file:// stay", () => {
  assert.equal(absoluteFileUrl("file:./a.db", "/p"), "file:/p/a.db");
  assert.equal(absoluteFileUrl("file:a.db?x=1", "/p"), "file:/p/a.db?x=1");
  assert.equal(absoluteFileUrl("file:/abs/a.db", "/p"), "file:/abs/a.db");
  assert.equal(absoluteFileUrl("file:///abs/a.db", "/p"), "file:///abs/a.db");
  assert.equal(absoluteFileUrl("postgres://localhost/x", "/p"), "postgres://localhost/x");
});

test("a client/server repo whose compose file only builds the app gets vibeboard's Postgres, with the server's database keys", () => {
  const r = repo({
    "package.json": JSON.stringify({ name: "store" }),
    "docker-compose.yml": "services:\n  server:\n    build: ./server\n  client:\n    build: ./client\n",
    "server/package.json": JSON.stringify({ dependencies: { express: "4.0.0", pg: "8.0.0" } }),
    "server/.env.example": "POSTGRES_HOST=\nPOSTGRES_PORT=5432\nPOSTGRES_USER=\nPOSTGRES_PASSWORD=\nPOSTGRES_DATABASE=\n",
  });
  try {
    const d = detectStack(r.root);
    assert.deepEqual(d.compose, [], "the app-only compose file is not the local stack");
    assert.ok(d.notes.some((n) => /docker-compose\.yml only builds the app's own containers/.test(n)));
    assert.match(d.proposal.up ?? "", /docker run -d --name vibeboard-/);
    const env = d.proposal.env ?? {};
    assert.equal(env.POSTGRES_HOST, "127.0.0.1");
    assert.equal(env.POSTGRES_PORT, env.PGPORT);
    assert.equal(env.POSTGRES_USER, "postgres");
    assert.equal(env.POSTGRES_DATABASE, "postgres");
    assert.equal(env.PGPASSWORD, "postgres");
  } finally {
    r.cleanup();
  }
});

test("a bare relative SQLite path in localEnv.env points every checkout at one file under the project, and its folder is listed", () => {
  const r = repo({ "package.json": JSON.stringify({ dependencies: { "better-sqlite3": "11.0.0" } }) });
  try {
    const { plan } = planOf({ env: { DATABASE_URL: ".local-env/app.db", ORIGIN: "http://localhost:5173" } }, detectStack(r.root), r.root);
    assert.equal(plan.env.DATABASE_URL, join(r.root, ".local-env/app.db"));
    assert.equal(plan.env.ORIGIN, "http://localhost:5173");
    assert.deepEqual(sqliteDirs(plan.env), [join(r.root, ".local-env")]);
    assert.deepEqual(sqliteDirs({ DATABASE_URL: `file:${join(r.root, "prisma/dev.db")}` }), [join(r.root, "prisma")]);
  } finally {
    r.cleanup();
  }
});

test("a Django app whose settings keep the database in SQLite is found, so Set up with AI adds no compose file", () => {
  const root = mkdtempSync(join(tmpdir(), "vibeboard-django-"));
  try {
    writeFileSync(join(root, "manage.py"), "");
    mkdirSync(join(root, "django_project"));
    writeFileSync(join(root, "django_project", "settings.py"), 'DATABASES = {"default": {"ENGINE": "django.db.backends.sqlite3", "NAME": BASE_DIR / "db.sqlite3"}}\n');
    assert.equal(djangoSqliteSettings(root), "django_project/settings.py");
    writeFileSync(join(root, "django_project", "settings.py"), 'DATABASES = {"default": {"ENGINE": "django.db.backends.postgresql"}}\n');
    assert.equal(djangoSqliteSettings(root), null);
  } finally {
    rmSync(root, { recursive: true, force: true });
  }
});

test("a seeder script is the seed, and a mongoose app without compose gets vibeboard's own MongoDB under its env key", () => {
  assert.equal(classifyScript("data:import", "node backend/seeder"), "seed");
  const root = mkdtempSync(join(tmpdir(), "vibeboard-mongo-"));
  try {
    writeFileSync(join(root, "package.json"), JSON.stringify({ scripts: { "data:import": "node backend/seeder", start: "node backend/server.js" }, dependencies: { express: "4", mongoose: "8" } }));
    writeFileSync(join(root, ".env.example"), "NODE_ENV=development\nMONGO_URI=your mongodb uri\nPORT=5000\n");
    const d = detectStack(root);
    const name = managedMongoName(root);
    assert.match(d.proposal.up ?? "", new RegExp(`docker run -d --name ${name} -p 127\\.0\\.0\\.1:\\d+:27017 mongo:7`));
    assert.equal(d.proposal.down, `docker stop ${name}`);
    assert.deepEqual(Object.keys(d.proposal.env ?? {}), ["MONGO_URI"]);
    assert.match(d.proposal.env?.MONGO_URI ?? "", /^mongodb:\/\/127\.0\.0\.1:56\d\d\d\/vibeboard_mongo_/);
    assert.equal(d.proposal.seed, "npm run data:import");
    assert.ok(d.notes.some((n) => n.includes("own MongoDB container")));
    assert.ok(!d.notes.some((n) => n.startsWith("No compose file, Supabase")));
    assert.deepEqual(managedContainers(root, d.proposal.up), [name], "the stack counts the container as its own");
  } finally {
    rmSync(root, { recursive: true, force: true });
  }
});
