// SQLite access for the tasks module: tasks, task_comments, iterations, apply_journal, and
// the module's own kv keys (prompt overrides, outboxes, untracked lists, cleanup timers).
import type { DatabaseSync, SQLInputValue } from "node:sqlite";
import { now, parseJson, toJson } from "../core/util.ts";
import type { ApplyJournal, ApplyStep, Id, Iteration, ModelSelection, PullRequestInfo, RoleMerge, RuntimeMode, TaskKind, TaskState } from "../shared/types.ts";

/** What a task kind is started with beyond its flow (tasks.plan, JSON): merge-roles keeps its RoleMerge. */
export type TaskPlan = RoleMerge;

export interface TaskRow {
  id: Id;
  projectId: Id;
  number: number;
  kind: TaskKind;
  flowId: string | null;
  title: string;
  threadId: string | null;
  mode: "worktree" | "root";
  forkRef: string | null;
  forkSha: string | null;
  targetBranch: string;
  branch: string | null;
  worktreePath: string | null;
  setupAt: string | null;
  runtimeMode: RuntimeMode | null;
  state: TaskState;
  error: string | null;
  model: ModelSelection | null;
  appliedIteration: number | null;
  appliedCommit: string | null;
  pr: PullRequestInfo | null;
  /** The kind's own plan (merge-roles: the screens to fold together); absent or null for the other kinds. */
  plan?: TaskPlan | null;
  launchKey: string;
  createdAt: string;
  updatedAt: string;
}

type Row = Record<string, SQLInputValue>;

const COLUMNS: Record<keyof TaskRow, string> = {
  id: "id",
  projectId: "project_id",
  number: "number",
  kind: "kind",
  flowId: "flow_id",
  title: "title",
  threadId: "thread_id",
  mode: "mode",
  forkRef: "fork_ref",
  forkSha: "fork_sha",
  targetBranch: "target_branch",
  branch: "branch",
  worktreePath: "worktree_path",
  setupAt: "setup_at",
  runtimeMode: "runtime_mode",
  state: "state",
  error: "error",
  model: "model",
  appliedIteration: "applied_iteration",
  appliedCommit: "applied_commit",
  pr: "pr",
  plan: "plan",
  launchKey: "launch_key",
  createdAt: "created_at",
  updatedAt: "updated_at",
};

const JSON_FIELDS = new Set<keyof TaskRow>(["model", "pr", "plan"]);

function toDb(field: keyof TaskRow, value: unknown): SQLInputValue {
  if (JSON_FIELDS.has(field)) return value == null ? null : toJson(value);
  return (value ?? null) as SQLInputValue;
}

function taskFromDb(r: Row): TaskRow {
  return {
    id: r.id as string,
    projectId: r.project_id as string,
    number: Number(r.number),
    kind: r.kind as TaskKind,
    flowId: (r.flow_id as string | null) ?? null,
    title: r.title as string,
    threadId: (r.thread_id as string | null) ?? null,
    mode: r.mode as TaskRow["mode"],
    forkRef: (r.fork_ref as string | null) ?? null,
    forkSha: (r.fork_sha as string | null) ?? null,
    targetBranch: r.target_branch as string,
    branch: (r.branch as string | null) ?? null,
    worktreePath: (r.worktree_path as string | null) ?? null,
    setupAt: (r.setup_at as string | null) ?? null,
    runtimeMode: (r.runtime_mode as RuntimeMode | null) ?? null,
    state: r.state as TaskState,
    error: (r.error as string | null) ?? null,
    model: parseJson<ModelSelection | null>(r.model as string | null, null),
    appliedIteration: r.applied_iteration == null ? null : Number(r.applied_iteration),
    appliedCommit: (r.applied_commit as string | null) ?? null,
    pr: parseJson<PullRequestInfo | null>(r.pr as string | null, null),
    plan: parseJson<TaskPlan | null>((r.plan as string | null | undefined) ?? null, null),
    launchKey: r.launch_key as string,
    createdAt: r.created_at as string,
    updatedAt: r.updated_at as string,
  };
}

function iterationFromDb(r: Row): Iteration {
  return {
    n: Number(r.n),
    taskId: r.task_id as string,
    ref: r.ref as string,
    sha: r.sha as string,
    tree: r.tree as string,
    label: r.label as string,
    summary: r.summary as string,
    source: r.source as Iteration["source"],
    shotIds: parseJson<Id[]>(r.shot_ids as string, []),
    runIds: parseJson<Id[]>(r.run_ids as string, []),
    regressions: parseJson<Iteration["regressions"]>(r.regressions as string, []),
    missing: parseJson<Iteration["missing"]>(r.missing as string, []),
    model: parseJson<ModelSelection | null>(r.model as string | null, null),
    behindBy: Number(r.behind_by ?? 0),
    createdAt: r.created_at as string,
    seenAt: (r.seen_at as string | null) ?? null,
  };
}

function journalFromDb(r: Row): ApplyJournal {
  return {
    id: r.id as string,
    taskId: r.task_id as string,
    iteration: Number(r.iteration),
    mode: r.mode as ApplyJournal["mode"],
    target: r.target as string,
    targetOld: r.target_old as string,
    commit: (r.commit_sha as string | null) ?? null,
    files: parseJson<string[]>(r.files as string, []),
    push: r.push === 1 || r.push === 1n,
    step: r.step as ApplyStep,
    error: (r.error as string | null) ?? null,
    createdAt: r.created_at as string,
    updatedAt: r.updated_at as string,
  };
}

export class TaskStore {
  readonly db: DatabaseSync;

  constructor(db: DatabaseSync) {
    this.db = db;
  }

  transaction<T>(fn: () => T): T {
    this.db.exec("BEGIN IMMEDIATE");
    try {
      const result = fn();
      this.db.exec("COMMIT");
      return result;
    } catch (error) {
      this.db.exec("ROLLBACK");
      throw error;
    }
  }

  // ------------------------------------------------------------ tasks

  /** The next task number of a project (projects.task_seq holds the last one given). */
  nextNumber(projectId: Id): number {
    const row = this.db.prepare("UPDATE projects SET task_seq = task_seq + 1 WHERE id = ? RETURNING task_seq").get(projectId) as Row | undefined;
    if (!row) throw new Error(`Unknown project ${projectId}`);
    const seq = Number(row.task_seq);
    // A task number is never reused, even if task_seq was reset by hand.
    const max = this.db.prepare("SELECT MAX(number) AS n FROM tasks WHERE project_id = ?").get(projectId) as Row;
    const taken = Number(max.n ?? 0);
    if (seq > taken) return seq;
    this.db.prepare("UPDATE projects SET task_seq = ? WHERE id = ?").run(taken + 1, projectId);
    return taken + 1;
  }

  /** The number the next task would get (for previews; nothing is reserved). */
  peekNextNumber(projectId: Id): number {
    const row = this.db.prepare("SELECT task_seq, (SELECT MAX(number) FROM tasks WHERE project_id = ?) AS taken FROM projects WHERE id = ?").get(projectId, projectId) as Row | undefined;
    return Math.max(Number(row?.task_seq ?? 0), Number(row?.taken ?? 0)) + 1;
  }

  insertTask(task: TaskRow): void {
    const fields = Object.keys(COLUMNS) as (keyof TaskRow)[];
    const sql = `INSERT INTO tasks (${fields.map((f) => COLUMNS[f]).join(", ")}) VALUES (${fields.map(() => "?").join(", ")})`;
    this.db.prepare(sql).run(...fields.map((f) => toDb(f, task[f])));
  }

  updateTask(id: Id, patch: Partial<Omit<TaskRow, "id" | "projectId" | "number" | "createdAt">>): void {
    const fields = (Object.keys(patch) as (keyof TaskRow)[]).filter((f) => f !== "updatedAt");
    const sets = [...fields.map((f) => `${COLUMNS[f]} = ?`), "updated_at = ?"];
    this.db.prepare(`UPDATE tasks SET ${sets.join(", ")} WHERE id = ?`).run(...fields.map((f) => toDb(f, patch[f as keyof typeof patch])), now(), id);
  }

  task(id: Id): TaskRow | null {
    const r = this.db.prepare("SELECT * FROM tasks WHERE id = ?").get(id) as Row | undefined;
    return r ? taskFromDb(r) : null;
  }

  taskByNumber(projectId: Id, number: number): TaskRow | null {
    const r = this.db.prepare("SELECT * FROM tasks WHERE project_id = ? AND number = ?").get(projectId, number) as Row | undefined;
    return r ? taskFromDb(r) : null;
  }

  tasks(projectId: Id | null, filter: { states?: TaskState[]; commentId?: Id } = {}): TaskRow[] {
    const where: string[] = [];
    const args: SQLInputValue[] = [];
    if (projectId) {
      where.push("t.project_id = ?");
      args.push(projectId);
    }
    if (filter.states?.length) {
      where.push(`t.state IN (${filter.states.map(() => "?").join(", ")})`);
      args.push(...filter.states);
    }
    if (filter.commentId) {
      where.push("t.id IN (SELECT task_id FROM task_comments WHERE comment_id = ?)");
      args.push(filter.commentId);
    }
    const sql = `SELECT t.* FROM tasks t ${where.length ? `WHERE ${where.join(" AND ")}` : ""} ORDER BY t.created_at DESC, t.number DESC`;
    return (this.db.prepare(sql).all(...args) as Row[]).map(taskFromDb);
  }

  tasksByThread(threadId: string): TaskRow[] {
    return (this.db.prepare("SELECT * FROM tasks WHERE thread_id = ? ORDER BY created_at DESC").all(threadId) as Row[]).map(taskFromDb);
  }

  // ------------------------------------------------------------ task comments

  commentIds(taskId: Id): Id[] {
    return (this.db.prepare("SELECT comment_id FROM task_comments WHERE task_id = ? ORDER BY added_at, rowid").all(taskId) as Row[]).map((r) => r.comment_id as string);
  }

  addComment(taskId: Id, commentId: Id): void {
    this.db.prepare("INSERT OR IGNORE INTO task_comments (task_id, comment_id, added_at) VALUES (?, ?, ?)").run(taskId, commentId, now());
  }

  // ------------------------------------------------------------ iterations

  iterations(taskId: Id): Iteration[] {
    return (this.db.prepare("SELECT * FROM iterations WHERE task_id = ? ORDER BY n").all(taskId) as Row[]).map(iterationFromDb);
  }

  iteration(taskId: Id, n: number): Iteration | null {
    const r = this.db.prepare("SELECT * FROM iterations WHERE task_id = ? AND n = ?").get(taskId, n) as Row | undefined;
    return r ? iterationFromDb(r) : null;
  }

  insertIteration(it: Iteration): void {
    this.db
      .prepare(
        `INSERT INTO iterations (task_id, n, ref, sha, tree, label, summary, shot_ids, run_ids, model, source, regressions, missing, behind_by, created_at, seen_at)
         VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)`,
      )
      .run(
        it.taskId,
        it.n,
        it.ref,
        it.sha,
        it.tree,
        it.label,
        it.summary,
        toJson(it.shotIds),
        toJson(it.runIds),
        it.model ? toJson(it.model) : null,
        it.source,
        toJson(it.regressions),
        toJson(it.missing),
        it.behindBy,
        it.createdAt,
        it.seenAt,
      );
  }

  /** A recapture of the try's own tree: new shots and runs, unseen again. */
  updateIterationShots(it: Iteration): void {
    this.db
      .prepare("UPDATE iterations SET shot_ids = ?, run_ids = ?, regressions = ?, missing = ?, seen_at = NULL WHERE task_id = ? AND n = ?")
      .run(toJson(it.shotIds), toJson(it.runIds), toJson(it.regressions), toJson(it.missing), it.taskId, it.n);
  }

  markSeen(taskId: Id, n: number): boolean {
    const r = this.db.prepare("UPDATE iterations SET seen_at = COALESCE(seen_at, ?) WHERE task_id = ? AND n = ?").run(now(), taskId, n);
    return Number(r.changes) > 0;
  }

  // ------------------------------------------------------------ apply journal

  insertJournal(j: ApplyJournal): void {
    this.db
      .prepare(
        `INSERT INTO apply_journal (id, task_id, iteration, mode, target, target_old, commit_sha, files, push, step, error, created_at, updated_at)
         VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)`,
      )
      .run(j.id, j.taskId, j.iteration, j.mode, j.target, j.targetOld, j.commit, toJson(j.files), j.push ? 1 : 0, j.step, j.error, j.createdAt, j.updatedAt);
  }

  updateJournal(id: Id, patch: { step?: ApplyStep; commit?: string | null; error?: string | null; push?: boolean }): void {
    const sets: string[] = [];
    const args: SQLInputValue[] = [];
    const set = (column: string, value: SQLInputValue) => {
      sets.push(`${column} = ?`);
      args.push(value);
    };
    if (patch.step !== undefined) set("step", patch.step);
    if (patch.commit !== undefined) set("commit_sha", patch.commit);
    if (patch.error !== undefined) set("error", patch.error);
    if (patch.push !== undefined) set("push", patch.push ? 1 : 0);
    sets.push("updated_at = ?");
    args.push(now(), id);
    this.db.prepare(`UPDATE apply_journal SET ${sets.join(", ")} WHERE id = ?`).run(...args);
  }

  journal(id: Id): ApplyJournal | null {
    const r = this.db.prepare("SELECT * FROM apply_journal WHERE id = ?").get(id) as Row | undefined;
    return r ? journalFromDb(r) : null;
  }

  latestJournal(taskId: Id): ApplyJournal | null {
    const r = this.db.prepare("SELECT * FROM apply_journal WHERE task_id = ? ORDER BY created_at DESC, rowid DESC LIMIT 1").get(taskId) as Row | undefined;
    return r ? journalFromDb(r) : null;
  }

  /** Journals whose last step is not final (cleaned) and not failed: resumed on daemon start. */
  openJournals(): ApplyJournal[] {
    return (this.db.prepare("SELECT * FROM apply_journal WHERE step NOT IN ('cleaned', 'failed') ORDER BY created_at").all() as Row[]).map(journalFromDb);
  }

  // ------------------------------------------------------------ kv (this module's keys only)

  kvGet<T>(key: string, fallback: T): T {
    const r = this.db.prepare("SELECT value FROM kv WHERE key = ?").get(key) as Row | undefined;
    return r ? parseJson<T>(r.value as string, fallback) : fallback;
  }

  kvSet(key: string, value: unknown): void {
    this.db.prepare("INSERT INTO kv (key, value, updated_at) VALUES (?, ?, ?) ON CONFLICT(key) DO UPDATE SET value = excluded.value, updated_at = excluded.updated_at").run(key, toJson(value), now());
  }

  kvDelete(key: string): void {
    this.db.prepare("DELETE FROM kv WHERE key = ?").run(key);
  }

  kvList<T>(prefix: string): { key: string; value: T }[] {
    const rows = this.db.prepare("SELECT key, value FROM kv WHERE key >= ? AND key < ? ORDER BY key").all(prefix, `${prefix}￿`) as Row[];
    return rows.map((r) => ({ key: r.key as string, value: parseJson<T>(r.value as string, null as T) }));
  }
}
