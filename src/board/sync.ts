// Persist the flows found in a repo as lanes, screens and arrows. Nothing is deleted:
// missing flows and screens are marked removed (their comments and versions stay), a
// screen belongs to the flow made for it (the target wins, docs/plans/screen-flows-and-store.md),
// and renames carry history over.
import { existsSync } from "node:fs";
import { join } from "node:path";
import type { DatabaseSync } from "node:sqlite";
import type { VibeBoardConfig } from "../shared/config.ts";
import type { DiscoveredFlow } from "../core/context.ts";
import { screenAtPath, urlPath } from "../shared/flowsteps.ts";
import type { FlowStep } from "../shared/types.ts";
import { newId, now, titleFromId, toJson } from "../core/util.ts";
import { DEFAULT_HEALTH, all, run, tx } from "./rows.ts";
import type { FlowRow, ScreenRow } from "./rows.ts";

/** Lanes brought in by the flow-board import: no file backs them, so discovery never removes them. */
export const IMPORTED_FLOW_PREFIX = "flow-board:";

const isImported = (flowId: string): boolean => flowId.startsWith(IMPORTED_FLOW_PREFIX);

interface Ordered {
  flow: DiscoveredFlow;
  screenIds: string[];
}

/** Share of screens two lists have in common (Jaccard). */
function overlap(a: readonly string[], b: readonly string[]): number {
  if (a.length === 0 || b.length === 0) return 0;
  const sa = new Set(a);
  const sb = new Set(b);
  let common = 0;
  for (const id of sa) if (sb.has(id)) common++;
  return common / (sa.size + sb.size - common);
}

export interface SyncResult {
  changed: boolean;
  removedFlows: string[];
  renamedScreens: { from: string; to: string }[];
}

/** `proposed`: flow id -> the task adding it, for flows to store as proposed (new rows are inserted so). */
export function syncFlowRows(db: DatabaseSync, projectId: string, root: string, config: VibeBoardConfig | null, discovered: DiscoveredFlow[], proposed: ReadonlyMap<string, string> = new Map()): SyncResult {
  return tx(db, () => new FlowSync(db, projectId, root, config, proposed).apply(discovered));
}

class FlowSync {
  private db: DatabaseSync;
  private projectId: string;
  private root: string;
  private config: VibeBoardConfig | null;
  private proposed: ReadonlyMap<string, string>;
  private flows = new Map<string, FlowRow>();
  private screens = new Map<string, ScreenRow>();
  private aliases = new Map<string, string>();
  private at = now();
  private changed = false;

  constructor(db: DatabaseSync, projectId: string, root: string, config: VibeBoardConfig | null, proposed: ReadonlyMap<string, string>) {
    this.db = db;
    this.projectId = projectId;
    this.root = root;
    this.config = config;
    this.proposed = proposed;
    for (const f of all<FlowRow>(db, "SELECT * FROM flows WHERE project_id = ?", projectId)) this.flows.set(f.id, f);
    for (const s of all<ScreenRow>(db, "SELECT * FROM screens WHERE project_id = ?", projectId)) this.indexScreen(s);
  }

  private indexScreen(s: ScreenRow): void {
    this.screens.set(s.id, s);
    for (const alias of JSON.parse(s.aliases || "[]") as string[]) this.aliases.set(alias, s.id);
  }

  private canonical(id: string): string {
    return this.screens.has(id) ? id : (this.aliases.get(id) ?? id);
  }

  apply(input: DiscoveredFlow[]): SyncResult {
    this.markProposed();
    const ordered = this.order(input);
    const discoveredIds = new Set(ordered.map((o) => o.flow.path));
    const removing = this.flowsToRemove(ordered, discoveredIds);
    const renamedFrom = this.detectFlowRenames(ordered, removing);
    const renamedScreens = this.detectScreenRenames(ordered, renamedFrom);
    // Screen renames change ids: re-resolve every list against the updated index.
    for (const o of ordered) o.screenIds = this.screensOf(o.flow);
    this.upsertFlows(ordered, renamedFrom);
    for (const id of removing) {
      run(this.db, "UPDATE flows SET removed_at = ? WHERE project_id = ? AND id = ?", this.at, this.projectId, id);
      this.changed = true;
    }
    const active = this.activeFlowLists(ordered, new Set(removing));
    const owners = this.upsertScreens(ordered, active);
    this.markDuplicates(active, owners);
    this.rebuildEdges(ordered);
    return { changed: this.changed, removedFlows: removing, renamedScreens };
  }

  /**
   * Flows a task is adding are proposed before ownership is worked out: a task's new flow must not take a screen
   * from an applied flow, even until the next sync. Rows that do not exist yet are inserted proposed (upsertFlows).
   */
  private markProposed(): void {
    for (const [flowId, taskId] of this.proposed) {
      const row = this.flows.get(flowId);
      if (!row || row.proposed_by === taskId) continue;
      run(this.db, "UPDATE flows SET proposed_by = ? WHERE project_id = ? AND id = ?", taskId, this.projectId, flowId);
      row.proposed_by = taskId;
      this.changed = true;
    }
  }

  /** Config app order, then the order discovery gave (file path order within an app). */
  private order(input: DiscoveredFlow[]): Ordered[] {
    const appOrder = Object.keys(this.config?.apps ?? {});
    const rank = (app: string) => {
      const i = appOrder.indexOf(app);
      return i < 0 ? appOrder.length : i;
    };
    const seen = new Set<string>();
    const unique = input.filter((f) => f && typeof f.path === "string" && f.path && !seen.has(f.path) && seen.add(f.path));
    return unique
      .map((flow, index) => ({ flow, index }))
      .sort((a, b) => rank(a.flow.app) - rank(b.flow.app) || a.index - b.index)
      .map(({ flow }) => ({ flow, screenIds: this.screensOf(flow) }));
  }

  /**
   * A flow whose screenshot names are only known at run time (dynamic names, custom runners) is
   * discovered with no screens: it keeps the screens its runs captured.
   */
  private screensOf(flow: DiscoveredFlow): string[] {
    const found = dedupe((flow.screens ?? []).map((s) => this.canonical(s.screenId)));
    if (found.length > 0) return found;
    const stored = this.flows.get(flow.path)?.screen_ids;
    return stored ? dedupe((JSON.parse(stored) as string[]).map((id) => this.canonical(id))) : [];
  }

  /**
   * Active flows that are not in this discovery. A flow is only removed when its file is gone
   * or this discovery covered its app (so a partial, per-app discovery never removes the others).
   * Proposed flows live in a task worktree and imported lanes have no file: both stay.
   */
  private flowsToRemove(ordered: Ordered[], discoveredIds: Set<string>): string[] {
    const coveredApps = new Set(ordered.map((o) => o.flow.app));
    const removing: string[] = [];
    for (const f of this.flows.values()) {
      if (f.removed_at || discoveredIds.has(f.id) || f.proposed_by || isImported(f.id)) continue;
      if (coveredApps.has(f.app) || !existsSync(join(this.root, f.path))) removing.push(f.id);
    }
    return removing;
  }

  /** A new flow file whose screens mostly match a removed flow of the same app is that flow, renamed. */
  private detectFlowRenames(ordered: Ordered[], removing: string[]): Map<string, FlowRow> {
    const pool = [...this.flows.values()].filter((f) => (f.removed_at || removing.includes(f.id)) && !isImported(f.id));
    const used = new Set<string>();
    const renamedFrom = new Map<string, FlowRow>();
    for (const o of ordered) {
      if (this.flows.has(o.flow.path)) continue;
      let best: { row: FlowRow; score: number } | null = null;
      for (const row of pool) {
        if (used.has(row.id) || row.app !== o.flow.app) continue;
        const score = overlap(JSON.parse(row.screen_ids || "[]") as string[], o.screenIds);
        if (score >= 0.5 && (!best || score > best.score)) best = { row, score };
      }
      if (best) {
        used.add(best.row.id);
        renamedFrom.set(o.flow.path, best.row);
      }
    }
    return renamedFrom;
  }

  /**
   * A screenshot renamed in place: same flow, same number of screens, the old name taken by no
   * flow any more and the new name never seen. The screen keeps its versions, position and
   * comments (the old id becomes an alias).
   */
  private detectScreenRenames(ordered: Ordered[], renamedFrom: Map<string, FlowRow>): { from: string; to: string }[] {
    const taken = new Set(ordered.flatMap((o) => o.screenIds));
    const renames: { from: string; to: string }[] = [];
    for (const o of ordered) {
      const prior = this.flows.get(o.flow.path) ?? renamedFrom.get(o.flow.path);
      if (!prior) continue;
      const before = JSON.parse(prior.screen_ids || "[]") as string[];
      if (before.length !== o.screenIds.length) continue;
      for (let i = 0; i < before.length; i++) {
        const from = this.canonical(before[i]);
        const to = o.screenIds[i];
        if (from === to || taken.has(from) || this.screens.has(to) || this.aliases.has(to) || !this.screens.has(from)) continue;
        this.renameScreen(from, to);
        renames.push({ from, to });
      }
    }
    return renames;
  }

  private renameScreen(from: string, to: string): void {
    const row = this.screens.get(from) as ScreenRow;
    const aliases = dedupe([...(JSON.parse(row.aliases || "[]") as string[]), from]);
    run(this.db, "UPDATE screens SET id = ?, aliases = ? WHERE project_id = ? AND id = ?", to, toJson(aliases), this.projectId, from);
    run(this.db, "UPDATE shots SET screen_id = ? WHERE project_id = ? AND screen_id = ?", to, this.projectId, from);
    run(this.db, "UPDATE OR IGNORE edges SET from_screen = ? WHERE project_id = ? AND from_screen = ?", to, this.projectId, from);
    run(this.db, "UPDATE OR IGNORE edges SET to_screen = ? WHERE project_id = ? AND to_screen = ?", to, this.projectId, from);
    // Every flow that names the old id (its list, its target, its screenshot steps) names the new one.
    for (const f of this.flows.values()) {
      const ids = JSON.parse(f.screen_ids || "[]") as string[];
      const steps = parseSteps(f.steps);
      const shoots = steps.some((s) => s.kind === "shot" && s.screenId === from);
      if (!ids.includes(from) && f.target_screen !== from && !shoots) continue;
      f.screen_ids = toJson(ids.map((id) => (id === from ? to : id)));
      if (f.target_screen === from) f.target_screen = to;
      if (shoots) f.steps = toJson(steps.map((s) => (s.kind === "shot" && s.screenId === from ? { ...s, screenId: to } : s)));
      run(this.db, "UPDATE flows SET screen_ids = ?, target_screen = ?, steps = ? WHERE project_id = ? AND id = ?", f.screen_ids, f.target_screen, f.steps, this.projectId, f.id);
    }
    this.screens.delete(from);
    this.indexScreen({ ...row, id: to, aliases: toJson(aliases) });
    this.changed = true;
  }

  private upsertFlows(ordered: Ordered[], renamedFrom: Map<string, FlowRow>): void {
    const ordInApp = new Map<string, number>();
    for (const o of ordered) {
      const f = o.flow;
      const ord = ordInApp.get(f.app) ?? 0;
      ordInApp.set(f.app, ord + 1);
      const existing = this.flows.get(f.path);
      const carried = renamedFrom.get(f.path);
      const name = (f.name || "").trim() || titleFromId(f.path.split("/").pop()?.replace(/\.[^.]+$/, "") ?? f.path);
      const watch = toJson(strings(f.watch));
      const roles = toJson(strings(f.roles));
      const variantRoles = toJson(strings(f.variantRoles));
      const screenIds = toJson(o.screenIds);
      const { target, steps, deps } = this.readOf(o, existing);
      if (existing) {
        const same =
          existing.app === f.app &&
          existing.name === name &&
          existing.watch === watch &&
          existing.roles === roles &&
          (existing.variant_roles ?? "[]") === variantRoles &&
          existing.ord === ord &&
          existing.screen_ids === screenIds &&
          existing.target_screen === target &&
          existing.steps === steps &&
          existing.deps === deps &&
          !existing.removed_at;
        if (same) continue;
        run(
          this.db,
          "UPDATE flows SET app = ?, path = ?, name = ?, watch = ?, roles = ?, variant_roles = ?, ord = ?, screen_ids = ?, target_screen = ?, steps = ?, deps = ?, removed_at = NULL WHERE project_id = ? AND id = ?",
          f.app,
          f.path,
          name,
          watch,
          roles,
          variantRoles,
          ord,
          screenIds,
          target,
          steps,
          deps,
          this.projectId,
          f.path,
        );
      } else {
        run(
          this.db,
          `INSERT INTO flows (project_id, id, app, path, name, watch, roles, variant_roles, proposed_by, ord, quarantined, health, screen_ids, target_screen, duplicate_of, steps, deps, added_at, removed_at)
           VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, NULL, ?, ?, ?, NULL)`,
          this.projectId,
          f.path,
          f.app,
          f.path,
          name,
          watch,
          roles,
          variantRoles,
          this.proposed.get(f.path) ?? null,
          ord,
          carried?.quarantined ?? 0,
          carried?.health ?? toJson(DEFAULT_HEALTH),
          screenIds,
          target,
          steps,
          deps,
          carried?.added_at ?? this.at,
        );
      }
      this.flows.set(f.path, {
        project_id: this.projectId,
        id: f.path,
        app: f.app,
        path: f.path,
        name,
        watch,
        roles,
        variant_roles: variantRoles,
        proposed_by: existing ? existing.proposed_by : (this.proposed.get(f.path) ?? null),
        ord,
        quarantined: existing?.quarantined ?? carried?.quarantined ?? 0,
        health: existing?.health ?? carried?.health ?? toJson(DEFAULT_HEALTH),
        screen_ids: screenIds,
        target_screen: target,
        duplicate_of: existing?.duplicate_of ?? null,
        steps,
        deps,
        added_at: existing?.added_at ?? carried?.added_at ?? this.at,
        removed_at: null,
      });
      this.changed = true;
    }
  }

  /**
   * What the file says about a flow: its target (the screen of its last screenshot), its steps (screenshot steps
   * naming canonical screen ids) and the files it runs, as stored JSON. A flow whose screenshot names are only known
   * at run time keeps the target and steps stored before, as it keeps its screens.
   */
  private readOf(o: Ordered, existing: FlowRow | undefined): { target: string | null; steps: string; deps: string } {
    const steps = this.stepsOf(o.flow);
    const deps = strings(o.flow.deps);
    const found = (o.flow.screens ?? []).length > 0;
    if (found || !existing) return { target: found ? this.lastShot(o.flow, steps) : null, steps: toJson(steps), deps: toJson(deps) };
    // Named at run time: the screens its runs took are the truth. Its screenshot steps name what the file says
    // (`snap("positions")`), which a prefix added at run time may turn into "mobile-positions": match them to those
    // screens, and take the last screen it shoots (else the last one its runs took) as its target.
    const taken = o.screenIds;
    const read = steps.length > 0 ? matchTaken(steps, taken) : (JSON.parse(existing.steps || "[]") as FlowStep[]);
    const lastShot = [...read].reverse().find((s) => s.kind === "shot" && s.screenId && taken.includes(s.screenId))?.screenId ?? null;
    const stored = existing.target_screen ? this.canonical(existing.target_screen) : null;
    return {
      target: lastShot ?? (stored && taken.includes(stored) ? stored : (taken.at(-1) ?? stored)),
      steps: steps.length > 0 ? toJson(read) : existing.steps,
      deps: deps.length > 0 ? toJson(deps) : existing.deps,
    };
  }

  /**
   * The screen of a flow's last screenshot. Discovery lists each screen once, where it is first taken, so a flow that
   * goes back to a screen (home, settings, home) ends on a screen its list has earlier: the shot steps say which.
   * Steps that never shoot the last screen of the list were cut short (a very long flow) or not read: the list
   * is all there is then.
   */
  private lastShot(flow: DiscoveredFlow, steps: FlowStep[]): string | null {
    const listed = (flow.screens ?? []).at(-1);
    const last = listed ? this.canonical(listed.screenId) : null;
    const shots = steps.flatMap((s) => (s.kind === "shot" && s.screenId ? [s.screenId] : []));
    return last && shots.includes(last) ? (shots.at(-1) as string) : last;
  }

  /** The discovered steps that are well formed, each screenshot step naming the canonical screen (aliases resolved). */
  private stepsOf(flow: DiscoveredFlow): FlowStep[] {
    const steps = Array.isArray(flow.steps) ? flow.steps : [];
    return steps
      .filter((s) => s && typeof s.kind === "string" && typeof s.label === "string")
      .map((s) => (s.kind === "shot" && typeof s.screenId === "string" && s.screenId ? { ...s, screenId: this.canonical(s.screenId) } : s));
  }

  /** Screen lists of every flow still on the board: discovered, imported, proposed and other apps' flows. */
  private activeFlowLists(ordered: Ordered[], removing: Set<string>): Map<string, string[]> {
    const lists = new Map<string, string[]>();
    for (const o of ordered) lists.set(o.flow.path, o.screenIds);
    for (const f of this.flows.values()) {
      if (lists.has(f.id) || f.removed_at || removing.has(f.id)) continue;
      lists.set(f.id, (JSON.parse(f.screen_ids || "[]") as string[]).map((id) => this.canonical(id)));
    }
    return lists;
  }

  /** Writes each taken screen with its owner and marks the others removed; returns screen id -> owner flow. */
  private upsertScreens(ordered: Ordered[], active: Map<string, string[]>): Map<string, string> {
    const takers = new Map<string, string[]>();
    for (const [flowId, ids] of active) for (const id of ids) takers.set(id, [...(takers.get(id) ?? []), flowId]);
    const targeters = new Map<string, string[]>();
    for (const flowId of active.keys()) {
      const target = this.targetOf(flowId, active);
      if (target) targeters.set(target, [...(targeters.get(target) ?? []), flowId]);
    }
    const owners = new Map<string, string>();
    const appOf = new Map<string, string>();
    for (const [flowId] of active) appOf.set(flowId, this.flows.get(flowId)?.app ?? ordered.find((o) => o.flow.path === flowId)?.flow.app ?? "");
    const titles = this.config?.screens?.titles ?? {};
    const routes = this.config?.screens?.routes ?? {};

    for (const [screenId, flowIds] of takers) {
      const existing = this.screens.get(screenId);
      const home = this.ownerOf(flowIds, targeters.get(screenId) ?? [], existing?.flow_id);
      owners.set(screenId, home);
      const ord = Math.max(0, (active.get(home) ?? []).indexOf(screenId));
      const app = appOf.get(home) || existing?.app || "";
      if (!existing) {
        run(
          this.db,
          `INSERT INTO screens (project_id, id, title, app, aliases, flow_id, ord, route, pos_x, pos_y, version_seq, first_seen_at, removed_at)
           VALUES (?, ?, ?, ?, '[]', ?, ?, ?, NULL, NULL, 0, ?, NULL)`,
          this.projectId,
          screenId,
          titles[screenId] ?? titleFromId(screenId),
          app,
          home,
          ord,
          routes[screenId] ?? null,
          this.at,
        );
        this.indexScreen({ project_id: this.projectId, id: screenId, title: titles[screenId] ?? titleFromId(screenId), app, aliases: "[]", flow_id: home, ord, route: routes[screenId] ?? null, pos_x: null, pos_y: null, version_seq: 0, first_seen_at: this.at, removed_at: null });
        this.changed = true;
        continue;
      }
      const title = titles[screenId] ?? existing.title;
      const route = routes[screenId] ?? existing.route;
      if (existing.flow_id === home && existing.ord === ord && existing.app === app && existing.title === title && existing.route === route && !existing.removed_at) continue;
      run(this.db, "UPDATE screens SET flow_id = ?, ord = ?, app = ?, title = ?, route = ?, removed_at = NULL WHERE project_id = ? AND id = ?", home, ord, app, title, route, this.projectId, screenId);
      this.changed = true;
    }
    for (const s of this.screens.values()) {
      if (takers.has(s.id) || s.removed_at) continue;
      run(this.db, "UPDATE screens SET removed_at = ? WHERE project_id = ? AND id = ?", this.at, this.projectId, s.id);
      this.changed = true;
    }
    return owners;
  }

  /** The screen a flow is for, when it still takes it (an id from before a rename resolves to the screen now). */
  private targetOf(flowId: string, active: Map<string, string[]>): string | null {
    const stored = this.flows.get(flowId)?.target_screen;
    const target = stored ? this.canonical(stored) : null;
    return target && (active.get(flowId) ?? []).includes(target) ? target : null;
  }

  /**
   * The target wins: a screen belongs to the flow made for it, the earliest registered when several are. A screen
   * no flow targets stays with the flow that has it, else goes to the earliest registered flow passing through it.
   * A proposed flow (a task's, not applied yet) never takes a screen from an applied one: it owns a screen only no
   * applied flow takes. An imported lane has no file and never runs: it keeps a screen only no flow with a file
   * takes. Ownership moving keeps the screen row, so its versions and comments stay.
   */
  private ownerOf(takers: string[], targeters: string[], current: string | undefined): string {
    const applied = takers.filter((id) => !this.isProposed(id));
    const appliedTargeters = targeters.filter((id) => !this.isProposed(id));
    if (appliedTargeters.length > 0) return this.earliest(appliedTargeters);
    if (targeters.length > 0 && applied.length === 0) return this.earliest(targeters);
    const candidates = applied.length > 0 ? applied : takers;
    const withFile = candidates.filter((id) => !isImported(id));
    const pool = withFile.length > 0 ? withFile : candidates;
    return current && pool.includes(current) ? current : this.earliest(pool);
  }

  private isProposed(flowId: string): boolean {
    return Boolean(this.flows.get(flowId)?.proposed_by);
  }

  /** The flow registered first (added_at), ties broken by id so the choice never depends on discovery order. */
  private earliest(flowIds: string[]): string {
    const addedAt = (id: string) => this.flows.get(id)?.added_at ?? this.at;
    return [...flowIds].sort((a, b) => addedAt(a).localeCompare(addedAt(b)) || a.localeCompare(b))[0];
  }

  /**
   * A flow targeting a screen another flow owns by targeting it too is a duplicate of that flow: it owns nothing
   * and the board flags it. Any other flow is not (a journey owning a screen does not make its target flow one).
   */
  private markDuplicates(active: Map<string, string[]>, owners: Map<string, string>): void {
    for (const flowId of active.keys()) {
      const row = this.flows.get(flowId);
      if (!row) continue;
      const target = this.targetOf(flowId, active);
      const owner = target ? owners.get(target) : undefined;
      const duplicateOf = owner && owner !== flowId && this.targetOf(owner, active) === target ? owner : null;
      if ((row.duplicate_of ?? null) === duplicateOf) continue;
      run(this.db, "UPDATE flows SET duplicate_of = ? WHERE project_id = ? AND id = ?", duplicateOf, this.projectId, flowId);
      row.duplicate_of = duplicateOf;
      this.changed = true;
    }
  }

  /**
   * Arrows from each flow's consecutive screenshots, labelled with the step between them, and from its steps that
   * open a screen's route (the Settings flow opens Home and taps Settings: Home → Settings). An arrow is cross-lane
   * when either end belongs to another flow. Routes match as the step list's links do (screenAtPath: parameters,
   * a base-URL template), so every link a step shows has its arrow.
   */
  private rebuildEdges(ordered: Ordered[]): void {
    // In the order the board lists screens (lens.ts): two screens matching a goto equally, the step list links the first.
    const rows = all<{ id: string; app: string; flow_id: string; route: string | null; removed_at: string | null }>(
      this.db,
      "SELECT id, app, flow_id, route, removed_at FROM screens WHERE project_id = ? ORDER BY flow_id, ord, id",
      this.projectId,
    );
    const home = new Map(rows.map((row) => [row.id, row.flow_id]));
    const routed = rows.filter((row) => row.route && !row.removed_at).map((row) => ({ id: row.id, app: row.app, route: row.route, removedAt: row.removed_at }));
    for (const o of ordered) {
      // Runtime-named flows have no steps to draw arrows from: keep what they had.
      if ((o.flow.screens ?? []).length === 0) continue;
      const flowId = o.flow.path;
      const before = all<{ from_screen: string; to_screen: string; label: string | null; cross_lane: number }>(
        this.db,
        "SELECT from_screen, to_screen, label, cross_lane FROM edges WHERE project_id = ? AND flow_id = ? ORDER BY from_screen, to_screen",
        this.projectId,
        flowId,
      );
      const next = new Map<string, { from: string; to: string; label: string | null; cross: number }>();
      const add = (from: string, to: string, label: string | null) => {
        if (from === to || next.has(`${from}\0${to}`)) return;
        const cross = home.get(from) !== flowId || home.get(to) !== flowId ? 1 : 0;
        next.set(`${from}\0${to}`, { from, to, label, cross });
      };
      const shots = o.flow.screens.map((s) => ({ id: this.canonical(s.screenId), via: s.via }));
      for (let i = 1; i < shots.length; i++) add(shots[i - 1].id, shots[i].id, shots[i].via?.trim() || null);
      const prefer = new Set(o.screenIds);
      const screenAt = (url: string) => {
        const path = urlPath(url);
        return path === null ? null : screenAtPath(path, routed, { app: o.flow.app, prefer });
      };
      for (const link of routeLinks(this.stepsOf(o.flow), screenAt)) if (o.screenIds.includes(link.to)) add(link.from, link.to, link.label);
      const sameEdges =
        before.length === next.size &&
        before.every((e) => {
          const n = next.get(`${e.from_screen}\0${e.to_screen}`);
          return n && n.label === e.label && n.cross === e.cross_lane;
        });
      if (sameEdges) continue;
      run(this.db, "DELETE FROM edges WHERE project_id = ? AND flow_id = ?", this.projectId, flowId);
      for (const e of next.values()) {
        run(this.db, "INSERT OR IGNORE INTO edges (id, project_id, from_screen, to_screen, label, flow_id, cross_lane) VALUES (?, ?, ?, ?, ?, ?, ?)", newId("edg"), this.projectId, e.from, e.to, e.label, flowId, e.cross);
      }
      this.changed = true;
    }
  }
}

/**
 * Links from a flow's goto steps: the screen a goto opens leads to the next screenshot after it, labelled with the
 * first tap or text entry in between. Another goto, a relaunch or the next test of a spec (a fresh page) before that
 * screenshot starts over, so it links nothing; neither does a goto to a URL no screen has.
 */
function routeLinks(steps: FlowStep[], screenAt: (url: string) => string | null): { from: string; to: string; label: string | null }[] {
  const links: { from: string; to: string; label: string | null }[] = [];
  steps.forEach((step, i) => {
    const from = step.kind === "goto" && typeof step.url === "string" ? screenAt(step.url) : null;
    if (!from) return;
    let label: string | null = null;
    for (const later of steps.slice(i + 1)) {
      if (later.kind === "goto" || later.kind === "launch" || later.test !== step.test) return;
      if ((later.kind === "tap" || later.kind === "input") && label === null) label = later.label.trim() || null;
      if (later.kind !== "shot") continue;
      if (later.screenId) links.push({ from, to: later.screenId, label });
      return;
    }
  });
  return links;
}

/** A list of non-empty strings, each once. */
function strings(items: readonly unknown[] | undefined): string[] {
  return dedupe((Array.isArray(items) ? items : []).filter((s): s is string => typeof s === "string" && s.trim() !== ""));
}

/** A stored step list (unreadable JSON reads as none). */
function parseSteps(text: string | null | undefined): FlowStep[] {
  try {
    const steps = JSON.parse(text || "[]") as unknown;
    return Array.isArray(steps) ? (steps as FlowStep[]) : [];
  } catch {
    return [];
  }
}

/**
 * Screenshot steps of a flow named at run time, matched to the screens its runs took: a step names the screen as the
 * file writes it, and the one taken screen that is that name or ends with "-<name>" is the screen it shoots.
 */
export function matchTaken(steps: FlowStep[], taken: readonly string[]): FlowStep[] {
  return steps.map((s) => {
    if (s.kind !== "shot" || !s.screenId || taken.includes(s.screenId)) return s;
    const hits = taken.filter((id) => id.endsWith(`-${s.screenId}`));
    return hits.length === 1 ? { ...s, screenId: hits[0] } : s;
  });
}

function dedupe<T>(items: readonly T[]): T[] {
  return [...new Set(items)];
}
