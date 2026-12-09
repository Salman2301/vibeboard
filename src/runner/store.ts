// Rows of the runner's tables (runs, device_tables, leases) and their typed shapes.
import type { DatabaseSync, SQLInputValue } from "node:sqlite";
import { bool, newId, now, parseJson, toJson } from "../core/util.ts";
import type { Author, GitState, Id, Lease, LeaseHolder, Platform, Run, RunProgress } from "../shared/types.ts";

// ------------------------------------------------------------------ runs

interface RunRow {
  id: string;
  project_id: string;
  app: string;
  platform: string;
  priority: string;
  flow_ids: string;
  table_id: string | null;
  checkout: string;
  git: string | null;
  tree_after: string | null;
  tainted: number;
  trigger: string;
  task_id: string | null;
  thread_id: string | null;
  requested_by: string;
  status: string;
  progress: string;
  attempt: number;
  retry_reasons: string;
  error: string | null;
  failure: string | null;
  t3_run_id: string | null;
  shot_ids: string;
  new_versions: number;
  queued_at: string;
  started_at: string | null;
  finished_at: string | null;
  page_id: string | null;
}

export const EMPTY_PROGRESS: RunProgress = { flowId: null, flowIndex: 0, flowCount: 0, step: null, stepIndex: 0, stepCount: null };

export function rowToRun(r: RunRow): Run {
  return {
    id: r.id,
    projectId: r.project_id,
    app: r.app,
    platform: r.platform as Platform,
    priority: r.priority as Run["priority"],
    flowIds: parseJson<string[]>(r.flow_ids, []),
    tableId: r.table_id,
    checkout: r.checkout,
    git: parseJson<GitState | null>(r.git, null),
    treeAfter: r.tree_after,
    tainted: bool(r.tainted),
    trigger: r.trigger as Run["trigger"],
    taskId: r.task_id,
    pageId: r.page_id,
    // Only a live open session is interactive, and live runs are read from memory (service.run).
    interactive: false,
    threadId: r.thread_id,
    requestedBy: parseJson<Author>(r.requested_by, { kind: "system", name: "vibeboard" }),
    status: r.status as Run["status"],
    progress: { ...EMPTY_PROGRESS, ...parseJson<Partial<RunProgress>>(r.progress, {}) },
    attempt: r.attempt,
    retryReasons: parseJson<string[]>(r.retry_reasons, []),
    error: r.error,
    failure: parseJson<Run["failure"]>(r.failure, null),
    logTail: [],
    shotIds: parseJson<string[]>(r.shot_ids, []),
    newVersions: r.new_versions,
    queuedAt: r.queued_at,
    startedAt: r.started_at,
    finishedAt: r.finished_at,
  };
}

export function insertRun(db: DatabaseSync, run: Run, t3RunId: string | null): void {
  db.prepare(
    `INSERT INTO runs (id, project_id, app, platform, priority, flow_ids, table_id, checkout, git, tree_after, tainted, trigger, task_id, thread_id,
      requested_by, status, progress, attempt, retry_reasons, error, failure, t3_run_id, shot_ids, new_versions, queued_at, started_at, finished_at, page_id)
     VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)`,
  ).run(
    run.id,
    run.projectId,
    run.app,
    run.platform,
    run.priority,
    toJson(run.flowIds),
    run.tableId,
    run.checkout,
    run.git ? toJson(run.git) : null,
    run.treeAfter,
    run.tainted ? 1 : 0,
    run.trigger,
    run.taskId,
    run.threadId,
    toJson(run.requestedBy),
    run.status,
    toJson(run.progress),
    run.attempt,
    toJson(run.retryReasons),
    run.error,
    run.failure ? toJson(run.failure) : null,
    t3RunId,
    toJson(run.shotIds),
    run.newVersions,
    run.queuedAt,
    run.startedAt,
    run.finishedAt,
    run.pageId,
  );
}

export function saveRun(db: DatabaseSync, run: Run): void {
  db.prepare(
    `UPDATE runs SET flow_ids = ?, table_id = ?, git = ?, tree_after = ?, tainted = ?, status = ?, progress = ?, attempt = ?, retry_reasons = ?,
      error = ?, failure = ?, shot_ids = ?, new_versions = ?, started_at = ?, finished_at = ? WHERE id = ?`,
  ).run(
    toJson(run.flowIds),
    run.tableId,
    run.git ? toJson(run.git) : null,
    run.treeAfter,
    run.tainted ? 1 : 0,
    run.status,
    toJson(run.progress),
    run.attempt,
    toJson(run.retryReasons),
    run.error,
    run.failure ? toJson(run.failure) : null,
    toJson(run.shotIds),
    run.newVersions,
    run.startedAt,
    run.finishedAt,
    run.id,
  );
}

export function loadRun(db: DatabaseSync, id: Id): { run: Run; t3RunId: string | null } | null {
  const row = db.prepare("SELECT * FROM runs WHERE id = ?").get(id) as unknown as RunRow | undefined;
  return row ? { run: rowToRun(row), t3RunId: row.t3_run_id } : null;
}

export interface RunQuery {
  projectId?: Id | null;
  statuses?: readonly string[];
  taskId?: Id;
  flowId?: string;
  app?: string;
  limit?: number;
}

export function queryRuns(db: DatabaseSync, q: RunQuery): { run: Run; t3RunId: string | null }[] {
  const where: string[] = [];
  const params: SQLInputValue[] = [];
  if (q.projectId) {
    where.push("project_id = ?");
    params.push(q.projectId);
  }
  if (q.statuses?.length) {
    where.push(`status IN (${q.statuses.map(() => "?").join(", ")})`);
    params.push(...q.statuses);
  }
  if (q.taskId) {
    where.push("task_id = ?");
    params.push(q.taskId);
  }
  if (q.app) {
    where.push("app = ?");
    params.push(q.app);
  }
  if (q.flowId) {
    where.push("EXISTS (SELECT 1 FROM json_each(runs.flow_ids) WHERE json_each.value = ?)");
    params.push(q.flowId);
  }
  const sql = `SELECT * FROM runs ${where.length ? `WHERE ${where.join(" AND ")}` : ""} ORDER BY queued_at DESC, id DESC LIMIT ?`;
  params.push(q.limit ?? 50);
  const rows = db.prepare(sql).all(...params) as unknown as RunRow[];
  return rows.map((r) => ({ run: rowToRun(r), t3RunId: r.t3_run_id }));
}

// ------------------------------------------------------------------ device tables

export interface TableRow {
  id: string;
  platform: Platform;
  name: string;
  device_name: string;
  udid: string | null;
  runtime: string | null;
  project_id: string | null;
  health: "ok" | "setup" | "unhealthy" | "missing";
  health_reason: string | null;
  installed: string;
  setup_done: string;
  pointed_at: string | null;
  created_at: string;
}

export type Installed = Record<Id, { fingerprint: string | null; at: string }>;

export function tableRows(db: DatabaseSync): TableRow[] {
  return db.prepare("SELECT * FROM device_tables ORDER BY platform, created_at, name").all() as unknown as TableRow[];
}

export function tableRow(db: DatabaseSync, id: Id): TableRow | null {
  return (db.prepare("SELECT * FROM device_tables WHERE id = ?").get(id) as unknown as TableRow | undefined) ?? null;
}

export function insertTable(db: DatabaseSync, t: { platform: Platform; name: string; deviceName: string; udid: string | null; runtime: string | null; projectId: Id | null }): Id {
  const id = newId("tbl");
  db.prepare(
    "INSERT INTO device_tables (id, platform, name, device_name, udid, runtime, project_id, health, health_reason, installed, setup_done, pointed_at, created_at) VALUES (?, ?, ?, ?, ?, ?, ?, 'ok', NULL, '{}', '{}', NULL, ?)",
  ).run(id, t.platform, t.name, t.deviceName, t.udid, t.runtime, t.projectId, now());
  return id;
}

type TablePatch = Partial<Pick<TableRow, "name" | "project_id" | "health" | "health_reason" | "pointed_at" | "udid" | "runtime">> & {
  installed?: Installed;
  setupDone?: Record<string, string>;
};

export function updateTable(db: DatabaseSync, id: Id, patch: TablePatch): void {
  const sets: string[] = [];
  const params: SQLInputValue[] = [];
  for (const key of ["name", "project_id", "health", "health_reason", "pointed_at", "udid", "runtime"] as const) {
    if (key in patch) {
      sets.push(`${key} = ?`);
      params.push(patch[key] ?? null);
    }
  }
  if (patch.installed) {
    sets.push("installed = ?");
    params.push(toJson(patch.installed));
  }
  if (patch.setupDone) {
    sets.push("setup_done = ?");
    params.push(toJson(patch.setupDone));
  }
  if (!sets.length) return;
  db.prepare(`UPDATE device_tables SET ${sets.join(", ")} WHERE id = ?`).run(...params, id);
}

export function deleteTable(db: DatabaseSync, id: Id): void {
  db.prepare("DELETE FROM device_tables WHERE id = ?").run(id);
}

// ------------------------------------------------------------------ leases

interface LeaseRow {
  id: string;
  table_id: string;
  holder: string;
  checkout: string;
  scope: string;
  acquired_at: string;
  heartbeat_at: string;
}

function rowToLease(r: LeaseRow): Lease {
  return {
    id: r.id,
    tableId: r.table_id,
    holder: parseJson<LeaseHolder>(r.holder, { kind: "manual", projectId: "", runId: null, taskId: null, threadId: null, t3RunId: null, label: "" }),
    checkout: r.checkout,
    scope: r.scope as Lease["scope"],
    acquiredAt: r.acquired_at,
    heartbeatAt: r.heartbeat_at,
  };
}

export function leases(db: DatabaseSync): Lease[] {
  return (db.prepare("SELECT * FROM leases ORDER BY acquired_at").all() as unknown as LeaseRow[]).map(rowToLease);
}

export function leaseOfTable(db: DatabaseSync, tableId: Id): Lease | null {
  const row = db.prepare("SELECT * FROM leases WHERE table_id = ?").get(tableId) as unknown as LeaseRow | undefined;
  return row ? rowToLease(row) : null;
}

export function insertLease(db: DatabaseSync, input: { tableId: Id; holder: LeaseHolder; checkout: string; scope: Lease["scope"] }): Lease {
  const at = now();
  const lease: Lease = { id: newId("lse"), tableId: input.tableId, holder: input.holder, checkout: input.checkout, scope: input.scope, acquiredAt: at, heartbeatAt: at };
  db.prepare("INSERT INTO leases (id, table_id, holder, checkout, scope, acquired_at, heartbeat_at) VALUES (?, ?, ?, ?, ?, ?, ?)").run(
    lease.id,
    lease.tableId,
    toJson(lease.holder),
    lease.checkout,
    lease.scope,
    lease.acquiredAt,
    lease.heartbeatAt,
  );
  return lease;
}

export function updateLease(db: DatabaseSync, id: Id, patch: { holder?: LeaseHolder; checkout?: string; scope?: Lease["scope"]; heartbeatAt?: string }): void {
  const sets: string[] = [];
  const params: SQLInputValue[] = [];
  if (patch.holder) {
    sets.push("holder = ?");
    params.push(toJson(patch.holder));
  }
  if (patch.checkout) {
    sets.push("checkout = ?");
    params.push(patch.checkout);
  }
  if (patch.scope) {
    sets.push("scope = ?");
    params.push(patch.scope);
  }
  if (patch.heartbeatAt) {
    sets.push("heartbeat_at = ?");
    params.push(patch.heartbeatAt);
  }
  if (sets.length) db.prepare(`UPDATE leases SET ${sets.join(", ")} WHERE id = ?`).run(...params, id);
}

export function deleteLease(db: DatabaseSync, id: Id): boolean {
  return Number(db.prepare("DELETE FROM leases WHERE id = ?").run(id).changes) > 0;
}
