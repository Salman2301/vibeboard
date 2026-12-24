// Database tools: engine detection, the local-target guards, CSV parsing, result caps and the queries sent to
// docker exec (read-only session by default, writes only when asked), with a fake runner.
import assert from "node:assert/strict";
import { symlinkSync } from "node:fs";
import { join } from "node:path";
import { test } from "node:test";
import { HttpError } from "../../../src/core/context.ts";
import { capRows, detectDb, engineOf, MAX_ROWS, openSession, parseCsv, parseDbUrl, readSchema } from "../../../src/localenv/db.ts";
import type { LocalEnvRunner, RunResult } from "../../../src/localenv/run.ts";
import type { StackStatus } from "../../../src/shared/localenv.ts";
import { createTempRepo } from "../../helpers/ctx.ts";

const ok = (stdout: string): RunResult => ({ code: 0, output: stdout, stdout, timedOut: false, truncated: false });
const stack = (kind: "postgres" | "mysql", running = true): StackStatus =>
  ({ services: [{ service: "db", container: "app-db-1", image: "x", kind, state: running ? "running" : "exited", health: null, ports: [{ host: 5432, container: 5432 }], composeProject: "app", workingDir: null }] }) as unknown as StackStatus;
const input = (root: string, env: Record<string, string>, extra = {}) => ({ root, env, stack: stack("postgres"), productionData: false, useForCaptures: true, ...extra });

test("engines and urls", () => {
  assert.equal(engineOf("postgresql://x"), "postgres");
  assert.equal(engineOf("mysql://x"), "mysql");
  assert.equal(engineOf("file:./dev.db"), "sqlite");
  assert.equal(engineOf("redis://x"), null);
  const c = parseDbUrl("postgres://me:p%40ss@localhost:5433/app?x=1", "postgres", "/r");
  assert.deepEqual([c.user, c.password, c.port, c.database], ["me", "p@ss", 5433, "app"]);
});

test("detectDb: local target with a running container is ready; remote, production and stopped stacks are refused", () => {
  const repo = createTempRepo({ "a.txt": "x" });
  const ready = detectDb(input(repo.root, { DATABASE_URL: "postgresql://u:p@localhost:5432/app" }));
  assert.equal(ready.info.ready, true);
  assert.equal(ready.info.container, "app-db-1");
  assert.equal(ready.info.target, "localhost:5432/app");
  assert.ok(!JSON.stringify(ready.info).includes(":p@"), "no password in info");
  const remote = detectDb(input(repo.root, { DATABASE_URL: "postgresql://u:p@db.example.com:5432/app" }));
  assert.equal(remote.info.ready, false);
  assert.match(remote.info.reason!, /not this machine/);
  assert.equal(remote.conn, null);
  const prod = detectDb(input(repo.root, { DATABASE_URL: "postgresql://u:p@localhost:5432/app" }, { productionData: true, useForCaptures: false }));
  assert.match(prod.info.reason!, /production data/);
  const down = detectDb({ ...input(repo.root, { DATABASE_URL: "postgresql://u:p@localhost:5432/app" }), stack: stack("postgres", false) });
  assert.match(down.info.reason!, /not running/);
  assert.match(detectDb({ ...input(repo.root, {}), stack: null }).info.reason!, /No database found/);
});

test("a remote .env URL is refused even when the stack has a database", () => {
  const repo = createTempRepo({ ".env": "DATABASE_URL=postgresql://u:p@prod.rds.amazonaws.com:5432/app\n" });
  const d = detectDb(input(repo.root, {}));
  assert.equal(d.info.ready, false);
  assert.match(d.info.reason!, /prod\.rds\.amazonaws\.com/);
});

test("csv parsing and caps", () => {
  assert.deepEqual(parseCsv('a,b\n1,"x, ""y"""\n2,"line\nbreak"\n'), [["a", "b"], ["1", 'x, "y"'], ["2", "line\nbreak"]]);
  const many = Array.from({ length: MAX_ROWS + 5 }, (_, i) => [String(i)]);
  const capped = capRows(many);
  assert.equal(capped.rows.length, MAX_ROWS);
  assert.equal(capped.truncated, true);
  assert.equal(capRows([["x".repeat(300_000)]]).truncated, true);
});

test("postgres queries run through docker exec, read-only unless writes are on", async () => {
  const repo = createTempRepo({ "a.txt": "x" });
  const { conn } = detectDb(input(repo.root, { DATABASE_URL: "postgresql://u:pw123@localhost:5432/app" }));
  const calls: { args: string[]; env?: Record<string, string> }[] = [];
  const run: LocalEnvRunner = async (_f, args, opts) => {
    calls.push({ args, env: opts.env });
    if (args.includes("INSERT 1")) return ok("INSERT 0 1\n");
    if (args.includes("bad")) return { ...ok("ERROR: relation \"bad\" does not exist (pw123)\n"), code: 1 };
    return ok("id,name\n1,Ada\n2,\"B, C\"\n");
  };
  const session = openSession(conn!, run, repo.root);
  const read = await session.query("select * from t");
  assert.deepEqual(read.columns, ["id", "name"]);
  assert.deepEqual(read.rows, [["1", "Ada"], ["2", "B, C"]]);
  assert.equal(read.write, false);
  assert.match(calls[0].env!.PGOPTIONS, /default_transaction_read_only=on/);
  assert.equal(calls[0].env!.PGPASSWORD, "pw123");
  assert.ok(!calls[0].args.some((a) => a.includes("pw123")), "the password is not on the command line");
  assert.deepEqual(calls[0].args.slice(0, 5), ["exec", "-e", "PGPASSWORD", "-e", "PGOPTIONS"]);
  const write = await session.query("INSERT 1", true);
  assert.equal(write.command, "INSERT 0 1");
  assert.ok(!/read_only/.test(calls[1].env!.PGOPTIONS));
  await assert.rejects(session.query("bad"), (e: unknown) => e instanceof HttpError && e.status === 400 && !e.message.includes("pw123"));
});

test("schema from one json query", async () => {
  const repo = createTempRepo({ "a.txt": "x" });
  const { conn } = detectDb(input(repo.root, { DATABASE_URL: "postgresql://u:p@localhost:5432/app" }));
  const json = JSON.stringify({ tables: [{ schema: "public", name: "users", rows: 12, view: false }], columns: [{ schema: "public", table: "users", name: "id", type: "integer", nullable: false, default: null }], indexes: [{ schema: "public", table: "users", name: "users_pkey", def: "CREATE UNIQUE INDEX users_pkey ON users (id)" }] });
  const run: LocalEnvRunner = async () => ok(`json_build_object\n"${json.replace(/"/g, '""')}"\n`);
  const schema = await readSchema(openSession(conn!, run, repo.root));
  assert.equal(schema.tables[0].rows, 12);
  assert.equal(schema.columns[0].table, "public.users");
  assert.equal(schema.indexes[0].name, "users_pkey");
});

test("sqlite: read-only by default", async () => {
  const { DatabaseSync } = await import("node:sqlite");
  const repo = createTempRepo({ "a.txt": "x" });
  const file = `${repo.root}/dev.db`;
  const db = new DatabaseSync(file);
  db.exec("create table t (id integer primary key, n text); insert into t (n) values ('a'), ('b');");
  db.close();
  const found = detectDb({ ...input(repo.root, { DATABASE_URL: `file:${file}` }), stack: null });
  assert.equal(found.info.ready, true);
  const session = openSession(found.conn!, async () => ok(""), repo.root);
  const res = await session.query("select * from t order by id");
  assert.deepEqual(res.rows, [["1", "a"], ["2", "b"]]);
  await assert.rejects(session.query("delete from t"), HttpError);
  const w = await session.query("delete from t where id = 1", true);
  assert.match(w.command!, /1 row/);
  const schema = await readSchema(session);
  assert.equal(schema.tables[0].name, "t");
  assert.equal(schema.tables[0].rows, 1);
});

test("a bare SQLite path in DATABASE_URL (no file: scheme) is found as a SQLite database", async () => {
  const repo = createTempRepo({ "a.txt": "x" });
  const { mkdirSync } = await import("node:fs");
  const { DatabaseSync } = await import("node:sqlite");
  mkdirSync(`${repo.root}/.local-env`, { recursive: true });
  const file = `${repo.root}/.local-env/app.db`;
  const db = new DatabaseSync(file);
  db.exec("create table users (id integer primary key, email text)");
  db.close();
  assert.equal(engineOf(file), "sqlite");
  assert.equal(engineOf("data/app.sqlite"), "sqlite");
  const found = detectDb({ ...input(repo.root, { DATABASE_URL: file }), stack: null });
  assert.equal(found.info.ready, true);
  assert.equal(found.info.engine, "sqlite");
  const schema = await readSchema(openSession(found.conn!, async () => ok(""), repo.root));
  assert.deepEqual(schema.tables.map((t) => t.name), ["users"]);
});

test("a SQLite path that only an .env.example names is still found", () => {
  const repo = createTempRepo({ ".env.example": "DATABASE_URL=file:./data.db\n", "data.db": "" });
  const found = detectDb({ ...input(repo.root, {}), stack: null });
  assert.equal(found.info.engine, "sqlite");
});

test("detectDb: a Mongo app is named as MongoDB, running or not, instead of No database found", () => {
  const repo = createTempRepo({ ".env.example": "MONGO_URI=mongodb://localhost:27017/proshop\nPORT=5000\n" });
  try {
    const mongo = (state: string) => ({ services: [{ service: "mongo", container: "p-mongo-1", image: "mongo:7", kind: "mongo", state, health: null, ports: [{ host: 27029, container: 27017 }], composeProject: "p", workingDir: null }] }) as unknown as StackStatus;
    assert.equal(detectDb({ ...input(repo.root, {}), stack: mongo("running") }).info.reason, "MongoDB is running (mongo :27029). The Database card browses Postgres, MySQL and SQLite only.");
    assert.match(detectDb({ ...input(repo.root, {}), stack: mongo("exited") }).info.reason!, /^MongoDB \(mongo\) is not running\./);
    assert.match(detectDb({ ...input(repo.root, {}), stack: null }).info.reason!, /^The app uses MongoDB\./);
  } finally {
    repo.cleanup();
  }
});

test("parseDbUrl refuses SQLite paths that escape the project folder and detectDb reports it", () => {
  const repo = createTempRepo({ "README.md": "ok\n" });
  const outside = createTempRepo({ "secret.db": "x" });
  try {
    symlinkSync(outside.root, join(repo.root, "link-out"));
    assert.throws(() => parseDbUrl("file:../outside.db", "sqlite", repo.root), /must stay inside the project folder/);
    assert.throws(() => parseDbUrl("file:/etc/passwd", "sqlite", repo.root), /must stay inside the project folder/);
    assert.throws(() => parseDbUrl("file:./link-out/secret.db", "sqlite", repo.root), /must stay inside the project folder/);
    assert.ok(parseDbUrl("file:./prisma/dev.db", "sqlite", repo.root).file?.endsWith("prisma/dev.db"));
    assert.ok(parseDbUrl(`file:${join(repo.root, "local.db")}`, "sqlite", repo.root).file?.endsWith("local.db"));
    const detected = detectDb({ ...input(repo.root, { DATABASE_URL: "file:../outside.db" }), stack: null });
    assert.equal(detected.conn, null);
    assert.equal(detected.info.ready, false);
    assert.equal(detected.info.reason, "The SQLite file is outside the project folder.");
  } finally {
    repo.cleanup();
    outside.cleanup();
  }
});
