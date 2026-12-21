// Assemble the board for a lens.
//
// Which shot a screen shows ("current"):
// - working lens: the newest untainted baseline version captured on the main checkout's
//   current branch; else the base branch's newest (badge from-base); else the newest from
//   any branch (also from-base). On a detached HEAD the ref rule below is used with HEAD.
// - ref lens (time travel): the newest untainted baseline version whose commit is the ref
//   or one of its ancestors (`merge-base --is-ancestor`, cached). A shot's commit is
//   `committedAs`, else `head` when it was taken from a clean tree; uncommitted shots are
//   skipped because their pixels are not in the ref's history. Shots with no git info at
//   all (imported) count when they were taken before the ref's commit date.
// - page lens (an explore page other than the base page): the newest untainted current shot
//   captured on that page's worktree (page shots have no version); none = not captured there
//   yet. It is stale when it was taken at another commit than the page's branch tip. A worktree
//   page (the owner's own worktree, captured with its edits) is stale as the working lens is:
//   its app's inputs key moved since, or a watched file changed, against its checkout's state.
// Page shots are never versions, so the working and ref lenses never pick them.
// Each device of a screen is picked on its own (its shots are a history of their own); a BoardScreen's
// own fields are the primary device's (""), the other devices are in its `devices`. A role variant is one more key
// there (`@member`, `tablet@member`: shared/variants.ts), picked and staled the same way; `variants` says which
// roles the screen is captured as when its owner flow signs in as exactly one. The screen's badges and
// staleBecause are those of the key its card shows first (the primary role on the primary device).
//
// Staleness is per screen: besides the app's inputs and the watch globs of every flow that takes the screen, the
// files of the flow that owns it (its own file and the subflows and helpers it runs) count. Editing a flow stales the
// screens it owns, not the ones it only passes through: those are the other flows' to vouch for.
import type { DatabaseSync } from "node:sqlite";
import type { VibeBoardConfig } from "../shared/config.ts";
import type { AppInfo, Board, BoardLane, BoardScreen, BoardSection, Comment, Edge, Flow, GitState, Id, Project, ScreenBadge, ScreenDevice, Shot, ShotRef, Viewer } from "../shared/types.ts";
import { variantKey } from "../shared/variants.ts";
import type { CommentsService } from "../core/context.ts";
import { titleFromId } from "../core/util.ts";
import type { GitServiceImpl } from "./git.ts";
import { coversPath, pathMatcher } from "./globs.ts";
import { appInfos } from "./projects.ts";
import { screenRoles } from "./roles.ts";
import { PRIMARY_DEVICE, all, placeholders, toEdge, toFlow, toScreen, toShot, toShotRef } from "./rows.ts";
import type { EdgeRow, FlowRow, ScreenRow, ShotRow } from "./rows.ts";

export type Lens = { kind: "working" } | { kind: "ref"; ref: string; sha: string } | { kind: "page"; pageId: Id; branch: string | null; sha: string | null };

const NEW_FOR_MS = 3 * 24 * 3600 * 1000;
const STALE_FILES_SHOWN = 12;
const LIVE_TASK_EXCLUDED = ["applied", "discarded", "failed"];
/** Flows kept in vibeboard's own store, outside the app's git tree (their edits are tracked there, not here). */
const STORE_PREFIX = "vibeboard-store/";

/** A glob that matches exactly this repo-relative path: the characters globs read as patterns are escaped. */
const literalGlob = (path: string): string => path.replace(/[\\*?[!]/g, "\\$&");

/**
 * Globs for the files of a flow whose edits make the screens it owns stale: the flow file itself and the subflows and
 * helpers it runs. None for a store flow (not in the app's tree) or a flow with no file (an imported lane never
 * matches a changed path anyway).
 */
export function ownFlowGlobs(flow: Pick<Flow, "path" | "deps"> | null | undefined): string[] {
  if (!flow || !flow.path || flow.path.startsWith(STORE_PREFIX)) return [];
  const files = [flow.path, ...(Array.isArray(flow.deps) ? flow.deps : [])].filter((p) => typeof p === "string" && p !== "" && !p.startsWith(STORE_PREFIX));
  return [...new Set(files)].map(literalGlob);
}

export interface LensDeps {
  db: DatabaseSync;
  git: GitServiceImpl;
  config(projectId: Id): VibeBoardConfig | null;
  stateOf(projectId: Id): Promise<GitState>;
  comments(): CommentsService | undefined;
  /** Which roles of the project have an email and a password saved (roles.ts screenRoles); none: every role. */
  canSignIn?(projectId: Id): ((role: string) => boolean) | undefined;
}

interface Picked {
  row: ShotRow;
  fromBase: boolean;
}

/** What a screen's staleness watches: every flow that takes it (their watch globs) and the one that owns it (its files). */
interface WatchedBy {
  flows: Flow[];
  owner: Flow | null;
}

/** The globs a screen's staleness watches besides its app's inputs. */
function watchGlobs(watched: WatchedBy): string[] {
  return [...new Set([...watched.flows.flatMap((f) => f.watch), ...ownFlowGlobs(watched.owner)])];
}

/** Per screen, per device ("" = the app's primary device). */
export type PerDevice<T> = Map<string, Map<string, T>>;

/** The value for (screen, device), created with `make` when missing. */
function slot<T>(map: PerDevice<T>, screenId: string, device: string, make: () => T): T {
  let devices = map.get(screenId);
  if (!devices) map.set(screenId, (devices = new Map()));
  let value = devices.get(device);
  if (value === undefined) devices.set(device, (value = make()));
  return value;
}

export interface AssembleOptions {
  /** Only these screens (by canonical id); the board's structure is still computed. */
  only?: Set<string>;
  viewer?: Viewer | null;
  /** A page lens of a worktree page: its checkout's state (staleness as the working lens has it). */
  pageState?: GitState | null;
}

/** Group versioned, untainted baseline shots per screen and device, newest version first. */
function versionsByScreen(db: DatabaseSync, projectId: Id, only?: Set<string>): PerDevice<ShotRow[]> {
  const ids = only ? [...only] : null;
  const rows = ids
    ? all<ShotRow>(db, `SELECT * FROM shots WHERE project_id = ? AND kind = 'baseline' AND version IS NOT NULL AND tainted = 0 AND screen_id IN (${placeholders(ids.length)}) ORDER BY version DESC`, projectId, ...ids)
    : all<ShotRow>(db, "SELECT * FROM shots WHERE project_id = ? AND kind = 'baseline' AND version IS NOT NULL AND tainted = 0 ORDER BY version DESC", projectId);
  const map: PerDevice<ShotRow[]> = new Map();
  for (const r of rows) slot(map, r.screen_id, r.device, () => []).push(r);
  return map;
}

/**
 * The version each screen shows on a branch, per device, without reading the histories: the newest taken on `branch`,
 * else the newest on the base branch, else the newest of all (`fromBase` for the last two).
 */
function branchPicks(db: DatabaseSync, projectId: Id, branch: string, baseBranch: string, only?: Set<string>): PerDevice<Picked> {
  const ids = only ? [...only] : [];
  const rows = all<ShotRow & { on_branch: number | null }>(
    db,
    `SELECT s.*, v.on_branch FROM (
       SELECT screen_id, device, MAX(version) AS newest, MAX(CASE WHEN branch = ? THEN version END) AS on_branch, MAX(CASE WHEN branch = ? THEN version END) AS on_base
         FROM shots WHERE project_id = ? AND kind = 'baseline' AND version IS NOT NULL AND tainted = 0${only ? ` AND screen_id IN (${placeholders(ids.length)})` : ""}
        GROUP BY screen_id, device) v
     JOIN shots s ON s.project_id = ? AND s.screen_id = v.screen_id AND s.device = v.device AND s.version = coalesce(v.on_branch, v.on_base, v.newest)`,
    branch,
    baseBranch,
    projectId,
    ...ids,
    projectId,
  );
  const picked: PerDevice<Picked> = new Map();
  for (const { on_branch, ...row } of rows) slot(picked, row.screen_id, row.device, () => ({ row, fromBase: on_branch === null }));
  return picked;
}

/** The newest untainted current shot per screen and device captured on a page's worktree. */
function pagePicks(db: DatabaseSync, projectId: Id, pageId: Id, only?: Set<string>): PerDevice<Picked> {
  const ids = only ? [...only] : null;
  const rows = all<ShotRow>(
    db,
    `SELECT * FROM shots WHERE project_id = ? AND page_id = ? AND state = 'current' AND tainted = 0${ids ? ` AND screen_id IN (${placeholders(ids.length)})` : ""} ORDER BY created_at DESC, id DESC`,
    projectId,
    pageId,
    ...(ids ?? []),
  );
  const picked: PerDevice<Picked> = new Map();
  for (const r of rows) slot(picked, r.screen_id, r.device, () => ({ row: r, fromBase: false }));
  return picked;
}

const shotCommit = (r: ShotRow): string | null => r.committed_as ?? (r.dirty ? null : r.head);

async function mapLimit<T, R>(items: T[], limit: number, fn: (item: T) => Promise<R>): Promise<R[]> {
  const out: R[] = new Array(items.length);
  let next = 0;
  const workers = Array.from({ length: Math.min(limit, items.length) }, async () => {
    while (next < items.length) {
      const i = next++;
      out[i] = await fn(items[i]);
    }
  });
  await Promise.all(workers);
  return out;
}

export class BoardAssembler {
  private deps: LensDeps;

  constructor(deps: LensDeps) {
    this.deps = deps;
  }

  /** The current shot of each screen, per device, for a lens. */
  async currentShots(project: Project, lens: Lens, state: GitState | null, only?: Set<string>): Promise<PerDevice<Picked>> {
    if (lens.kind === "page") return pagePicks(this.deps.db, project.id, lens.pageId, only);
    if (lens.kind === "working" && state?.branch) return branchPicks(this.deps.db, project.id, state.branch, project.baseBranch, only);
    const versions = versionsByScreen(this.deps.db, project.id, only);
    const histories = [...versions].flatMap(([screenId, devices]) => [...devices].map(([device, rows]) => ({ screenId, device, rows })));
    const picked: PerDevice<Picked> = new Map();
    const pick = (screenId: string, device: string, value: Picked) => slot(picked, screenId, device, () => value);
    const sha = lens.kind === "ref" ? lens.sha : state?.head;
    if (!sha) {
      for (const { screenId, device, rows } of histories) pick(screenId, device, { row: rows[0], fromBase: false });
      return picked;
    }
    const commits = [...new Set(histories.flatMap((h) => h.rows.map(shotCommit)).filter((c): c is string => Boolean(c)))];
    const results = await mapLimit(commits, 8, (c) => this.deps.git.isAncestor(project.root, c, sha).catch(() => false));
    const reachable = new Set(commits.filter((_, i) => results[i]));
    const refTime = await this.commitTime(project.root, sha);
    for (const { screenId, device, rows } of histories) {
      const hit = rows.find((r) => {
        const c = shotCommit(r);
        if (c) return reachable.has(c);
        return r.head === null && refTime !== null && Date.parse(r.created_at) <= refTime;
      });
      if (hit) pick(screenId, device, { row: hit, fromBase: false });
      else if (lens.kind === "working") pick(screenId, device, { row: rows[0], fromBase: true });
    }
    return picked;
  }

  private async commitTime(cwd: string, sha: string): Promise<number | null> {
    const out = await this.deps.git.exec(cwd, ["show", "-s", "--format=%cI", sha]).catch(() => "");
    const t = Date.parse(out.trim());
    return Number.isNaN(t) ? null : t;
  }

  async assemble(project: Project, lens: Lens, opts: AssembleOptions = {}): Promise<Board> {
    const { db } = this.deps;
    const guest = opts.viewer?.role === "guest";
    const config = this.deps.config(project.id);
    const state = await this.deps.stateOf(project.id).catch(() => null);
    const flowRows = all<FlowRow>(db, "SELECT * FROM flows WHERE project_id = ? ORDER BY ord, id", project.id).map(toFlow);
    const screenRows = all<ScreenRow>(db, "SELECT * FROM screens WHERE project_id = ? ORDER BY flow_id, ord, id", project.id).map(toScreen);
    const aliasOf = new Map<string, string>();
    for (const s of screenRows) for (const a of s.aliases) aliasOf.set(a, s.id);
    const openCounts = this.openCommentCounts(project.id, guest, (id) => aliasOf.get(id) ?? id);

    // Removed flows stay (greyed) while their screens still have open comments.
    const flowById = new Map(flowRows.map((f) => [f.id, f]));
    const shownFlows = flowRows.filter((f) => !f.removedAt || screenRows.some((s) => s.flowId === f.id && (openCounts.get(s.id) ?? 0) > 0));
    const shownFlowIds = new Set(shownFlows.map((f) => f.id));
    const screens = screenRows.filter((s) => shownFlowIds.has(s.flowId) && (!s.removedAt || (openCounts.get(s.id) ?? 0) > 0 || flowById.get(s.flowId)?.removedAt));
    const selected = opts.only ? screens.filter((s) => opts.only?.has(s.id)) : screens;
    const picked = await this.currentShots(project, lens, state, opts.only);
    const candidates = this.candidates(project, opts.only);
    const takers = new Map<string, Flow[]>();
    for (const f of shownFlows)
      for (const id of f.screenIds) {
        const screenId = aliasOf.get(id) ?? id;
        const taking = takers.get(screenId);
        if (taking) taking.push(f);
        else takers.set(screenId, [f]);
      }
    const flakySince = this.flakyShots(project.id);
    const versionCount: PerDevice<number> = new Map();
    for (const r of all<{ screen_id: string; device: string; n: number }>(db, "SELECT screen_id, device, COUNT(*) AS n FROM shots WHERE project_id = ? AND version IS NOT NULL GROUP BY screen_id, device", project.id)) {
      slot(versionCount, r.screen_id, r.device, () => r.n);
    }
    const now = Date.now();
    const pageChanges = new Map<string, Promise<string[] | null>>();
    // Screens of one flow captured in one run are stale for the same reasons: worked out once per board.
    const known = new Map<string, Promise<{ stale: boolean; files: string[] }>>();
    const stalenessAgainst = (current: Shot, seen: { tree: string; inputsKey: string | null }, against: GitState, watched: WatchedBy) => {
      const watch = watchGlobs(watched);
      const key = JSON.stringify([current.app, seen.tree, seen.inputsKey, watch]);
      let answer = known.get(key);
      if (!answer) known.set(key, (answer = this.staleness(project, config, current.app, seen, against, watch)));
      return answer;
    };
    const pageState = lens.kind === "page" ? (opts.pageState ?? null) : null;
    const seenAt = (pick: Picked, current: Shot) => ({ tree: pick.row.confirmed_tree || current.git.tree, inputsKey: pick.row.confirmed_inputs_key ?? current.git.inputsKey });
    const stalenessOf = async (pick: Picked | null, current: Shot | null, watched: WatchedBy): Promise<{ stale: boolean; files: string[] }> =>
      lens.kind === "working" && current && pick && state
        ? await stalenessAgainst(current, seenAt(pick, current), state, watched)
        : pageState && current && pick && current.git.inputsKey
          ? await stalenessAgainst(current, seenAt(pick, current), pageState, watched)
          : lens.kind === "page" && current
            ? await this.pageStaleness(project, config, current, lens.sha, watched, pageChanges)
            : { stale: false, files: [] };

    const canSignIn = this.deps.canSignIn?.(project.id);
    const boardScreens: BoardScreen[] = [];
    for (const s of selected) {
      const home = flowById.get(s.flowId) ?? null;
      const variants = screenRoles(s, home, canSignIn);
      const watched: WatchedBy = { flows: takers.get(s.id) ?? (home ? [home] : []), owner: home };
      // Each key's pick, current shot and staleness ("" is the primary device in the flow's own role).
      const keyed = new Map<string, { pick: Picked | null; current: Shot | null; stale: { stale: boolean; files: string[] } }>();
      const keys = new Set([PRIMARY_DEVICE, ...[picked, versionCount, candidates].flatMap((m) => [...(m.get(s.id)?.keys() ?? [])])]);
      for (const key of keys) {
        const pick = picked.get(s.id)?.get(key) ?? null;
        const current = pick ? toShot(pick.row, project.slug) : null;
        keyed.set(key, { pick, current, stale: await stalenessOf(pick, current, watched) });
      }
      // The screen's badges speak for what its card shows first: the primary role on the primary device. With role
      // variants that can be another key than "" (a primary that is not the flow's own role).
      const shownKey = variants ? variantKey(PRIMARY_DEVICE, variants.primary, variants.base) : PRIMARY_DEVICE;
      const head = keyed.get(shownKey) ?? { pick: null, current: null, stale: { stale: false, files: [] } };
      const headCands = candidates.get(s.id)?.get(shownKey) ?? [];
      const current = keyed.get(PRIMARY_DEVICE)?.current ?? null;
      const cands = candidates.get(s.id)?.get(PRIMARY_DEVICE) ?? [];
      const badges: ScreenBadge[] = [];
      if (head.current?.git.dirty && !head.current.git.committedAs) badges.push("uncommitted");
      if (head.stale.stale) badges.push("stale");
      if (now - Date.parse(s.firstSeenAt) < NEW_FOR_MS) badges.push("new");
      if (headCands.length > 0) badges.push("try-ready");
      if (head.current?.unexpected && head.current.intended === null) badges.push("unexpected");
      if (head.pick?.fromBase) badges.push("from-base");
      if (home?.health.failure && !home.quarantined) badges.push("failing");
      const flakyAt = flakySince.get(s.id);
      if ((lens.kind !== "page" && head.current && flakyAt && flakyAt > head.current.confirmedAt) || home?.health.flaky) badges.push("flaky");
      if (home?.proposedBy) badges.push("proposed");
      // A lane proposed by a task has no baseline yet: show its newest try shot (tries are the base
      // branch's, so not on another page's board).
      const tryRow = !current && lens.kind !== "page" && home?.proposedBy && cands.length ? all<ShotRow>(db, "SELECT * FROM shots WHERE id = ?", cands[0].id)[0] : undefined;
      const shown = current ?? (tryRow ? toShot(tryRow, project.slug) : null);
      // The other devices (and role variants): each with what it was captured on (a current shot, versions or tries).
      const devices: Record<string, ScreenDevice> = {};
      for (const device of [...keys].filter((d) => d !== PRIMARY_DEVICE).sort()) {
        const on = keyed.get(device) as { current: Shot | null; stale: { stale: boolean } };
        devices[device] = {
          current: on.current && guest ? guestShot(on.current) : on.current,
          versions: versionCount.get(s.id)?.get(device) ?? 0,
          candidates: candidates.get(s.id)?.get(device) ?? [],
          stale: on.stale.stale,
        };
      }
      boardScreens.push({
        ...s,
        current: shown && guest ? guestShot(shown) : shown,
        versions: versionCount.get(s.id)?.get(PRIMARY_DEVICE) ?? 0,
        badges,
        staleBecause: guest ? [] : head.stale.files,
        ...(shownKey !== PRIMARY_DEVICE ? { primaryStale: keyed.get(PRIMARY_DEVICE)?.stale.stale ?? false } : {}),
        openComments: openCounts.get(s.id) ?? 0,
        candidates: cands,
        devices,
        ...(variants ? { variants } : {}),
      });
    }

    const shownScreenIds = new Set(screens.map((s) => s.id));
    const sections = this.sections(config, shownFlows, screens);
    const edges = all<EdgeRow>(db, "SELECT * FROM edges WHERE project_id = ? ORDER BY flow_id, id", project.id)
      .map(toEdge)
      .filter((e: Edge) => shownFlowIds.has(e.flowId) && shownScreenIds.has(e.from) && shownScreenIds.has(e.to));
    if (guest) for (const section of sections) section.lanes = section.lanes.map((lane) => ({ ...lane, flow: guestFlow(lane.flow) }));
    return {
      project: guest ? guestProject(project) : project,
      lens,
      git: guest ? null : state,
      sections,
      screens: boardScreens,
      edges,
      notes: this.notes(project.id, opts.viewer ?? null),
    };
  }

  /** Sections in config order; flows of apps the config no longer lists get a section of their own. */
  private sections(config: VibeBoardConfig | null, flows: Flow[], screens: { id: string; flowId: string; order: number }[]): BoardSection[] {
    const apps: AppInfo[] = appInfos(config);
    for (const f of flows) {
      if (apps.some((a) => a.id === f.app)) continue;
      const web = /\.(spec|test)\.[cm]?[jt]sx?$/.test(f.path) || /\.[cm]?[jt]sx?$/.test(f.path);
      apps.push({ id: f.app, title: titleFromId(f.app), platform: web ? "web" : "ios", runner: web ? "playwright" : "maestro" });
    }
    return apps
      .map((app) => {
        const lanes: BoardLane[] = flows
          .filter((f) => f.app === app.id)
          .sort((a, b) => Number(Boolean(a.removedAt)) - Number(Boolean(b.removedAt)) || a.order - b.order || a.id.localeCompare(b.id))
          .map((flow) => ({ flow, screenIds: laneScreens(flow, screens) }));
        return { app, lanes };
      })
      .filter((s) => s.lanes.length > 0 || (config?.apps && s.app.id in config.apps));
  }

  /**
   * Stale: the app's inputs key moved since the shot, or a watched file changed (under a taking flow's watch globs,
   * or the owner flow's own file, subflows and helpers). `seen`: the newest git state the current image was
   * reproduced at (its capture, or a later confirming run).
   */
  private async staleness(project: Project, config: VibeBoardConfig | null, appId: string, seen: { tree: string; inputsKey: string | null }, state: GitState, watch: string[]): Promise<{ stale: boolean; files: string[] }> {
    if (state.quality === "unknown") return { stale: false, files: [] };
    const app = config?.apps[appId];
    const nowKey = state.inputs[appId];
    const inputsMoved = Boolean(seen.inputsKey && nowKey && seen.inputsKey !== nowKey);
    const treesDiffer = Boolean(seen.tree && state.tree && seen.tree !== state.tree);
    if (!inputsMoved && (watch.length === 0 || !treesDiffer)) return { stale: false, files: [] };
    let changed: string[] = [];
    if (treesDiffer) changed = await this.deps.git.changedBetween(project.root, seen.tree, state.tree).catch(() => []);
    // A submodule's gitlink is matched as a folder: `libs/ui` counts for `libs/ui/**`.
    const matches = pathMatcher(this.deps.git.knownSubmodules(state.checkout || project.root));
    const watchHit = watch.length > 0 && changed.some((f) => matches(f, watch));
    if (!inputsMoved && !watchHit) return { stale: false, files: [] };
    const globs = [...(app?.inputs ?? []), ...watch];
    let files = changed.filter((f) => matches(f, globs));
    // Edits inside a submodule are not in the tree: the submodule says why, before the env files do.
    if (files.length === 0 && inputsMoved) files = (state.dirtySubmodules ?? []).filter((p) => coversPath(p, app?.inputs ?? []));
    if (files.length === 0 && inputsMoved) files = app?.envFiles ?? [];
    return { stale: true, files: files.slice(0, STALE_FILES_SHOWN) };
  }

  /**
   * A page shot is stale when it was taken at another commit than the page's branch tip; `files` are the changes
   * since then under its app's inputs, its flows' watch globs and its owner flow's files (one diff per commit).
   */
  private async pageStaleness(project: Project, config: VibeBoardConfig | null, current: Shot, tip: string | null, watched: WatchedBy, changes: Map<string, Promise<string[] | null>>): Promise<{ stale: boolean; files: string[] }> {
    const head = current.git.head;
    if (!tip || !head || head === tip) return { stale: false, files: [] };
    let changed = changes.get(head);
    if (!changed) {
      changed = this.deps.git.changedBetween(project.root, head, tip).catch(() => null);
      changes.set(head, changed);
    }
    const globs = [...(config?.apps[current.app]?.inputs ?? []), ...watchGlobs(watched)];
    const matches = pathMatcher(this.deps.git.knownSubmodules(project.root));
    const files = ((await changed) ?? []).filter((f) => matches(f, globs));
    return { stale: true, files: files.slice(0, STALE_FILES_SHOWN) };
  }

  private openCommentCounts(projectId: Id, guest: boolean, canonical: (id: string) => string): Map<string, number> {
    const rows = all<{ screen_id: string; n: number }>(
      this.deps.db,
      `SELECT screen_id, COUNT(*) AS n FROM comments WHERE project_id = ? AND status = 'open' AND deleted_at IS NULL AND screen_id IS NOT NULL
       AND ${guest ? "approval = 'approved'" : "approval != 'rejected'"} GROUP BY screen_id`,
      projectId,
    );
    const counts = new Map<string, number>();
    for (const r of rows) counts.set(canonical(r.screen_id), (counts.get(canonical(r.screen_id)) ?? 0) + r.n);
    return counts;
  }

  /** Try shots of live tasks, newest first, per screen and device. */
  candidates(project: Project, only?: Set<string>): PerDevice<BoardScreen["candidates"]> {
    const rows = all<ShotRow & { task_number: number }>(
      this.deps.db,
      `SELECT s.*, t.number AS task_number FROM shots s JOIN tasks t ON t.id = s.task_id
       WHERE s.project_id = ? AND s.kind = 'iteration' AND s.state = 'candidate' AND s.tainted = 0 AND s.iteration IS NOT NULL
         AND t.state NOT IN (${placeholders(LIVE_TASK_EXCLUDED.length)})
       ORDER BY s.created_at DESC`,
      project.id,
      ...LIVE_TASK_EXCLUDED,
    );
    const map: PerDevice<BoardScreen["candidates"]> = new Map();
    for (const r of rows) {
      if (only && !only.has(r.screen_id)) continue;
      const ref: ShotRef = toShotRef(toShot(r, project.slug));
      slot(map, r.screen_id, r.device, () => []).push({ ...ref, taskId: r.task_id as string, taskNumber: r.task_number, iteration: r.iteration as number });
    }
    return map;
  }

  /** Newest flaky capture of the primary device per screen (a later confirmation of the current version clears the badge). */
  private flakyShots(projectId: Id): Map<string, string> {
    const rows = all<{ screen_id: string; at: string }>(this.deps.db, "SELECT screen_id, MAX(created_at) AS at FROM shots WHERE project_id = ? AND flaky = 1 AND device = ? GROUP BY screen_id", projectId, PRIMARY_DEVICE);
    return new Map(rows.map((r) => [r.screen_id, r.at]));
  }

  private notes(projectId: Id, viewer: Viewer | null): Comment[] {
    const comments = this.deps.comments();
    if (!comments) return [];
    let notes: Comment[];
    try {
      notes = comments.list(projectId, { status: "open", screenId: null }).filter((c) => c.screenId === null);
    } catch {
      return [];
    }
    if (viewer?.role !== "guest") return notes;
    return notes.map((c) => comments.forViewer(c, viewer)).filter((c): c is Comment => c !== null);
  }
}

/** Home screens of a lane, in the flow's order (screens it no longer lists go last). */
function laneScreens(flow: Flow, screens: { id: string; flowId: string; order: number }[]): string[] {
  const order = new Map(flow.screenIds.map((id, i) => [id, i]));
  return screens
    .filter((s) => s.flowId === flow.id)
    .sort((a, b) => (order.get(a.id) ?? 1000 + a.order) - (order.get(b.id) ?? 1000 + b.order))
    .map((s) => s.id);
}

// ---------------------------------------------------------------- guest views: no paths, logs or internals

export function guestProject<T extends Project>(project: T): T {
  return { ...project, root: "", t3ProjectId: null, icon: null, configError: null };
}

export function guestShot(shot: Shot): Shot {
  return { ...shot, urlPath: null, git: { ...shot.git, checkout: "" } };
}

/** A guest sees the steps' labels, not where in the code they are or which other files the flow runs. */
export function guestFlow(flow: Flow): Flow {
  const failure = flow.health.failure ? { ...flow.health.failure, message: "", imageUrl: null } : null;
  const steps = flow.steps.map(({ file: _file, line: _line, ...step }) => step);
  return { ...flow, health: { ...flow.health, failure, lastRunId: null }, steps, deps: [] };
}
