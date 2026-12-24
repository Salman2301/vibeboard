// Opens ~/.vibeboard/vibeboard.db and brings its schema up to date. The daemon is the only writer.
import { mkdirSync, readFileSync } from "node:fs";
import { join } from "node:path";
import { DatabaseSync, type StatementSync } from "node:sqlite";
import { now } from "./util.ts";

export interface Migration {
  /** The schema version this migration produces; runs when the stored version is lower. */
  version: number;
  description: string;
  up(db: DatabaseSync): void;
}

/**
 * Schema changes after v1 go here, in order. schema.sql always holds the latest shape for new
 * tables (CREATE ... IF NOT EXISTS); migrations alter what already exists (ALTER TABLE, backfills).
 */
export const MIGRATIONS: readonly Migration[] = [
  {
    version: 2,
    description: "shots: the git state a confirming run reproduced the image at (staleness)",
    up(db) {
      const cols = new Set((db.prepare("PRAGMA table_info(shots)").all() as { name: string }[]).map((c) => c.name));
      if (!cols.has("confirmed_tree")) db.exec("ALTER TABLE shots ADD COLUMN confirmed_tree TEXT");
      if (!cols.has("confirmed_inputs_key")) db.exec("ALTER TABLE shots ADD COLUMN confirmed_inputs_key TEXT");
    },
  },
  {
    version: 3,
    description: "pages: page shots, element maps, comment targets, page runs, flow roles",
    up(db) {
      addColumns(db, "shots", { page_id: "TEXT", map_hash: "TEXT", url: "TEXT" });
      addColumns(db, "comments", { target: "TEXT" });
      addColumns(db, "runs", { page_id: "TEXT" });
      addColumns(db, "flows", { roles: "TEXT NOT NULL DEFAULT '[]'" });
    },
  },
  {
    version: 4,
    description: "pages: settled by the owner",
    up(db) {
      addColumns(db, "pages", { settled_at: "TEXT" });
    },
  },
  {
    version: 5,
    description: "captures: the capture settings of a shot; pins in % of the whole shot",
    up(db) {
      addColumns(db, "shots", { capture_key: "TEXT" });
      // Pins put on a board card so far are in % of the card's crop of the shot: marked, and converted when read
      // (comments/pin-space.ts). Agents' pins (add_comment) were always in % of the whole shot.
      if (addColumns(db, "comments", { pin_space: "TEXT NOT NULL DEFAULT 'full'" }).includes("pin_space")) {
        db.exec("UPDATE comments SET pin_space = 'crop' WHERE screen_id IS NOT NULL AND coalesce(CASE WHEN json_valid(author) THEN json_extract(author, '$.kind') END, '') NOT IN ('agent', 'system')");
      }
    },
  },
  {
    version: 6,
    description: "devices: a shot's device and capture geometry; versions per (screen, device)",
    up(db) {
      // Existing shots are the primary device's (''): their histories go on as they are.
      addColumns(db, "shots", { device: "TEXT NOT NULL DEFAULT ''", viewport_w: "INTEGER", viewport_h: "INTEGER", dpr: "REAL", fold_y: "INTEGER", cut: "INTEGER", hidden_count: "INTEGER" });
      addColumns(db, "screens", { device_seqs: "TEXT NOT NULL DEFAULT '{}'" });
      // Unique per (screen, version) would forbid a v1 per device: replaced by shots_device_version (POST_MIGRATION_SQL).
      db.exec("DROP INDEX IF EXISTS shots_version");
    },
  },
  {
    version: 7,
    description: "pages: worktree pages, bound to the owner's own worktree",
    up(db) {
      addColumns(db, "pages", { worktree: "INTEGER NOT NULL DEFAULT 0" });
    },
  },
  {
    version: 8,
    description: "board items: images, text, stickies and labels the owner puts on the whiteboard",
    up() {
      // A new table only: schema.sql (run first) creates board_items on every database. The version still moves with the
      // schema, so an older vibeboard asks to be upgraded instead of running on a database it does not know.
    },
  },
  {
    version: 9,
    description: "board annotations: drawings and shapes on the whiteboard (board_items.data)",
    up(db) {
      addColumns(db, "board_items", { data: "TEXT" });
    },
  },
  {
    version: 10,
    description: "projects: icon_checked, so the logo finder runs once per project (existing projects get it at startup)",
    up(db) {
      addColumns(db, "projects", { icon_checked: "INTEGER NOT NULL DEFAULT 0" });
    },
  },
  {
    version: 11,
    description: "a flow per screen: flows.target_screen, duplicate_of, steps and deps (filled by the next discovery)",
    up(db) {
      addColumns(db, "flows", { target_screen: "TEXT", duplicate_of: "TEXT", steps: "TEXT NOT NULL DEFAULT '[]'", deps: "TEXT NOT NULL DEFAULT '[]'" });
    },
  },
  {
    version: 12,
    description: "roles as variants: screens.roles and primary_role, flows.variant_roles, shots.access, tasks.plan",
    up(db) {
      addColumns(db, "screens", { roles: "TEXT", primary_role: "TEXT" });
      addColumns(db, "flows", { variant_roles: "TEXT NOT NULL DEFAULT '[]'" });
      addColumns(db, "shots", { access: "TEXT" });
      addColumns(db, "tasks", { plan: "TEXT" });
    },
  },
];

/** ALTER TABLE … ADD COLUMN for each column the table does not have yet (a fresh schema.sql already has them); returns the added ones. */
function addColumns(db: DatabaseSync, table: string, columns: Record<string, string>): string[] {
  const have = new Set((db.prepare(`PRAGMA table_info(${table})`).all() as { name: string }[]).map((c) => c.name));
  const added = Object.keys(columns).filter((name) => !have.has(name));
  for (const name of added) db.exec(`ALTER TABLE ${table} ADD COLUMN ${name} ${columns[name]}`);
  return added;
}

/**
 * Indexes on columns a migration adds: schema.sql runs before the migrations, so on an older database the
 * column would not exist yet there. One statement per entry, all IF NOT EXISTS.
 */
const POST_MIGRATION_SQL = [
  "CREATE INDEX IF NOT EXISTS shots_page ON shots(project_id, page_id, screen_id)",
  // A version number is unique per screen and device (each device has its own history).
  "CREATE UNIQUE INDEX IF NOT EXISTS shots_device_version ON shots(project_id, screen_id, device, version) WHERE version IS NOT NULL",
  // The board's reads: which version each screen shows, the tries, what changed unexpectedly, flaky captures, the newest shots.
  "CREATE INDEX IF NOT EXISTS shots_board ON shots(project_id, screen_id, device, version, branch) WHERE kind = 'baseline' AND version IS NOT NULL AND tainted = 0",
  "CREATE INDEX IF NOT EXISTS shots_candidate ON shots(project_id, created_at) WHERE kind = 'iteration' AND state = 'candidate'",
  "CREATE INDEX IF NOT EXISTS shots_unexpected ON shots(project_id) WHERE unexpected = 1 AND intended IS NULL",
  "CREATE INDEX IF NOT EXISTS shots_flaky ON shots(project_id, device, screen_id, created_at) WHERE flaky = 1",
  "CREATE INDEX IF NOT EXISTS shots_latest ON shots(project_id, device, created_at) WHERE version IS NOT NULL",
  "CREATE INDEX IF NOT EXISTS shots_current ON shots(project_id, screen_id) WHERE state = 'current'",
  "CREATE INDEX IF NOT EXISTS comments_open ON comments(project_id, screen_id) WHERE status = 'open' AND deleted_at IS NULL",
  "CREATE INDEX IF NOT EXISTS comments_pending ON comments(project_id) WHERE approval = 'pending' AND deleted_at IS NULL",
  "CREATE INDEX IF NOT EXISTS shots_map_hash ON shots(project_id, map_hash) WHERE map_hash IS NOT NULL",
  "CREATE INDEX IF NOT EXISTS board_items_attachment ON board_items(project_id, attachment_id) WHERE attachment_id IS NOT NULL AND deleted_at IS NULL",
  "CREATE INDEX IF NOT EXISTS runs_newest ON runs(queued_at)",
].join(";\n");

export const SCHEMA_VERSION = MIGRATIONS.reduce((max, m) => Math.max(max, m.version), 1);

const SCHEMA_SQL = readFileSync(new URL("./schema.sql", import.meta.url), "utf8");
const BUSY_TIMEOUT_MS = 5000;

export function dbPath(home: string): string {
  return join(home, "vibeboard.db");
}

export function openDb(home: string, opts: { migrations?: readonly Migration[] } = {}): DatabaseSync {
  mkdirSync(home, { recursive: true, mode: 0o700 });
  const db = new DatabaseSync(dbPath(home), { timeout: BUSY_TIMEOUT_MS, enableForeignKeyConstraints: true });
  try {
    db.exec(`PRAGMA busy_timeout = ${BUSY_TIMEOUT_MS}`);
    db.exec("PRAGMA journal_mode = WAL");
    db.exec("PRAGMA synchronous = NORMAL");
    db.exec("PRAGMA foreign_keys = ON");
    // 32 MB of pages in memory (SQLite's default is 2 MB), and sorts there instead of in temp files.
    db.exec("PRAGMA cache_size = -32768");
    db.exec("PRAGMA temp_store = MEMORY");
    db.exec("PRAGMA mmap_size = 268435456");
    applySchema(db, opts.migrations ?? MIGRATIONS);
  } catch (err) {
    db.close();
    throw err;
  }
  return keepStatements(db);
}

/** Prepared statements kept per connection; the least recently used go past this. */
const MAX_STATEMENTS = 400;

/**
 * Makes `db.prepare` hand out the statement it prepared before for the same SQL: compiling one costs more than running
 * most of them. Safe because every statement here is run to its end at once (`all`, `get`, `run`; never `iterate`).
 */
export function keepStatements(db: DatabaseSync): DatabaseSync {
  const prepare = db.prepare.bind(db);
  const kept = new Map<string, StatementSync>();
  db.prepare = (sql: string, ...rest) => {
    if (rest.length > 0) return prepare(sql, ...rest);
    let statement = kept.get(sql);
    if (statement) kept.delete(sql);
    else statement = prepare(sql);
    kept.set(sql, statement);
    if (kept.size > MAX_STATEMENTS) kept.delete(kept.keys().next().value as string);
    return statement;
  };
  return db;
}

export function schemaVersion(db: DatabaseSync): number | null {
  const row = db.prepare("SELECT value FROM meta WHERE key = 'schema_version'").get() as { value: string } | undefined;
  return row ? Number(row.value) : null;
}

/** Idempotent: creates missing tables, then runs migrations newer than the stored version. */
export function applySchema(db: DatabaseSync, migrations: readonly Migration[] = MIGRATIONS): number {
  db.exec(SCHEMA_SQL);
  const target = migrations.reduce((max, m) => Math.max(max, m.version), 1);
  const current = schemaVersion(db);
  if (current !== null && current > target) {
    throw new Error(`vibeboard.db has schema version ${current}, newer than this vibeboard understands (${target}). Upgrade vibeboard.`);
  }
  // A fresh database already has the latest shape from schema.sql.
  const pending = current === null ? [] : [...migrations].filter((m) => m.version > current).sort((a, b) => a.version - b.version);
  db.exec("BEGIN IMMEDIATE");
  try {
    for (const migration of pending) migration.up(db);
    db.exec(POST_MIGRATION_SQL);
    db.prepare("INSERT INTO meta (key, value) VALUES ('schema_version', ?) ON CONFLICT(key) DO UPDATE SET value = excluded.value").run(String(target));
    if (current === null) db.prepare("INSERT OR IGNORE INTO meta (key, value) VALUES ('created_at', ?)").run(now());
    db.exec("COMMIT");
  } catch (err) {
    db.exec("ROLLBACK");
    throw err;
  }
  return target;
}
