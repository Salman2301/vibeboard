// GET /api/p/:project/design-system (docs/plans/design-system-and-menus.md, C2): the design system of the project's
// main checkout (design.ts), which screens use each token and component (their current shots' element maps), and the
// design-system files changed since those shots with the screens they reach. Owner only (the router's default
// access): token files and component paths are code. Recapture is the board's capture by screen.
import { lstatSync, readFileSync } from "node:fs";
import { join } from "node:path";
import type { Ctx, Router } from "../core/context.ts";
import type { DesignChanges, DesignFile, DesignSystem, ElementMap, GitState, Id, Project } from "../shared/types.ts";
import type { BoardServiceImpl, StateCache } from "./board.ts";
import { MAX_DESIGN_FILE_BYTES, mapFingerprint, readDesignSystem, scanDesignSystem, usesComponent, withUsage, type MapFingerprint } from "./design.ts";
import type { GitServiceImpl } from "./git.ts";
import type { MapStore } from "./maps.ts";
import type { ProjectsServiceImpl } from "./projects.ts";
import { all } from "./rows.ts";

/** Distinct shot trees diffed against the working tree at most (screens captured at other trees: no changes known). */
const MAX_TREES = 30;
const FINGERPRINT_CACHE = 500;

export interface DesignDeps {
  ctx: Ctx;
  projects: ProjectsServiceImpl;
  git: GitServiceImpl;
  board: BoardServiceImpl;
  maps: MapStore;
  /** The main checkouts' git states as the board keeps them; without it git is asked each time. */
  states?: Pick<StateCache, "get">;
}

interface ShotRow {
  screen_id: string;
  tree: string;
  confirmed_tree: string | null;
  map_hash: string | null;
}

export class DesignService {
  private deps: DesignDeps;
  private fingerprints = new Map<string, MapFingerprint>();
  private cache = new Map<Id, { key: string; value: DesignSystem }>();

  constructor(deps: DesignDeps) {
    this.deps = deps;
  }

  async designSystem(projectId: Id): Promise<DesignSystem> {
    const project = this.deps.projects.get(projectId);
    const config = this.deps.projects.lastGoodConfig(project.id);
    const state = await (this.deps.states?.get(project.id) ?? this.deps.git.state(project.id)).catch(() => null);
    const stamp = this.deps.ctx.db.prepare("SELECT COUNT(*) AS n, MAX(confirmed_at) AS at FROM shots WHERE project_id = ?").get(project.id) as { n: number; at: string | null };
    const key = JSON.stringify([state?.tree ?? null, stamp.n, stamp.at, config?.designSystem ?? null, config?.apps ? Object.keys(config.apps) : null]);
    const cached = this.cache.get(project.id);
    if (cached?.key === key) return cached.value;

    const listed = await this.listFiles(project.root);
    const scan = scanDesignSystem(listed, config?.designSystem ?? null);
    const read = readDesignSystem(scan, (path) => readSmall(project.root, path));
    const screens = this.screenOrder(project.id);
    const rows = this.currentShots(project.id);
    const fps = new Map<string, MapFingerprint[]>(screens.map((id) => [id, []]));
    for (const r of rows) if (r.map_hash && fps.has(r.screen_id)) fps.get(r.screen_id)!.push(this.fingerprint(project, r.map_hash));
    // Screens with no element map say nothing about usage.
    const withMaps = new Map([...fps].filter(([, list]) => list.length > 0));
    const used = withUsage(read, withMaps);
    const changes = state ? await this.changes(project, state, read.files, screens, rows, fps) : { files: [], screens: [] };
    const value: DesignSystem = { source: scan.source, files: read.files, tokens: used.tokens, components: used.components, storybook: scan.storybook, changes, truncated: read.truncated };
    this.cache.set(project.id, { key, value });
    return value;
  }

  /** Tracked and untracked files of the checkout (ignored ones left out). */
  private async listFiles(root: string): Promise<string[]> {
    const out = await this.deps.git.exec(root, ["ls-files", "-co", "--exclude-standard", "-z"]).catch(() => "");
    return out.split("\0").filter(Boolean);
  }

  private screenOrder(projectId: Id): string[] {
    return all<{ id: string }>(this.deps.ctx.db, "SELECT id FROM screens WHERE project_id = ? AND removed_at IS NULL ORDER BY app, flow_id, ord, id", projectId).map((r) => r.id);
  }

  /** The board's current shots of every device (base board: no page shots, tries or tainted shots). */
  private currentShots(projectId: Id): ShotRow[] {
    return all<ShotRow>(
      this.deps.ctx.db,
      "SELECT screen_id, tree, confirmed_tree, map_hash FROM shots WHERE project_id = ? AND state = 'current' AND version IS NOT NULL AND tainted = 0 AND page_id IS NULL",
      projectId,
    );
  }

  private fingerprint(project: Project, hash: string): MapFingerprint {
    const known = this.fingerprints.get(hash);
    if (known) return known;
    let map: ElementMap | null = null;
    try {
      map = JSON.parse(readFileSync(this.deps.maps.path(project.id, hash), "utf8")) as ElementMap;
    } catch {
      map = null;
    }
    const fp = mapFingerprint(map, project.root);
    this.fingerprints.set(hash, fp);
    if (this.fingerprints.size > FINGERPRINT_CACHE) this.fingerprints.delete(this.fingerprints.keys().next().value as string);
    return fp;
  }

  /**
   * Design-system files changed between each screen's current shots (the tree their image was last reproduced at)
   * and the working tree. A component file reaches the screens whose maps use it (else, unused by any map, the
   * app's screens); token, Tailwind and stylesheet files reach the screens of the apps whose inputs cover them,
   * else every screen; Storybook files reach none.
   */
  private async changes(project: Project, state: GitState, files: DesignFile[], screens: string[], rows: ShotRow[], fps: Map<string, MapFingerprint[]>): Promise<DesignChanges> {
    if (state.quality === "unknown" || !state.tree) return { files: [], screens: [] };
    const kinds = new Map(files.filter((f) => f.kind !== "storybook").map((f) => [f.path, f.kind]));
    if (kinds.size === 0) return { files: [], screens: [] };
    const treesOf = new Map<string, Set<string>>();
    for (const r of rows) {
      const tree = r.confirmed_tree || r.tree;
      if (!tree || tree === state.tree) continue;
      treesOf.set(r.screen_id, (treesOf.get(r.screen_id) ?? new Set()).add(tree));
    }
    const trees = [...new Set([...treesOf.values()].flatMap((s) => [...s]))].slice(0, MAX_TREES);
    const changedAt = new Map<string, Set<string>>();
    for (const tree of trees) {
      const changed = await this.deps.git.changedBetween(project.root, tree, state.tree).catch(() => [] as string[]);
      changedAt.set(tree, new Set(changed.filter((f) => kinds.has(f))));
    }
    // file → the screens whose shots predate a change to it
    const stale = new Map<string, Set<string>>();
    for (const [screen, set] of treesOf) {
      for (const tree of set) for (const f of changedAt.get(tree) ?? []) stale.set(f, (stale.get(f) ?? new Set()).add(screen));
    }
    const known = new Set(screens);
    const out: DesignChanges["files"] = [];
    const reached = new Set<string>();
    for (const [path, behind] of stale) {
      const kind = kinds.get(path)!;
      let precision: "component" | "app" = "app";
      let candidates: string[];
      if (kind === "components") {
        const comp = { name: "", file: path };
        const users = screens.filter((id) => usesComponent(fps.get(id) ?? [], comp));
        if (users.length) {
          precision = "component";
          candidates = users;
        } else candidates = this.deps.board.affectedScreens(project.id, [path]);
      } else {
        candidates = this.deps.board.affectedScreens(project.id, [path]);
        if (candidates.length === 0) candidates = screens;
      }
      const hit = screens.filter((id) => known.has(id) && behind.has(id) && candidates.includes(id));
      if (hit.length === 0) continue;
      for (const id of hit) reached.add(id);
      out.push({ path, kind, precision, screens: hit });
    }
    out.sort((a, b) => a.path.localeCompare(b.path));
    return { files: out, screens: screens.filter((id) => reached.has(id)) };
  }
}

/** A small regular file of the checkout as text; null when missing, a symlink, a folder or too large. */
function readSmall(root: string, path: string): string | null {
  if (path.split("/").includes("..")) return null;
  const abs = join(root, path);
  try {
    const info = lstatSync(abs);
    if (!info.isFile() || info.size > MAX_DESIGN_FILE_BYTES) return null;
    return readFileSync(abs, "utf8");
  } catch {
    return null;
  }
}

/** Registers GET /api/p/:project/design-system (owner only). */
export function registerDesignRoutes(router: Router, design: DesignService): void {
  router.get("/api/p/:project/design-system", (rc) => design.designSystem(rc.project().id));
}
