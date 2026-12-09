// Migrations counted per tool: the folder's migrations against the rows of the tool's table.
import assert from "node:assert/strict";
import { test } from "node:test";
import type { DbSession } from "../../../src/localenv/db.ts";
import { appliedQuery, compare, detectMigrationFiles, migrationStatus } from "../../../src/localenv/migrations.ts";
import type { DbResult } from "../../../src/shared/db.ts";
import { createTempRepo } from "../../helpers/ctx.ts";

const session = (names: string[], fail?: string): DbSession => ({
  engine: "postgres",
  async query(): Promise<DbResult> {
    if (fail) throw new Error(fail);
    return { engine: "postgres", columns: ["x"], rows: names.map((n) => [n]), truncated: false, command: null, write: false, ms: 1 };
  },
});

test("prisma: folders against _prisma_migrations", async () => {
  const repo = createTempRepo({ "prisma/migrations/20240101_init/migration.sql": "-", "prisma/migrations/20240201_users/migration.sql": "-", "prisma/migrations/20240301_posts/migration.sql": "-", "prisma/migrations/migration_lock.toml": "x" });
  const files = detectMigrationFiles(repo.root)!;
  assert.equal(files.tool, "prisma");
  assert.equal(files.names.length, 3);
  const st = await migrationStatus(repo.root, session(["20240101_init", "20240201_users"]), "npx prisma migrate deploy", null);
  assert.deepEqual([st.tool, st.total, st.applied, st.pending, st.pendingNames], ["prisma", 3, 2, 1, ["20240301_posts"]]);
  assert.equal(st.command, "npx prisma migrate deploy");
  assert.match(appliedQuery("prisma", "postgres"), /_prisma_migrations/);
});

test("a missing table means nothing applied; another error is shown", async () => {
  const repo = createTempRepo({ "prisma/migrations/1_a/migration.sql": "-" });
  const none = await migrationStatus(repo.root, session([], 'relation "_prisma_migrations" does not exist'), null, null);
  assert.deepEqual([none.applied, none.pending], [0, 1]);
  const bad = await migrationStatus(repo.root, session([], "connection refused"), null, null);
  assert.equal(bad.applied, null);
  assert.match(bad.reason!, /connection refused/);
  const offline = await migrationStatus(repo.root, null, null, "The local database is not running.");
  assert.equal(offline.reason, "The local database is not running.");
  assert.equal(offline.total, 1);
});

test("supabase and rails compare by version prefix; drizzle by count; knex by name", () => {
  assert.deepEqual(compare({ tool: "supabase", dir: "d", names: ["20240101_a.sql", "20240202_b.sql"] }, ["20240101"]), { applied: 1, pending: ["20240202_b.sql"] });
  assert.deepEqual(compare({ tool: "rails", dir: "d", names: ["1_a.rb", "2_b.rb"] }, ["1", "2"]), { applied: 2, pending: [] });
  assert.deepEqual(compare({ tool: "drizzle", dir: "d", names: ["0000_a", "0001_b", "0002_c"] }, ["h1", "h2"]), { applied: 2, pending: ["0002_c"] });
  assert.deepEqual(compare({ tool: "knex", dir: "d", names: ["1_a.js", "2_b.js"] }, ["1_a.js"]), { applied: 1, pending: ["2_b.js"] });
});

test("detection per tool: drizzle journal, rails, knex, alembic chain", () => {
  const dz = createTempRepo({ "drizzle/meta/_journal.json": JSON.stringify({ entries: [{ tag: "0000_a" }, { tag: "0001_b" }] }) });
  assert.deepEqual(detectMigrationFiles(dz.root)?.names, ["0000_a", "0001_b"]);
  const rails = createTempRepo({ "db/migrate/20240101_a.rb": "x", "db/migrate/20240102_b.rb": "x" });
  assert.equal(detectMigrationFiles(rails.root)?.tool, "rails");
  const knex = createTempRepo({ "knexfile.js": "x", "migrations/1_a.js": "x" });
  assert.equal(detectMigrationFiles(knex.root)?.tool, "knex");
  const al = createTempRepo({ "alembic/versions/b.py": 'revision = "bbb"\ndown_revision = "aaa"\n', "alembic/versions/a.py": 'revision = "aaa"\ndown_revision = None\n' });
  const a = detectMigrationFiles(al.root)!;
  assert.deepEqual(a.names, ["aaa", "bbb"]);
  assert.deepEqual(compare(a, ["aaa"]), { applied: 1, pending: ["bbb"] });
  assert.equal(detectMigrationFiles(createTempRepo({ "a.txt": "x" }).root), null);
});
