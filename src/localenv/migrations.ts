// Migrations counted without a CLI: the tool's folder against its table in the local database. Prisma, Drizzle,
// Knex, Supabase, Rails and Alembic. Detection reads files only; the applied list comes from one read-only query.
import { existsSync, readdirSync, readFileSync, statSync } from "node:fs";
import { join } from "node:path";
import type { DbEngine, DbMigrations, MigrationTool } from "../shared/db.ts";
import type { DbSession } from "./db.ts";

export interface MigrationFiles {
  tool: MigrationTool;
  dir: string;
  /** Migration names in the order they apply. */
  names: string[];
}

const ls = (dir: string): string[] => {
  try {
    return readdirSync(dir).sort();
  } catch {
    return [];
  }
};
const isDir = (p: string): boolean => {
  try {
    return statSync(p).isDirectory();
  } catch {
    return false;
  }
};

/** Which tool this repo uses and its migrations in order; null when none is found. */
export function detectMigrationFiles(root: string): MigrationFiles | null {
  const at = (rel: string) => join(root, rel);
  const sb = ls(at("supabase/migrations")).filter((f) => f.endsWith(".sql"));
  if (sb.length) return { tool: "supabase", dir: "supabase/migrations", names: sb };
  for (const dir of ["prisma/migrations", "src/prisma/migrations", "db/prisma/migrations", "packages/db/prisma/migrations"]) {
    const names = ls(at(dir)).filter((f) => isDir(at(`${dir}/${f}`)));
    if (names.length) return { tool: "prisma", dir, names };
  }
  const journal = at("drizzle/meta/_journal.json");
  if (existsSync(journal)) {
    try {
      const tags = (JSON.parse(readFileSync(journal, "utf8")) as { entries?: { tag: string }[] }).entries?.map((e) => e.tag) ?? [];
      if (tags.length) return { tool: "drizzle", dir: "drizzle", names: tags };
    } catch {}
  }
  const rails = ls(at("db/migrate")).filter((f) => /^\d+_.+\.rb$/.test(f));
  if (rails.length) return { tool: "rails", dir: "db/migrate", names: rails };
  if (ls(root).some((f) => /^knexfile\./.test(f))) {
    for (const dir of ["migrations", "db/migrations", "src/migrations"]) {
      const names = ls(at(dir)).filter((f) => /\.(js|ts|cjs|mjs)$/.test(f));
      if (names.length) return { tool: "knex", dir, names };
    }
  }
  for (const dir of ["alembic/versions", "migrations/versions", "app/alembic/versions"]) {
    const files = ls(at(dir)).filter((f) => f.endsWith(".py"));
    if (!files.length) continue;
    const info = files.map((f) => {
      const text = readFileSync(at(`${dir}/${f}`), "utf8");
      return { rev: /^revision\s*(?::[^=]+)?=\s*['"](\w+)['"]/m.exec(text)?.[1] ?? f, down: /^down_revision\s*(?::[^=]+)?=\s*['"](\w+)['"]/m.exec(text)?.[1] ?? null };
    });
    const byDown = new Map(info.map((i) => [i.down, i.rev]));
    const names: string[] = [];
    for (let at2 = byDown.get(null); at2 && !names.includes(at2); at2 = byDown.get(at2)) names.push(at2);
    return { tool: "alembic", dir, names: names.length ? names : info.map((i) => i.rev) };
  }
  return null;
}

/** The SQL that lists what the database has applied (one column). */
export function appliedQuery(tool: MigrationTool, engine: DbEngine): string {
  const q = (name: string) => (engine === "mysql" ? `\`${name}\`` : `"${name}"`);
  switch (tool) {
    case "prisma":
      return `select migration_name from ${q("_prisma_migrations")} where finished_at is not null and rolled_back_at is null`;
    case "drizzle":
      return engine === "postgres" ? `select id from drizzle.${q("__drizzle_migrations")}` : `select id from ${q("__drizzle_migrations")}`;
    case "knex":
      return `select name from ${q("knex_migrations")}`;
    case "supabase":
      return "select version from supabase_migrations.schema_migrations";
    case "rails":
      return "select version from schema_migrations";
    case "alembic":
      return "select version_num from alembic_version";
  }
}

/** Applied and pending migrations from the folder's names and the table's rows. */
export function compare(files: MigrationFiles, applied: string[]): { applied: number; pending: string[] } {
  const set = new Set(applied);
  let isApplied: (name: string, index: number) => boolean;
  switch (files.tool) {
    case "prisma":
    case "knex":
      isApplied = (n) => set.has(n);
      break;
    case "supabase":
    case "rails":
      isApplied = (n) => set.has(/^\d+/.exec(n)?.[0] ?? n);
      break;
    case "drizzle":
      isApplied = (_n, i) => i < applied.length;
      break;
    case "alembic": {
      const at = files.names.findIndex((n) => set.has(n));
      isApplied = (_n, i) => at >= 0 && i <= at;
      break;
    }
  }
  const pending = files.names.filter((n, i) => !isApplied(n, i));
  return { applied: files.names.length - pending.length, pending };
}

export async function migrationStatus(root: string, session: DbSession | null, command: string | null, reason: string | null): Promise<DbMigrations> {
  const files = detectMigrationFiles(root);
  if (!files) return { tool: null, dir: null, total: 0, applied: null, pending: null, pendingNames: [], command, reason: "No migrations folder found." };
  const base: DbMigrations = { tool: files.tool, dir: files.dir, total: files.names.length, applied: null, pending: null, pendingNames: [], command, reason };
  if (!session) return { ...base, reason: reason ?? "The database is not reachable." };
  try {
    const res = await session.query(appliedQuery(files.tool, session.engine));
    const { applied, pending } = compare(files, res.rows.map((r) => r[0]));
    return { ...base, applied, pending: pending.length, pendingNames: pending.slice(0, 20), reason: null };
  } catch (error) {
    const message = error instanceof Error ? error.message.split("\n")[0] : String(error);
    // No table yet: nothing was ever applied.
    if (/does not exist|doesn't exist|no such table|undefined_table|Unknown table/i.test(message)) return { ...base, applied: 0, pending: files.names.length, pendingNames: files.names.slice(0, 20), reason: null };
    return { ...base, reason: message };
  }
}
