// Database tools for the local stack (Setup → Database, owner only). Detects the engine (Postgres, MySQL, SQLite)
// from localEnv.env, the copied .env and the compose services, refuses any target that is not this machine, and
// runs queries through `docker exec <container> psql|mysql` (no new npm dependency) or node:sqlite. Read-only is a
// session setting (Postgres default_transaction_read_only, MySQL READ ONLY, SQLite readOnly): a guard against
// mistakes, not a security boundary. Results are capped at 1000 rows and 256 KB.
import { existsSync, readFileSync, realpathSync } from "node:fs";
import { dirname, isAbsolute, join, resolve, sep } from "node:path";
import { HttpError } from "../core/context.ts";
import type { DbColumn, DbEngine, DbIndex, DbInfo, DbResult, DbSchema, DbTable } from "../shared/db.ts";
import type { StackService, StackStatus } from "../shared/localenv.ts";
import { pointsHere } from "./config.ts";
import type { LocalEnvRunner } from "./run.ts";

export const MAX_ROWS = 1000;
export const MAX_BYTES = 256 * 1024;
const QUERY_TIMEOUT_MS = 15_000;
const KEYS = ["DATABASE_URL", "DIRECT_URL", "POSTGRES_URL", "POSTGRES_PRISMA_URL", "MYSQL_URL", "DB_URL", "DATABASE_URI"];
const ENV_FILES = [".env", ".env.local", ".env.development", ".env.development.local"];

export interface DbConn {
  engine: DbEngine;
  host: string;
  port: number | null;
  user: string;
  password: string;
  database: string;
  /** SQLite: the file. */
  file: string | null;
  container: string | null;
  composeProject: string | null;
}

/** A bare SQLite file path (`/abs/app.db`, `data/app.sqlite`), as written by DATABASE_URL=… without a scheme. */
const SQLITE_PATH = /^[\w./~-]+\.(db|sqlite3?|db3)$/i;

export function engineOf(value: string): DbEngine | null {
  if (SQLITE_PATH.test(value.trim())) return "sqlite";
  const scheme = /^([a-z][a-z0-9+.-]*):/i.exec(value.trim())?.[1].toLowerCase();
  if (!scheme) return null;
  if (scheme === "postgres" || scheme === "postgresql") return "postgres";
  if (scheme === "mysql" || scheme === "mariadb") return "mysql";
  if (scheme === "file" || scheme === "sqlite") return "sqlite";
  return null;
}

function readEnvFiles(root: string, files = ENV_FILES): Record<string, string> {
  const out: Record<string, string> = {};
  for (const f of files) {
    let text = "";
    try {
      text = readFileSync(join(root, f), "utf8");
    } catch {
      continue;
    }
    for (const line of text.split("\n")) {
      const m = /^(?:export\s+)?([A-Za-z_][A-Za-z0-9_]*)\s*=\s*(.*)$/.exec(line.trim());
      if (m && !line.trim().startsWith("#")) out[m[1]] = m[2].replace(/\s+#.*$/, "").replace(/^["']|["']$/g, "");
    }
  }
  return out;
}

/** The database URL from localEnv.env first, then the copied .env files; null without one. */
export function databaseUrl(root: string, env: Record<string, string>): { value: string; from: "localEnv" | "env-file" } | null {
  for (const k of KEYS) if (env[k] && engineOf(env[k])) return { value: env[k], from: "localEnv" };
  const files = readEnvFiles(root);
  for (const k of KEYS) if (files[k] && engineOf(files[k])) return { value: files[k], from: "env-file" };
  // An example file's SQLite path is a file in the repo, never a remote server: fine to read from.
  const example = readEnvFiles(root, [".env.example", ".env.sample"]);
  for (const k of KEYS) if (example[k] && engineOf(example[k]) === "sqlite") return { value: example[k], from: "env-file" };
  return null;
}

function realWithParent(path: string): string {
  const target = resolve(path);
  try {
    return realpathSync(target);
  } catch {
    const parent = dirname(target);
    if (parent === target) return target;
    return join(realWithParent(parent), target.slice(parent.length + (parent.endsWith(sep) ? 0 : 1)));
  }
}

function isConfinedPath(candidate: string, root: string): boolean {
  const base = realWithParent(root);
  const full = realWithParent(candidate);
  return full === base || full.startsWith(base.endsWith(sep) ? base : `${base}${sep}`);
}

export function parseDbUrl(value: string, engine: DbEngine, root: string): DbConn {
  const empty: DbConn = { engine, host: "", port: null, user: engine === "mysql" ? "root" : "postgres", password: "", database: engine === "mysql" ? "" : "postgres", file: null, container: null, composeProject: null };
  if (engine === "sqlite") {
    const raw = value.replace(/^(file|sqlite):(\/\/)?/i, "").split("?")[0];
    const file = isAbsolute(raw) ? resolve(raw) : [join(root, raw), join(root, "prisma", raw)].find((f) => existsSync(f)) ?? join(root, raw);
    if (!isConfinedPath(file, root)) {
      throw new HttpError(400, "SQLite database path must stay inside the project folder.", "invalid_path");
    }
    return { ...empty, file, host: "localhost" };
  }
  try {
    const u = new URL(value);
    return { ...empty, host: u.hostname.replace(/^\[|\]$/g, ""), port: u.port ? Number(u.port) : engine === "mysql" ? 3306 : 5432, user: decodeURIComponent(u.username) || empty.user, password: decodeURIComponent(u.password), database: decodeURIComponent(u.pathname.replace(/^\//, "")) || empty.database };
  } catch {
    return { ...empty, host: "?" };
  }
}

const MONGO_KEY = /^MONGO\w*(URI|URL)$/i;

/**
 * For an app on MongoDB (a mongo service, or a mongodb:// URL under a MONGO*_URI/URL key): what the Database card
 * says instead of "No database found", since it browses Postgres, MySQL and SQLite only. null when there is no Mongo.
 */
export function mongoNote(root: string, env: Record<string, string>, services: StackService[]): string | null {
  const mongo = services.find((s) => s.kind === "mongo");
  const files = { ...readEnvFiles(root, [".env.example", ".env.sample"]), ...readEnvFiles(root), ...env };
  const url = Object.entries(files).find(([k, v]) => MONGO_KEY.test(k) && /^mongodb(\+srv)?:\/\//i.test(v))?.[1] ?? null;
  if (!mongo && !url) return null;
  const only = "The Database card browses Postgres, MySQL and SQLite only.";
  if (mongo?.state === "running") return `MongoDB is running (${mongo.service}${mongo.ports[0] ? ` :${mongo.ports[0].host}` : ""}). ${only}`;
  if (mongo) return `MongoDB (${mongo.service}) is not running. ${only}`;
  return `The app uses MongoDB. ${only}`;
}

export interface DetectInput {
  root: string;
  env: Record<string, string>;
  stack: StackStatus | null;
  productionData: boolean;
  useForCaptures: boolean;
}

/** The connection the tools use, or why there is none. Never returns a remote target. */
export function detectDb(input: DetectInput): { info: DbInfo; conn: DbConn | null } {
  const none = (reason: string, partial: Partial<DbInfo> = {}) => ({ info: { engine: null, target: null, container: null, composeProject: null, ready: false, reason, ...partial }, conn: null });
  const url = databaseUrl(input.root, input.env);
  const services = input.stack?.services ?? [];
  let engine: DbEngine | null = url ? engineOf(url.value) : null;
  let conn: DbConn | null = null;
  if (url && engine) {
    try {
      conn = parseDbUrl(url.value, engine, input.root);
    } catch (err) {
      if (err instanceof HttpError && err.code === "invalid_path") {
        return none("The SQLite file is outside the project folder.", { engine });
      }
      throw err;
    }
  }
  if (!conn) {
    const svc = services.find((s) => s.kind === "postgres" || s.kind === "mysql");
    if (!svc) {
      const mongo = mongoNote(input.root, input.env, services);
      return none(mongo ?? "No database found. Set DATABASE_URL in localEnv.env, or start a compose database.");
    }
    engine = svc.kind === "mysql" ? "mysql" : "postgres";
    conn = parseDbUrl(`${engine}://localhost:${svc.ports[0]?.host ?? ""}`, engine, input.root);
  }
  const label = conn.file ? conn.file.replace(input.root, ".") : `${conn.host}${conn.port ? `:${conn.port}` : ""}${conn.database ? `/${conn.database}` : ""}`;
  if (conn.host === "?") return none("DATABASE_URL could not be read.", { engine: conn.engine });
  if (!pointsHere(conn.engine === "sqlite" ? "file:" : `${conn.engine}://${conn.host}`)) return none(`The database is ${conn.host}, not this machine. Database tools only touch the local stack.`, { engine: conn.engine, target: label });
  if (input.productionData && !input.useForCaptures) return none("This app runs against production data and captures do not use the local environment. Turn on Use for captures first.", { engine: conn.engine, target: label });
  if (conn.engine === "sqlite") {
    if (!conn.file || !existsSync(conn.file)) return none("The SQLite file does not exist yet.", { engine: "sqlite", target: label });
    return { info: { engine: "sqlite", target: label, container: null, composeProject: null, ready: true, reason: null }, conn };
  }
  const running = services.filter((s) => s.kind === conn!.engine && s.state === "running");
  const chosen: StackService | undefined = running.find((s) => conn!.port != null && s.ports.some((p) => p.host === conn!.port)) ?? running[0];
  if (!chosen) return none("The local database is not running. Start the local environment.", { engine: conn.engine, target: label });
  conn.container = chosen.container;
  conn.composeProject = chosen.composeProject;
  return { info: { engine: conn.engine, target: label, container: chosen.container, composeProject: chosen.composeProject, ready: true, reason: null }, conn };
}

// ------------------------------------------------------------ results

/** CSV with quotes ("" inside) and newlines in quoted cells. */
export function parseCsv(text: string, sep = ","): string[][] {
  const rows: string[][] = [];
  let row: string[] = [];
  let cell = "";
  let quoted = false;
  for (let i = 0; i < text.length; i++) {
    const c = text[i];
    if (quoted) {
      if (c === '"') {
        if (text[i + 1] === '"') (cell += '"'), i++;
        else quoted = false;
      } else cell += c;
    } else if (c === '"' && cell === "") quoted = true;
    else if (c === sep) (row.push(cell), (cell = ""));
    else if (c === "\n" || c === "\r") {
      if (c === "\r" && text[i + 1] === "\n") i++;
      row.push(cell);
      rows.push(row);
      row = [];
      cell = "";
    } else cell += c;
  }
  if (cell !== "" || row.length) (row.push(cell), rows.push(row));
  return rows;
}

const unescapeMysql = (s: string): string => s.replace(/\\([tn0\\])/g, (_m, c: string) => (c === "t" ? "\t" : c === "n" ? "\n" : c === "0" ? "\0" : "\\"));

/** Cap rows and bytes; returns what was kept. */
export function capRows(rows: string[][]): { rows: string[][]; truncated: boolean } {
  const kept: string[][] = [];
  let bytes = 0;
  for (const r of rows) {
    bytes += r.reduce((n, c) => n + c.length + 1, 0);
    if (kept.length >= MAX_ROWS || bytes > MAX_BYTES) return { rows: kept, truncated: true };
    kept.push(r);
  }
  return { rows: kept, truncated: false };
}

const TAG = /^(INSERT \d+ \d+|(UPDATE|DELETE|MERGE|COPY|MOVE|FETCH|SELECT) \d+|[A-Z][A-Z ]{2,30})$/;

function toResult(engine: DbEngine, table: string[][], write: boolean, started: number, truncatedByRunner: boolean): DbResult {
  const [head = [], ...body] = table;
  if (head.length === 1 && body.length === 0 && TAG.test(head[0])) return { engine, columns: [], rows: [], truncated: false, command: head[0], write, ms: Date.now() - started };
  const capped = capRows(body);
  return { engine, columns: head, rows: capped.rows, truncated: capped.truncated || truncatedByRunner, command: null, write, ms: Date.now() - started };
}

/** The text of an error without the connection password. */
const scrub = (text: string, conn: DbConn): string => (conn.password ? text.split(conn.password).join("•••") : text).trim();

export interface DbSession {
  engine: DbEngine;
  query(sql: string, write?: boolean): Promise<DbResult>;
}

export function openSession(conn: DbConn, run: LocalEnvRunner, root: string): DbSession {
  if (conn.engine === "sqlite") return sqliteSession(conn);
  return {
    engine: conn.engine,
    async query(sql, write = false) {
      const started = Date.now();
      if (!sql.trim()) throw new HttpError(400, "Write a statement first.", "invalid_body");
      if (conn.engine === "postgres") {
        // psql runs a leading backslash as a meta-command (\! runs a shell): only with writes on.
        if (!write && sql.trim().startsWith("\\")) throw new HttpError(400, "psql commands (\\…) need writes on.", "invalid_body");
        const options = `${write ? "" : "-c default_transaction_read_only=on "}-c statement_timeout=${QUERY_TIMEOUT_MS}`;
        const base = ["exec", "-e", "PGPASSWORD", "-e", "PGOPTIONS", conn.container!, "psql", "-X", "-q", "-v", "ON_ERROR_STOP=1", "-U", conn.user, "-d", conn.database];
        const env = { PGPASSWORD: conn.password, PGOPTIONS: options };
        let res = await run("docker", [...base, "--csv", "-c", sql], { cwd: root, timeoutMs: QUERY_TIMEOUT_MS + 5_000, env, maxBytes: 4 * MAX_BYTES });
        let sep = ",";
        if (res.code !== 0 && /unrecognized option|invalid option/i.test(res.output)) {
          res = await run("docker", [...base, "-A", "-F", "\t", "-P", "footer=off", "-c", sql], { cwd: root, timeoutMs: QUERY_TIMEOUT_MS + 5_000, env, maxBytes: 4 * MAX_BYTES });
          sep = "\t";
        }
        if (res.code !== 0) throw new HttpError(400, res.timedOut ? "The query took longer than 15 seconds and was stopped." : scrub(res.output, conn).split("\n").filter(Boolean).slice(0, 3).join("\n") || "The query failed.", "query_failed");
        return toResult("postgres", parseCsv(res.stdout, sep), write, started, res.truncated);
      }
      const args = ["exec", "-e", "MYSQL_PWD", conn.container!, "mysql", "-B", "--default-character-set=utf8mb4", "-u", conn.user, ...(conn.database ? ["-D", conn.database] : []), ...(write ? [] : ["--init-command=SET SESSION TRANSACTION READ ONLY"]), "-e", sql];
      const res = await run("docker", args, { cwd: root, timeoutMs: QUERY_TIMEOUT_MS + 5_000, env: { MYSQL_PWD: conn.password }, maxBytes: 4 * MAX_BYTES });
      if (res.code !== 0) throw new HttpError(400, res.timedOut ? "The query took longer than 15 seconds and was stopped." : scrub(res.output, conn).split("\n").filter((l) => !/Using a password/i.test(l) && l.trim()).slice(0, 3).join("\n") || "The query failed.", "query_failed");
      const lines = res.stdout.split("\n").filter((l) => l !== "");
      const table = lines.map((l) => l.split("\t").map(unescapeMysql));
      return toResult("mysql", table.length ? table : [["OK"]], write, started, res.truncated);
    },
  };
}

function sqliteSession(conn: DbConn): DbSession {
  return {
    engine: "sqlite",
    async query(sql, write = false) {
      const started = Date.now();
      const { DatabaseSync } = await import("node:sqlite");
      const db = new DatabaseSync(conn.file!, { readOnly: !write });
      try {
        const stmt = db.prepare(sql);
        const names = (stmt as unknown as { columns?: () => { name: string }[] }).columns?.().map((c) => c.name) ?? [];
        if (names.length === 0 && !/^\s*(select|with|pragma|values|explain)\b/i.test(sql)) {
          const r = stmt.run();
          return { engine: "sqlite", columns: [], rows: [], truncated: false, command: `OK, ${r.changes} row${Number(r.changes) === 1 ? "" : "s"} changed`, write, ms: Date.now() - started };
        }
        const objects = stmt.all() as Record<string, unknown>[];
        const columns = names.length ? names : Object.keys(objects[0] ?? {});
        const table = [columns, ...objects.map((o) => columns.map((c) => (o[c] == null ? "" : String(o[c]))))];
        return toResult("sqlite", table, write, started, false);
      } catch (error) {
        throw new HttpError(400, error instanceof Error ? error.message : String(error), "query_failed");
      } finally {
        db.close();
      }
    },
  };
}

// ------------------------------------------------------------ schema

const PG_SCHEMA = `select json_build_object(
 'tables', (select coalesce(json_agg(json_build_object('schema', n.nspname, 'name', c.relname, 'rows', greatest(c.reltuples, 0)::bigint, 'view', c.relkind in ('v','m'))), '[]'::json) from pg_class c join pg_namespace n on n.oid = c.relnamespace where c.relkind in ('r','p','v','m') and n.nspname not in ('pg_catalog','information_schema','pg_toast')),
 'columns', (select coalesce(json_agg(json_build_object('schema', table_schema, 'table', table_name, 'name', column_name, 'type', data_type, 'nullable', is_nullable = 'YES', 'default', column_default) order by table_schema, table_name, ordinal_position), '[]'::json) from information_schema.columns where table_schema not in ('pg_catalog','information_schema')),
 'indexes', (select coalesce(json_agg(json_build_object('schema', schemaname, 'table', tablename, 'name', indexname, 'def', indexdef)), '[]'::json) from pg_indexes where schemaname not in ('pg_catalog','information_schema'))
)`;

const MY_TABLES = "select table_schema, table_name, table_rows, table_type from information_schema.tables where table_schema = database() order by table_name";
const MY_COLUMNS = "select table_schema, table_name, column_name, column_type, is_nullable, column_default from information_schema.columns where table_schema = database() order by table_name, ordinal_position";
const MY_INDEXES = "select table_schema, table_name, index_name, group_concat(column_name order by seq_in_index) from information_schema.statistics where table_schema = database() group by table_schema, table_name, index_name";

export async function readSchema(session: DbSession): Promise<DbSchema> {
  const tables: DbTable[] = [];
  const columns: DbColumn[] = [];
  const indexes: DbIndex[] = [];
  if (session.engine === "postgres") {
    const res = await session.query(PG_SCHEMA);
    const data = JSON.parse(res.rows[0]?.[0] ?? "{}") as { tables?: { schema: string; name: string; rows: number; view: boolean }[]; columns?: { schema: string; table: string; name: string; type: string; nullable: boolean; default: string | null }[]; indexes?: { schema: string; table: string; name: string; def: string }[] };
    for (const t of data.tables ?? []) tables.push({ schema: t.schema, name: t.name, rows: t.view ? null : t.rows < 0 ? null : t.rows, kind: t.view ? "view" : "table" });
    for (const c of data.columns ?? []) columns.push({ table: `${c.schema}.${c.table}`, name: c.name, type: c.type, nullable: c.nullable, default: c.default });
    for (const i of data.indexes ?? []) indexes.push({ table: `${i.schema}.${i.table}`, name: i.name, definition: i.def });
  } else if (session.engine === "mysql") {
    const rows = async (sql: string) => (await session.query(sql)).rows;
    for (const [schema, name, n, type] of await rows(MY_TABLES)) tables.push({ schema, name, rows: n && n !== "NULL" ? Number(n) : null, kind: /view/i.test(type) ? "view" : "table" });
    for (const [schema, table, name, type, nullable, def] of await rows(MY_COLUMNS)) columns.push({ table: `${schema}.${table}`, name, type, nullable: nullable === "YES", default: def === "NULL" ? null : def });
    for (const [schema, table, name, cols] of await rows(MY_INDEXES)) indexes.push({ table: `${schema}.${table}`, name, definition: `(${cols})` });
  } else {
    for (const [name, type] of (await session.query("select name, type from sqlite_master where type in ('table','view') and name not like 'sqlite_%' order by name")).rows) {
      tables.push({ schema: "main", name, rows: null, kind: type === "view" ? "view" : "table" });
      for (const [, cname, ctype, notnull, dflt] of (await session.query(`pragma table_info("${name.replace(/"/g, '""')}")`)).rows) columns.push({ table: `main.${name}`, name: cname, type: ctype, nullable: notnull !== "1", default: dflt || null });
      for (const [, iname] of (await session.query(`pragma index_list("${name.replace(/"/g, '""')}")`)).rows) indexes.push({ table: `main.${name}`, name: iname, definition: "" });
    }
    for (const t of tables.slice(0, 200)) {
      try {
        const n = (await session.query(`select count(*) from "${t.name.replace(/"/g, '""')}"`)).rows[0]?.[0];
        t.rows = n ? Number(n) : 0;
      } catch {}
    }
  }
  return { engine: session.engine, tables, columns, indexes };
}
