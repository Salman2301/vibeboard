// ProjectsService: registered repos, their vibeboard.config.json and the link to T3.
import { execFileSync } from "node:child_process";
import { existsSync, readFileSync, statSync } from "node:fs";
import { basename, dirname, join, sep } from "node:path";
import { CONFIG_FILE } from "../shared/config.ts";
import type { VibeBoardConfig } from "../shared/config.ts";
import { appDevices } from "../shared/devices.ts";
import type { AppInfo, GitState, Id, Project, ProjectSummary, ShotRef } from "../shared/types.ts";
import { ACTIVE_RUN_STATUSES } from "../shared/types.ts";
import { HttpError } from "../core/context.ts";
import type { Ctx, ProjectsService } from "../core/context.ts";
import { newId, now, slugify, titleFromId } from "../core/util.ts";
import { parseConfigText, validateConfig, writeConfigFile } from "./config-file.ts";
import type { ConfigRead } from "./config-file.ts";
import { expandHome } from "./clone.ts";
import { detectConfig } from "./detect.ts";
import { detectProjectIcon } from "./icon.ts";
import { flowStoreDir, mergeStoreApps, readStoreApps } from "../runner/flowstore.ts";
import { gitOutput, realpathOr, runGit, userGit } from "./git.ts";
import type { GitServiceImpl } from "./git.ts";
import { all, get, run, toProject, toShot, toShotRef } from "./rows.ts";
import type { ProjectRow, ShotRow } from "./rows.ts";

export const PROJECT_COLORS = ["#5b5bd6", "#0ea5e9", "#10b981", "#f59e0b", "#ef4444", "#ec4899", "#14b8a6", "#8b5cf6", "#f97316", "#64748b"];

const WORKING_TASK_STATES = ["waiting-t3", "sending", "preparing", "working", "needs-you", "capturing", "applying"];

export interface ProjectHooks {
  /** A project became active (added or unarchived): start its watcher. */
  activated(project: Project): void;
  /** A project was archived: stop its watcher. */
  archived(project: Project): void;
  /** Its vibeboard.config.json changed (content or validity). */
  configChanged(project: Project): void;
  /** The latest git state of the main checkout (cached briefly). */
  stateOf(projectId: Id): Promise<GitState>;
}

interface CachedConfig {
  mtimeMs: number;
  size: number;
  read: ConfigRead;
}

/** Up the tree to the nearest existing path, then realpath it. */
function realExisting(path: string): string {
  let p = path;
  while (!existsSync(p) && dirname(p) !== p) p = dirname(p);
  return realpathOr(p);
}

const within = (path: string, root: string): boolean => path === root || path.startsWith(root.endsWith(sep) ? root : root + sep);

export function appInfos(config: VibeBoardConfig | null): AppInfo[] {
  if (!config) return [];
  return Object.entries(config.apps).map(([id, app]) => {
    const devices = app.runner === "playwright" ? appDevices(app) : null;
    return { id, title: app.title || titleFromId(id), platform: app.platform, runner: app.runner, ...(devices ? { devices: devices.map((d) => d.id) } : {}) };
  });
}

export class ProjectsServiceImpl implements ProjectsService {
  private ctx: Ctx;
  private git: GitServiceImpl;
  private hooks: ProjectHooks;
  private configs = new Map<Id, CachedConfig>();
  private lastGood = new Map<Id, VibeBoardConfig>();
  private mainRoots = new Map<string, string | null>();
  private linking = false;

  constructor(ctx: Ctx, git: GitServiceImpl, hooks: ProjectHooks) {
    this.ctx = ctx;
    this.git = git;
    this.hooks = hooks;
  }

  /**
   * Projects added before the logo finder existed (icon_checked = 0): look for their logo once and
   * record that they were checked, so a logo the owner later clears stays cleared. Runs at startup.
   */
  async backfillIcons(): Promise<void> {
    const rows = all<ProjectRow>(this.ctx.db, "SELECT * FROM projects WHERE icon_checked = 0");
    let found = 0;
    for (const row of rows) {
      const icon = await detectProjectIcon(row.root).catch((err: Error) => {
        this.ctx.log.warn(`logo lookup failed for ${row.slug}`, { error: err.message });
        return null;
      });
      run(this.ctx.db, "UPDATE projects SET icon = ?, icon_checked = 1 WHERE id = ?", icon, row.id);
      if (icon) found++;
    }
    if (found) this.ctx.bus.emit({ type: "projects.changed" });
    if (rows.length) this.ctx.log.info(`logo lookup: ${rows.length} project(s) checked, ${found} with a logo`);
  }

  list(opts: { includeArchived?: boolean } = {}): Project[] {
    const rows = all<ProjectRow>(this.ctx.db, `SELECT * FROM projects ${opts.includeArchived ? "" : "WHERE archived_at IS NULL"} ORDER BY created_at`);
    return rows.map(toProject);
  }

  get(idOrSlug: string): Project {
    const row = get<ProjectRow>(this.ctx.db, "SELECT * FROM projects WHERE id = ? OR slug = ?", idOrSlug, idOrSlug);
    if (!row) throw new HttpError(404, `No project "${idOrSlug}"`, "project_not_found");
    return toProject(row);
  }

  byPath(path: string): Project | null {
    const real = realExisting(path);
    const projects = this.list();
    const direct = projects.filter((p) => within(real, p.root)).sort((a, b) => b.root.length - a.root.length)[0];
    if (direct) return direct;
    const mainRoot = this.mainRootOf(real);
    return mainRoot ? (projects.find((p) => p.root === mainRoot) ?? null) : null;
  }

  /** Main repo root of a path inside any checkout (a tiny sync git call, cached per path). */
  private mainRootOf(path: string): string | null {
    if (this.mainRoots.has(path)) return this.mainRoots.get(path) ?? null;
    let root: string | null = null;
    try {
      const cwd = statSync(path).isDirectory() ? path : dirname(path);
      const common = execFileSync("git", ["rev-parse", "--path-format=absolute", "--git-common-dir"], { cwd, encoding: "utf8", stdio: ["ignore", "pipe", "ignore"], timeout: 5000, windowsHide: true }).trim();
      if (basename(common) === ".git") root = realpathOr(dirname(common));
      else {
        const list = execFileSync("git", ["worktree", "list", "--porcelain"], { cwd, encoding: "utf8", stdio: ["ignore", "pipe", "ignore"], timeout: 5000, windowsHide: true });
        const first = /^worktree (.+)$/m.exec(list)?.[1];
        root = first ? realpathOr(first) : null;
      }
    } catch {
      root = null;
    }
    if (this.mainRoots.size > 1000) this.mainRoots.clear();
    this.mainRoots.set(path, root);
    return root;
  }

  /** The main checkout at `path` (`~` allowed), as its real path. 400 when it is no folder, no repository, or a part or a worktree of one. */
  private async mainCheckout(path: string): Promise<string> {
    const root = realpathOr(expandHome(path.trim()));
    if (!existsSync(root) || !statSync(root).isDirectory()) throw new HttpError(400, `${path} is not a directory`, "not_a_directory");
    const loc = await this.git.locate(root);
    if (!loc) throw new HttpError(400, `${root} is not a git repository`, "not_a_repo");
    if (loc.checkout !== root) throw new HttpError(400, `${root} is inside the repository ${loc.checkout}; add the repository root`, "not_repo_root");
    if (loc.mainRoot !== root) throw new HttpError(400, `${root} is a linked worktree of ${loc.mainRoot}; add the main checkout instead`, "is_worktree");
    return root;
  }

  async add(input: { root: string; name?: string; config?: VibeBoardConfig; commitConfig?: boolean }): Promise<Project> {
    const root = await this.mainCheckout(input.root);
    const existing = get<ProjectRow>(this.ctx.db, "SELECT * FROM projects WHERE root = ?", root);
    if (existing) {
      if (existing.archived_at) return this.update(existing.id, { archivedAt: null });
      return toProject(existing);
    }

    let config: VibeBoardConfig | null = null;
    if (input.config) {
      const errors = validateConfig(input.config);
      if (errors.length > 0) throw new HttpError(400, `Invalid config: ${errors.join("; ")}`, "config_invalid");
      config = input.config;
      // A committed config that the user confirmed unchanged is left alone (no reformatting, no dirty tree).
      if (!sameAsCommittedConfig(root, config)) await writeConfigFile(root, config);
    } else if (!existsSync(join(root, CONFIG_FILE))) {
      const detected = await this.detect(root);
      if (Object.keys(detected.config.apps).length > 0) {
        config = detected.config;
        await writeConfigFile(root, config);
      }
    } else {
      const read = parseConfigText(readFileSync(join(root, CONFIG_FILE), "utf8"));
      config = read.config;
    }

    // The owner asked to commit it (Add project's checkbox): thread checkouts start from a commit, so an untracked
    // config is missing there, the agent writes its own, and Apply later collides with the untracked one.
    if (input.commitConfig && config) await commitConfigFile(root);

    const name = (input.name?.trim() || config?.name || basename(root)).slice(0, 80);
    const id = newId("prj");
    const at = now();
    const icon = await detectProjectIcon(root);
    run(
      this.ctx.db,
      `INSERT INTO projects (id, slug, name, root, t3_project_id, icon, icon_checked, color, base_branch, config_error, created_at, updated_at, archived_at)
       VALUES (?, ?, ?, ?, NULL, ?, 1, ?, ?, NULL, ?, ?, NULL)`,
      id,
      this.uniqueSlug(name),
      name,
      root,
      icon,
      this.pickColor(),
      config?.baseBranch || (await detectBaseBranch(root)),
      at,
      at,
    );
    let project = this.get(id);
    this.loadConfig(project);
    this.ctx.bus.emit({ type: "projects.changed" });
    this.hooks.activated(project);
    await this.linkT3Project(project);
    project = this.get(id);
    this.ctx.log.info(`project added: ${project.slug}`, { root });
    return project;
  }

  update(id: Id, patch: Partial<Pick<Project, "name" | "icon" | "color" | "baseBranch" | "t3ProjectId" | "archivedAt">>): Project {
    const before = this.get(id);
    const sets: string[] = [];
    const params: (string | null)[] = [];
    const set = (column: string, value: string | null) => {
      sets.push(`${column} = ?`);
      params.push(value);
    };
    if (patch.name !== undefined) {
      if (typeof patch.name !== "string" || !patch.name.trim()) throw new HttpError(400, "name must not be empty");
      set("name", patch.name.trim().slice(0, 80));
    }
    if (patch.icon !== undefined) {
      set("icon", patch.icon);
      // The owner chose it (or cleared it): the startup finder must not replace it.
      sets.push("icon_checked = 1");
    }
    if (patch.color !== undefined) {
      if (typeof patch.color !== "string" || !/^#[0-9a-f]{3,8}$/i.test(patch.color)) throw new HttpError(400, "color must be a hex colour like #5b5bd6");
      set("color", patch.color);
    }
    if (patch.baseBranch !== undefined) {
      if (typeof patch.baseBranch !== "string" || !patch.baseBranch.trim() || patch.baseBranch.startsWith("-")) throw new HttpError(400, "baseBranch must be a branch name");
      set("base_branch", patch.baseBranch.trim());
    }
    if (patch.t3ProjectId !== undefined) set("t3_project_id", patch.t3ProjectId);
    if (patch.archivedAt !== undefined) set("archived_at", patch.archivedAt);
    if (sets.length === 0) return before;
    set("updated_at", now());
    run(this.ctx.db, `UPDATE projects SET ${sets.join(", ")} WHERE id = ?`, ...params, before.id);
    const after = this.get(before.id);
    if (before.archivedAt && !after.archivedAt) this.hooks.activated(after);
    if (!before.archivedAt && after.archivedAt) this.hooks.archived(after);
    this.ctx.bus.emit({ type: "projects.changed" });
    if (before.baseBranch !== after.baseBranch) this.ctx.bus.emit({ type: "board.changed", projectId: after.id, reason: "base-branch" });
    return after;
  }

  /** Archive: the repo, its config and all board data stay; only watching stops. */
  remove(id: Id): void {
    const project = this.get(id);
    if (project.archivedAt) return;
    this.update(project.id, { archivedAt: now() });
  }

  async summary(id: Id): Promise<ProjectSummary> {
    const project = this.get(id);
    const state = await this.hooks.stateOf(project.id).catch(() => null);
    const count = (sql: string, ...params: string[]): number => {
      try {
        return (get<{ n: number }>(this.ctx.db, sql, ...params)?.n ?? 0) as number;
      } catch {
        return 0;
      }
    };
    const pid = project.id;
    const inList = (values: readonly string[]) => values.map((v) => `'${v}'`).join(",");
    return {
      ...project,
      apps: appInfos(this.lastGoodConfig(pid)),
      branch: state?.branch ?? null,
      dirty: state ? state.dirty : false,
      screens: count("SELECT COUNT(*) AS n FROM screens WHERE project_id = ? AND removed_at IS NULL", pid),
      openComments: count("SELECT COUNT(*) AS n FROM comments WHERE project_id = ? AND status = 'open' AND deleted_at IS NULL AND approval != 'rejected'", pid),
      pendingApproval:
        count("SELECT COUNT(*) AS n FROM comments WHERE project_id = ? AND approval = 'pending' AND deleted_at IS NULL", pid) +
        count("SELECT COUNT(*) AS n FROM replies r JOIN comments c ON c.id = r.comment_id WHERE c.project_id = ? AND r.approval = 'pending' AND c.deleted_at IS NULL", pid),
      tasksWorking: count(`SELECT COUNT(*) AS n FROM tasks WHERE project_id = ? AND state IN (${inList(WORKING_TASK_STATES)})`, pid),
      tasksReview: count("SELECT COUNT(*) AS n FROM tasks WHERE project_id = ? AND state = 'review'", pid),
      failingFlows: count("SELECT COUNT(*) AS n FROM flows WHERE project_id = ? AND removed_at IS NULL AND quarantined = 0 AND json_extract(health, '$.failure') IS NOT NULL", pid),
      unexpectedChanges: count("SELECT COUNT(*) AS n FROM shots WHERE project_id = ? AND unexpected = 1 AND intended IS NULL AND state = 'current'", pid),
      // A warm-up's held device is not a run going on.
      runsActive: count(`SELECT COUNT(*) AS n FROM runs WHERE project_id = ? AND trigger != 'warm' AND status IN (${inList(ACTIVE_RUN_STATUSES)})`, pid),
      latestShots: this.latestShots(project),
    };
  }

  private latestShots(project: Project): ShotRef[] {
    // The primary device's (device ''): one look per screen.
    const rows = all<ShotRow>(this.ctx.db, "SELECT * FROM shots WHERE project_id = ? AND version IS NOT NULL AND device = '' ORDER BY created_at DESC LIMIT 100", project.id);
    const seen = new Set<string>();
    const refs: ShotRef[] = [];
    for (const row of rows) {
      if (seen.has(row.screen_id)) continue;
      seen.add(row.screen_id);
      refs.push(toShotRef(toShot(row, project.slug)));
      if (refs.length === 6) break;
    }
    return refs;
  }

  config(id: Id): VibeBoardConfig {
    const project = this.get(id);
    const read = this.loadConfig(project);
    if (read.config) return read.config;
    throw new HttpError(422, read.error, "config_invalid");
  }

  /** The config and its problem, for the config editor. */
  configState(id: Id): { config: VibeBoardConfig | null; path: string; error: string | null } {
    const project = this.get(id);
    const read = this.loadConfig(project);
    return { config: read.config, path: join(project.root, CONFIG_FILE), error: read.error };
  }

  /** The newest valid config seen (the board keeps rendering while a broken edit is fixed). */
  lastGoodConfig(id: Id): VibeBoardConfig | null {
    const project = this.get(id);
    const read = this.loadConfig(project);
    return read.config ?? this.lastGood.get(project.id) ?? null;
  }

  /** Re-read after a file change; notifies when validity or content changed. */
  reloadConfig(id: Id): void {
    const project = this.get(id);
    const before = this.configs.get(project.id)?.read;
    const after = this.loadConfig(project);
    if (JSON.stringify(before) !== JSON.stringify(after)) this.hooks.configChanged(this.get(project.id));
  }

  private readonly mergedConfigs = new WeakMap<VibeBoardConfig, { storeKey: string; config: VibeBoardConfig }>();

  /** The repo's config with the project flow store's apps merged in. */
  private loadConfig(project: Project): ConfigRead {
    const read = this.loadRepoConfig(project);
    const store = readStoreApps(flowStoreDir(this.ctx.home, project.id));
    if (store.error) return { config: null, error: store.error };
    if (!read.config || Object.keys(store.apps).length === 0) return read;
    const storeKey = JSON.stringify(store.apps);
    const cached = this.mergedConfigs.get(read.config);
    if (cached && cached.storeKey === storeKey) return { config: cached.config, error: null };
    const config = mergeStoreApps(read.config, store.apps);
    this.mergedConfigs.set(read.config, { storeKey, config });
    return { config, error: null };
  }

  /** The repo's own config file. Cached by mtime and size, so a stat per call keeps it fresh even without the watcher. */
  private loadRepoConfig(project: Project): ConfigRead {
    const path = join(project.root, CONFIG_FILE);
    let read: ConfigRead;
    let st: { mtimeMs: number; size: number } | null = null;
    try {
      st = statSync(path);
    } catch {
      st = null;
    }
    const cached = this.configs.get(project.id);
    if (st && cached && cached.mtimeMs === st.mtimeMs && cached.size === st.size) read = cached.read;
    else if (!st) read = { config: null, error: `${CONFIG_FILE} is missing in ${project.root}` };
    else {
      try {
        read = parseConfigText(readFileSync(path, "utf8"));
      } catch (err) {
        read = { config: null, error: `cannot read ${CONFIG_FILE}: ${(err as Error).message}` };
      }
      this.configs.set(project.id, { mtimeMs: st.mtimeMs, size: st.size, read });
    }
    if (!st) this.configs.delete(project.id);
    if (read.config) this.lastGood.set(project.id, read.config);
    if (read.error !== project.configError) {
      run(this.ctx.db, "UPDATE projects SET config_error = ?, updated_at = ? WHERE id = ?", read.error, now(), project.id);
      this.ctx.bus.emit({ type: "projects.changed" });
    }
    return read;
  }

  async detect(root: string): Promise<{ root: string; config: VibeBoardConfig; notes: string[] }> {
    const real = await this.mainCheckout(root);
    // The repo already carries a valid vibeboard.config.json: propose it as is (adding the project then
    // leaves the file untouched). An invalid one is reported and a fresh proposal is made.
    const path = join(real, CONFIG_FILE);
    let invalid: string | null = null;
    if (existsSync(path)) {
      try {
        const read = parseConfigText(readFileSync(path, "utf8"));
        if (read.config && !read.error) return { root: real, config: read.config, notes: [`Found ${CONFIG_FILE} in the repository: using it as is.`] };
        invalid = read.error;
      } catch (err) {
        invalid = (err as Error).message;
      }
    }
    const detected = await detectConfig(real, { baseBranch: await detectBaseBranch(real) });
    if (invalid) detected.notes.unshift(`${CONFIG_FILE} in the repository is invalid (${invalid}); this is a fresh proposal that replaces it.`);
    return { root: real, ...detected };
  }

  async writeConfig(id: Id, config: VibeBoardConfig): Promise<void> {
    const project = this.get(id);
    const errors = validateConfig(config);
    if (errors.length > 0) throw new HttpError(400, `Invalid config: ${errors.join("; ")}`, "config_invalid");
    await writeConfigFile(project.root, config);
    this.reloadConfig(project.id);
  }

  /** Link projects to T3 (once T3 is connected); failures leave t3ProjectId null for the next try. */
  async linkT3Projects(): Promise<void> {
    if (this.linking) return;
    this.linking = true;
    try {
      for (const project of this.list()) if (!project.t3ProjectId) await this.linkT3Project(project);
    } finally {
      this.linking = false;
    }
  }

  private async linkT3Project(project: Project): Promise<void> {
    const t3 = this.ctx.services.t3;
    if (!t3 || project.t3ProjectId) return;
    try {
      if (!t3.status().connected) return;
      const t3ProjectId = await t3.ensureProject(project.root, project.name);
      this.update(project.id, { t3ProjectId });
    } catch (err) {
      this.ctx.log.warn(`could not link ${project.slug} to a T3 project`, { error: (err as Error).message });
    }
  }

  private uniqueSlug(name: string): string {
    const base = slugify(name);
    const taken = new Set(all<{ slug: string }>(this.ctx.db, "SELECT slug FROM projects").map((r) => r.slug));
    let slug = base;
    for (let n = 2; taken.has(slug); n++) slug = `${base}-${n}`;
    return slug;
  }

  private pickColor(): string {
    const used = all<{ color: string }>(this.ctx.db, "SELECT color FROM projects");
    const counts = PROJECT_COLORS.map((c) => used.filter((u) => u.color === c).length);
    return PROJECT_COLORS[counts.indexOf(Math.min(...counts))];
  }
}

/** origin/HEAD's branch, else main / master, else the current branch. */
export async function detectBaseBranch(root: string): Promise<string> {
  const remoteHead = await runGit(root, ["symbolic-ref", "-q", "--short", "refs/remotes/origin/HEAD"]).catch(() => null);
  if (remoteHead?.code === 0 && remoteHead.stdout.trim()) return remoteHead.stdout.trim().replace(/^origin\//, "");
  for (const name of ["main", "master"]) {
    const r = await runGit(root, ["rev-parse", "--verify", "-q", `refs/heads/${name}`]).catch(() => null);
    if (r?.code === 0) return name;
  }
  const current = await runGit(root, ["symbolic-ref", "-q", "--short", "HEAD"]).catch(() => null);
  return current?.code === 0 && current.stdout.trim() ? current.stdout.trim() : "main";
}

/** The repo's vibeboard.config.json parses to exactly `config`. */
function sameAsCommittedConfig(root: string, config: VibeBoardConfig): boolean {
  const path = join(root, CONFIG_FILE);
  if (!existsSync(path)) return false;
  try {
    const read = parseConfigText(readFileSync(path, "utf8"));
    return read.config !== null && !read.error && JSON.stringify(read.config) === JSON.stringify(config);
  } catch {
    return false;
  }
}

/**
 * Commits vibeboard.config.json alone on the checked-out branch, as the owner's action (hooks and signing apply).
 * Nothing to commit (already committed, unchanged) is fine; a refusal (a hook, a detached HEAD) is an HttpError.
 */
export async function commitConfigFile(root: string): Promise<void> {
  const status = await runGit(root, ["status", "--porcelain", "--", CONFIG_FILE]);
  if (!status.stdout.trim()) return;
  const added = await userGit(root, ["add", "--", CONFIG_FILE]);
  if (added.code !== 0) throw new HttpError(409, `Could not stage ${CONFIG_FILE}: ${gitOutput(added, 400)}`, "commit_failed");
  const r = await userGit(root, ["commit", "-m", "Add vibeboard config", "--", CONFIG_FILE]);
  if (r.code !== 0) throw new HttpError(409, `The project was not added: committing ${CONFIG_FILE} failed: ${gitOutput(r, 600)}`, "commit_failed");
}
