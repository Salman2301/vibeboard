// Row shapes of the board-owned tables and their mapping to the shared domain types.
import type { DatabaseSync, SQLInputValue } from "node:sqlite";
import type { Edge, Flow, FlowHealth, FlowStep, Project, Screen, Shot, ShotCapture, ShotRef } from "../shared/types.ts";
import { bool, parseJson } from "../core/util.ts";

export interface ProjectRow {
  id: string;
  slug: string;
  name: string;
  root: string;
  t3_project_id: string | null;
  icon: string | null;
  color: string;
  base_branch: string;
  config_error: string | null;
  created_at: string;
  updated_at: string;
  archived_at: string | null;
}

export interface FlowRow {
  project_id: string;
  id: string;
  app: string;
  path: string;
  name: string;
  watch: string;
  proposed_by: string | null;
  ord: number;
  quarantined: number;
  health: string;
  screen_ids: string;
  roles: string;
  target_screen: string | null;
  duplicate_of: string | null;
  steps: string;
  deps: string;
  variant_roles?: string;
  added_at: string;
  removed_at: string | null;
}

export interface ScreenRow {
  project_id: string;
  id: string;
  title: string;
  app: string;
  aliases: string;
  flow_id: string;
  ord: number;
  route: string | null;
  roles?: string | null;
  primary_role?: string | null;
  pos_x: number | null;
  pos_y: number | null;
  version_seq: number;
  /** Record<device, last version number given> of the devices other than the primary one (JSON). */
  device_seqs?: string;
  first_seen_at: string;
  removed_at: string | null;
}

export interface EdgeRow {
  id: string;
  project_id: string;
  from_screen: string;
  to_screen: string;
  label: string | null;
  flow_id: string;
  cross_lane: number;
}

export interface ShotRow {
  id: string;
  project_id: string;
  screen_id: string;
  app: string;
  version: number | null;
  run_id: string;
  image_hash: string;
  width: number;
  height: number;
  kind: string;
  state: string;
  checkout: string;
  head: string | null;
  branch: string | null;
  tree: string;
  dirty: number;
  inputs_key: string | null;
  committed_as: string | null;
  tainted: number;
  flaky: number;
  task_id: string | null;
  iteration: number | null;
  label: string | null;
  diff_from_prev: number | null;
  unexpected: number;
  intended: number | null;
  created_at: string;
  confirmed_at: string;
  confirmed_tree?: string | null;
  confirmed_inputs_key?: string | null;
  page_id: string | null;
  map_hash: string | null;
  url: string | null;
  /** The capture settings it was taken with (runner/capture-key.ts); null = the legacy shot() helper. */
  capture_key?: string | null;
  /** '' = the app's primary device (every shot from before devices). */
  device: string;
  viewport_w?: number | null;
  viewport_h?: number | null;
  dpr?: number | null;
  fold_y?: number | null;
  cut?: number | null;
  hidden_count?: number | null;
  access?: string | null;
}

/** The device id of the app's primary device in shots.device (and in every API): its shots predate devices. */
export const PRIMARY_DEVICE = "";

export const DEFAULT_HEALTH: FlowHealth = {
  lastRunId: null,
  lastStatus: null,
  lastRunAt: null,
  passRate: null,
  flaky: false,
  failure: null,
  consecutiveFailures: 0,
  needsSignIn: null,
};

export function toProject(r: ProjectRow): Project {
  return {
    id: r.id,
    slug: r.slug,
    name: r.name,
    root: r.root,
    t3ProjectId: r.t3_project_id,
    icon: r.icon,
    color: r.color,
    baseBranch: r.base_branch,
    configError: r.config_error,
    createdAt: r.created_at,
    updatedAt: r.updated_at,
    archivedAt: r.archived_at,
  };
}

export function toFlow(r: FlowRow): Flow {
  return {
    id: r.id,
    projectId: r.project_id,
    app: r.app,
    path: r.path,
    name: r.name,
    watch: parseJson<string[]>(r.watch, []),
    proposedBy: r.proposed_by,
    order: r.ord,
    quarantined: bool(r.quarantined),
    health: { ...DEFAULT_HEALTH, ...parseJson<Partial<FlowHealth>>(r.health, {}) },
    screenIds: parseJson<string[]>(r.screen_ids, []),
    roles: parseJson<string[]>(r.roles, []),
    targetScreen: r.target_screen ?? null,
    duplicateOf: r.duplicate_of ?? null,
    steps: parseJson<FlowStep[]>(r.steps, []),
    deps: parseJson<string[]>(r.deps, []),
    variantRoles: parseJson<string[]>(r.variant_roles, []),
    addedAt: r.added_at,
    removedAt: r.removed_at,
  };
}

export function toScreen(r: ScreenRow): Screen {
  return {
    id: r.id,
    projectId: r.project_id,
    title: r.title,
    app: r.app,
    aliases: parseJson<string[]>(r.aliases, []),
    flowId: r.flow_id,
    order: r.ord,
    route: r.route,
    roles: r.roles == null ? null : parseJson<string[]>(r.roles, []),
    primaryRole: r.primary_role ?? null,
    position: r.pos_x != null && r.pos_y != null ? { x: r.pos_x, y: r.pos_y } : null,
    firstSeenAt: r.first_seen_at,
    removedAt: r.removed_at,
  };
}

export function toEdge(r: EdgeRow): Edge {
  return { id: r.id, projectId: r.project_id, from: r.from_screen, to: r.to_screen, label: r.label, flowId: r.flow_id, crossLane: bool(r.cross_lane) };
}

export const imageUrl = (slug: string, hash: string): string => `/api/p/${encodeURIComponent(slug)}/images/${hash}.png`;

export function toShot(r: ShotRow, slug: string): Shot {
  return {
    id: r.id,
    screenId: r.screen_id,
    version: r.version,
    url: imageUrl(slug, r.image_hash),
    width: r.width,
    height: r.height,
    mapHash: r.map_hash,
    device: r.device ?? PRIMARY_DEVICE,
    capture: captureOf(r),
    access: r.access === "none" ? "none" : null,
    projectId: r.project_id,
    runId: r.run_id,
    pageId: r.page_id,
    urlPath: r.url,
    imageHash: r.image_hash,
    kind: r.kind as Shot["kind"],
    state: r.state as Shot["state"],
    git: {
      checkout: r.checkout,
      head: r.head,
      branch: r.branch,
      tree: r.tree,
      dirty: bool(r.dirty),
      inputsKey: r.inputs_key,
      committedAs: r.committed_as,
    },
    app: r.app,
    tainted: bool(r.tainted),
    flaky: bool(r.flaky),
    taskId: r.task_id,
    iteration: r.iteration,
    label: r.label,
    diffFromPrev: r.diff_from_prev,
    unexpected: bool(r.unexpected),
    intended: r.intended == null ? null : bool(r.intended),
    createdAt: r.created_at,
    confirmedAt: r.confirmed_at,
  };
}

/** The capture geometry columns as a ShotCapture; null for shots taken without one (no element map, mobile). */
function captureOf(r: ShotRow): ShotCapture | null {
  if (r.viewport_w == null || r.viewport_h == null) return null;
  return { viewport: { w: r.viewport_w, h: r.viewport_h }, dpr: r.dpr ?? 1, fold: r.fold_y ?? null, cut: r.cut ?? null, hidden: r.hidden_count ?? null };
}

export function toShotRef(s: Shot): ShotRef {
  return { id: s.id, screenId: s.screenId, version: s.version, url: s.url, width: s.width, height: s.height, mapHash: s.mapHash, device: s.device, capture: s.capture, ...(s.access ? { access: s.access } : {}) };
}

/** Typed helpers over DatabaseSync. */
export function all<T>(db: DatabaseSync, sql: string, ...params: SQLInputValue[]): T[] {
  return db.prepare(sql).all(...params) as unknown as T[];
}

export function get<T>(db: DatabaseSync, sql: string, ...params: SQLInputValue[]): T | undefined {
  return db.prepare(sql).get(...params) as unknown as T | undefined;
}

export function run(db: DatabaseSync, sql: string, ...params: SQLInputValue[]): void {
  db.prepare(sql).run(...params);
}

let savepoints = 0;

/** Run `fn` atomically (savepoints nest, so callers may compose). */
export function tx<T>(db: DatabaseSync, fn: () => T): T {
  const name = `board_${++savepoints}`;
  db.exec(`SAVEPOINT ${name}`);
  try {
    const result = fn();
    db.exec(`RELEASE ${name}`);
    return result;
  } catch (err) {
    db.exec(`ROLLBACK TO ${name}`);
    db.exec(`RELEASE ${name}`);
    throw err;
  }
}

export interface NewShot {
  id: string;
  projectId: string;
  screenId: string;
  app: string;
  version: number | null;
  runId: string;
  imageHash: string;
  width: number;
  height: number;
  kind: Shot["kind"];
  state: Shot["state"];
  git: Shot["git"];
  tainted: boolean;
  flaky: boolean;
  taskId: string | null;
  iteration: number | null;
  label: string | null;
  diffFromPrev: number | null;
  unexpected: boolean;
  createdAt: string;
  confirmedAt: string;
  /** Captured on this explore page's worktree. */
  pageId?: string | null;
  mapHash?: string | null;
  /** The app URL's path (column `url`). */
  urlPath?: string | null;
  /** The capture settings it was taken with (runner/capture-key.ts); null = the legacy shot() helper. */
  captureKey?: string | null;
  /** Absent or '' = the app's primary device. */
  device?: string;
  capture?: ShotCapture | null;
  /** "none": a role variant that cannot reach the screen. */
  access?: "none" | null;
}

export function insertShot(db: DatabaseSync, s: NewShot): void {
  const capture = s.capture ?? null;
  run(
    db,
    `INSERT INTO shots (id, project_id, screen_id, app, version, run_id, image_hash, width, height, kind, state, checkout, head, branch, tree, dirty,
       inputs_key, committed_as, tainted, flaky, task_id, iteration, label, diff_from_prev, unexpected, intended, created_at, confirmed_at, page_id, map_hash, url, capture_key,
       device, viewport_w, viewport_h, dpr, fold_y, cut, hidden_count, access)
     VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, NULL, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)`,
    s.id,
    s.projectId,
    s.screenId,
    s.app,
    s.version,
    s.runId,
    s.imageHash,
    s.width,
    s.height,
    s.kind,
    s.state,
    s.git.checkout,
    s.git.head,
    s.git.branch,
    s.git.tree,
    s.git.dirty ? 1 : 0,
    s.git.inputsKey,
    s.git.committedAs,
    s.tainted ? 1 : 0,
    s.flaky ? 1 : 0,
    s.taskId,
    s.iteration,
    s.label,
    s.diffFromPrev,
    s.unexpected ? 1 : 0,
    s.createdAt,
    s.confirmedAt,
    s.pageId ?? null,
    s.mapHash ?? null,
    s.urlPath ?? null,
    s.captureKey ?? null,
    s.device ?? PRIMARY_DEVICE,
    capture?.viewport.w ?? null,
    capture?.viewport.h ?? null,
    capture?.dpr ?? null,
    capture?.fold ?? null,
    capture?.cut ?? null,
    capture?.hidden ?? null,
    s.access ?? null,
  );
}

/** "?, ?, ?" for an IN list. */
export const placeholders = (n: number): string => Array.from({ length: n }, () => "?").join(", ");
