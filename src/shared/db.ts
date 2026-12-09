// Database tools (Setup → Database, owner only): what the daemon detected about the project's local database,
// its schema, a query's result and the migrations. Local targets only; passwords never appear in these shapes.
export type DbEngine = "postgres" | "mysql" | "sqlite";

/** GET /api/p/:project/db */
export interface DbInfo {
  engine: DbEngine | null;
  /** "localhost:5432/app" (no user, no password), or the SQLite file; null when nothing was found. */
  target: string | null;
  /** Container that runs queries (postgres, mysql); null for SQLite or when not found. */
  container: string | null;
  composeProject: string | null;
  /** Queries can run now. */
  ready: boolean;
  /** One line: why not (no engine, remote target, production data without a local env, stack down); null when ready. */
  reason: string | null;
}

export interface DbTable {
  schema: string;
  name: string;
  /** Estimated rows (reltuples, table_rows, count); null when unknown. */
  rows: number | null;
  kind: "table" | "view";
}

export interface DbColumn {
  /** "schema.name" */
  table: string;
  name: string;
  type: string;
  nullable: boolean;
  default: string | null;
}

export interface DbIndex {
  table: string;
  name: string;
  definition: string;
}

export interface DbSchema {
  engine: DbEngine;
  tables: DbTable[];
  columns: DbColumn[];
  indexes: DbIndex[];
}

/** POST /api/p/:project/db/query */
export interface DbResult {
  engine: DbEngine;
  columns: string[];
  rows: string[][];
  /** The first rows were kept: the cap (1000 rows, 256 KB) or the output limit was hit. */
  truncated: boolean;
  /** "INSERT 0 1" or similar when the statement returned no rows. */
  command: string | null;
  write: boolean;
  ms: number;
}

export type MigrationTool = "prisma" | "drizzle" | "knex" | "supabase" | "rails" | "alembic";

/** GET /api/p/:project/db/migrations */
export interface DbMigrations {
  tool: MigrationTool | null;
  /** Folder of the migrations, repo-relative. */
  dir: string | null;
  /** Migrations in the folder. */
  total: number;
  /** Applied according to the migrations table; null when the database could not be read. */
  applied: number | null;
  pending: number | null;
  pendingNames: string[];
  /** The command Run migrations uses (localEnv.migrate or the detected script); null when none. */
  command: string | null;
  /** One line when the table could not be read or there is no tool. */
  reason: string | null;
}
