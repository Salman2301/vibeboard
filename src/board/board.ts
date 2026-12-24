// BoardService: lanes, screens and versions. Screenshots are stored content-addressed; a
// baseline capture only becomes a new version when it really differs (pixelmatch with
// masks), else it confirms the current one at the new git state. Captures on an explore
// page's worktree are that page's shots: never versions, current per page. Every device of a
// screen (desktop, mobile...) has its own versions; "" is the app's primary device. A screen is
// recorded by the flow that owns it (screens.flow_id): another flow's shot of it on the way to
// its own screen is a pass-through, kept only for its element map's route and links.
import { existsSync, readFileSync, statSync } from "node:fs";
import { readFile } from "node:fs/promises";
import { basename } from "node:path";
import type { VibeBoardConfig } from "../shared/config.ts";
import type { Board, BoardScreen, DesignSystem, ElementMap, Flow, FlowHealth, FlowRolePlan, GitState, Id, Page, Project, RoleMerge, Screen, ScreenDetail, Shot, ShotCapture, ShotState, Viewer } from "../shared/types.ts";
import { deviceOf, isRoleVariant, variantKey } from "../shared/variants.ts";
import { HttpError } from "../core/context.ts";
import type { BoardService, Ctx, DiscoveredFlow, IngestInput, IngestResult } from "../core/context.ts";
import { DbMemo } from "../core/memo.ts";
import { newId, now, parseJson, titleFromId, toJson } from "../core/util.ts";
import { accountEnv, accountsFile, listAccounts } from "../runner/accounts.ts";
import { sameCaptureKey } from "../runner/capture-key.ts";
import { pageTip } from "../runner/pagecheckout.ts";
import type { GitServiceImpl } from "./git.ts";
import { realpathOr } from "./git.ts";
import { pathMatcher } from "./globs.ts";
import type { ImageStore, MaskRect } from "./images.ts";
import { BoardAssembler, guestFlow, guestProject, guestShot, ownFlowGlobs } from "./lens.ts";
import type { Lens } from "./lens.ts";
import { normalizeRoute } from "./maps.ts";
import type { MapStore } from "./maps.ts";
import type { ProjectsServiceImpl } from "./projects.ts";
import { DEFAULT_HEALTH, PRIMARY_DEVICE, all, get, insertShot, placeholders, run, toFlow, toScreen, toShot, tx } from "./rows.ts";
import type { FlowRow, NewShot, ScreenRow, ShotRow } from "./rows.ts";
import { mergeRoleRows } from "./role-merge.ts";
import { ROLE_ID, baseRole, effectiveTicks, flowRolePlan, roleMergeSuggestions, screenRoles } from "./roles.ts";
import { routeMatches, routeOfFile, sameFile, sourceFile } from "./scope.ts";
import { IMPORTED_FLOW_PREFIX, syncFlowRows } from "./sync.ts";
import { isProductionData } from "../setup/store.ts";

const SHOT_STATES: readonly ShotState[] = ["current", "candidate", "applied", "discarded", "superseded"];
const DEFAULT_DIFF = { threshold: 0.1, minChangedPercent: 0.1 };
/** Element maps whose source files are kept in memory for scopeFor (maps never change). */
const SOURCE_CACHE = 500;

const objectKeys = new WeakMap<object, number>();
let nextObjectKey = 1;
function objectKey(value: object): number {
  let k = objectKeys.get(value);
  if (k === undefined) {
    k = nextObjectKey++;
    objectKeys.set(value, k);
  }
  return k;
}

type ScopePrecision = ReturnType<BoardService["scopeFor"]>["precision"];
/** Scope levels from the most precise; a file counts at the first level that finds screens for it. */
const SCOPE_LEVELS: readonly ScopePrecision[] = ["component", "route", "flow"];

/** A stored element map as ingest uses it: its hash, the page path it was taken at, its links and the capture geometry. */
interface StoredMap {
  hash: string;
  url: string | null;
  links: string[];
  capture?: ShotCapture | null;
}

/** The git state of each project's main checkout, kept fresh by the watcher (short TTL without one). */
export class StateCache {
  private git: GitServiceImpl;
  private entries = new Map<Id, { state: GitState; at: number; valid: boolean }>();
  private watched = new Set<Id>();

  constructor(git: GitServiceImpl) {
    this.git = git;
  }

  async get(projectId: Id): Promise<GitState> {
    const entry = this.entries.get(projectId);
    const maxAge = this.watched.has(projectId) ? 60_000 : 3_000;
    if (entry && entry.valid && Date.now() - entry.at < maxAge) return entry.state;
    return this.refresh(projectId);
  }

  async refresh(projectId: Id): Promise<GitState> {
    const state = await this.git.state(projectId);
    this.entries.set(projectId, { state, at: Date.now(), valid: true });
    return state;
  }

  peek(projectId: Id): GitState | null {
    return this.entries.get(projectId)?.state ?? null;
  }

  invalidate(projectId: Id): void {
    const entry = this.entries.get(projectId);
    if (entry) entry.valid = false;
  }

  setWatched(projectId: Id, watched: boolean): void {
    if (watched) this.watched.add(projectId);
    else this.watched.delete(projectId);
  }

  forget(projectId: Id): void {
    this.entries.delete(projectId);
    this.watched.delete(projectId);
  }
}

export interface BoardDeps {
  ctx: Ctx;
  projects: ProjectsServiceImpl;
  git: GitServiceImpl;
  images: ImageStore;
  maps: MapStore;
  states: StateCache;
  /** Board data changed: SSE + MCP resource notifications. */
  changed(project: Project, reason: string, screenIds?: string[]): void;
}

const round2 = (n: number): number => Math.round(n * 100) / 100;
/** Guests reuse a worktree page's git state this long (their reads never force a status each); owners read it fresh. */
const GUEST_PAGE_STATE_MS = 5_000;
/** An unchanged board is worked out again after this: "new" wears off with time. */
const BOARD_KEPT_MS = 30_000;

export class BoardServiceImpl implements BoardService {
  private deps: BoardDeps;
  private assembler: BoardAssembler;
  private memo: DbMemo;
  private ingests = new Map<Id, Promise<unknown>>();
  private mapSourceCache = new Map<string, string[]>();
  /** The newest git state of each worktree page's checkout (real path), for guests' reads. */
  private pageStates = new Map<string, { state: GitState; at: number }>();
  /** The design system of the project's main checkout (design-routes.ts); set by the board module's init. */
  designSystem?: (projectId: Id) => Promise<DesignSystem>;

  constructor(deps: BoardDeps) {
    this.deps = deps;
    this.memo = new DbMemo(deps.ctx.db);
    this.assembler = new BoardAssembler({
      db: deps.ctx.db,
      git: deps.git,
      config: (id) => deps.projects.lastGoodConfig(id),
      stateOf: (id) => deps.states.get(id),
      comments: () => deps.ctx.services.comments,
      canSignIn: (id) => this.canSignIn(id),
    });
  }

  /** Which of the project's roles can sign in (an email and a password saved); undefined when the accounts cannot be read. */
  private canSignIn(projectId: Id): ((role: string) => boolean) | undefined {
    try {
      const ready = new Set(listAccounts(this.deps.projects.lastGoodConfig(projectId), accountsFile(this.deps.ctx.home, projectId)).filter((a) => a.ready).map((a) => a.id));
      return (role) => ready.has(role);
    } catch {
      return undefined;
    }
  }

  private get db() {
    return this.deps.ctx.db;
  }

  // ------------------------------------------------------------ board and screens

  /**
   * The working board as the web app reads it: the last one until the database, the checkout's git state, the config or
   * the saved accounts change. Shared, so read only.
   */
  async sharedBoard(projectId: Id, viewer: Viewer): Promise<Board> {
    const project = this.deps.projects.get(projectId);
    const state = await this.deps.states.get(project.id).catch(() => null);
    let accounts = 0;
    try {
      accounts = statSync(accountsFile(this.deps.ctx.home, project.id)).mtimeMs;
    } catch {}
    const cfg = this.deps.projects.lastGoodConfig(project.id);
    const keyParts = [state?.at ?? null, state?.tree ?? null, state?.dirty ?? null, state?.quality ?? null, state ? state.inputs : null, cfg ? objectKey(cfg) : null, accounts];
    return this.memo.get(`${project.id} ${viewer.role === "owner" ? "" : JSON.stringify(viewer)}`, keyParts, BOARD_KEPT_MS, () => this.boardFor(project.id, {}, viewer));
  }

  board(projectId: Id, lens: { ref?: string; pageId?: Id; guest?: boolean } = {}): Promise<Board> {
    return this.boardFor(projectId, lens, null);
  }

  async boardFor(projectId: Id, lens: { ref?: string; pageId?: Id; guest?: boolean }, viewer: Viewer | null): Promise<Board> {
    const project = this.deps.projects.get(projectId);
    const resolved = await this.lensOf(project, lens);
    const guest = viewer?.role === "guest" || lens.guest === true;
    return this.assembler.assemble(project, resolved, { viewer, pageState: await this.worktreePageState(project, resolved, guest) });
  }

  /**
   * A page other than the base page shows its own captures (a ref is ignored there); else working or ref. A worktree
   * page's tip is its checkout's HEAD (the owner's branch moves there, not in a vibeboard worktree).
   */
  private async lensOf(project: Project, opts: { ref?: string; pageId?: Id }): Promise<Lens> {
    const page = opts.pageId ? this.capturedPage(project, opts.pageId) : null;
    if (page?.kind === "explore" && page.worktree) {
      const head = page.checkout && existsSync(page.checkout) ? (await this.deps.git.headAndBranch(page.checkout).catch(() => null))?.head : null;
      return { kind: "page", pageId: page.id, branch: page.branch, sha: head ?? null };
    }
    if (page) {
      const tip = await pageTip(this.deps.git, project.root, page).catch(() => null);
      return { kind: "page", pageId: page.id, branch: page.branch, sha: tip?.sha ?? null };
    }
    const ref = opts.ref;
    if (!ref || !ref.trim()) return { kind: "working" };
    let sha: string | null = null;
    try {
      sha = await this.deps.git.resolveRef(project.id, ref.trim());
    } catch {
      sha = null;
    }
    if (!sha) throw new HttpError(404, `Unknown ref "${ref}" in ${project.name}`, "unknown_ref");
    return { kind: "ref", ref: ref.trim(), sha };
  }

  /**
   * The git state of a worktree page's checkout (uncommitted edits included), for its staleness: computed on each of
   * the owner's reads (no watcher follows the owner's worktrees; git.state shares a computation with callers that
   * arrive meanwhile); a guest's read reuses one up to GUEST_PAGE_STATE_MS old. null for any other lens, or when the
   * worktree is gone or its state unknown.
   */
  private async worktreePageState(project: Project, lens: Lens, guest: boolean): Promise<GitState | null> {
    if (lens.kind !== "page") return null;
    let page: Page;
    try {
      page = this.deps.ctx.services.pages?.get(project.id, lens.pageId) as Page;
    } catch {
      return null;
    }
    if (!page || page.kind !== "explore" || !page.worktree || !page.checkout || !existsSync(page.checkout)) return null;
    const checkout = realpathOr(page.checkout);
    const known = this.pageStates.get(checkout);
    if (guest && known && Date.now() - known.at < GUEST_PAGE_STATE_MS) return known.state;
    const state = await this.deps.git.state(project.id, checkout).catch(() => null);
    if (!state || state.quality === "unknown") return null;
    this.pageStates.set(checkout, { state, at: Date.now() });
    return state;
  }

  /** The page whose own captures a board shows; null for the base page (its board is the working one). */
  private capturedPage(project: Project, pageId: Id): Page | null {
    const pages = this.deps.ctx.services.pages;
    if (!pages) throw new HttpError(503, "Pages are not available in this daemon.", "pages_unavailable");
    const page = pages.get(project.id, pageId);
    return page.base ? null : page;
  }

  screen(projectId: Id, screenId: string, opts: { pageId?: Id; ref?: string } = {}): Promise<ScreenDetail> {
    return this.screenFor(projectId, screenId, null, opts);
  }

  async screenFor(projectId: Id, screenId: string, viewer: Viewer | null, opts: { pageId?: Id; ref?: string } = {}): Promise<ScreenDetail> {
    const project = this.deps.projects.get(projectId);
    const id = this.resolveScreen(project.id, screenId);
    if (!id) throw new HttpError(404, `No screen "${screenId}" in ${project.name}`, "screen_not_found");
    const guest = viewer?.role === "guest";
    const lens = await this.lensOf(project, opts);
    const board = await this.assembler.assemble(project, lens, { only: new Set([id]), viewer, pageState: await this.worktreePageState(project, lens, guest) });
    let screen: BoardScreen | undefined = board.screens.find((s) => s.id === id);
    if (!screen) {
      const row = get<ScreenRow>(this.db, "SELECT * FROM screens WHERE project_id = ? AND id = ?", project.id, id) as ScreenRow;
      const owner = get<FlowRow>(this.db, "SELECT * FROM flows WHERE project_id = ? AND id = ?", project.id, row.flow_id);
      const variants = screenRoles(toScreen(row), owner ? toFlow(owner) : null, this.canSignIn(project.id));
      screen = { ...toScreen(row), current: null, versions: 0, badges: [], staleBecause: [], openComments: 0, candidates: [], devices: {}, ...(variants ? { variants } : {}) };
    }
    const view = (r: ShotRow) => {
      const shot = toShot(r, project.slug);
      return guest ? guestShot(shot) : shot;
    };
    const versions = all<ShotRow>(this.db, "SELECT * FROM shots WHERE project_id = ? AND screen_id = ? AND version IS NOT NULL ORDER BY version", project.id, id).map(view);
    const ids = this.screenIds(project.id, id);
    const pageShots =
      lens.kind === "page"
        ? all<ShotRow>(this.db, `SELECT * FROM shots WHERE project_id = ? AND page_id = ? AND tainted = 0 AND screen_id IN (${placeholders(ids.length)}) ORDER BY created_at, id`, project.id, lens.pageId, ...ids).map(view)
        : [];
    const ofDevice = (shots: Shot[], device: string) => shots.filter((shot) => shot.device === device);
    const devices: ScreenDetail["devices"] = {};
    for (const device of [...new Set([...Object.keys(screen.devices), ...versions.map((v) => v.device), ...pageShots.map((v) => v.device)])].filter((d) => d !== PRIMARY_DEVICE).sort()) {
      const known = screen.devices[device] ?? { current: null, candidates: [], stale: false };
      devices[device] = { current: known.current, candidates: known.candidates, stale: known.stale, versions: ofDevice(versions, device), pageShots: ofDevice(pageShots, device) };
    }
    return { ...screen, versions: ofDevice(versions, PRIMARY_DEVICE), pageShots: ofDevice(pageShots, PRIMARY_DEVICE), devices };
  }

  /** Canonical screen id for an id or an alias (renamed screens). */
  resolveScreen(projectId: Id, idOrAlias: string): string | null {
    const direct = get<{ id: string }>(this.db, "SELECT id FROM screens WHERE project_id = ? AND id = ?", projectId, idOrAlias);
    if (direct) return direct.id;
    const alias = get<{ id: string }>(this.db, "SELECT id FROM screens WHERE project_id = ? AND EXISTS (SELECT 1 FROM json_each(screens.aliases) WHERE value = ?)", projectId, idOrAlias);
    return alias?.id ?? null;
  }

  /** Every id a screen has had, for queries over shots and comments. */
  private screenIds(projectId: Id, id: string): string[] {
    const row = get<{ aliases: string }>(this.db, "SELECT aliases FROM screens WHERE project_id = ? AND id = ?", projectId, id);
    return [id, ...parseJson<string[]>(row?.aliases, [])];
  }

  // ------------------------------------------------------------ flows

  async syncFlows(projectId: Id, flows: DiscoveredFlow[], proposed?: { taskId: Id; flowIds: string[] }): Promise<Flow[]> {
    const project = this.deps.projects.get(projectId);
    const proposing = new Map(proposed ? proposed.flowIds.map((id) => [id, proposed.taskId] as const) : []);
    const result = syncFlowRows(this.db, project.id, project.root, this.deps.projects.lastGoodConfig(project.id), Array.isArray(flows) ? flows : [], proposing);
    if (result.changed) this.deps.changed(project, "flows");
    for (const r of result.renamedScreens) this.deps.ctx.log.info(`screen renamed: ${r.from} -> ${r.to}`, { project: project.slug });
    return this.flows(project.id);
  }

  flows(projectId: Id): Flow[] {
    const project = this.deps.projects.get(projectId);
    const config = this.deps.projects.lastGoodConfig(project.id);
    const appOrder = Object.keys(config?.apps ?? {});
    const rank = (app: string) => (appOrder.includes(app) ? appOrder.indexOf(app) : appOrder.length);
    return all<FlowRow>(this.db, "SELECT * FROM flows WHERE project_id = ? AND removed_at IS NULL ORDER BY ord, id", project.id)
      .map(toFlow)
      .sort((a, b) => rank(a.app) - rank(b.app) || a.order - b.order || a.id.localeCompare(b.id));
  }

  private flowRow(projectId: Id, flowId: string): FlowRow {
    const row = get<FlowRow>(this.db, "SELECT * FROM flows WHERE project_id = ? AND id = ?", projectId, flowId);
    if (!row) throw new HttpError(404, `No flow "${flowId}"`, "flow_not_found");
    return row;
  }

  updateFlow(projectId: Id, flowId: string, patch: Partial<Pick<Flow, "quarantined" | "health">>): Flow {
    const project = this.deps.projects.get(projectId);
    const row = this.flowRow(project.id, flowId);
    if (patch.quarantined !== undefined) {
      if (typeof patch.quarantined !== "boolean") throw new HttpError(400, "quarantined must be true or false");
      run(this.db, "UPDATE flows SET quarantined = ? WHERE project_id = ? AND id = ?", patch.quarantined ? 1 : 0, project.id, row.id);
    }
    if (patch.health !== undefined) {
      const health: FlowHealth = { ...DEFAULT_HEALTH, ...patch.health };
      run(this.db, "UPDATE flows SET health = ? WHERE project_id = ? AND id = ?", toJson(health), project.id, row.id);
    }
    const flow = toFlow(this.flowRow(project.id, row.id));
    this.deps.changed(project, "flow", flow.screenIds);
    return flow;
  }

  recordFailure(projectId: Id, flowId: string, failure: NonNullable<Flow["health"]["failure"]>): void {
    const project = this.deps.projects.get(projectId);
    const row = get<FlowRow>(this.db, "SELECT * FROM flows WHERE project_id = ? AND id = ?", project.id, flowId);
    if (!row) return;
    const health = toFlow(row).health;
    const next: FlowHealth = {
      ...health,
      lastStatus: "failed",
      lastRunAt: now(),
      consecutiveFailures: health.consecutiveFailures + 1,
      // A continuing failure keeps the commit it started at.
      failure: { ...failure, since: failure.since ?? health.failure?.since ?? null },
    };
    run(this.db, "UPDATE flows SET health = ? WHERE project_id = ? AND id = ?", toJson(next), project.id, flowId);
    this.deps.changed(project, "flow-failed", toFlow(row).screenIds);
  }

  setProposed(projectId: Id, flowIds: string[], taskId: Id | null): void {
    const project = this.deps.projects.get(projectId);
    if (!Array.isArray(flowIds) || flowIds.length === 0) return;
    run(this.db, `UPDATE flows SET proposed_by = ? WHERE project_id = ? AND id IN (${placeholders(flowIds.length)})`, taskId, project.id, ...flowIds);
    this.deps.changed(project, "proposed");
  }

  // ------------------------------------------------------------ role variants (roles.ts, role-merge.ts)

  rolePlan(projectId: Id, flowIds: string[]): Map<string, FlowRolePlan> {
    const project = this.deps.projects.get(projectId);
    const wanted = new Set(Array.isArray(flowIds) ? flowIds : []);
    const flows = all<FlowRow>(this.db, "SELECT * FROM flows WHERE project_id = ? AND removed_at IS NULL", project.id)
      .map(toFlow)
      .filter((f) => wanted.has(f.id) && baseRole(f) !== null);
    const plans = new Map<string, FlowRolePlan>();
    if (flows.length === 0) return plans;
    const screens = all<ScreenRow>(this.db, "SELECT * FROM screens WHERE project_id = ? AND removed_at IS NULL", project.id).map(toScreen);
    for (const flow of flows) {
      const plan = flowRolePlan(flow, screens.filter((s) => s.flowId === flow.id));
      if (plan) plans.set(flow.id, plan);
    }
    return plans;
  }

  setScreenRoles(projectId: Id, screenId: string, patch: { roles: string[] | null; primaryRole: string | null }): Screen {
    const project = this.deps.projects.get(projectId);
    const id = this.resolveScreen(project.id, screenId);
    if (!id) throw new HttpError(404, `No screen "${screenId}" in ${project.name}`, "screen_not_found");
    const screen = toScreen(get<ScreenRow>(this.db, "SELECT * FROM screens WHERE project_id = ? AND id = ?", project.id, id) as ScreenRow);
    const ownerRow = get<FlowRow>(this.db, "SELECT * FROM flows WHERE project_id = ? AND id = ?", project.id, screen.flowId);
    const owner = ownerRow ? toFlow(ownerRow) : null;
    const roles = patch?.roles ?? null;
    const primaryRole = patch?.primaryRole ?? null;
    if (roles !== null && (!Array.isArray(roles) || roles.length === 0 || roles.some((r) => typeof r !== "string"))) throw new HttpError(400, "roles must be a non-empty list of role ids, or null to follow the flow", "invalid_body");
    if (primaryRole !== null && typeof primaryRole !== "string") throw new HttpError(400, "primaryRole must be a role id or null", "invalid_body");
    const base = baseRole(owner);
    if (!base && (roles !== null || primaryRole !== null)) {
      throw new HttpError(400, `${screen.title} has no role variants: its flow ${owner ? "signs in as no single role" : "is gone"}`, "no_variants");
    }
    const ticks = roles === null ? null : [...new Set(roles)];
    if (base && ticks) {
      const known = new Set([base, ...this.accountIds(project, screen.app)]);
      const unknown = ticks.filter((r) => !known.has(r));
      if (unknown.length > 0) throw new HttpError(400, `Not a role of ${project.name}: ${unknown.join(", ")} (roles are its accounts)`, "unknown_role");
    }
    if (base && primaryRole !== null) {
      const allowed = new Set([base, ...(ticks ?? effectiveTicks({ roles: null }, owner))]);
      if (!allowed.has(primaryRole)) throw new HttpError(400, `The primary role must be one of the ticked roles (${[...allowed].join(", ")})`, "invalid_primary_role");
    }
    run(this.db, "UPDATE screens SET roles = ?, primary_role = ? WHERE project_id = ? AND id = ?", ticks === null ? null : toJson(ticks), primaryRole, project.id, id);
    this.deps.changed(project, "roles", [id]);
    return toScreen(get<ScreenRow>(this.db, "SELECT * FROM screens WHERE project_id = ? AND id = ?", project.id, id) as ScreenRow);
  }

  /** The project's account ids that sign in to `app` (an account names its apps, or none for all). */
  private accountIds(project: Project, app: string | null): string[] {
    try {
      return listAccounts(this.deps.projects.lastGoodConfig(project.id), accountsFile(this.deps.ctx.home, project.id))
        .filter((a) => app === null || a.apps.length === 0 || a.apps.includes(app))
        .map((a) => a.id);
    } catch (err) {
      throw new HttpError(409, `The accounts of ${project.name} cannot be read: ${(err as Error).message}`, "accounts_unreadable");
    }
  }

  roleMerges(projectId: Id): RoleMerge[] {
    const project = this.deps.projects.get(projectId);
    let roleIds: string[];
    try {
      roleIds = this.accountIds(project, null);
    } catch {
      return [];
    }
    const screens = all<ScreenRow>(this.db, "SELECT * FROM screens WHERE project_id = ? ORDER BY flow_id, ord, id", project.id).map(toScreen);
    const flows = all<FlowRow>(this.db, "SELECT * FROM flows WHERE project_id = ? AND removed_at IS NULL", project.id).map(toFlow);
    return roleMergeSuggestions(screens, flows, roleIds);
  }

  mergeRoleScreens(projectId: Id, merge: RoleMerge): { into: string; moved: { screenId: string; shots: number; comments: number }[] } {
    const project = this.deps.projects.get(projectId);
    const checked = checkMerge(merge);
    const outcome = mergeRoleRows(this.db, project.id, checked);
    if (!outcome) throw new HttpError(404, `Nothing to merge into "${checked.into}": no screen has that name and ${checked.members[0].screenId} is gone`, "screen_not_found");
    if (outcome.moved.length > 0) {
      const summary = outcome.moved.map((m) => `${m.screenId} (${m.shots} shot(s), ${m.comments} comment(s))`).join(", ");
      this.deps.ctx.log.info(`screens merged as role variants into ${outcome.into}: ${summary}`, { project: project.slug });
      this.deps.changed(project, "merge-roles", [outcome.into, ...outcome.moved.map((m) => m.screenId)]);
    }
    return outcome;
  }

  // ------------------------------------------------------------ shots

  private shotRow(shotId: Id): ShotRow {
    const row = get<ShotRow>(this.db, "SELECT * FROM shots WHERE id = ?", shotId);
    if (!row) throw new HttpError(404, `No shot "${shotId}"`, "shot_not_found");
    return row;
  }

  private slugOf(projectId: Id): string {
    return this.deps.projects.get(projectId).slug;
  }

  shot(shotId: Id): Shot {
    const row = this.shotRow(shotId);
    return toShot(row, this.slugOf(row.project_id));
  }

  shots(projectId: Id, filter: { taskId?: Id; runId?: Id; screenId?: string; device?: string; iteration?: number } = {}): Shot[] {
    const project = this.deps.projects.get(projectId);
    const where = ["project_id = ?"];
    const params: (string | number)[] = [project.id];
    if (filter.taskId) {
      where.push("task_id = ?");
      params.push(filter.taskId);
    }
    if (filter.runId) {
      where.push("run_id = ?");
      params.push(filter.runId);
    }
    if (filter.iteration !== undefined && filter.iteration !== null) {
      where.push("iteration = ?");
      params.push(filter.iteration);
    }
    if (filter.screenId) {
      const id = this.resolveScreen(project.id, filter.screenId);
      const ids = id ? this.screenIds(project.id, id) : [filter.screenId];
      where.push(`screen_id IN (${placeholders(ids.length)})`);
      params.push(...ids);
    }
    if (filter.device !== undefined) {
      where.push("device = ?");
      params.push(filter.device);
    }
    return all<ShotRow>(this.db, `SELECT * FROM shots WHERE ${where.join(" AND ")} ORDER BY created_at, id`, ...params).map((r) => toShot(r, project.slug));
  }

  setShotState(shotIds: Id[], state: Shot["state"]): void {
    if (!SHOT_STATES.includes(state)) throw new HttpError(400, `state must be one of ${SHOT_STATES.join(", ")}`);
    this.updateShots(shotIds, "UPDATE shots SET state = ? WHERE id IN", [state], "shots");
  }

  assignIteration(shotIds: Id[], taskId: Id, iteration: number, label: string): void {
    // Tainted shots never count as a try.
    this.updateShots(shotIds, "UPDATE shots SET kind = 'iteration', task_id = ?, iteration = ?, label = ? WHERE tainted = 0 AND id IN", [taskId, iteration, label], "try");
  }

  /** Shots a recapture replaced in their try go back to plain task captures. */
  unassignIteration(shotIds: Id[]): void {
    this.updateShots(shotIds, "UPDATE shots SET iteration = NULL, label = NULL WHERE id IN", [], "try");
  }

  private updateShots(shotIds: Id[], sqlPrefix: string, params: (string | number)[], reason: string): void {
    if (!Array.isArray(shotIds) || shotIds.length === 0) return;
    const rows = all<{ project_id: string; screen_id: string }>(this.db, `SELECT project_id, screen_id FROM shots WHERE id IN (${placeholders(shotIds.length)})`, ...shotIds);
    run(this.db, `${sqlPrefix} (${placeholders(shotIds.length)})`, ...params, ...shotIds);
    for (const projectId of new Set(rows.map((r) => r.project_id))) {
      this.deps.changed(this.deps.projects.get(projectId), reason, rows.filter((r) => r.project_id === projectId).map((r) => r.screen_id));
    }
  }

  markIntended(shotId: Id, intended: boolean): Shot {
    if (typeof intended !== "boolean") throw new HttpError(400, "intended must be true or false");
    const row = this.shotRow(shotId);
    run(this.db, "UPDATE shots SET intended = ? WHERE id = ?", intended ? 1 : 0, row.id);
    const project = this.deps.projects.get(row.project_id);
    this.deps.changed(project, "intended", [row.screen_id]);
    return this.shot(row.id);
  }

  async compare(a: Id, b: Id): Promise<{ percent: number; url: string; width: number; height: number }> {
    const ra = this.shotRow(a);
    const rb = this.shotRow(b);
    if (ra.project_id !== rb.project_id) throw new HttpError(400, "Both shots must belong to the same project", "different_projects");
    const project = this.deps.projects.get(ra.project_id);
    const config = this.deps.projects.lastGoodConfig(project.id);
    const masks = ra.screen_id === rb.screen_id && ra.device === rb.device ? this.masks(config, ra.screen_id, ra.device) : [];
    const name = `${ra.id}-${rb.id}`;
    const result = await this.deps.images.diffImage(project.id, name, ra.image_hash, rb.image_hash, { threshold: this.diffSettings(config).threshold, masks });
    return { ...result, url: `/api/p/${encodeURIComponent(project.slug)}/diffs/${name}.png` };
  }

  imagePath(projectId: Id, hash: string): string {
    return this.deps.images.imagePath(projectId, hash);
  }

  storeImage(projectId: Id, png: Buffer): Promise<{ hash: string; width: number; height: number }> {
    return this.deps.images.store(projectId, png);
  }

  mapPath(projectId: Id, hash: string): string {
    return this.deps.maps.path(projectId, hash);
  }

  /** Drop the cached git state of the main checkout (the code editor just saved a file): the next read recomputes it. */
  invalidateState(projectId: Id): void {
    this.deps.states.invalidate(projectId);
  }

  savePositions(projectId: Id, positions: Record<string, { x: number; y: number } | null>): void {
    const project = this.deps.projects.get(projectId);
    if (!positions || typeof positions !== "object") throw new HttpError(400, "positions must map screen ids to {x, y} or null");
    const moved: string[] = [];
    tx(this.db, () => {
      for (const [screenId, pos] of Object.entries(positions)) {
        const id = this.resolveScreen(project.id, screenId);
        if (!id) continue;
        if (pos === null) run(this.db, "UPDATE screens SET pos_x = NULL, pos_y = NULL WHERE project_id = ? AND id = ?", project.id, id);
        else if (Number.isFinite(pos?.x) && Number.isFinite(pos?.y)) run(this.db, "UPDATE screens SET pos_x = ?, pos_y = ? WHERE project_id = ? AND id = ?", Math.round(pos.x), Math.round(pos.y), project.id, id);
        else throw new HttpError(400, `position of ${screenId} must be {x, y} numbers or null`);
        moved.push(id);
      }
    });
    if (moved.length > 0) this.deps.changed(project, "positions");
  }

  // ------------------------------------------------------------ ingest

  ingest(input: IngestInput): Promise<IngestResult> {
    // One ingest at a time per project: version numbers and "current" are read then written.
    const previous = this.ingests.get(input.projectId) ?? Promise.resolve();
    const next = previous.catch(() => undefined).then(() => this.ingestNow(input));
    this.ingests.set(input.projectId, next);
    next.finally(() => {
      if (this.ingests.get(input.projectId) === next) this.ingests.delete(input.projectId);
    }).catch(() => undefined);
    return next;
  }

  private async ingestNow(input: IngestInput): Promise<IngestResult> {
    const project = this.deps.projects.get(input.projectId);
    const config = this.deps.projects.lastGoodConfig(project.id);
    const diff = this.diffSettings(config);
    const checkout = realpathOr(input.git.checkout || project.root);
    const known = input.git.quality !== "unknown";
    // An explore page's captures are its own: never versions (and never a task's).
    const pageId = input.pageId && !input.taskId ? input.pageId : null;
    // Versions come only from the main checkout, untainted and outside any task.
    const baseline = !pageId && !input.taskId && !input.tainted && checkout === project.root;
    const committedAs = known && !input.git.dirty ? input.git.head : null;
    const gitInfo: Shot["git"] = {
      checkout,
      head: input.git.head,
      // A page worktree is detached: its shots are on the page's branch.
      branch: input.branchAs ?? input.git.branch,
      tree: input.git.tree,
      dirty: input.git.dirty || !known,
      inputsKey: input.git.inputs?.[input.app] ?? null,
      committedAs,
    };
    const flowId = input.flowId || input.app;
    this.ensureFlow(project, flowId, input.app);
    // A role variant run (another role's credentials under the flow's own env names) records under that role's keys.
    const variantRole = this.variantRoleOf(project.id, flowId, input.role);
    const result: IngestResult = { shots: [], newVersions: 0, flaky: [] };
    const touched: string[] = [];
    const unexpected: { screenId: string; device: string; version: number }[] = [];
    const mapped: { screenId: string; map: StoredMap }[] = [];
    const passedThrough: string[] = [];
    let mapOpts: { secrets: string[]; productionData: boolean } | null = null;
    // Element maps feed routes and links (the frontier, step links) whoever owns the screen; a tainted run's do not.
    const noteMap = async (screenId: string, mapPath: string | undefined): Promise<StoredMap | null> => {
      if (!mapPath) return null;
      mapOpts ??= this.mapOptions(project, config);
      const map = await this.storeMap(project, mapPath, mapOpts, input.runId);
      if (map && !input.tainted) {
        if (this.fillRoute(project.id, screenId, map.url)) touched.push(screenId);
        mapped.push({ screenId, map });
      }
      return map;
    };

    for (const file of input.files) {
      const name = config?.screens?.map?.[file.name] ?? file.name;
      const known = this.resolveScreen(project.id, name);
      if (known && !this.recordsShot(project.id, flowId, known, baseline || pageId !== null)) {
        // A screen another flow owns, shot on this flow's way: it proves the way works and its links count, but its
        // pixels are the owner's to record (not even the image is kept).
        await noteMap(this.ensureScreen(project, config, input.app, flowId, name), file.mapPath);
        passedThrough.push(known);
        continue;
      }
      let png: Buffer;
      try {
        png = await readFile(file.path);
      } catch (err) {
        this.deps.ctx.log.warn(`ingest: cannot read ${basename(file.path)}`, { runId: input.runId, error: (err as Error).message });
        continue;
      }
      let stored: { hash: string; width: number; height: number };
      try {
        stored = await this.deps.images.store(project.id, png);
      } catch (err) {
        this.deps.ctx.log.warn(`ingest: ${file.name} is not a PNG`, { runId: input.runId, error: (err as Error).message });
        continue;
      }
      const screenId = this.ensureScreen(project, config, input.app, flowId, name);
      const device = variantDevice(typeof file.device === "string" ? file.device.trim() : PRIMARY_DEVICE, variantRole);
      const access: "none" | null = file.access === "none" ? "none" : null;
      touched.push(screenId);
      const map = await noteMap(screenId, file.mapPath);
      const at = now();
      const base = {
        projectId: project.id,
        screenId,
        app: input.app,
        runId: input.runId,
        imageHash: stored.hash,
        width: stored.width,
        height: stored.height,
        git: gitInfo,
        createdAt: at,
        confirmedAt: at,
        mapHash: map?.hash ?? null,
        urlPath: map?.url ?? null,
        captureKey: file.captureKey ?? null,
        device,
        capture: file.capture ?? map?.capture ?? null,
        access,
      };

      if (pageId) {
        const id = await this.insertPageShot(project, config, pageId, base, input.tainted);
        result.shots.push(this.shot(id));
        continue;
      }

      if (!baseline) {
        const id = newId("sht");
        insertShot(this.db, {
          ...base,
          id,
          version: null,
          kind: input.taskId ? "iteration" : "baseline",
          state: input.tainted ? "superseded" : "candidate",
          tainted: input.tainted,
          flaky: false,
          taskId: input.taskId,
          iteration: null,
          label: null,
          diffFromPrev: null,
          unexpected: false,
        });
        result.shots.push(this.shot(id));
        continue;
      }

      // Compared with the current version of the same device: each device has a history of its own.
      const picked = (await this.assembler.currentShots(project, { kind: "working" }, input.git, new Set([screenId]))).get(screenId)?.get(device) ?? null;
      const current = picked?.row ?? null;
      let percent: number | null = null;
      if (current) {
        percent = current.image_hash === stored.hash ? 0 : await this.deps.images.diffPercent(project.id, current.image_hash, stored.hash, { threshold: diff.threshold, masks: this.masks(config, screenId, device) });
      }
      // A role that could reach the screen and now cannot (or the other way round) is a change whatever the pixels:
      // never a confirmation, never noise.
      const flipped = current !== null && (current.access === "none") !== (access === "none");
      if (current && !flipped && percent !== null && percent <= diff.minChangedPercent) {
        const sameBranch = current.branch === gitInfo.branch;
        // The confirming run's element map is the fresher one (and the version may have none yet), and so is its
        // capture geometry. The same pixels under other capture settings: the version now stands for these settings.
        run(
          this.db,
          "UPDATE shots SET confirmed_at = ?, committed_as = COALESCE(committed_as, ?), confirmed_tree = ?, confirmed_inputs_key = ?, map_hash = COALESCE(?, map_hash), url = COALESCE(?, url), capture_key = ? WHERE id = ?",
          at,
          sameBranch ? committedAs : null,
          gitInfo.tree,
          gitInfo.inputsKey ?? null,
          base.mapHash,
          base.urlPath,
          base.captureKey,
          current.id,
        );
        if (base.capture) {
          const c = base.capture;
          run(this.db, "UPDATE shots SET viewport_w = ?, viewport_h = ?, dpr = ?, fold_y = ?, cut = ?, hidden_count = ? WHERE id = ?", c.viewport.w, c.viewport.h, c.dpr, c.fold, c.cut, c.hidden, current.id);
        }
        result.shots.push(this.shot(current.id));
        continue;
      }
      // Flaky: the pixels moved while nothing they depend on did (the app's inputs, the capture settings).
      if (current && !flipped && gitInfo.inputsKey && current.inputs_key === gitInfo.inputsKey && sameCaptureKey(current.capture_key, base.captureKey)) {
        const id = newId("sht");
        insertShot(this.db, { ...base, id, version: null, kind: "baseline", state: "superseded", tainted: false, flaky: true, taskId: null, iteration: null, label: null, diffFromPrev: percent === null ? null : round2(percent), unexpected: false });
        result.shots.push(this.shot(id));
        result.flaky.push(screenId);
        continue;
      }
      const isUnexpected = input.trigger === "commit" && current !== null && !this.taskTouched(project.id, screenId, current.created_at);
      const id = newId("sht");
      const version = tx(this.db, () => {
        const v = this.nextVersion(project.id, screenId, device);
        run(this.db, "UPDATE shots SET state = 'superseded' WHERE project_id = ? AND screen_id = ? AND device = ? AND state = 'current' AND version IS NOT NULL AND branch IS ?", project.id, screenId, device, gitInfo.branch);
        insertShot(this.db, {
          ...base,
          id,
          version: v,
          kind: "baseline",
          state: "current",
          tainted: false,
          flaky: false,
          taskId: null,
          iteration: null,
          label: null,
          diffFromPrev: percent === null ? null : round2(percent),
          unexpected: isUnexpected,
        });
        return v;
      });
      result.newVersions += 1;
      if (isUnexpected) unexpected.push({ screenId, device, version });
      result.shots.push(this.shot(id));
    }

    if (touched.length > 0) this.deps.changed(project, result.newVersions > 0 ? "versions" : "shots", [...new Set(touched)]);
    if (unexpected.length > 0) this.notifyUnexpected(project, unexpected);
    if (mapped.length > 0 && (pageId || baseline || this.isExploreTask(input.taskId))) this.noteLinks(project, pageId, input.app, flowId, mapped, variantRole);
    if (passedThrough.length > 0) {
      const screens = [...new Set(passedThrough)];
      this.deps.ctx.log.debug(`ingest: ${passedThrough.length} shot(s) of ${flowId} not recorded: their screens belong to other flows`, { project: project.slug, runId: input.runId, screens });
      result.passedThrough = screens;
    }
    return result;
  }

  /**
   * Whether the running flow records its shot of an existing screen (ownership: docs/plans/screen-flows-and-store.md,
   * decision 3). The screen's owner always does, and so does any flow while the owner does not capture the screen:
   * it is gone (removed, or never known), quarantined (captures of the screen run another flow that takes it, see
   * flowForScreen) or an imported lane (no file to run). A flow that targets the screen without owning it (a proposed
   * flow, a duplicate target) records only shots that never become the board's (`versioned` false: tries and other
   * checkouts' captures), so the owner can review them; its versions and page shots would compete with the owner's.
   * Any other shot is a pass-through.
   */
  private recordsShot(projectId: Id, flowId: string, screenId: string, versioned: boolean): boolean {
    const owner = get<{ flow_id: string; captures: number }>(
      this.db,
      `SELECT s.flow_id, EXISTS (SELECT 1 FROM flows f WHERE f.project_id = s.project_id AND f.id = s.flow_id AND f.removed_at IS NULL AND f.quarantined = 0) AS captures
       FROM screens s WHERE s.project_id = ? AND s.id = ?`,
      projectId,
      screenId,
    );
    if (!owner || owner.flow_id === flowId || !owner.captures || owner.flow_id.startsWith(IMPORTED_FLOW_PREFIX)) return true;
    if (versioned) return false;
    const target = get<{ target_screen: string | null }>(this.db, "SELECT target_screen FROM flows WHERE project_id = ? AND id = ?", projectId, flowId)?.target_screen;
    // The target is read from the flow file: it may still name the screen by an id it was renamed from.
    return Boolean(target) && this.resolveScreen(projectId, target as string) === screenId;
  }

  /** A page shot: current on its page (that screen's previous one there is superseded), with no version. */
  private async insertPageShot(project: Project, config: VibeBoardConfig | null, pageId: Id, base: Omit<NewShot, "id" | "version" | "kind" | "state" | "tainted" | "flaky" | "taskId" | "iteration" | "label" | "diffFromPrev" | "unexpected">, tainted: boolean): Promise<Id> {
    const lens: Lens = { kind: "page", pageId, branch: null, sha: null };
    const device = base.device ?? PRIMARY_DEVICE;
    const previous = (await this.assembler.currentShots(project, lens, null, new Set([base.screenId]))).get(base.screenId)?.get(device)?.row ?? null;
    let percent: number | null = null;
    if (previous) {
      percent = previous.image_hash === base.imageHash ? 0 : await this.deps.images.diffPercent(project.id, previous.image_hash, base.imageHash, { threshold: this.diffSettings(config).threshold, masks: this.masks(config, base.screenId, device) });
    }
    const id = newId("sht");
    tx(this.db, () => {
      // Tainted captures are kept for viewing only: the page keeps its current shot (of that device).
      if (!tainted) run(this.db, "UPDATE shots SET state = 'superseded' WHERE project_id = ? AND page_id = ? AND screen_id = ? AND device = ? AND state = 'current'", project.id, pageId, base.screenId, device);
      insertShot(this.db, {
        ...base,
        id,
        version: null,
        kind: "baseline",
        state: tainted ? "superseded" : "current",
        tainted,
        flaky: false,
        taskId: null,
        iteration: null,
        label: null,
        diffFromPrev: percent === null ? null : round2(percent),
        unexpected: false,
        pageId,
      });
    });
    return id;
  }

  // ------------------------------------------------------------ element maps

  /** What storing a project's maps needs: the sign-in passwords to redact and whether its data is production data. */
  private mapOptions(project: Project, config: VibeBoardConfig | null): { secrets: string[]; productionData: boolean } {
    let secrets: string[] = [];
    try {
      secrets = accountEnv(config, accountsFile(this.deps.ctx.home, project.id)).secrets;
    } catch {
      // A broken accounts file: the run reported it already.
    }
    let productionData = false;
    try {
      productionData = isProductionData(this.deps.ctx.services.setup?.get(project.id));
    } catch {
      productionData = false;
    }
    return { secrets, productionData };
  }

  /** A run's element map, stored; null when it cannot be (the shot is kept without one). */
  private async storeMap(project: Project, jsonPath: string, opts: { secrets: string[]; productionData: boolean }, runId: Id): Promise<StoredMap | null> {
    try {
      return await this.deps.maps.store(project.id, jsonPath, opts);
    } catch (err) {
      this.deps.ctx.log.warn(`ingest: element map ${basename(jsonPath)} not stored`, { runId, error: (err as Error).message });
      return null;
    }
  }

  /** A screen with no route gets the path its shot was taken at, normalized (ids as ":id"); true when it did. */
  private fillRoute(projectId: Id, screenId: string, url: string | null): boolean {
    if (!url) return false;
    const filled = this.db.prepare("UPDATE screens SET route = ? WHERE project_id = ? AND id = ? AND (route IS NULL OR route = '')").run(normalizeRoute(url), projectId, screenId);
    return Number(filled.changes) > 0;
  }

  private isExploreTask(taskId: Id | null): boolean {
    if (!taskId) return false;
    try {
      return this.deps.ctx.services.tasks?.get(taskId).kind === "explore";
    } catch {
      return false;
    }
  }

  /** Links on the captured screens' maps go to the pages module (frontier candidates), with the flow's roles. */
  private noteLinks(project: Project, pageId: Id | null, app: string, flowId: string, mapped: { screenId: string; map: StoredMap }[], variantRole: string | null): void {
    const pages = this.deps.ctx.services.pages;
    if (!pages) return;
    // A variant run's links are what its role can reach.
    const roles = variantRole ? [variantRole] : parseJson<string[]>(get<{ roles: string }>(this.db, "SELECT roles FROM flows WHERE project_id = ? AND id = ?", project.id, flowId)?.roles, []);
    for (const { screenId, map } of mapped) {
      if (map.links.length === 0) continue;
      try {
        pages.noteLinks(project.id, { pageId, app, screenId, route: map.url ? normalizeRoute(map.url) : null, links: map.links, roles });
      } catch (err) {
        this.deps.ctx.log.warn("ingest: links of an element map not noted", { project: project.slug, screenId, error: (err as Error).message });
        return;
      }
    }
  }

  /** A task touched a screen when it answered a comment on it, worked on its flow, or captured it. */
  private taskTouched(projectId: Id, screenId: string, since: string): boolean {
    const ids = this.screenIds(projectId, screenId);
    const flows = all<{ id: string }>(this.db, "SELECT id FROM flows WHERE project_id = ? AND EXISTS (SELECT 1 FROM json_each(flows.screen_ids) WHERE value = ?)", projectId, screenId).map((r) => r.id);
    const row = get<{ one: number }>(
      this.db,
      `SELECT 1 AS one FROM tasks t WHERE t.project_id = ? AND t.state NOT IN ('discarded', 'failed') AND t.updated_at >= ? AND (
         ${flows.length > 0 ? `t.flow_id IN (${placeholders(flows.length)}) OR` : ""}
         EXISTS (SELECT 1 FROM task_comments tc JOIN comments c ON c.id = tc.comment_id WHERE tc.task_id = t.id AND c.screen_id IN (${placeholders(ids.length)}))
         OR EXISTS (SELECT 1 FROM shots s WHERE s.task_id = t.id AND s.screen_id IN (${placeholders(ids.length)})))
       LIMIT 1`,
      projectId,
      since,
      ...flows,
      ...ids,
      ...ids,
    );
    return Boolean(row);
  }

  private notifyUnexpected(project: Project, changes: { screenId: string; device: string; version: number }[]): void {
    const notify = this.deps.ctx.services.notify;
    if (!notify) return;
    const first = changes[0];
    const titles = changes.map((c) => get<{ title: string }>(this.db, "SELECT title FROM screens WHERE project_id = ? AND id = ?", project.id, c.screenId)?.title ?? c.screenId);
    try {
      notify.notify({
        projectId: project.id,
        kind: "unexpected-change",
        title: changes.length === 1 ? `${titles[0]} changed unexpectedly` : `${changes.length} screens changed unexpectedly`,
        body: `${titles.slice(0, 5).join(", ")}${titles.length > 5 ? "…" : ""} changed on a commit recapture with no task asking for it. Mark it intended or send it to T3 as a regression.`,
        link: this.versionLink(project, first),
      });
    } catch (err) {
      this.deps.ctx.log.warn("could not notify an unexpected change", { error: (err as Error).message });
    }
  }

  /**
   * A board link to a screen's version on a key. Without ?device= the viewer opens the key a card shows first, which
   * is not "" when the screen's primary role is not its flow's own: then "" is spelled "@<base>" (as keyParam in
   * web/src/board/variants.ts), so the link opens the version it names.
   */
  private versionLink(project: Project, at: { screenId: string; device: string; version: number }): string {
    let device = at.device;
    if (!device) {
      const row = get<ScreenRow>(this.db, "SELECT * FROM screens WHERE project_id = ? AND id = ?", project.id, at.screenId);
      const owner = row ? get<FlowRow>(this.db, "SELECT * FROM flows WHERE project_id = ? AND id = ?", project.id, row.flow_id) : undefined;
      const variants = row ? screenRoles(toScreen(row), owner ? toFlow(owner) : null, this.canSignIn(project.id)) : null;
      if (variants && variants.primary !== variants.base) device = variantKey("", variants.base);
    }
    return `/p/${encodeURIComponent(project.slug)}/board?screen=${encodeURIComponent(at.screenId)}&v=${at.version}${device ? `&device=${encodeURIComponent(device)}` : ""}`;
  }

  /**
   * The role a variant run signed in as, when it is not the flow's own: null for a run as the base role (or with no
   * role given), whose shots keep plain device keys. A flow with no single role has no base, so any role given is
   * kept apart from its plain history.
   */
  private variantRoleOf(projectId: Id, flowId: string, role: string | null | undefined): string | null {
    const id = typeof role === "string" ? role.trim().toLowerCase() : "";
    if (!id) return null;
    if (!ROLE_ID.test(id)) {
      this.deps.ctx.log.warn(`ingest: "${id}" is not a role id; the shots are kept as the flow's own role's`, { flowId });
      return null;
    }
    const row = get<{ roles: string }>(this.db, "SELECT roles FROM flows WHERE project_id = ? AND id = ?", projectId, flowId);
    return id === baseRole({ roles: parseJson<string[]>(row?.roles, []) }) ? null : id;
  }

  /** The run's flow, created when discovery has not reported it (e.g. a custom runner's flow name). */
  private ensureFlow(project: Project, flowId: string, app: string): void {
    if (!flowId) return;
    const exists = get<{ id: string }>(this.db, "SELECT id FROM flows WHERE project_id = ? AND id = ?", project.id, flowId);
    if (exists) return;
    const ord = (get<{ n: number }>(this.db, "SELECT COUNT(*) AS n FROM flows WHERE project_id = ? AND app = ?", project.id, app)?.n ?? 0) as number;
    const name = titleFromId(basename(flowId).replace(/\.(spec|test)?\.?[^.]+$/, ""));
    run(
      this.db,
      `INSERT INTO flows (project_id, id, app, path, name, watch, proposed_by, ord, quarantined, health, screen_ids, added_at, removed_at)
       VALUES (?, ?, ?, ?, ?, '[]', NULL, ?, 0, ?, '[]', ?, NULL)`,
      project.id,
      flowId,
      app,
      flowId,
      name,
      ord,
      toJson(DEFAULT_HEALTH),
      now(),
    );
  }

  /** The canonical screen for a screenshot name, created in the run's lane when new. */
  private ensureScreen(project: Project, config: VibeBoardConfig | null, app: string, flowId: string, name: string): string {
    const existing = this.resolveScreen(project.id, name);
    if (existing) {
      run(this.db, "UPDATE screens SET removed_at = NULL WHERE project_id = ? AND id = ? AND removed_at IS NOT NULL", project.id, existing);
      this.addToFlow(project.id, flowId, existing);
      return existing;
    }
    const ord = (get<{ n: number }>(this.db, "SELECT COUNT(*) AS n FROM screens WHERE project_id = ? AND flow_id = ?", project.id, flowId)?.n ?? 0) as number;
    run(
      this.db,
      `INSERT INTO screens (project_id, id, title, app, aliases, flow_id, ord, route, pos_x, pos_y, version_seq, first_seen_at, removed_at)
       VALUES (?, ?, ?, ?, '[]', ?, ?, ?, NULL, NULL, 0, ?, NULL)`,
      project.id,
      name,
      config?.screens?.titles?.[name] ?? titleFromId(name),
      app,
      flowId,
      ord,
      config?.screens?.routes?.[name] ?? null,
      now(),
    );
    this.addToFlow(project.id, flowId, name);
    return name;
  }

  private addToFlow(projectId: Id, flowId: string, screenId: string): void {
    const row = get<{ screen_ids: string }>(this.db, "SELECT screen_ids FROM flows WHERE project_id = ? AND id = ?", projectId, flowId);
    if (!row) return;
    const ids = parseJson<string[]>(row.screen_ids, []);
    if (ids.includes(screenId)) return;
    run(this.db, "UPDATE flows SET screen_ids = ? WHERE project_id = ? AND id = ?", toJson([...ids, screenId]), projectId, flowId);
  }

  /**
   * The diff masks of a screen on a device: `screens.masks[<screen>]` for the primary device, `<screen>@<device>`
   * for another one (rects are % of the image, so the primary device's do not line up on another device).
   */
  private masks(config: VibeBoardConfig | null, screenId: string, key: string): MaskRect[] {
    // A role variant lays the screen out on its device's geometry: that device's masks.
    const device = deviceOf(key);
    const rects = config?.screens?.masks?.[device === PRIMARY_DEVICE ? screenId : `${screenId}@${device}`];
    return Array.isArray(rects) ? rects : [];
  }

  /**
   * The next version number of a screen on a device, recorded as given: screens.version_seq counts the primary
   * device's, device_seqs the others'. Never one a shot already has (imports number versions themselves).
   */
  private nextVersion(projectId: Id, screenId: string, device: string): number {
    const row = get<{ version_seq: number; device_seqs: string }>(this.db, "SELECT version_seq, device_seqs FROM screens WHERE project_id = ? AND id = ?", projectId, screenId);
    const seqs = parseJson<Record<string, number>>(row?.device_seqs, {});
    const given = device === PRIMARY_DEVICE ? (row?.version_seq ?? 0) : (seqs[device] ?? 0);
    const taken = get<{ v: number | null }>(this.db, "SELECT MAX(version) AS v FROM shots WHERE project_id = ? AND screen_id = ? AND device = ?", projectId, screenId, device)?.v ?? 0;
    const v = Math.max(given, taken) + 1;
    if (device === PRIMARY_DEVICE) run(this.db, "UPDATE screens SET version_seq = ? WHERE project_id = ? AND id = ?", v, projectId, screenId);
    else run(this.db, "UPDATE screens SET device_seqs = ? WHERE project_id = ? AND id = ?", toJson({ ...seqs, [device]: v }), projectId, screenId);
    return v;
  }

  diffSettings(config: VibeBoardConfig | null): { threshold: number; minChangedPercent: number } {
    let machine: { threshold?: number; minChangedPercent?: number } = {};
    try {
      machine = this.deps.ctx.services.settings?.get().diff ?? {};
    } catch {
      machine = {};
    }
    return {
      threshold: config?.diff?.threshold ?? machine.threshold ?? DEFAULT_DIFF.threshold,
      minChangedPercent: config?.diff?.minChangedPercent ?? machine.minChangedPercent ?? DEFAULT_DIFF.minChangedPercent,
    };
  }

  // ------------------------------------------------------------ helpers for the git service and the watcher

  /**
   * Screens whose app inputs or flow watch globs cover any of `files`, and the screens a flow owns when its file or a
   * subflow or helper it runs is one of them (the board's staleness, lens.ts). By default a submodule's path counts
   * when the globs reach inside it (`libs/ui` for `libs/ui/**`: globs.ts pathMatcher with the main checkout's submodules).
   */
  affectedScreens(projectId: Id, files: string[], matches?: (path: string, globs: readonly string[]) => boolean): string[] {
    if (files.length === 0) return [];
    return this.screenMatcher(projectId, matches ?? this.pathMatcherOf(projectId))(files);
  }

  /** affectedScreens of each file alone, in order: the config, flows and screens are read once (the Git panel's per-file screens). */
  affectedScreensEach(projectId: Id, files: string[], matches?: (path: string, globs: readonly string[]) => boolean): string[][] {
    if (files.length === 0) return [];
    const match = this.screenMatcher(projectId, matches ?? this.pathMatcherOf(projectId));
    return files.map((file) => match([file]));
  }

  /** matchesAny, with the main checkout's submodule paths matched as folders (coversPath). */
  private pathMatcherOf(projectId: Id): (path: string, globs: readonly string[]) => boolean {
    return pathMatcher(this.deps.git.knownSubmodules(this.deps.projects.get(projectId).root));
  }

  /** What affectedScreens answers, for any set of files, over one read of the project's apps, flows and screens. */
  private screenMatcher(projectId: Id, matches: (path: string, globs: readonly string[]) => boolean): (files: string[]) => string[] {
    const config = this.deps.projects.lastGoodConfig(projectId);
    const flows = this.flows(projectId);
    const apps = Object.entries(config?.apps ?? {}).map(([appId, app]) => ({ appId, globs: [...(app.inputs ?? []), ...(app.envFiles ?? [])] }));
    const screens = all<{ id: string; app: string; flow_id: string }>(this.db, "SELECT id, app, flow_id FROM screens WHERE project_id = ? AND removed_at IS NULL", projectId);
    const owned = this.ownedScreens(screens);
    return (files) => {
      const affected = new Set<string>();
      const appsHit = new Set<string>();
      for (const { appId, globs } of apps) {
        if (files.some((f) => matches(f, globs))) appsHit.add(appId);
      }
      for (const flow of flows) {
        const hit = appsHit.has(flow.app) || (flow.watch.length > 0 && files.some((f) => matches(f, flow.watch)));
        if (hit) for (const id of flow.screenIds) affected.add(id);
        const own = ownFlowGlobs(flow);
        if (own.length > 0 && files.some((f) => matches(f, own))) for (const id of owned.get(flow.id) ?? []) affected.add(id);
      }
      for (const row of screens) {
        if (appsHit.has(row.app)) affected.add(row.id);
      }
      return [...affected];
    };
  }

  /** The screens each flow owns, from screen rows. */
  private ownedScreens(screens: { id: string; flow_id: string }[]): Map<string, string[]> {
    const owned = new Map<string, string[]>();
    for (const s of screens) {
      const ids = owned.get(s.flow_id);
      if (ids) ids.push(s.id);
      else owned.set(s.flow_id, [s.id]);
    }
    return owned;
  }

  /**
   * Each changed file counts at the first level that finds screens for it: components (the source
   * files of the elements on a screen's current element map and of the app components around them),
   * routes (route files against screens.route), flows (a flow's watch globs, or its own file, subflows and helpers
   * for the screens it owns). `precision` is the coarsest level used.
   * With nothing found that way, the screens of the apps whose inputs the files touch are returned
   * as precision "app": a suggestion only, never a default scope.
   */
  scopeFor(projectId: Id, files: string[]): { screens: string[]; precision: ScopePrecision } {
    const project = this.deps.projects.get(projectId);
    const changed = [...new Set((Array.isArray(files) ? files : []).filter((f) => typeof f === "string" && f.trim()))];
    const screens = all<{ id: string; route: string | null; flow_id: string }>(this.db, "SELECT id, route, flow_id FROM screens WHERE project_id = ? AND removed_at IS NULL ORDER BY app, flow_id, ord, id", project.id);
    const known = new Set(screens.map((s) => s.id));
    const owned = this.ownedScreens(screens);
    const sources = this.mapSources(project);
    const flows = this.flows(project.id).filter((f) => !f.removedAt);
    const matches = this.pathMatcherOf(project.id);
    const byFlow = (file: string): string[] =>
      flows.flatMap((f) => [...(f.watch.length > 0 && matches(file, f.watch) ? f.screenIds.filter((id) => known.has(id)) : []), ...(matches(file, ownFlowGlobs(f)) ? (owned.get(f.id) ?? []) : [])]);
    const hit = new Set<string>();
    let level = -1;
    for (const file of changed) {
      const route = routeOfFile(file);
      // In SCOPE_LEVELS order.
      const finders: (() => string[])[] = [
        () => screens.filter((s) => (sources.get(s.id) ?? []).some((src) => sameFile(src, file))).map((s) => s.id),
        () => (route ? screens.filter((s) => s.route && routeMatches(route, normalizeRoute(s.route))).map((s) => s.id) : []),
        () => byFlow(file),
      ];
      for (const [at, find] of finders.entries()) {
        const ids = find();
        if (ids.length === 0) continue;
        for (const id of ids) hit.add(id);
        level = Math.max(level, at);
        break;
      }
    }
    if (level >= 0) return { screens: screens.map((s) => s.id).filter((id) => hit.has(id)), precision: SCOPE_LEVELS[level] };
    return { screens: this.affectedScreens(project.id, changed), precision: "app" };
  }

  /** Source files of the elements and app components on each screen's current element maps (each device's newest current version's). */
  private mapSources(project: Project): Map<string, string[]> {
    const rows = all<{ screen_id: string; device: string; map_hash: string }>(
      this.db,
      "SELECT screen_id, device, map_hash FROM shots WHERE project_id = ? AND state = 'current' AND version IS NOT NULL AND tainted = 0 AND map_hash IS NOT NULL ORDER BY version DESC",
      project.id,
    );
    const seen = new Set<string>();
    const out = new Map<string, string[]>();
    for (const r of rows) {
      const key = `${r.screen_id}\n${r.device}`;
      if (seen.has(key)) continue;
      seen.add(key);
      out.set(r.screen_id, [...new Set([...(out.get(r.screen_id) ?? []), ...this.sourcesOf(project, r.map_hash)])]);
    }
    return out;
  }

  private sourcesOf(project: Project, hash: string): string[] {
    const cached = this.mapSourceCache.get(hash);
    if (cached) return cached;
    let map: ElementMap | null = null;
    try {
      map = JSON.parse(readFileSync(this.deps.maps.path(project.id, hash), "utf8")) as ElementMap;
    } catch {
      map = null;
    }
    // The elements' own files, and the files of every app component around them (the whole owner chain).
    const sites = [...(map?.elements ?? []).map((e) => e.source), ...(map?.components ?? []).map((c) => (c.lib ? null : c.at))];
    const files = [...new Set(sites.map((s) => (typeof s === "string" && s ? sourceFile(s, project.root) : null)).filter((f): f is string => Boolean(f)))];
    this.mapSourceCache.set(hash, files);
    if (this.mapSourceCache.size > SOURCE_CACHE) this.mapSourceCache.delete(this.mapSourceCache.keys().next().value as string);
    return files;
  }

  /** Mark baseline shots committed once a commit on their branch has the same app inputs. */
  markCommitted(projectId: Id, branch: string | null, app: string, inputsKey: string, commit: string): number {
    const result = this.db
      .prepare("UPDATE shots SET committed_as = ? WHERE project_id = ? AND app = ? AND committed_as IS NULL AND inputs_key = ? AND kind = 'baseline' AND version IS NOT NULL AND branch IS ?")
      .run(commit, projectId, app, inputsKey, branch);
    return Number(result.changes);
  }

  /** Guest-safe copies (no paths, logs or internals). */
  guestFlows(flows: Flow[]): Flow[] {
    return flows.map(guestFlow);
  }

  guestProject<T extends Project>(project: T): T {
    return guestProject(project);
  }
}

/** The key a variant run's shot of `device` is stored under; a key the runner already gave a role keeps it. */
function variantDevice(device: string, role: string | null): string {
  return role && !isRoleVariant(device) ? variantKey(device, role) : device;
}

/** A merge as a task plan or a request has it, checked: a screen name to merge into and members with distinct roles. */
function checkMerge(merge: RoleMerge): RoleMerge {
  const into = typeof merge?.into === "string" ? merge.into.trim() : "";
  if (!into) throw new HttpError(400, "merge.into must be the merged screen's id", "invalid_merge");
  const members = Array.isArray(merge.members) ? merge.members : [];
  if (members.length === 0) throw new HttpError(400, "merge.members must list the screens to merge", "invalid_merge");
  for (const m of members) {
    if (!m || typeof m.screenId !== "string" || !m.screenId.trim()) throw new HttpError(400, "Each merge member needs a screenId", "invalid_merge");
    if (typeof m.role !== "string" || !ROLE_ID.test(m.role)) throw new HttpError(400, `Merge member ${m.screenId} needs a role id`, "invalid_merge");
  }
  if (new Set(members.map((m) => m.role)).size !== members.length) throw new HttpError(400, "Each merge member must show another role", "invalid_merge");
  if (new Set(members.map((m) => m.screenId)).size !== members.length) throw new HttpError(400, "A screen is listed twice in the merge", "invalid_merge");
  return { into, members: members.map((m) => ({ screenId: m.screenId.trim(), role: m.role })), reason: typeof merge.reason === "string" ? merge.reason : "" };
}
