import assert from "node:assert/strict";
import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { DatabaseSync } from "node:sqlite";
import { test } from "node:test";
import { dbPath, openDb, SCHEMA_VERSION, schemaVersion } from "../../../src/core/db.ts";

// The v2 shape of the tables migration v3 alters (schema.sql before pages), with one row each.
const V2_TABLES = `
CREATE TABLE meta (key TEXT PRIMARY KEY, value TEXT NOT NULL);
INSERT INTO meta (key, value) VALUES ('schema_version', '2');
CREATE TABLE flows (
  project_id TEXT NOT NULL, id TEXT NOT NULL, app TEXT NOT NULL, path TEXT NOT NULL, name TEXT NOT NULL,
  watch TEXT NOT NULL DEFAULT '[]', proposed_by TEXT, ord INTEGER NOT NULL DEFAULT 0, quarantined INTEGER NOT NULL DEFAULT 0,
  health TEXT NOT NULL DEFAULT '{}', screen_ids TEXT NOT NULL DEFAULT '[]', added_at TEXT NOT NULL, removed_at TEXT,
  PRIMARY KEY (project_id, id));
INSERT INTO flows (project_id, id, app, path, name, added_at) VALUES ('prj_1', 'e2e/home.spec.ts', 'web', 'e2e/home.spec.ts', 'Home', '2026-10-01T00:00:00.000Z');
CREATE TABLE shots (
  id TEXT PRIMARY KEY, project_id TEXT NOT NULL, screen_id TEXT NOT NULL, app TEXT NOT NULL, version INTEGER, run_id TEXT NOT NULL,
  image_hash TEXT NOT NULL, width INTEGER NOT NULL, height INTEGER NOT NULL, kind TEXT NOT NULL, state TEXT NOT NULL,
  checkout TEXT NOT NULL, head TEXT, branch TEXT, tree TEXT NOT NULL, dirty INTEGER NOT NULL, inputs_key TEXT, committed_as TEXT,
  tainted INTEGER NOT NULL DEFAULT 0, flaky INTEGER NOT NULL DEFAULT 0, task_id TEXT, iteration INTEGER, label TEXT,
  diff_from_prev REAL, unexpected INTEGER NOT NULL DEFAULT 0, intended INTEGER, created_at TEXT NOT NULL, confirmed_at TEXT NOT NULL,
  confirmed_tree TEXT, confirmed_inputs_key TEXT);
CREATE TABLE comments (
  id TEXT PRIMARY KEY, project_id TEXT NOT NULL, number INTEGER NOT NULL, screen_id TEXT, shot_id TEXT, x REAL NOT NULL, y REAL NOT NULL,
  text TEXT NOT NULL, author TEXT NOT NULL, approval TEXT NOT NULL, status TEXT NOT NULL, annotations TEXT NOT NULL DEFAULT '[]',
  attachment_ids TEXT NOT NULL DEFAULT '[]', created_at TEXT NOT NULL, updated_at TEXT NOT NULL, resolved_at TEXT, resolved_by TEXT,
  deleted_at TEXT, UNIQUE (project_id, number));
CREATE TABLE runs (
  id TEXT PRIMARY KEY, project_id TEXT NOT NULL, app TEXT NOT NULL, platform TEXT NOT NULL, priority TEXT NOT NULL, flow_ids TEXT NOT NULL,
  table_id TEXT, checkout TEXT NOT NULL, git TEXT, tree_after TEXT, tainted INTEGER NOT NULL DEFAULT 0, trigger TEXT NOT NULL, task_id TEXT,
  thread_id TEXT, requested_by TEXT NOT NULL, status TEXT NOT NULL, progress TEXT NOT NULL DEFAULT '{}', attempt INTEGER NOT NULL DEFAULT 1,
  retry_reasons TEXT NOT NULL DEFAULT '[]', error TEXT, failure TEXT, t3_run_id TEXT, shot_ids TEXT NOT NULL DEFAULT '[]',
  new_versions INTEGER NOT NULL DEFAULT 0, queued_at TEXT NOT NULL, started_at TEXT, finished_at TEXT);
`;

function tempHome(): string {
  return mkdtempSync(join(tmpdir(), "vibeboard-db-"));
}

const columns = (db: DatabaseSync, table: string): Set<string> => new Set((db.prepare(`PRAGMA table_info(${table})`).all() as { name: string }[]).map((c) => c.name));
const indexes = (db: DatabaseSync, table: string): Set<string> => new Set((db.prepare(`PRAGMA index_list(${table})`).all() as { name: string }[]).map((i) => i.name));

/** Both a fresh database and a migrated one have the pages shape. */
function assertPagesShape(db: DatabaseSync): void {
  assert.equal(schemaVersion(db), SCHEMA_VERSION);
  assert.ok(SCHEMA_VERSION >= 3);
  for (const col of ["page_id", "map_hash", "url"]) assert.ok(columns(db, "shots").has(col), `shots.${col}`);
  assert.ok(columns(db, "comments").has("target"), "comments.target");
  assert.ok(columns(db, "runs").has("page_id"), "runs.page_id");
  assert.ok(columns(db, "flows").has("roles"), "flows.roles");
  assert.ok(indexes(db, "shots").has("shots_page"), "shots_page index");
  for (const col of ["kind", "slug", "hidden_apps", "scope", "task_ids"]) assert.ok(columns(db, "pages").has(col), `pages.${col}`);
  for (const col of ["page_id", "route", "screen_id", "state"]) assert.ok(columns(db, "frontier").has(col), `frontier.${col}`);
}

test("a fresh database has the pages tables, the v3 columns and the shots_page index", () => {
  const home = tempHome();
  try {
    const db = openDb(home);
    try {
      assertPagesShape(db);
    } finally {
      db.close();
    }
  } finally {
    rmSync(home, { recursive: true, force: true });
  }
});

test("migration v3 brings a v2 database to the same shape and keeps its rows", () => {
  const home = tempHome();
  try {
    const old = new DatabaseSync(dbPath(home));
    old.exec(V2_TABLES);
    old.close();

    const db = openDb(home);
    try {
      assertPagesShape(db);
      const flow = db.prepare("SELECT name, roles FROM flows WHERE id = 'e2e/home.spec.ts'").get() as { name: string; roles: string };
      assert.deepEqual({ ...flow }, { name: "Home", roles: "[]" });
    } finally {
      db.close();
    }
    // Opening it again is a no-op.
    const again = openDb(home);
    try {
      assertPagesShape(again);
    } finally {
      again.close();
    }
  } finally {
    rmSync(home, { recursive: true, force: true });
  }
});

test("pages are unique per project, kind and slug", () => {
  const home = tempHome();
  try {
    const db = openDb(home);
    try {
      db.exec("INSERT INTO projects (id, slug, name, root, color, created_at, updated_at) VALUES ('prj_1', 'demo', 'Demo', '/tmp/demo', '#000', 'now', 'now')");
      const insert = db.prepare("INSERT INTO pages (id, project_id, kind, slug, title, created_at, updated_at) VALUES (?, 'prj_1', ?, ?, ?, 'now', 'now')");
      insert.run("pg_1", "explore", "main", "main");
      insert.run("pg_2", "work", "main", "Main menu fix");
      assert.throws(() => insert.run("pg_3", "explore", "main", "main again"), /UNIQUE/);
    } finally {
      db.close();
    }
  } finally {
    rmSync(home, { recursive: true, force: true });
  }
});

test("a fresh database has capture keys on shots and pin spaces on comments", () => {
  const home = tempHome();
  try {
    const db = openDb(home);
    try {
      assert.ok(SCHEMA_VERSION >= 5);
      assert.ok(columns(db, "shots").has("capture_key"), "shots.capture_key");
      assert.ok(columns(db, "comments").has("pin_space"), "comments.pin_space");
    } finally {
      db.close();
    }
  } finally {
    rmSync(home, { recursive: true, force: true });
  }
});

test("migration v5 marks the pins people put on board cards as crop-space, and nothing else", () => {
  const home = tempHome();
  try {
    const old = new DatabaseSync(dbPath(home));
    old.exec(V2_TABLES);
    const insert = old.prepare(
      "INSERT INTO comments (id, project_id, number, screen_id, shot_id, x, y, text, author, approval, status, created_at, updated_at) VALUES (?, 'prj_1', ?, ?, ?, 10, 20, 'text', ?, 'approved', 'open', 'now', 'now')",
    );
    insert.run("cmt_owner", 1, "home", "sht_1", JSON.stringify({ kind: "owner", name: "Alex" }));
    insert.run("cmt_guest", 2, "home", null, JSON.stringify({ kind: "guest", name: "Sam", guestId: "g1" }));
    insert.run("cmt_agent", 3, "home", "sht_1", JSON.stringify({ kind: "agent", name: "Claude" }));
    insert.run("cmt_note", 4, null, null, JSON.stringify({ kind: "owner", name: "Alex" }));
    insert.run("cmt_odd", 5, "home", "sht_1", "not json");
    old.prepare(
      "INSERT INTO shots (id, project_id, screen_id, app, version, run_id, image_hash, width, height, kind, state, checkout, tree, dirty, created_at, confirmed_at) VALUES ('sht_1', 'prj_1', 'home', 'web', 1, 'run_1', 'h', 10, 10, 'baseline', 'current', '/x', 't', 0, 'now', 'now')",
    ).run();
    old.close();

    const db = openDb(home);
    try {
      assert.equal(schemaVersion(db), SCHEMA_VERSION);
      const spaces = Object.fromEntries((db.prepare("SELECT id, pin_space FROM comments ORDER BY number").all() as { id: string; pin_space: string }[]).map((r) => [r.id, r.pin_space]));
      assert.deepEqual(spaces, { cmt_owner: "crop", cmt_guest: "crop", cmt_agent: "full", cmt_note: "full", cmt_odd: "crop" });
      assert.equal((db.prepare("SELECT capture_key FROM shots WHERE id = 'sht_1'").get() as { capture_key: string | null }).capture_key, null);
      // Comments made from now on are whole-shot pins.
      db.prepare("INSERT INTO comments (id, project_id, number, screen_id, x, y, text, author, approval, status, created_at, updated_at) VALUES ('cmt_new', 'prj_1', 6, 'home', 1, 1, 't', '{}', 'approved', 'open', 'now', 'now')").run();
      assert.equal((db.prepare("SELECT pin_space FROM comments WHERE id = 'cmt_new'").get() as { pin_space: string }).pin_space, "full");
    } finally {
      db.close();
    }
    // Opening it again changes nothing.
    const again = openDb(home);
    try {
      assert.equal((again.prepare("SELECT pin_space FROM comments WHERE id = 'cmt_owner'").get() as { pin_space: string }).pin_space, "crop");
    } finally {
      again.close();
    }
  } finally {
    rmSync(home, { recursive: true, force: true });
  }
});

const insertVersion = (db: DatabaseSync, id: string, version: number, device?: string) =>
  db
    .prepare(
      `INSERT INTO shots (id, project_id, screen_id, app, version, run_id, image_hash, width, height, kind, state, checkout, tree, dirty, created_at, confirmed_at${device === undefined ? "" : ", device"})
       VALUES (?, 'prj_1', 'home', 'web', ?, 'run_1', 'h', 10, 10, 'baseline', 'current', '/x', 't', 0, 'now', 'now'${device === undefined ? "" : ", ?"})`,
    )
    .run(id, version, ...(device === undefined ? [] : [device]));

test("a fresh database has devices on shots and versions unique per screen and device", () => {
  const home = tempHome();
  try {
    const db = openDb(home);
    try {
      assert.ok(SCHEMA_VERSION >= 6);
      for (const col of ["device", "viewport_w", "viewport_h", "dpr", "fold_y", "cut", "hidden_count"]) assert.ok(columns(db, "shots").has(col), `shots.${col}`);
      assert.ok(columns(db, "screens").has("device_seqs"), "screens.device_seqs");
      assert.ok(indexes(db, "shots").has("shots_device_version"), "shots_device_version index");
      assert.ok(!indexes(db, "shots").has("shots_version"), "no per-screen version index");
      db.exec("INSERT INTO projects (id, slug, name, root, color, created_at, updated_at) VALUES ('prj_1', 'demo', 'Demo', '/tmp/demo', '#000', 'now', 'now')");
      insertVersion(db, "sht_1", 1);
      insertVersion(db, "sht_2", 1, "mobile");
      assert.throws(() => insertVersion(db, "sht_3", 1, ""), /UNIQUE/);
      assert.throws(() => insertVersion(db, "sht_4", 1, "mobile"), /UNIQUE/);
    } finally {
      db.close();
    }
  } finally {
    rmSync(home, { recursive: true, force: true });
  }
});

test("migration v6 puts existing shots on the primary device and lets other devices start their own v1", () => {
  const home = tempHome();
  try {
    const old = new DatabaseSync(dbPath(home));
    old.exec(V2_TABLES);
    // The screens table and the per-screen version index as they were before devices.
    old.exec(`CREATE TABLE screens (
      project_id TEXT NOT NULL, id TEXT NOT NULL, title TEXT NOT NULL, app TEXT NOT NULL, aliases TEXT NOT NULL DEFAULT '[]', flow_id TEXT NOT NULL,
      ord INTEGER NOT NULL DEFAULT 0, route TEXT, pos_x REAL, pos_y REAL, version_seq INTEGER NOT NULL DEFAULT 0, first_seen_at TEXT NOT NULL, removed_at TEXT,
      PRIMARY KEY (project_id, id));
    INSERT INTO screens (project_id, id, title, app, flow_id, version_seq, first_seen_at) VALUES ('prj_1', 'home', 'Home', 'web', 'e2e/home.spec.ts', 2, 'now');
    CREATE UNIQUE INDEX shots_version ON shots(project_id, screen_id, version) WHERE version IS NOT NULL;`);
    insertVersion(old, "sht_1", 1);
    insertVersion(old, "sht_2", 2);
    old.close();

    const db = openDb(home);
    try {
      assert.equal(schemaVersion(db), SCHEMA_VERSION);
      const rows = db.prepare("SELECT id, device, viewport_w FROM shots ORDER BY version").all() as { id: string; device: string; viewport_w: number | null }[];
      assert.deepEqual(rows.map((r) => ({ ...r })), [
        { id: "sht_1", device: "", viewport_w: null },
        { id: "sht_2", device: "", viewport_w: null },
      ]);
      const screen = db.prepare("SELECT version_seq, device_seqs FROM screens WHERE id = 'home'").get() as { version_seq: number; device_seqs: string };
      assert.deepEqual({ ...screen }, { version_seq: 2, device_seqs: "{}" });
      assert.ok(!indexes(db, "shots").has("shots_version"), "the per-screen version index is gone");
      assert.ok(indexes(db, "shots").has("shots_device_version"));
      insertVersion(db, "sht_m1", 1, "mobile");
      assert.throws(() => insertVersion(db, "sht_3", 2), /UNIQUE/);
    } finally {
      db.close();
    }
    // Opening it again is a no-op.
    const again = openDb(home);
    try {
      assert.equal((again.prepare("SELECT COUNT(*) AS n FROM shots").get() as { n: number }).n, 3);
      assert.ok(indexes(again, "shots").has("shots_device_version"));
    } finally {
      again.close();
    }
  } finally {
    rmSync(home, { recursive: true, force: true });
  }
});
