// SQL for the pages module. Writes only the [pages] tables (pages, frontier) and its own kv keys;
// reads screens, flows and shots to resolve scopes and what a page has captured.
import type { DatabaseSync, SQLInputValue } from "node:sqlite";
import { now, parseJson, toJson } from "../core/util.ts";
import type { ShotRow } from "../board/rows.ts";
import type { FrontierItem, FrontierSource, FrontierState, Id, IssueRef, Page, PageKind, PageScope, PullRequestInfo } from "../shared/types.ts";

type Row = Record<string, unknown>;

/** A page as stored: everything but what is derived on read (status, stats). */
export type StoredPage = Omit<Page, "status" | "stats">;

export const EMPTY_SCOPE: PageScope = { screens: [], flows: [], reason: null, by: null };

interface PageRow {
  id: string;
  project_id: string;
  kind: string;
  slug: string;
  title: string;
  branch: string | null;
  base: number;
  production: number;
  url: string | null;
  budget: number;
  base_page_id: string | null;
  issue: string | null;
  pr: string | null;
  task_ids: string;
  scope: string;
  hidden_apps: string;
  checkout: string | null;
  worktree: number;
  ord: number;
  created_at: string;
  updated_at: string;
  archived_at: string | null;
  settled_at: string | null;
}

interface FrontierRow {
  id: string;
  project_id: string;
  page_id: string;
  app: string;
  role: string;
  route: string;
  title: string;
  reason: string | null;
  priority: number;
  source: string;
  from_screen: string | null;
  screen_id: string | null;
  state: string;
  task_id: string | null;
  created_at: string;
  updated_at: string;
}

function toPage(r: PageRow): StoredPage {
  return {
    id: r.id,
    projectId: r.project_id,
    kind: r.kind as PageKind,
    slug: r.slug,
    title: r.title,
    branch: r.branch,
    base: r.base === 1,
    production: r.production === 1,
    url: r.url,
    budget: r.budget,
    basePageId: r.base_page_id,
    issue: parseJson<IssueRef | null>(r.issue, null),
    pr: parseJson<PullRequestInfo | null>(r.pr, null),
    taskIds: parseJson<Id[]>(r.task_ids, []),
    scope: { ...EMPTY_SCOPE, ...parseJson<Partial<PageScope>>(r.scope, {}) },
    hiddenApps: parseJson<string[]>(r.hidden_apps, []),
    checkout: r.checkout,
    worktree: r.worktree === 1,
    order: r.ord,
    createdAt: r.created_at,
    updatedAt: r.updated_at,
    archivedAt: r.archived_at,
    settledAt: r.settled_at ?? null,
  };
}

/** The item as stored: `state` is open, queued or dismissed (captured is derived by the service). */
function toItem(r: FrontierRow): FrontierItem {
  return {
    id: r.id,
    projectId: r.project_id,
    pageId: r.page_id,
    app: r.app,
    role: r.role,
    route: r.route,
    title: r.title,
    reason: r.reason,
    priority: r.priority,
    source: r.source as FrontierSource,
    fromScreen: r.from_screen,
    screenId: r.screen_id,
    state: r.state as FrontierState,
    taskId: r.task_id,
    createdAt: r.created_at,
    updatedAt: r.updated_at,
  };
}

/** Columns a page patch may set, by field. */
const PAGE_COLUMNS: Partial<Record<keyof StoredPage, [string, (v: never) => SQLInputValue]>> = {
  title: ["title", (v: string) => v],
  branch: ["branch", (v: string | null) => v],
  production: ["production", (v: boolean) => (v ? 1 : 0)],
  url: ["url", (v: string | null) => v],
  budget: ["budget", (v: number) => v],
  issue: ["issue", (v: IssueRef | null) => (v ? toJson(v) : null)],
  pr: ["pr", (v: PullRequestInfo | null) => (v ? toJson(v) : null)],
  taskIds: ["task_ids", (v: Id[]) => toJson(v)],
  scope: ["scope", (v: PageScope) => toJson(v)],
  hiddenApps: ["hidden_apps", (v: string[]) => toJson(v)],
  checkout: ["checkout", (v: string | null) => v],
  order: ["ord", (v: number) => v],
  archivedAt: ["archived_at", (v: string | null) => v],
  settledAt: ["settled_at", (v: string | null) => v],
};

export type PageWrite = Partial<Pick<StoredPage, "title" | "branch" | "production" | "url" | "budget" | "issue" | "pr" | "taskIds" | "scope" | "hiddenApps" | "checkout" | "order" | "archivedAt" | "settledAt">>;

export interface NewFrontierItem {
  id: Id;
  projectId: Id;
  pageId: Id;
  app: string;
  role: string;
  route: string;
  title: string;
  reason: string | null;
  priority: number;
  source: FrontierSource;
  fromScreen: string | null;
  screenId: string | null;
}

let savepoints = 0;

export class PageStore {
  readonly db: DatabaseSync;

  constructor(db: DatabaseSync) {
    this.db = db;
  }

  // ------------------------------------------------------------ pages

  page(id: Id): StoredPage | null {
    const r = this.db.prepare("SELECT * FROM pages WHERE id = ?").get(id) as PageRow | undefined;
    return r ? toPage(r) : null;
  }

  bySlug(projectId: Id, kind: PageKind, slug: string): StoredPage | null {
    const r = this.db.prepare("SELECT * FROM pages WHERE project_id = ? AND kind = ? AND slug = ?").get(projectId, kind, slug) as PageRow | undefined;
    return r ? toPage(r) : null;
  }

  basePage(projectId: Id): StoredPage | null {
    const r = this.db.prepare("SELECT * FROM pages WHERE project_id = ? AND kind = 'explore' AND base = 1 ORDER BY created_at LIMIT 1").get(projectId) as PageRow | undefined;
    return r ? toPage(r) : null;
  }

  pages(projectId: Id, opts: { archived?: boolean } = {}): StoredPage[] {
    const sql = `SELECT * FROM pages WHERE project_id = ?${opts.archived ? "" : " AND archived_at IS NULL"} ORDER BY ord, created_at`;
    return (this.db.prepare(sql).all(projectId) as unknown as PageRow[]).map(toPage);
  }

  /** The work pages a task is attached to (a task belongs to at most one; older data may have more). */
  workPagesOf(taskId: Id): StoredPage[] {
    const rows = this.db
      .prepare("SELECT * FROM pages WHERE kind = 'work' AND EXISTS (SELECT 1 FROM json_each(pages.task_ids) WHERE value = ?) ORDER BY created_at")
      .all(taskId) as unknown as PageRow[];
    return rows.map(toPage);
  }

  insert(page: StoredPage): void {
    this.db
      .prepare(
        `INSERT INTO pages (id, project_id, kind, slug, title, branch, base, production, url, budget, base_page_id, issue, pr, task_ids, scope, hidden_apps, checkout, worktree, ord, created_at, updated_at, archived_at, settled_at)
         VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)`,
      )
      .run(
        page.id,
        page.projectId,
        page.kind,
        page.slug,
        page.title,
        page.branch,
        page.base ? 1 : 0,
        page.production ? 1 : 0,
        page.url,
        page.budget,
        page.basePageId,
        page.issue ? toJson(page.issue) : null,
        page.pr ? toJson(page.pr) : null,
        toJson(page.taskIds),
        toJson(page.scope),
        toJson(page.hiddenApps),
        page.checkout,
        page.worktree ? 1 : 0,
        page.order,
        page.createdAt,
        page.updatedAt,
        page.archivedAt,
        page.settledAt,
      );
  }

  update(id: Id, patch: PageWrite): void {
    const sets: string[] = [];
    const values: SQLInputValue[] = [];
    for (const [key, value] of Object.entries(patch)) {
      const column = PAGE_COLUMNS[key as keyof StoredPage];
      if (!column || value === undefined) continue;
      sets.push(`${column[0]} = ?`);
      values.push(column[1](value as never));
    }
    if (!sets.length) return;
    this.db.prepare(`UPDATE pages SET ${sets.join(", ")}, updated_at = ? WHERE id = ?`).run(...values, now(), id);
  }

  delete(id: Id): void {
    this.db.prepare("DELETE FROM frontier WHERE page_id = ?").run(id);
    this.db.prepare("DELETE FROM pages WHERE id = ?").run(id);
  }

  /** Atomically (savepoints nest). */
  transaction<T>(fn: () => T): T {
    const name = `pages_${++savepoints}`;
    this.db.exec(`SAVEPOINT ${name}`);
    try {
      const result = fn();
      this.db.exec(`RELEASE ${name}`);
      return result;
    } catch (err) {
      this.db.exec(`ROLLBACK TO ${name}`);
      this.db.exec(`RELEASE ${name}`);
      throw err;
    }
  }

  // ------------------------------------------------------------ frontier

  items(pageId: Id): FrontierItem[] {
    return (this.db.prepare("SELECT * FROM frontier WHERE page_id = ? ORDER BY priority DESC, created_at, id").all(pageId) as unknown as FrontierRow[]).map(toItem);
  }

  item(id: Id): FrontierItem | null {
    const r = this.db.prepare("SELECT * FROM frontier WHERE id = ?").get(id) as FrontierRow | undefined;
    return r ? toItem(r) : null;
  }

  itemAt(pageId: Id, app: string, role: string, route: string): FrontierItem | null {
    const r = this.db.prepare("SELECT * FROM frontier WHERE page_id = ? AND app = ? AND role = ? AND route = ?").get(pageId, app, role, route) as FrontierRow | undefined;
    return r ? toItem(r) : null;
  }

  countBySource(pageId: Id, source: FrontierSource): number {
    return (this.db.prepare("SELECT COUNT(*) AS n FROM frontier WHERE page_id = ? AND source = ?").get(pageId, source) as { n: number }).n;
  }

  insertItem(item: NewFrontierItem): void {
    const at = now();
    this.db
      .prepare(
        `INSERT INTO frontier (id, project_id, page_id, app, role, route, title, reason, priority, source, from_screen, screen_id, state, task_id, created_at, updated_at)
         VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, 'open', NULL, ?, ?)`,
      )
      .run(item.id, item.projectId, item.pageId, item.app, item.role, item.route, item.title, item.reason, item.priority, item.source, item.fromScreen, item.screenId, at, at);
  }

  updateItem(id: Id, patch: Partial<Pick<FrontierItem, "title" | "reason" | "priority" | "screenId" | "fromScreen" | "state" | "taskId">>): void {
    const columns: Record<string, string> = { title: "title", reason: "reason", priority: "priority", screenId: "screen_id", fromScreen: "from_screen", state: "state", taskId: "task_id" };
    const sets: string[] = [];
    const values: SQLInputValue[] = [];
    for (const [key, value] of Object.entries(patch)) {
      if (value === undefined || !columns[key]) continue;
      sets.push(`${columns[key]} = ?`);
      values.push(value as SQLInputValue);
    }
    if (!sets.length) return;
    this.db.prepare(`UPDATE frontier SET ${sets.join(", ")}, updated_at = ? WHERE id = ?`).run(...values, now(), id);
  }

  /** A task ended without taking its items: they are open again. Returns the pages touched. */
  reopenFor(taskId: Id): { projectId: Id; pageId: Id }[] {
    const pages = this.db.prepare("SELECT DISTINCT project_id, page_id FROM frontier WHERE task_id = ? AND state = 'queued'").all(taskId) as { project_id: string; page_id: string }[];
    if (pages.length) this.db.prepare("UPDATE frontier SET state = 'open', task_id = NULL, updated_at = ? WHERE task_id = ? AND state = 'queued'").run(now(), taskId);
    return pages.map((p) => ({ projectId: p.project_id, pageId: p.page_id }));
  }

  // ------------------------------------------------------------ the board's rows (read only)

  /** Screens of a project (not removed): id, app, home flow, route and old ids. */
  screens(projectId: Id): { id: string; app: string; flowId: string; route: string | null; aliases: string[] }[] {
    const rows = this.db.prepare("SELECT id, app, flow_id, route, aliases FROM screens WHERE project_id = ? AND removed_at IS NULL").all(projectId) as Row[];
    return rows.map((r) => ({ id: r.id as string, app: r.app as string, flowId: r.flow_id as string, route: (r.route as string | null) ?? null, aliases: parseJson<string[]>(r.aliases as string, []) }));
  }

  /** Flows of a project (not removed): id, app, screens in order, sign-in roles and the task proposing it. */
  flows(projectId: Id): { id: string; app: string; screenIds: string[]; roles: string[]; proposedBy: string | null }[] {
    const rows = this.db.prepare("SELECT id, app, screen_ids, roles, proposed_by FROM flows WHERE project_id = ? AND removed_at IS NULL ORDER BY ord, id").all(projectId) as Row[];
    return rows.map((r) => ({
      id: r.id as string,
      app: r.app as string,
      screenIds: parseJson<string[]>(r.screen_ids as string, []),
      roles: parseJson<string[]>(r.roles as string, []),
      proposedBy: (r.proposed_by as string | null) ?? null,
    }));
  }

  /**
   * Screens with a pick on an explore page: the base page shows baseline versions (and applied tries until
   * the next recapture makes them versions); another explore page its own page shots.
   */
  capturedScreens(projectId: Id, page: { id: Id; base: boolean }): Set<string> {
    const rows = page.base
      ? this.db
          .prepare("SELECT DISTINCT screen_id FROM shots WHERE project_id = ? AND page_id IS NULL AND tainted = 0 AND (version IS NOT NULL OR state = 'applied')")
          .all(projectId)
      : this.db.prepare("SELECT DISTINCT screen_id FROM shots WHERE project_id = ? AND page_id = ? AND tainted = 0").all(projectId, page.id);
    return new Set((rows as Row[]).map((r) => r.screen_id as string));
  }

  /** Screens that have an "after" on a work page: a try of one of its tasks, or a shot of its own worktree. */
  screensWithAfter(projectId: Id, pageId: Id, taskIds: Id[]): Set<string> {
    const rows = this.db
      .prepare(
        `SELECT DISTINCT screen_id FROM shots WHERE project_id = ? AND tainted = 0
           AND (page_id = ? OR (kind = 'iteration' AND task_id IN (SELECT value FROM json_each(?))))`,
      )
      .all(projectId, pageId, toJson(taskIds)) as Row[];
    return new Set(rows.map((r) => r.screen_id as string));
  }

  /** Untainted try shots of these tasks, newest first. */
  tryShots(projectId: Id, taskIds: Id[]): ShotRow[] {
    return this.db
      .prepare(
        `SELECT * FROM shots WHERE project_id = ? AND kind = 'iteration' AND iteration IS NOT NULL AND tainted = 0
           AND task_id IN (SELECT value FROM json_each(?)) ORDER BY created_at DESC, id`,
      )
      .all(projectId, toJson(taskIds)) as unknown as ShotRow[];
  }

  /** Untainted shots captured on a page's own worktree, newest first. */
  pageShots(projectId: Id, pageId: Id): ShotRow[] {
    return this.db.prepare("SELECT * FROM shots WHERE project_id = ? AND page_id = ? AND tainted = 0 ORDER BY created_at DESC, id").all(projectId, pageId) as unknown as ShotRow[];
  }

  /** Screens whose image in try `n` of a task differs from their newest baseline version on the same device (or that have none). */
  changedTryScreens(projectId: Id, taskId: Id, n: number): string[] {
    const rows = this.db
      .prepare(
        `SELECT DISTINCT s.screen_id FROM shots s WHERE s.project_id = ? AND s.task_id = ? AND s.iteration = ? AND s.tainted = 0
           AND s.image_hash IS NOT (SELECT b.image_hash FROM shots b WHERE b.project_id = s.project_id AND b.screen_id = s.screen_id AND b.device = s.device
             AND b.version IS NOT NULL AND b.tainted = 0 AND b.page_id IS NULL ORDER BY b.version DESC LIMIT 1)`,
      )
      .all(projectId, taskId, n) as Row[];
    return rows.map((r) => r.screen_id as string);
  }

  /** Open comments per screen (guests: approved ones only). */
  openComments(projectId: Id, guest: boolean): Map<string, number> {
    const rows = this.db
      .prepare(
        `SELECT screen_id, COUNT(*) AS n FROM comments WHERE project_id = ? AND status = 'open' AND deleted_at IS NULL AND screen_id IS NOT NULL
           AND ${guest ? "approval = 'approved'" : "approval != 'rejected'"} GROUP BY screen_id`,
      )
      .all(projectId) as Row[];
    return new Map(rows.map((r) => [r.screen_id as string, r.n as number]));
  }

  // ------------------------------------------------------------ kv

  /** Tasks whose automatic work page the owner removed: never paged again. */
  isUnpaged(taskId: Id): boolean {
    return Boolean(this.db.prepare("SELECT 1 FROM kv WHERE key = ?").get(`page-unpaged:${taskId}`));
  }

  setUnpaged(taskId: Id): void {
    this.db.prepare("INSERT INTO kv (key, value, updated_at) VALUES (?, 'true', ?) ON CONFLICT(key) DO NOTHING").run(`page-unpaged:${taskId}`, now());
  }
}
