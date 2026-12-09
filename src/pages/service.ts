// PagesService: the boards of the project nav. Explore pages are one per environment branch (the base
// page is the main checkout's working board); work pages are one per issue, PR or task and show a
// scope of the explore board as before → after. Status and stats are derived on read; the frontier's
// "captured" state too.
import { existsSync } from "node:fs";
import { basename, isAbsolute, join, resolve, sep } from "node:path";
import { HttpError } from "../core/context.ts";
import type { Ctx, LaunchArgs, PagesService } from "../core/context.ts";
import { newId, now, titleFromId } from "../core/util.ts";
import { realpathOr } from "../board/git.ts";
import { guestFlow, guestProject, guestShot } from "../board/lens.ts";
import { normalizeRoute } from "../board/maps.ts";
import { toShot } from "../board/rows.ts";
import type { ShotRow } from "../board/rows.ts";
import type {
  Author,
  Board,
  BoardScreen,
  Comment,
  FrontierInput,
  FrontierItem,
  FrontierSource,
  FrontierState,
  Id,
  ModelSelection,
  Page,
  PageInput,
  PageKind,
  PagePatch,
  PageRef,
  PageScope,
  PageScopeInput,
  PageStatus,
  Project,
  PullRequestInfo,
  Run,
  SetupRole,
  Shot,
  Task,
  TaskContextRef,
  TaskState,
  Viewer,
} from "../shared/types.ts";
import { ownWorktree } from "./checkout.ts";
import { DESTRUCTIVE_ROUTE, LINK_PRIORITY, MAX_LINK_ITEMS, PUBLIC_ROLE, asReportOf, byPriority, captureIndex, cleanInput, linkRoutes, sameRouteItem, withDerivedState } from "./frontier.ts";
import type { CaptureIndex, CleanInput } from "./frontier.ts";
import { pageFiles } from "./gitpanel.ts";
import { resolveIssue, resolvePullRequest } from "./github.ts";
import { applyScope, checkScopeInput, hideApps, narrowBoard, scopeScreens } from "./scope.ts";
import { EMPTY_SCOPE, PageStore } from "./store.ts";
import type { PageWrite, StoredPage } from "./store.ts";

// As in tasks/core.ts: a task in one of these states is over; in these it takes new messages.
const FINAL_STATES: readonly TaskState[] = ["applied", "discarded", "failed"];
const CONVERSING_STATES: readonly TaskState[] = ["preparing", "working", "needs-you", "capturing", "review", "no-changes"];
const isFinal = (state: TaskState): boolean => FINAL_STATES.includes(state);

export const DEFAULT_BUDGET = 20;
const MAX_BUDGET = 1000;
/** `task-<n>` pages archive themselves this long after their task ended. */
export const AUTO_ARCHIVE_MS = 7 * 24 * 3600 * 1000;
const TASK_SLUG = /^task-\d+$/;
const APP_PAGE = /^(issue|pr)-(\d+)$/;
const SLUG = /^[a-z0-9][a-z0-9._-]{0,63}$/;
const MAX_ITEMS_PER_REPORT = 200;
const MAX_CONTEXT = 40;
const MAX_ISSUE_BODY = 4000;

/** A slug from free text: "release/1.2" → "release-1.2", "Fix the sign-in button" → "fix-the-sign-in-button". */
export function pageSlug(text: string, fallback: string): string {
  const slug = text
    .toLowerCase()
    .replace(/[^a-z0-9._-]+/g, "-")
    .replace(/^[-._]+/, "")
    .slice(0, 48)
    .replace(/[-._]+$/, "");
  return slug || fallback;
}

const firstLine = (text: string, max: number): string => {
  const line = text.trim().split("\n")[0]?.trim() ?? "";
  return line.length > max ? `${line.slice(0, max - 1)}…` : line;
};

/** Explore pages first (the base page leading), then work pages, newest first. */
function navOrder(a: StoredPage, b: StoredPage): number {
  if (a.kind !== b.kind) return a.kind === "explore" ? -1 : 1;
  if (a.base !== b.base) return a.base ? -1 : 1;
  if (a.order !== b.order) return a.order - b.order;
  return a.kind === "explore" ? a.createdAt.localeCompare(b.createdAt) : b.createdAt.localeCompare(a.createdAt);
}

/** What a page derives from its task, PR and issue (explore pages are always active). */
export function pageStatus(page: Pick<StoredPage, "kind" | "pr" | "issue"> & Partial<Pick<StoredPage, "settledAt">>, tasks: Pick<Task, "state">[]): PageStatus {
  if (page.kind === "explore") return "active";
  if (page.settledAt) return "settled";
  if (page.pr?.state === "merged") return "merged";
  if (tasks.some((t) => !isFinal(t.state))) return "active";
  if (page.pr?.state === "closed") return "closed";
  if (tasks.some((t) => t.state === "applied")) return "applied";
  if (page.pr?.state === "open") return "active";
  if (page.issue?.state === "closed") return "closed";
  return tasks.length ? "discarded" : "active";
}

/**
 * The role bands of a board, in order: the setup's roles (public first when the setup has none), then the
 * roles flows sign in as that the setup does not list, in order of first use.
 */
export function roleBands(setupRoles: SetupRole[], flows: { app: string; roles: string[] }[]): SetupRole[] {
  const bands = setupRoles.map((r) => ({ ...r }));
  const byId = new Map(bands.map((r) => [r.id, r]));
  const derived = (id: string): SetupRole => ({ id, title: id === PUBLIC_ROLE ? "Public" : titleFromId(id), description: "", public: id === PUBLIC_ROLE, apps: [], home: null, signIn: null, accountHint: null });
  if (!byId.has(PUBLIC_ROLE)) {
    const pub = derived(PUBLIC_ROLE);
    bands.unshift(pub);
    byId.set(PUBLIC_ROLE, pub);
  }
  const fromSetup = new Set(setupRoles.map((r) => r.id));
  for (const flow of flows) {
    for (const id of flow.roles.length ? flow.roles : [PUBLIC_ROLE]) {
      let band = byId.get(id);
      if (!band) {
        band = derived(id);
        bands.push(band);
        byId.set(id, band);
      }
      // Derived bands list the apps their flows are in; the setup's own list stays as confirmed.
      if (!fromSetup.has(id) && !band.apps.includes(flow.app)) band.apps.push(flow.app);
    }
  }
  return bands;
}

/** The guest copy of a page (8.8), field by field (a new field stays out until it is listed): no checkout, branch, worktree, tasks or scope reason. */
export function guestPage(page: Page): Page {
  return {
    id: page.id,
    projectId: page.projectId,
    kind: page.kind,
    slug: page.slug,
    title: page.title,
    branch: null,
    base: page.base,
    production: page.production,
    url: page.url,
    budget: page.budget,
    basePageId: page.basePageId,
    issue: page.issue,
    pr: page.pr,
    taskIds: [],
    scope: { ...page.scope, reason: null },
    hiddenApps: page.hiddenApps,
    status: page.status,
    checkout: null,
    worktree: false,
    stats: page.stats,
    order: page.order,
    createdAt: page.createdAt,
    updatedAt: page.updatedAt,
    archivedAt: page.archivedAt,
    settledAt: page.settledAt,
  };
}

const guestPageShot = (shot: Shot): Shot => ({ ...guestShot(shot), urlPath: null });

/** A work page's after of a screen on a stored device ("" = the app's primary). */
const afterKey = (screenId: string, device: string): string => `${screenId}\0${device}`;

/** Where page worktrees live: vibeboard-owned, outside the repo. */
export function pagesDir(home: string, projectId: Id): string {
  return join(home, "projects", projectId, "pages");
}

/** Everything list() and board() look up once per call. */
interface ReadCache {
  screens?: ReturnType<PageStore["screens"]>;
  flows?: ReturnType<PageStore["flows"]>;
  comments?: Map<string, number>;
  tasks: Map<Id, Task | null>;
}

export interface PageCaptureInput {
  flowIds?: string[];
  screenIds?: string[];
  fetch?: boolean;
}

export interface ExploreInput {
  budget?: number;
  roles?: string[];
  frontierIds?: Id[];
  text?: string;
  model?: ModelSelection | null;
}

export class PagesServiceImpl implements PagesService {
  readonly ctx: Ctx;
  readonly store: PageStore;
  /** Last task state seen per attached task: a change re-derives the page's status. */
  readonly #taskStates = new Map<Id, TaskState>();

  constructor(ctx: Ctx) {
    this.ctx = ctx;
    this.store = new PageStore(ctx.db);
  }

  get #services() {
    return this.ctx.services;
  }

  #project(projectId: Id): Project {
    return this.#services.projects.get(projectId);
  }

  #changed(projectId: Id): void {
    this.ctx.bus.emit({ type: "pages.changed", projectId });
  }

  #frontierChanged(projectId: Id, pageId: Id): void {
    this.ctx.bus.emit({ type: "frontier.changed", projectId, pageId });
  }

  // ------------------------------------------------------------ reading pages

  list(projectId: Id, viewer?: Viewer, opts: { archived?: boolean } = {}): Page[] {
    const project = this.#project(projectId);
    this.#base(project);
    const cache: ReadCache = { tasks: new Map() };
    const guest = viewer?.role === "guest" ? viewer : null;
    return this.store
      .pages(project.id, opts)
      .sort(navOrder)
      .filter((p) => !guest || this.#guestMaySee(p, guest, cache))
      .map((p) => this.#view(project, p, guest, cache));
  }

  get(projectId: Id, ref: PageRef): Page {
    const project = this.#project(projectId);
    return this.#view(project, this.#resolve(project, ref), null);
  }

  basePage(projectId: Id): Page {
    const project = this.#project(projectId);
    return this.#view(project, this.#base(project), null);
  }

  /** The stored page for a ref (the base page is created on demand); 404 otherwise. */
  #resolve(project: Project, ref: PageRef): StoredPage {
    let page: StoredPage | null;
    if (typeof ref === "string") {
      page = this.store.page(ref);
      if (page && page.projectId !== project.id) page = null;
    } else {
      page = this.store.bySlug(project.id, ref.kind, ref.slug);
      if (!page && ref.kind === "explore") {
        const base = this.#base(project);
        if (base.slug === ref.slug) page = base;
      }
    }
    if (!page) throw new HttpError(404, `No page "${typeof ref === "string" ? ref : `${ref.kind}:${ref.slug}`}" in ${project.name}`, "page_not_found");
    return page;
  }

  /** The base explore page, created on demand; it follows the project's base branch. */
  #base(project: Project): StoredPage {
    const page = this.store.basePage(project.id);
    if (page) {
      if (page.branch === project.baseBranch) return page;
      this.store.update(page.id, { branch: project.baseBranch });
      return this.store.page(page.id) as StoredPage;
    }
    const at = now();
    const created: StoredPage = {
      id: newId("pg"),
      projectId: project.id,
      kind: "explore",
      slug: this.#uniqueSlug(project.id, "explore", pageSlug(project.baseBranch, "main")),
      title: project.baseBranch,
      branch: project.baseBranch,
      base: true,
      production: false,
      url: null,
      budget: DEFAULT_BUDGET,
      basePageId: null,
      issue: null,
      pr: null,
      taskIds: [],
      scope: { ...EMPTY_SCOPE },
      hiddenApps: [],
      checkout: null,
      worktree: false,
      order: 0,
      createdAt: at,
      updatedAt: at,
      archivedAt: null,
      settledAt: null,
    };
    this.store.insert(created);
    return created;
  }

  #uniqueSlug(projectId: Id, kind: PageKind, slug: string): string {
    if (!this.store.bySlug(projectId, kind, slug)) return slug;
    for (let n = 2; ; n++) {
      const next = `${slug}-${n}`;
      if (!this.store.bySlug(projectId, kind, next)) return next;
    }
  }

  #task(id: Id, cache?: ReadCache): Task | null {
    if (cache?.tasks.has(id)) return cache.tasks.get(id) ?? null;
    let task: Task | null = null;
    try {
      task = this.#services.tasks.get(id);
    } catch {
      task = null;
    }
    cache?.tasks.set(id, task);
    return task;
  }

  #tasksOf(page: StoredPage, cache?: ReadCache): Task[] {
    return page.taskIds.map((id) => this.#task(id, cache)).filter((t): t is Task => t !== null);
  }

  /** The owner sees every page; a guest explore pages and the work pages of their own comments' tasks. */
  mayView(page: StoredPage, viewer: Viewer): boolean {
    return viewer.role !== "guest" || this.#guestMaySee(page, viewer);
  }

  /** Guests see explore pages, and work pages with a task they may see (their own comments). */
  #guestMaySee(page: StoredPage, viewer: Viewer, cache?: ReadCache): boolean {
    if (page.kind === "explore") return true;
    // TasksServiceImpl's guest view is not on the TasksService seam: reached structurally.
    const tasks = this.#services.tasks as Partial<{ forViewer(task: Task, viewer: Viewer): Task | null }> | undefined;
    if (!tasks?.forViewer) return false;
    return this.#tasksOf(page, cache).some((t) => tasks.forViewer?.(t, viewer) != null);
  }

  #view(project: Project, page: StoredPage, guest: Viewer | null, cache: ReadCache = { tasks: new Map() }): Page {
    const view: Page = { ...page, status: pageStatus(page, this.#tasksOf(page, cache)), stats: this.#stats(project, page, guest !== null, cache) };
    return guest ? guestPage(view) : view;
  }

  #screens(project: Project, cache: ReadCache) {
    cache.screens ??= this.store.screens(project.id);
    return cache.screens;
  }

  #flows(project: Project, cache: ReadCache) {
    cache.flows ??= this.store.flows(project.id);
    return cache.flows;
  }

  #stats(project: Project, page: StoredPage, guest: boolean, cache: ReadCache): Page["stats"] {
    const screens = this.#screens(project, cache);
    cache.comments ??= this.#openComments(project, guest, screens);
    const counts = cache.comments;
    const shown = page.kind === "explore" ? new Set(screens.filter((s) => !page.hiddenApps.includes(s.app)).map((s) => s.id)) : scopeScreens(page.scope, screens, this.#flows(project, cache));
    const picked = page.kind === "explore" ? this.store.capturedScreens(project.id, page) : this.store.screensWithAfter(project.id, page.id, page.taskIds);
    const index = captureIndex(screens, picked);
    let openComments = 0;
    for (const id of shown) openComments += counts.get(id) ?? 0;
    const frontier = page.kind === "explore" && page.base ? this.store.items(page.id).filter((i) => withDerivedState(i, index).state === "open").length : 0;
    return { screens: shown.size, captured: [...shown].filter((id) => index.captured.has(id)).length, frontier, openComments };
  }

  /** Open comments per canonical screen id. */
  #openComments(project: Project, guest: boolean, screens: { id: string; aliases: string[] }[]): Map<string, number> {
    const aliasOf = new Map<string, string>();
    for (const s of screens) for (const a of s.aliases) aliasOf.set(a, s.id);
    const out = new Map<string, number>();
    for (const [id, n] of this.store.openComments(project.id, guest)) {
      const canonical = aliasOf.get(id) ?? id;
      out.set(canonical, (out.get(canonical) ?? 0) + n);
    }
    return out;
  }

  // ------------------------------------------------------------ creating pages

  async create(projectId: Id, input: PageInput, by: Author): Promise<Page> {
    const project = this.#project(projectId);
    if (!input || typeof input !== "object") throw new HttpError(400, "Expected a page {kind, …}.", "invalid_body");
    if (input.kind === "explore" && input.worktree !== undefined && input.worktree !== null) {
      if (by.kind !== "owner") throw new HttpError(403, "Only the owner opens the board of a worktree.", "owner_only");
      return this.#view(project, await this.#createWorktree(project, input), null);
    }
    if (input.kind === "explore") return this.#view(project, this.#createExplore(project, input), null);
    if (input.kind !== "work") throw new HttpError(400, "kind must be explore or work.", "invalid_body");
    const page = await this.#createWork(project, input, by);
    return this.#view(project, page, null);
  }

  #createExplore(project: Project, input: PageInput): StoredPage {
    const branch = typeof input.branch === "string" ? input.branch.trim() : "";
    if (!branch || branch.startsWith("-") || branch.includes("..") || /[\s~^:?*[\\]/.test(branch)) throw new HttpError(400, "An explore page needs a branch (main, staging, production…).", "invalid_body");
    if (branch === project.baseBranch) throw new HttpError(409, `The base page already shows ${branch}.`, "page_exists");
    const slug = input.slug ? checkSlug(input.slug) : pageSlug(branch, "env");
    if (this.store.bySlug(project.id, "explore", slug)) throw new HttpError(409, `There is already an explore page "${slug}".`, "slug_taken");
    const page = this.#newPage(project, "explore", {
      slug,
      title: textOr(input.title, branch),
      branch,
      production: input.production === true,
      url: urlOrNull(input.url),
      budget: budgetOr(input.budget, this.#defaultBudget(project)),
      // Apps moved to their own work page stay hidden on every environment.
      hiddenApps: this.#base(project).hiddenApps,
    });
    this.store.insert(page);
    this.#changed(project.id);
    return page;
  }

  /**
   * The worktree page of one of the owner's own worktrees (checkout.ts ownWorktree, 400 not_worktree otherwise): one per
   * path, found first (and brought back from the archive), else created on the worktree's branch (null when detached),
   * slugged and titled after its folder. Owner only.
   */
  async #createWorktree(project: Project, input: PageInput): Promise<StoredPage> {
    if (typeof input.worktree !== "string" || !isAbsolute(input.worktree)) throw new HttpError(400, "worktree must be the absolute path of one of your worktrees.", "invalid_body");
    const own = await ownWorktree(this.ctx, project, input.worktree);
    if (own.reason !== null) throw new HttpError(400, own.reason, "not_worktree");
    const branch = await this.#worktreeBranch(own.path);
    // Looked up after the awaits: two calls for one path find the first one's page.
    const existing = this.#worktreePage(project, own.path);
    if (existing) {
      const write: PageWrite = {};
      if (existing.archivedAt) write.archivedAt = null;
      if (existing.branch !== branch) write.branch = branch;
      if (Object.keys(write).length) {
        this.store.update(existing.id, write);
        this.#changed(project.id);
      }
      return this.store.page(existing.id) as StoredPage;
    }
    const folder = basename(own.path);
    const page = this.#newPage(project, "explore", {
      slug: this.#uniqueSlug(project.id, "explore", input.slug ? checkSlug(input.slug) : pageSlug(folder, "worktree")),
      title: textOr(input.title, `${folder} (worktree)`),
      branch,
      worktree: true,
      checkout: own.path,
      url: urlOrNull(input.url),
      budget: budgetOr(input.budget, this.#defaultBudget(project)),
      hiddenApps: this.#base(project).hiddenApps,
    });
    this.store.insert(page);
    this.#changed(project.id);
    return page;
  }

  async worktreePageFor(projectId: Id, path: string): Promise<Page | null> {
    const project = this.#services.projects.get(projectId);
    const own = await ownWorktree(this.ctx, project, path);
    if (own.reason !== null) return null;
    return this.#view(project, await this.#createWorktree(project, { kind: "explore", worktree: own.path }), null);
  }

  /** The worktree page bound to a checkout (archived ones too). */
  #worktreePage(project: Project, path: string): StoredPage | null {
    const real = realpathOr(path);
    return this.store.pages(project.id, { archived: true }).find((p) => p.worktree && p.checkout !== null && realpathOr(p.checkout) === real) ?? null;
  }

  /** The branch a worktree has checked out; null when detached (or unreadable). */
  async #worktreeBranch(path: string): Promise<string | null> {
    // Not --short: with a tag of the same name it answers "heads/<name>".
    const ref = (await this.#services.git.exec(path, ["symbolic-ref", "-q", "HEAD"], { okCodes: [0, 1] }).catch(() => "")).trim();
    return ref.startsWith("refs/heads/") ? ref.slice("refs/heads/".length) || null : null;
  }

  /** A worktree page's branch follows its worktree (the owner switches there): refreshed on read of its board. */
  async #syncWorktreeBranch(project: Project, page: StoredPage): Promise<StoredPage> {
    if (!page.worktree || !page.checkout || !existsSync(page.checkout)) return page;
    const branch = await this.#worktreeBranch(page.checkout);
    if (branch === page.branch) return page;
    this.store.update(page.id, { branch });
    this.#changed(project.id);
    return this.store.page(page.id) ?? page;
  }

  #newPage(project: Project, kind: PageKind, fields: Partial<StoredPage> & { slug: string; title: string }): StoredPage {
    const at = now();
    return {
      id: newId("pg"),
      projectId: project.id,
      kind,
      branch: null,
      base: false,
      production: false,
      url: null,
      budget: DEFAULT_BUDGET,
      basePageId: null,
      issue: null,
      pr: null,
      taskIds: [],
      scope: { ...EMPTY_SCOPE },
      hiddenApps: [],
      checkout: null,
      worktree: false,
      order: 0,
      createdAt: at,
      updatedAt: at,
      archivedAt: null,
      settledAt: null,
      ...fields,
    };
  }

  #defaultBudget(project: Project): number {
    try {
      return this.#services.setup?.get(project.id).budget ?? DEFAULT_BUDGET;
    } catch {
      return DEFAULT_BUDGET;
    }
  }

  /** An existing work page for a PR, issue or task: brought back from the archive and returned. */
  #existing(project: Project, slug: string): StoredPage | null {
    const page = this.store.bySlug(project.id, "work", slug);
    if (!page) return null;
    if (page.archivedAt) {
      this.store.update(page.id, { archivedAt: null });
      this.#changed(project.id);
      return this.store.page(page.id);
    }
    return page;
  }

  /** The scope given at creation (the owner picked it), else empty. */
  #initialScope(project: Project, input: PageInput): PageScope {
    const s = input.scope;
    if (!s || (!s.screens?.length && !s.flows?.length)) return { ...EMPTY_SCOPE };
    const scope = checkScopeInput({ ...s, mode: "set" }, this.#knownIds(project));
    return { screens: scope.screens ?? [], flows: scope.flows ?? [], reason: scope.reason ?? null, by: "owner" };
  }

  /** Screen ids (old ones too) and flow ids a scope may name. */
  #knownIds(project: Project): { screens: Set<string>; flows: Set<string> } {
    return { screens: new Set(this.store.screens(project.id).flatMap((s) => [s.id, ...s.aliases])), flows: new Set(this.store.flows(project.id).map((f) => f.id)) };
  }

  async #createWork(project: Project, input: PageInput, by: Author): Promise<StoredPage> {
    if (input.taskId) return this.#pageForTask(project, input.taskId, input);
    if (input.pr !== undefined && input.pr !== null && input.pr !== "") return this.#pageForPr(project, input);
    if (input.issue !== undefined && input.issue !== null && input.issue !== "") return this.#pageForIssue(project, input);
    if (input.fromApp) return this.#pageForApp(project, input);
    if (typeof input.ask === "string" && input.ask.trim()) return this.#pageForAsk(project, input, by);
    const title = textOr(input.title, "");
    if (!title) throw new HttpError(400, "A work page needs a pull request, an issue, a task, a description or a title.", "invalid_body");
    const page = this.#newPage(project, "work", { slug: this.#uniqueSlug(project.id, "work", input.slug ? checkSlug(input.slug) : pageSlug(title, "change")), title, scope: this.#initialScope(project, input) });
    this.store.insert(page);
    this.#changed(project.id);
    return page;
  }

  async #pageForPr(project: Project, input: PageInput): Promise<StoredPage> {
    const pr = await resolvePullRequest(this.ctx, project, input.pr as string | number);
    if (!pr) throw new HttpError(404, `No pull request ${String(input.pr)} in this repository.`, "pr_not_found");
    const existing = this.#existing(project, `pr-${pr.number}`);
    if (existing) return existing;
    const info: PullRequestInfo = { url: pr.url, number: pr.number, state: pr.state, checks: null };
    const page = this.#newPage(project, "work", { slug: `pr-${pr.number}`, title: textOr(input.title, pr.title || `PR #${pr.number}`), branch: pr.headBranch, pr: info, scope: this.#initialScope(project, input) });
    this.store.insert(page);
    this.#changed(project.id);
    if (page.scope.by === null) void this.#scopeFromPr(project, page.id, pr.number, pr.baseBranch);
    return page;
  }

  async #pageForIssue(project: Project, input: PageInput): Promise<StoredPage> {
    const issue = await resolveIssue(this.ctx, project, input.issue as string | number);
    if (!issue) throw new HttpError(404, `No issue ${String(input.issue)} in this repository.`, "issue_not_found");
    const existing = this.#existing(project, `issue-${issue.number}`);
    if (existing) return existing;
    const page = this.#newPage(project, "work", {
      slug: `issue-${issue.number}`,
      title: textOr(input.title, issue.title || `Issue #${issue.number}`),
      issue: { number: issue.number, url: issue.url, title: issue.title, state: issue.state },
      scope: this.#initialScope(project, input),
    });
    this.store.insert(page);
    this.#changed(project.id);
    return page;
  }

  #pageForTask(project: Project, taskId: Id, input: PageInput): StoredPage {
    const task = this.#task(taskId);
    if (!task || task.projectId !== project.id) throw new HttpError(404, `No task "${taskId}" in ${project.name}.`, "unknown_task");
    const existing = this.store.workPagesOf(task.id)[0];
    if (existing) return existing;
    const scope = this.#initialScope(project, input);
    const page = this.#newPage(project, "work", {
      slug: this.#uniqueSlug(project.id, "work", input.slug ? checkSlug(input.slug) : `task-${task.number}`),
      title: textOr(input.title, task.title),
      branch: task.branch,
      taskIds: [task.id],
      scope: scope.by ? scope : { ...this.#taskScope(project, [task]), by: "auto" },
    });
    this.store.insert(page);
    this.#taskStates.set(task.id, task.state);
    this.#changed(project.id);
    return page;
  }

  /** An app (board section) such as "issue-1902" becomes a work page: its flows are the scope, and explore pages hide it. */
  async #pageForApp(project: Project, input: PageInput): Promise<StoredPage> {
    const app = String(input.fromApp);
    const flows = this.store.flows(project.id).filter((f) => f.app === app);
    if (!flows.length) throw new HttpError(404, `No app "${app}" with flows in ${project.name}.`, "unknown_app");
    const existing = this.#existing(project, app);
    if (existing) return existing;
    const m = APP_PAGE.exec(app);
    let issue: StoredPage["issue"] = null;
    let pr: PullRequestInfo | null = null;
    let branch: string | null = null;
    let title = textOr(input.title, "");
    // The number in the app's id names the issue or PR; a lookup that fails leaves the page without it.
    if (m?.[1] === "issue") {
      const found = await resolveIssue(this.ctx, project, Number(m[2])).catch(() => null);
      if (found) issue = { number: found.number, url: found.url, title: found.title, state: found.state };
      title ||= found?.title ?? "";
    } else if (m?.[1] === "pr") {
      const found = await resolvePullRequest(this.ctx, project, Number(m[2])).catch(() => null);
      if (found) {
        pr = { url: found.url, number: found.number, state: found.state, checks: null };
        branch = found.headBranch;
      }
      title ||= found?.title ?? "";
    }
    const page = this.#newPage(project, "work", {
      slug: this.#uniqueSlug(project.id, "work", pageSlug(app, "app")),
      title: title || this.#appTitle(project, app),
      branch,
      issue,
      pr,
      scope: { screens: [], flows: flows.map((f) => f.id), reason: `The ${app} section of the board.`, by: "auto" },
    });
    this.#base(project);
    this.store.transaction(() => {
      this.store.insert(page);
      for (const explore of this.store.pages(project.id, { archived: true }).filter((p) => p.kind === "explore" && !p.hiddenApps.includes(app))) {
        this.store.update(explore.id, { hiddenApps: [...explore.hiddenApps, app] });
      }
    });
    this.#changed(project.id);
    return page;
  }

  #appTitle(project: Project, app: string): string {
    try {
      return this.#services.projects.config(project.id).apps[app]?.title ?? titleFromId(app);
    } catch {
      return titleFromId(app);
    }
  }

  /** "New": the page first, then an ask task bound to it (a launch T3 refuses removes the page again). */
  async #pageForAsk(project: Project, input: PageInput, by: Author): Promise<StoredPage> {
    const text = String(input.ask).trim();
    const title = textOr(input.title, firstLine(text, 72));
    const page = this.#newPage(project, "work", { slug: this.#uniqueSlug(project.id, "work", input.slug ? checkSlug(input.slug) : pageSlug(title, "change")), title, scope: this.#initialScope(project, input) });
    this.store.insert(page);
    let task: Task;
    try {
      task = await this.#services.tasks.launch(project.id, "ask", { text, pageId: page.id }, by);
    } catch (error) {
      this.store.delete(page.id);
      throw error;
    }
    this.#attach(project, this.store.page(page.id) as StoredPage, task);
    this.#changed(project.id);
    return this.store.page(page.id) as StoredPage;
  }

  // ------------------------------------------------------------ changing and removing pages

  update(projectId: Id, pageId: Id, patch: PagePatch & Partial<Pick<Page, "issue" | "pr" | "checkout">>): Page {
    const project = this.#project(projectId);
    const page = this.#resolve(project, pageId);
    const write = checkPatch(page, patch ?? {});
    if (write.archivedAt && !page.archivedAt) {
      this.#assertIdle(project, page);
      void this.#dropCheckout(project, page).catch((error: Error) => this.ctx.log.warn("pages: could not remove an archived page's worktree", { pageId: page.id, error: error.message }));
      // A worktree page keeps its binding: opening that worktree's board again brings the page back.
      if (!page.worktree) write.checkout = null;
    }
    this.store.update(page.id, write);
    this.#changed(project.id);
    return this.#view(project, this.store.page(page.id) as StoredPage, null);
  }

  async remove(projectId: Id, pageId: Id): Promise<void> {
    const project = this.#project(projectId);
    const page = this.#resolve(project, pageId);
    if (page.base) throw new HttpError(400, "The base page cannot be removed: it is the project's main board.", "base_page");
    this.#assertIdle(project, page);
    await this.#dropCheckout(project, page);
    this.store.transaction(() => {
      // Its tasks are not paged automatically again, and an app moved here shows on the explore pages again.
      for (const taskId of page.taskIds) this.store.setUnpaged(taskId);
      for (const explore of this.store.pages(project.id, { archived: true }).filter((p) => p.kind === "explore" && p.hiddenApps.includes(page.slug))) {
        this.store.update(explore.id, { hiddenApps: explore.hiddenApps.filter((a) => a !== page.slug) });
      }
      this.store.delete(page.id);
    });
    this.#changed(project.id);
  }

  /** 409 while a capture runs on the page's worktree. */
  #assertIdle(project: Project, page: StoredPage): void {
    let runs: Run[] = [];
    try {
      runs = this.#services.runner.runs(project.id, { active: true });
    } catch {
      return;
    }
    if (runs.some((r) => r.pageId === page.id)) throw new HttpError(409, `A capture is running on ${page.title}: wait for it or cancel it first.`, "page_busy");
  }

  /** Stop the page worktree's dev servers and remove the worktree (only ever a vibeboard-owned path, never a worktree page's). */
  async #dropCheckout(project: Project, page: StoredPage): Promise<void> {
    if (page.worktree) return;
    const dir = resolve(pagesDir(this.ctx.home, project.id));
    const path = resolve(page.checkout ?? join(dir, page.id));
    if (!path.startsWith(dir + sep) || !existsSync(path)) return;
    const { git, runner } = this.#services;
    await runner.stopDevServers(path).catch((error: Error) => this.ctx.log.warn("pages: could not stop a page's dev servers", { path, error: error.message }));
    try {
      await git.exec(project.root, ["worktree", "remove", "--force", path]);
    } catch (error) {
      // The page goes anyway; git forgets a worktree whose directory is gone on the next prune.
      this.ctx.log.warn("pages: could not remove a page worktree", { path, error: (error as Error).message });
      await git.exec(project.root, ["worktree", "prune"]).catch(() => undefined);
    }
  }

  // ------------------------------------------------------------ tasks

  attachTask(projectId: Id, pageId: Id, taskId: Id): Page {
    const project = this.#project(projectId);
    const page = this.#resolve(project, pageId);
    const task = this.#task(taskId);
    if (!task || task.projectId !== project.id) throw new HttpError(404, `No task "${taskId}" in ${project.name}.`, "unknown_task");
    this.#attach(project, page, task);
    return this.#view(project, this.store.page(page.id) as StoredPage, null);
  }

  #attach(project: Project, page: StoredPage, task: Task): void {
    if (page.kind !== "work") throw new HttpError(400, "Tasks are attached to work pages only.", "not_work_page");
    const other = this.store.workPagesOf(task.id).find((p) => p.id !== page.id);
    if (other) throw new HttpError(409, `Task #${task.number} is already on the page "${other.title}".`, "task_on_page");
    const write: PageWrite = {};
    if (!page.taskIds.includes(task.id)) write.taskIds = [...page.taskIds, task.id];
    // The page shows the newest task's branch (a PR page keeps the PR's head branch).
    const newest = (write.taskIds ?? page.taskIds).at(-1) === task.id;
    if (newest && !page.pr && task.branch && page.branch !== task.branch) write.branch = task.branch;
    if (page.scope.by === null || page.scope.by === "auto") {
      const scope = this.#taskScope(project, [...this.#tasksOf(page).filter((t) => t.id !== task.id), task]);
      const same = (a: string[], b: string[]) => a.length === b.length && a.every((id) => b.includes(id));
      const moved = !same(scope.screens, page.scope.screens) || !same(scope.flows, page.scope.flows);
      if ((scope.screens.length || scope.flows.length) && moved) write.scope = { ...scope, by: "auto" };
    }
    this.#taskStates.set(task.id, task.state);
    if (!Object.keys(write).length) return;
    this.store.update(page.id, write);
    this.#changed(project.id);
  }

  forTask(taskId: Id): Page | null {
    let page: StoredPage | null = this.store.workPagesOf(taskId)[0] ?? null;
    if (!page) {
      const pageId = this.#task(taskId)?.pageId;
      const bound = pageId ? this.store.page(pageId) : null;
      page = bound?.kind === "work" ? bound : null;
    }
    return page ? this.#view(this.#project(page.projectId), page, null) : null;
  }

  /**
   * The scope a task's page starts with: its context, its comments' screens, its flow and proposed lanes,
   * and the screens its newest try changed (a turn-end captures every flow of a changed app, so "the flows
   * it captured" would be the whole app).
   */
  #taskScope(project: Project, tasks: Task[]): Omit<PageScope, "by"> {
    const screens = this.store.screens(project.id);
    const flows = this.store.flows(project.id);
    const knownScreens = new Map<string, string>();
    for (const s of screens) {
      knownScreens.set(s.id, s.id);
      for (const a of s.aliases) knownScreens.set(a, s.id);
    }
    const knownFlows = new Set(flows.map((f) => f.id));
    const outScreens = new Set<string>();
    const outFlows = new Set<string>();
    const addScreen = (id: string | null | undefined) => {
      const canonical = id ? knownScreens.get(id) : undefined;
      if (canonical) outScreens.add(canonical);
    };
    const addFlow = (id: string | null | undefined) => {
      if (id && knownFlows.has(id)) outFlows.add(id);
    };
    for (const task of tasks) {
      for (const ref of task.context) {
        if (ref.kind === "screen") addScreen(ref.id);
        else if (ref.kind === "flow") addFlow(ref.id);
        else if (ref.kind === "comment") addScreen(this.#commentScreen(ref.id));
        else if (ref.kind === "section") {
          for (const f of flows) if (f.app === ref.id) addFlow(f.id);
        }
      }
      for (const id of task.commentIds) addScreen(this.#commentScreen(id));
      addFlow(task.flowId);
      for (const f of flows) if (f.proposedBy === task.id) addFlow(f.id);
      const newest = task.iterations.at(-1);
      if (newest) for (const id of this.store.changedTryScreens(project.id, task.id, newest.n)) addScreen(id);
    }
    return { screens: [...outScreens], flows: [...outFlows], reason: tasks.length ? `What task #${tasks.map((t) => t.number).join(", #")} works on.` : null };
  }

  #commentScreen(commentId: Id): string | null {
    try {
      return this.#services.comments.get(commentId).screenId;
    } catch {
      return null;
    }
  }

  /**
   * A task changed: attach it to its page, give a live comment / ask task without one its own `task-<n>`
   * page, follow its branch and scope, and return the frontier it had queued when it ended.
   */
  onTaskUpdated(task: Task): void {
    if (isFinal(task.state)) {
      for (const touched of this.store.reopenFor(task.id)) this.#frontierChanged(touched.projectId, touched.pageId);
    }
    let project: Project;
    try {
      project = this.#project(task.projectId);
    } catch {
      return;
    }
    let page = this.store.workPagesOf(task.id)[0] ?? null;
    if (!page && task.pageId) {
      const bound = this.store.page(task.pageId);
      if (bound?.kind === "work" && bound.projectId === project.id) page = bound;
    }
    if (!page) {
      if (!task.pageId && (task.kind === "comment" || task.kind === "ask") && !isFinal(task.state) && !this.store.isUnpaged(task.id)) this.#pageForTask(project, task.id, { kind: "work" });
      return;
    }
    const before = this.#taskStates.get(task.id);
    this.#attach(project, page, task);
    if (before !== undefined && before !== task.state) this.#changed(project.id);
  }

  /** Daemon start: page the live comment / ask tasks that have no page yet. */
  backfill(): void {
    for (const project of this.#services.projects.list()) {
      let tasks: Task[];
      try {
        tasks = this.#services.tasks.list(project.id);
      } catch {
        continue;
      }
      for (const task of tasks) {
        if (isFinal(task.state) || task.pageId || (task.kind !== "comment" && task.kind !== "ask")) continue;
        try {
          this.onTaskUpdated(task);
        } catch (error) {
          this.ctx.log.warn("pages: could not page a task", { taskId: task.id, error: (error as Error).message });
        }
      }
    }
  }

  /** `task-<n>` pages archive themselves a week after their tasks ended. Returns how many were archived. */
  archiveEnded(at = Date.now()): number {
    let archived = 0;
    for (const project of this.#services.projects.list()) {
      for (const page of this.store.pages(project.id)) {
        if (page.kind !== "work" || !TASK_SLUG.test(page.slug)) continue;
        const tasks = this.#tasksOf(page);
        if (tasks.some((t) => !isFinal(t.state))) continue;
        const ended = Math.max(Date.parse(page.updatedAt), ...tasks.map((t) => Date.parse(t.updatedAt)));
        if (at - ended < AUTO_ARCHIVE_MS) continue;
        this.store.update(page.id, { archivedAt: new Date(at).toISOString() });
        archived++;
        this.#changed(project.id);
      }
    }
    return archived;
  }

  // ------------------------------------------------------------ scope

  setScope(projectId: Id, pageId: Id, input: PageScopeInput, by: "owner" | "agent" | "auto"): Page {
    const project = this.#project(projectId);
    const page = this.#resolve(project, pageId);
    if (page.kind !== "work") throw new HttpError(400, "Only work pages have a scope: explore pages show every screen.", "not_work_page");
    const scope = applyScope(page.scope, checkScopeInput(input, this.#knownIds(project)), by);
    this.store.update(page.id, { scope });
    this.#changed(project.id);
    return this.#view(project, this.store.page(page.id) as StoredPage, null);
  }

  /** A PR page's default scope: what its changed files touch (never app-wide), once the PR head is fetched. */
  async #scopeFromPr(project: Project, pageId: Id, number: number, baseBranch: string | null): Promise<void> {
    try {
      await this.fetchPullRef(project, number);
      const base = await this.#baseRef(project, baseBranch ?? project.baseBranch);
      if (!base) return;
      const stored = this.store.page(pageId);
      if (!stored) return;
      // The Files panel's list: it also handles a PR already merged into the base (base...head would be empty).
      const files = (await pageFiles(this.ctx, project, this.#view(project, stored, null))).files.map((f) => f.path);
      const found = this.#services.board.scopeFor(project.id, files);
      const page = this.store.page(pageId);
      if (!page || page.scope.by !== null || found.precision === "app" || !found.screens.length) return;
      this.store.update(pageId, { scope: { screens: found.screens, flows: [], reason: `What PR #${number} changes (${found.precision} level).`, by: "auto" } });
      this.#changed(project.id);
    } catch (error) {
      this.ctx.log.info("pages: no default scope for a PR page", { pageId, error: (error as Error).message });
    }
  }

  /** `refs/vibeboard/pr/<n>`: the PR's head, fetched from origin (remote-tracking plumbing; no branch is touched). */
  async fetchPullRef(project: Project, number: number): Promise<string> {
    const ref = `refs/vibeboard/pr/${number}`;
    try {
      await this.#services.git.exec(project.root, ["fetch", "--quiet", "--no-tags", "origin", `+pull/${number}/head:${ref}`]);
    } catch (error) {
      throw new HttpError(502, `Could not fetch PR #${number} from origin: ${(error as Error).message.split("\n")[0]}`, "fetch_failed");
    }
    return ref;
  }

  async #baseRef(project: Project, branch: string): Promise<string | null> {
    for (const ref of [`refs/remotes/origin/${branch}`, `refs/heads/${branch}`]) {
      const ok = await this.#services.git.exec(project.root, ["rev-parse", "--verify", "--quiet", `${ref}^{commit}`]).then(() => true, () => false);
      if (ok) return ref;
    }
    return null;
  }

  // ------------------------------------------------------------ frontier

  #explorePage(project: Project, pageId: Id): StoredPage {
    const page = this.#resolve(project, pageId);
    if (page.kind !== "explore" || !page.base) throw new HttpError(400, `The frontier lives on the base explore page (${this.#base(project).slug}).`, "not_base_page");
    return page;
  }

  #captureIndex(project: Project, page: StoredPage): CaptureIndex {
    return captureIndex(this.store.screens(project.id), this.store.capturedScreens(project.id, page));
  }

  frontier(projectId: Id, pageId: Id, opts: { state?: FrontierState[] } = {}): FrontierItem[] {
    const project = this.#project(projectId);
    const page = this.#resolve(project, pageId);
    const index = this.#captureIndex(project, page);
    const items = this.store.items(page.id).map((i) => withDerivedState(i, index));
    return (opts.state?.length ? items.filter((i) => opts.state?.includes(i.state)) : items).sort(byPriority);
  }

  reportFrontier(projectId: Id, pageId: Id, items: FrontierInput[], source: FrontierSource, taskId?: Id | null): FrontierItem[] {
    const project = this.#project(projectId);
    const page = this.#explorePage(project, pageId);
    if (!Array.isArray(items)) throw new HttpError(400, "items must be a list of {route, app?, role?, title?, reason?, priority?, screen?}.", "invalid_body");
    if (items.length > MAX_ITEMS_PER_REPORT) throw new HttpError(400, `Report at most ${MAX_ITEMS_PER_REPORT} items at a time.`, "invalid_body");
    const context = this.#inputContext(project);
    // Every item is checked before any is stored, so a fixable mistake leaves nothing half-written.
    const clean = items.map((input) => cleanInput(input, context));
    const ids: Id[] = [];
    let changed = false;
    this.store.transaction(() => {
      let links = source === "link" ? this.store.countBySource(page.id, "link") : 0;
      for (const item of clean) {
        // The owner may add any route; agents and link crawls never get sent to one that signs out or deletes.
        if (source !== "owner" && DESTRUCTIVE_ROUTE.test(item.route)) continue;
        // One item per route (decision 13): a report of the route as another role joins it as a hint in its reason.
        const existing = this.store.itemAt(page.id, item.app, item.role, item.route) ?? sameRouteItem(this.store.items(page.id), item);
        if (existing) {
          const patch = mergeItem(existing, asReportOf(existing, item), source);
          if (Object.keys(patch).length) {
            this.store.updateItem(existing.id, patch);
            changed = true;
          }
          if (!ids.includes(existing.id)) ids.push(existing.id);
          continue;
        }
        if (source === "link" && links >= MAX_LINK_ITEMS) continue;
        const id = newId("fr");
        this.store.insertItem({ id, projectId: project.id, pageId: page.id, ...item, source });
        if (source === "link") links++;
        ids.push(id);
        changed = true;
      }
    });
    if (changed) this.#frontierChanged(project.id, page.id);
    if (taskId) this.ctx.log.info("pages: frontier reported", { pageId: page.id, taskId, items: ids.length });
    const index = this.#captureIndex(project, page);
    return ids.map((id) => withDerivedState(this.store.item(id) as FrontierItem, index));
  }

  #inputContext(project: Project) {
    const screens = this.store.screens(project.id);
    const appOf = new Map<string, string>();
    for (const s of screens) for (const id of [s.id, ...s.aliases]) appOf.set(id, s.app);
    let apps: string[] = [];
    try {
      apps = Object.keys(this.#services.projects.config(project.id).apps);
    } catch {
      apps = [];
    }
    for (const f of this.store.flows(project.id)) if (!apps.includes(f.app)) apps.push(f.app);
    return { apps, appOf: (id: string) => appOf.get(id) ?? null };
  }

  updateFrontier(projectId: Id, itemId: Id, patch: { state?: FrontierState; priority?: number; taskId?: Id | null }): FrontierItem {
    const project = this.#project(projectId);
    const item = this.store.item(itemId);
    if (!item || item.projectId !== project.id) throw new HttpError(404, `No frontier item "${itemId}" in ${project.name}.`, "frontier_not_found");
    const write: Partial<Pick<FrontierItem, "state" | "priority" | "taskId">> = {};
    if (patch.state !== undefined) {
      if (patch.state === "captured") throw new HttpError(400, "captured is derived from the board: set open, queued or dismissed.", "invalid_body");
      if (!["open", "queued", "dismissed"].includes(patch.state)) throw new HttpError(400, "state must be open, queued or dismissed.", "invalid_body");
      write.state = patch.state;
      if (patch.state !== "queued") write.taskId = null;
    }
    if (patch.priority !== undefined) {
      if (typeof patch.priority !== "number" || !Number.isFinite(patch.priority)) throw new HttpError(400, "priority must be a number from 0 to 100.", "invalid_body");
      write.priority = Math.max(0, Math.min(100, Math.round(patch.priority)));
    }
    if (patch.taskId !== undefined) {
      if (patch.taskId !== null && typeof patch.taskId !== "string") throw new HttpError(400, "taskId must be a task id or null.", "invalid_body");
      write.taskId = patch.taskId;
    }
    this.store.updateItem(item.id, write);
    this.#frontierChanged(project.id, item.pageId);
    const page = this.store.page(item.pageId);
    const fresh = this.store.item(item.id) as FrontierItem;
    return page ? withDerivedState(fresh, this.#captureIndex(project, page)) : fresh;
  }

  /** Mark items queued for an explore task (Continue / Explore with T3). */
  #queue(project: Project, page: StoredPage, ids: Id[], taskId: Id): void {
    if (!ids.length) return;
    this.store.transaction(() => {
      for (const id of ids) this.store.updateItem(id, { state: "queued", taskId });
    });
    this.#frontierChanged(project.id, page.id);
  }

  noteLinks(projectId: Id, input: { pageId: Id | null; app: string; screenId: string; route: string | null; links: string[]; roles: string[] }): void {
    try {
      const project = this.#project(projectId);
      const base = this.#base(project);
      // The frontier lives on the base page: links found on another environment's shots are not noted.
      if (input.pageId && input.pageId !== base.id) return;
      const known = new Set(this.store.screens(project.id).flatMap((s) => (s.route ? [normalizeRoute(s.route)] : [])));
      const role = (input.roles[0] ?? PUBLIC_ROLE).toLowerCase();
      // A route already on the frontier as any role is left alone: link crawls add no role hints (agents' reports do).
      const items = this.store.items(base.id);
      const routes = linkRoutes(Array.isArray(input.links) ? input.links : [], { own: input.route, known }).filter((route) => !sameRouteItem(items, { app: input.app, role, route }));
      const room = MAX_LINK_ITEMS - this.store.countBySource(base.id, "link");
      if (!routes.length || room <= 0) return;
      this.reportFrontier(
        project.id,
        base.id,
        routes.slice(0, room).map((route) => ({ route, app: input.app, role, fromScreen: input.screenId, priority: LINK_PRIORITY })),
        "link",
      );
    } catch (error) {
      this.ctx.log.warn("pages: could not note a screen's links", { projectId, screenId: input.screenId, error: (error as Error).message });
    }
  }

  // ------------------------------------------------------------ the page board

  async board(projectId: Id, ref: PageRef, opts: { ref?: string; viewer?: Viewer } = {}): Promise<Board> {
    const project = this.#project(projectId);
    const guest = opts.viewer?.role === "guest" ? opts.viewer : null;
    const cache: ReadCache = { tasks: new Map() };
    const resolved = this.#resolve(project, ref);
    if (guest && !this.#guestMaySee(resolved, guest, cache)) throw new HttpError(404, `No page "${resolved.slug}" in ${project.name}`, "page_not_found");
    // A guest's read never writes: the branch follows the worktree on the owner's reads.
    const page = guest ? resolved : await this.#syncWorktreeBranch(project, resolved);
    const board = page.kind === "explore" ? await this.#exploreBoard(project, page, opts.ref, guest !== null) : await this.#workBoard(project, page, cache);
    board.page = this.#view(project, page, guest, cache);
    board.roles = this.#roles(project, board);
    return guest ? this.#guestBoard(project, board, guest) : board;
  }

  /** Explore pages: the base page is the working board (or a ref of it); another environment its page lens. */
  async #exploreBoard(project: Project, page: StoredPage, ref: string | undefined, guest: boolean): Promise<Board> {
    const { board: boards } = this.#services;
    const board = hideApps(page.base ? await boards.board(project.id, ref ? { ref } : {}) : await boards.board(project.id, { pageId: page.id, ...(guest ? { guest } : {}) }), page.hiddenApps);
    // Explore, budget and frontier exist only on the base page (8.3).
    if (page.base) board.frontier = this.frontier(project.id, page.id, { state: ["open", "queued"] });
    return board;
  }

  /** Work pages: the explore board narrowed to the scope; `before` is the explore page's pick, `current` the after. */
  async #workBoard(project: Project, page: StoredPage, cache: ReadCache): Promise<Board> {
    const explore = page.basePageId ? this.store.page(page.basePageId) : null;
    const base = await this.#services.board.board(project.id, explore && !explore.base ? { pageId: explore.id } : {});
    const screens = this.#screens(project, cache);
    const keep = scopeScreens(page.scope, screens, this.#flows(project, cache));
    const narrowed = narrowBoard(base, keep, new Set(page.scope.flows));
    const after = this.#afterShots(project, page, keep, cache);
    const own = new Set(page.taskIds);
    // A proposed lane shows a try when it has no baseline: that is never a "before".
    const baseline = (shot: Shot | null | undefined) => (shot?.kind === "baseline" ? shot : null);
    return {
      ...narrowed,
      lens: { kind: "page", pageId: page.id, branch: page.branch, sha: null },
      notes: [],
      screens: narrowed.screens.map((s): BoardScreen => {
        const candidates = s.candidates.filter((c) => own.has(c.taskId));
        // Each other device the same way: the explore board's pick is its before, the page's own shot its after.
        const devices: BoardScreen["devices"] = {};
        const others = new Set([...Object.keys(s.devices), ...[...after.keys()].filter((key) => key.startsWith(`${s.id}\0`)).map((key) => key.slice(s.id.length + 1))]);
        for (const device of [...others].filter(Boolean).sort()) {
          const known = s.devices[device];
          const mine = (known?.candidates ?? []).filter((c) => own.has(c.taskId));
          devices[device] = { current: after.get(afterKey(s.id, device)) ?? null, versions: known?.versions ?? 0, candidates: mine, stale: false, before: baseline(known?.current) };
        }
        return { ...s, before: baseline(s.current), current: after.get(afterKey(s.id, "")) ?? null, candidates, badges: s.badges.filter((b) => b !== "try-ready" || candidates.length > 0), devices };
      }),
    };
  }

  /**
   * The "after" of each scope screen on each device (afterKey), first found wins: the newest try of the page's
   * newest live task, an applied try, a shot of the page's own worktree (PR pages), then the newest try of any
   * of its tasks (a discarded page shows its last try).
   */
  #afterShots(project: Project, page: StoredPage, keep: Set<string>, cache: ReadCache): Map<string, Shot> {
    const aliasOf = new Map<string, string>();
    for (const s of this.#screens(project, cache)) for (const a of s.aliases) aliasOf.set(a, s.id);
    const picked = new Map<string, Shot>();
    const take = (rows: ShotRow[]) => {
      for (const r of rows) {
        const id = aliasOf.get(r.screen_id) ?? r.screen_id;
        const key = afterKey(id, r.device ?? "");
        if (keep.has(id) && !picked.has(key)) picked.set(key, { ...toShot(r, project.slug), screenId: id });
      }
    };
    const tasks = this.#tasksOf(page, cache);
    const tries = tasks.length ? this.store.tryShots(project.id, page.taskIds) : [];
    const live = [...tasks].reverse().find((t) => !isFinal(t.state));
    if (live) take(tries.filter((r) => r.task_id === live.id).sort((a, b) => (b.iteration ?? 0) - (a.iteration ?? 0) || b.created_at.localeCompare(a.created_at)));
    take(tries.filter((r) => r.state === "applied"));
    take(this.store.pageShots(project.id, page.id));
    take(tries);
    return picked;
  }

  /** The setup's roles in order, else the ones the board's flows sign in as. */
  #roles(project: Project, board: Board): SetupRole[] {
    let setupRoles: SetupRole[] = [];
    try {
      setupRoles = this.#services.setup?.get(project.id).roles ?? [];
    } catch {
      setupRoles = [];
    }
    return roleBands(setupRoles, board.sections.flatMap((s) => s.lanes.map((l) => l.flow)));
  }

  /** What a guest may see of a page board: no paths, git, sign-in notes or page URLs; approved comments only. */
  #guestBoard(project: Project, board: Board, viewer: Viewer): Board {
    const counts = this.#openComments(project, true, this.store.screens(project.id));
    const comments = this.#services.comments;
    return {
      ...board,
      project: guestProject(board.project),
      git: null,
      sections: board.sections.map((s) => ({ ...s, lanes: s.lanes.map((l) => ({ ...l, flow: guestFlow(l.flow) })) })),
      screens: board.screens.map((s) => ({
        ...s,
        current: s.current ? guestPageShot(s.current) : null,
        ...(s.before !== undefined ? { before: s.before ? guestPageShot(s.before) : null } : {}),
        devices: Object.fromEntries(
          Object.entries(s.devices).map(([device, d]) => [device, { ...d, current: d.current ? guestPageShot(d.current) : null, ...(d.before !== undefined ? { before: d.before ? guestPageShot(d.before) : null } : {}) }]),
        ),
        staleBecause: [],
        openComments: counts.get(s.id) ?? 0,
      })),
      notes: comments ? board.notes.map((c) => comments.forViewer(c, viewer)).filter((c): c is Comment => c !== null) : [],
      roles: board.roles?.map((r) => ({ ...r, signIn: null, accountHint: null })),
      frontier: board.frontier?.map((i) => ({ ...i, taskId: null })),
    };
  }

  // ------------------------------------------------------------ page actions (routes and MCP)

  /**
   * Capture a page: the base page from the main checkout; another explore page (or a PR page) from its
   * own worktree, moved to the branch tip first and fetched with `fetch`. Work pages capture their scope.
   */
  async capture(projectId: Id, ref: PageRef, input: PageCaptureInput, by: Author): Promise<Run[]> {
    const project = this.#project(projectId);
    const page = this.#resolve(project, ref);
    const { runner } = this.#services;
    let flowIds = input.flowIds;
    let screenIds = input.screenIds;
    if (page.kind === "work") {
      if (!page.pr) throw new HttpError(400, "This page has no worktree to capture from: its tries are captured when the task's turn ends.", "no_checkout");
      if (!flowIds?.length && !screenIds?.length) {
        if (!page.scope.screens.length && !page.scope.flows.length) throw new HttpError(400, "Pick the screens this change touches first (Edit scope).", "empty_scope");
        flowIds = page.scope.flows.length ? page.scope.flows : undefined;
        screenIds = page.scope.screens.length ? page.scope.screens : undefined;
      }
    }
    const request = { projectId: project.id, flowIds, screenIds, priority: "manual" as const, requestedBy: by };
    if (page.base) return runner.capture({ ...request, trigger: "manual" });
    if (input.fetch && page.pr) await this.fetchPullRef(project, page.pr.number);
    // Ensure (or, with fetch, update) the page's worktree first: capture would only ensure it. A worktree page's is the owner's, as it is.
    if (!page.worktree && (input.fetch || !page.checkout)) {
      const checkout = await runner.pageCheckout(project.id, page.id, { fetch: input.fetch === true });
      if (checkout !== page.checkout) this.store.update(page.id, { checkout });
    }
    return runner.capture({ ...request, trigger: "page", pageId: page.id, flowsFrom: "base" });
  }

  /**
   * Explore with T3 / Continue exploring (base page only): the frontier items go to the page's live explore
   * thread when there is one (its next turn is Try n+1), else a new budgeted explore task takes them.
   */
  async explore(projectId: Id, ref: PageRef, input: ExploreInput, by: Author): Promise<Task> {
    const project = this.#project(projectId);
    const page = this.#resolve(project, ref);
    if (page.kind !== "explore" || !page.base) throw new HttpError(400, `Explore runs on the base page (${this.#base(project).slug}); other environments are captured with the base flows.`, "not_base_page");
    const budget = budgetOr(input.budget, page.budget);
    const roles = input.roles?.map((r) => r.trim().toLowerCase()).filter(Boolean);
    const items = (input.frontierIds ?? []).map((id) => {
      const item = this.store.item(id);
      if (!item || item.pageId !== page.id) throw new HttpError(404, `No frontier item "${id}" on ${page.title}.`, "frontier_not_found");
      return item;
    });
    const { tasks } = this.#services;
    const live = tasks
      .list(project.id)
      .filter((t) => t.kind === "explore" && t.pageId === page.id && !isFinal(t.state))
      .sort((a, b) => b.createdAt.localeCompare(a.createdAt))[0];
    if (live) {
      if (!CONVERSING_STATES.includes(live.state)) throw new HttpError(409, `Explore task #${live.number} is ${live.state}: wait for it, or discard it to start another.`, "explore_busy");
      await tasks.say(live.id, exploreMoreText(page, budget, items, roles, input.text), by);
      this.#queue(project, page, items.map((i) => i.id), live.id);
      return tasks.get(live.id);
    }
    const args: LaunchArgs = { pageId: page.id, budget, text: input.text?.trim() || undefined, model: input.model, roles: roles?.length ? roles : undefined, frontierIds: items.length ? items.map((i) => i.id) : undefined };
    const task = await tasks.launch(project.id, "explore", args, by);
    this.#queue(project, page, items.map((i) => i.id), task.id);
    return task;
  }

  /** Work on this in T3: an ask task bound to the page; a PR page's task forks from the PR head and lands on its branch. */
  async work(projectId: Id, ref: PageRef, input: { text?: string; model?: ModelSelection | null }, by: Author): Promise<Task> {
    const project = this.#project(projectId);
    const page = this.#resolve(project, ref);
    if (page.kind !== "work") throw new HttpError(400, "Work on this in T3 is for issue, PR and task pages; explore pages use Explore with T3.", "not_work_page");
    const args: LaunchArgs = { text: await this.#workText(project, page, input.text), model: input.model, pageId: page.id, context: this.#scopeContext(project, page) };
    if (page.pr) {
      args.baseRef = await this.fetchPullRef(project, page.pr.number);
      if (page.branch) args.targetBranch = page.branch;
    }
    const task = await this.#services.tasks.launch(project.id, "ask", args, by);
    this.#attach(project, this.store.page(page.id) as StoredPage, task);
    return task;
  }

  async #workText(project: Project, page: StoredPage, text: string | undefined): Promise<string> {
    const lines: string[] = [];
    const own = text?.trim();
    if (own) lines.push(own);
    const lead = own ? "This is for" : "Work on";
    if (page.pr) lines.push(`${lead} pull request #${page.pr.number}: ${page.title} (${page.pr.url}). You start from its head${page.branch ? `; the change lands on ${page.branch}` : ""}.`);
    if (page.issue) {
      lines.push(`${lead} issue #${page.issue.number}: ${page.issue.title} (${page.issue.url}).`);
      const issue = await resolveIssue(this.ctx, project, page.issue.number).catch(() => null);
      if (issue?.body.trim()) lines.push(`The issue says:\n\n${issue.body.trim().slice(0, MAX_ISSUE_BODY)}`);
    }
    if (!page.pr && !page.issue && !own) lines.push(`Work on: ${page.title}`);
    return lines.join("\n\n");
  }

  /** The scope as task context (flows first, then screens), so the turn-end capture covers it. */
  #scopeContext(project: Project, page: StoredPage): TaskContextRef[] {
    const flows = new Set(this.store.flows(project.id).map((f) => f.id));
    const screens = new Set(this.store.screens(project.id).map((s) => s.id));
    const refs: TaskContextRef[] = [
      ...page.scope.flows.filter((id) => flows.has(id)).map((id) => ({ kind: "flow" as const, id })),
      ...page.scope.screens.filter((id) => screens.has(id)).map((id) => ({ kind: "screen" as const, id })),
    ];
    return refs.slice(0, MAX_CONTEXT);
  }
}

/** The message that sends a live explore thread further (Continue exploring). */
export function exploreMoreText(page: Pick<StoredPage, "title" | "branch">, budget: number, items: FrontierItem[], roles: string[] | undefined, note: string | undefined): string {
  const lines = [`Explore more of ${page.title}${page.branch && page.branch !== page.title ? ` (${page.branch})` : ""}: capture at most ${budget} new screens, highest value first.`];
  if (roles?.length) lines.push(`Only as: ${roles.join(", ")}.`);
  if (items.length) {
    lines.push(`Start with these routes from the frontier:\n${[...items].sort(byPriority).map((i) => `- ${i.route} (${i.app}, ${i.role}): ${i.title}${i.reason ? `: ${i.reason}` : ""}`).join("\n")}`);
  }
  if (note?.trim()) lines.push(note.trim());
  lines.push("Report what else you find with report_frontier. End your turn when you are done: the new lanes become your next try.");
  return lines.join("\n\n");
}

/** How an item reported again changes the stored one: higher priority wins, links never overwrite a title. */
function mergeItem(existing: FrontierItem, item: CleanInput, source: FrontierSource): Partial<Pick<FrontierItem, "title" | "reason" | "priority" | "screenId" | "fromScreen">> {
  const patch: Partial<Pick<FrontierItem, "title" | "reason" | "priority" | "screenId" | "fromScreen">> = {};
  const priority = source === "owner" ? item.priority : Math.max(existing.priority, item.priority);
  if (priority !== existing.priority) patch.priority = priority;
  if (source !== "link" && item.title !== existing.title && (existing.source === "link" || source === "owner")) patch.title = item.title;
  if (item.reason && item.reason !== existing.reason) patch.reason = item.reason;
  if (item.screenId && !existing.screenId) patch.screenId = item.screenId;
  if (item.fromScreen && !existing.fromScreen) patch.fromScreen = item.fromScreen;
  return patch;
}

function textOr(value: unknown, fallback: string): string {
  return typeof value === "string" && value.trim() ? value.trim().slice(0, 200) : fallback;
}

function checkSlug(value: unknown): string {
  if (typeof value !== "string" || !SLUG.test(value)) throw new HttpError(400, "slug must be lower-case letters, digits, '.', '_' or '-' (at most 64).", "invalid_body");
  return value;
}

function budgetOr(value: unknown, fallback: number): number {
  if (value === undefined || value === null) return fallback;
  if (typeof value !== "number" || !Number.isInteger(value) || value < 1 || value > MAX_BUDGET) throw new HttpError(400, `budget must be a whole number from 1 to ${MAX_BUDGET}.`, "invalid_body");
  return value;
}

function urlOrNull(value: unknown): string | null {
  if (value === undefined || value === null || value === "") return null;
  if (typeof value !== "string" || !/^https?:\/\/[^\s]+$/i.test(value.trim())) throw new HttpError(400, "url must be an http(s) URL.", "invalid_body");
  return value.trim();
}

/** The checked write for a page patch (owner edits plus the issue / PR / checkout other modules keep fresh). */
function checkPatch(page: StoredPage, patch: PagePatch & Partial<Pick<Page, "issue" | "pr" | "checkout">>): PageWrite {
  const write: PageWrite = {};
  if (patch.title !== undefined) {
    const title = textOr(patch.title, "");
    if (!title) throw new HttpError(400, "title must not be empty.", "invalid_body");
    write.title = title;
  }
  if (patch.branch !== undefined) {
    if (page.base) throw new HttpError(400, "The base page follows the project's base branch: change that in the project's settings.", "base_page");
    if (page.worktree) throw new HttpError(400, "A worktree page follows its worktree's branch: switch the branch in the worktree.", "worktree_page");
    if (patch.branch !== null && (typeof patch.branch !== "string" || !patch.branch.trim())) throw new HttpError(400, "branch must be a branch name or null.", "invalid_body");
    if (page.kind === "explore" && !patch.branch) throw new HttpError(400, "An explore page needs a branch.", "invalid_body");
    write.branch = patch.branch?.trim() ?? null;
  }
  if (patch.production !== undefined) {
    if (typeof patch.production !== "boolean") throw new HttpError(400, "production must be true or false.", "invalid_body");
    write.production = patch.production;
  }
  if (patch.url !== undefined) write.url = urlOrNull(patch.url);
  if (patch.budget !== undefined) write.budget = budgetOr(patch.budget, page.budget);
  if (patch.order !== undefined) {
    if (typeof patch.order !== "number" || !Number.isInteger(patch.order)) throw new HttpError(400, "order must be a whole number.", "invalid_body");
    write.order = patch.order;
  }
  if (patch.archivedAt !== undefined) {
    if (patch.archivedAt !== null && (typeof patch.archivedAt !== "string" || Number.isNaN(Date.parse(patch.archivedAt)))) throw new HttpError(400, "archivedAt must be a date or null.", "invalid_body");
    if (page.base && patch.archivedAt) throw new HttpError(400, "The base page cannot be archived.", "base_page");
    write.archivedAt = patch.archivedAt;
  }
  if (patch.settledAt !== undefined) {
    if (patch.settledAt !== null && (typeof patch.settledAt !== "string" || Number.isNaN(Date.parse(patch.settledAt)))) throw new HttpError(400, "settledAt must be a date or null.", "invalid_body");
    if (page.kind !== "work" && patch.settledAt) throw new HttpError(400, "Only issue and PR pages can be settled.", "not_work_page");
    write.settledAt = patch.settledAt;
  }
  if (patch.hiddenApps !== undefined) {
    if (!Array.isArray(patch.hiddenApps) || patch.hiddenApps.some((a) => typeof a !== "string")) throw new HttpError(400, "hiddenApps must be a list of app ids.", "invalid_body");
    write.hiddenApps = [...new Set(patch.hiddenApps)];
  }
  if (patch.issue !== undefined) write.issue = patch.issue;
  if (patch.pr !== undefined) write.pr = patch.pr;
  if (patch.checkout !== undefined) write.checkout = patch.checkout;
  return write;
}
