// Bring a flow board into a project: lanes, screens (titles, positions),
// arrows, version history and comments with replies. The source directory is only read.
// Re-running is safe: images already imported for a screen and comments already brought
// over (recorded in <home>/projects/<id>/imports/flow-board.json) are skipped.
import { statSync } from "node:fs";
import { mkdir, readFile, rename, writeFile } from "node:fs/promises";
import { dirname, isAbsolute, join, resolve } from "node:path";
import type { VibeBoardConfig } from "../shared/config.ts";
import type { Author, Project } from "../shared/types.ts";
import { HttpError } from "../core/context.ts";
import type { Ctx } from "../core/context.ts";
import { newId, slugify, titleFromId, toJson } from "../core/util.ts";
import type { ImageStore } from "./images.ts";
import { DEFAULT_HEALTH, all, get, insertShot, run, tx } from "./rows.ts";
import { IMPORTED_FLOW_PREFIX } from "./sync.ts";

export const IMPORT_RUN_ID = "import:flow-board";

interface FbSection {
  id: string;
  title?: string;
  short?: string;
}
interface FbLane {
  id: string;
  section?: string;
  shape?: string;
  title?: string;
  who?: string;
}
interface FbNode {
  id: string;
  lane: string;
  col?: number;
  title?: string;
  image?: string;
  route?: string;
  addedAt?: string;
  /** Resolved against this directory instead of imageDir (capture manifest entries). */
  base?: string;
}
interface FbEdge {
  from: string;
  to: string;
  label?: string;
  cross?: boolean;
}
interface FbFlow {
  title?: string;
  imageDir?: string;
  screensDir?: string;
  sections?: FbSection[];
  lanes?: FbLane[];
  nodes?: FbNode[];
  edges?: FbEdge[];
}
interface FbVersion {
  image: string;
  label?: string;
  at?: string | null;
}
interface FbReply {
  id?: string;
  author?: string;
  text?: string;
}
interface FbComment {
  id: string;
  screen: string | null;
  x?: number;
  y?: number;
  text?: string;
  author?: string;
  approval?: "approved" | "pending" | "rejected";
  status?: "open" | "resolved";
  createdAt?: string;
  replies?: FbReply[];
}
interface FbManifestEntry {
  section?: string;
  id: string;
  group?: string;
  order?: number;
  title?: string;
  route?: string;
  file: string;
}

export interface ImportDeps {
  ctx: Ctx;
  images: ImageStore;
  config: VibeBoardConfig | null;
  resolveScreen(projectId: string, id: string): string | null;
}

export interface ImportResult {
  screens: number;
  comments: number;
  versions: number;
}

async function readJson<T>(path: string): Promise<T | null> {
  try {
    return JSON.parse(await readFile(path, "utf8")) as T;
  } catch (err) {
    if ((err as NodeJS.ErrnoException).code === "ENOENT") return null;
    throw new HttpError(400, `${path} is not valid JSON: ${(err as Error).message}`, "invalid_flow_board");
  }
}

const authorOf = (name: string | undefined): Author => {
  const n = (name ?? "").trim() || "Someone";
  return n.toLowerCase() === "claude" ? { kind: "agent", name: "Claude" } : { kind: "owner", name: n.slice(0, 60) };
};

function mtimeIso(path: string): string | null {
  try {
    return statSync(path).mtime.toISOString();
  } catch {
    return null;
  }
}

/** Capture-manifest entries become desktop lanes per group; repeated ids (tall pages split in parts) get suffixes. */
function manifestNodes(entries: FbManifestEntry[], base: string, sections: Map<string, FbSection>): { lanes: FbLane[]; nodes: FbNode[] } {
  const lanes = new Map<string, FbLane>();
  const nodes: FbNode[] = [];
  const seen = new Map<string, number>();
  const sorted = [...entries].sort((a, b) => (a.order ?? 0) - (b.order ?? 0));
  for (const e of sorted) {
    if (!e || typeof e.id !== "string" || typeof e.file !== "string") continue;
    const section = e.section ?? "web";
    const group = e.group ?? e.id;
    const laneId = `${section}-${slugify(group)}`;
    if (!lanes.has(laneId)) lanes.set(laneId, { id: laneId, section, shape: "desktop", title: titleFromId(group) });
    if (!sections.has(section)) sections.set(section, { id: section, title: titleFromId(section) });
    const n = (seen.get(e.id) ?? 0) + 1;
    seen.set(e.id, n);
    const id = n === 1 ? e.id : `${e.id}-${n}`;
    nodes.push({ id, lane: laneId, col: nodes.filter((x) => x.lane === laneId).length, title: n === 1 ? e.title : `${e.title ?? titleFromId(e.id)} (part ${n})`, image: e.file, route: e.route, base });
  }
  return { lanes: [...lanes.values()], nodes };
}

/** The project's app a flow-board section maps to: same id, a title match, then the platform. */
function appForSection(config: VibeBoardConfig | null, section: FbSection | undefined, shape: string | undefined): string {
  const apps = Object.entries(config?.apps ?? {});
  const id = section?.id ?? "app";
  if (config?.apps[id]) return id;
  const words = [section?.title, section?.short, id].filter(Boolean).map((w) => String(w).toLowerCase());
  const byTitle = apps.find(([appId, app]) => words.some((w) => w === appId.toLowerCase() || (app.title ?? "").toLowerCase().includes(w)));
  if (byTitle) return byTitle[0];
  const wantWeb = shape === "desktop";
  const byPlatform = apps.find(([, app]) => (wantWeb ? app.platform === "web" : app.platform !== "web"));
  return byPlatform?.[0] ?? slugify(id);
}

export async function importFlowBoard(deps: ImportDeps, project: Project, dirInput: string): Promise<ImportResult> {
  const { ctx } = deps;
  if (typeof dirInput !== "string" || !dirInput.trim()) throw new HttpError(400, "dir must be the flow board directory", "invalid_dir");
  const dir = resolve(dirInput.trim());
  const flow = await readJson<FbFlow>(join(dir, "flow.json"));
  if (!flow) throw new HttpError(400, `${dir} has no flow.json: point at the flow board directory (e.g. marketing/flow-board)`, "invalid_flow_board");
  const imageDir = resolve(dir, flow.imageDir ?? "../assets");
  const versionsBy = (await readJson<Record<string, FbVersion[]>>(join(dir, "versions.json"))) ?? {};
  const sourceComments = (await readJson<{ comments?: FbComment[] }>(join(dir, "data", "comments.json")))?.comments ?? [];
  const positions = (await readJson<{ positions?: Record<string, { x: number; y: number }> }>(join(dir, "data", "layout.json")))?.positions ?? {};

  const sections = new Map((flow.sections ?? []).filter((s) => s && s.id).map((s) => [s.id, s]));
  const lanes = (flow.lanes ?? []).filter((l) => l && l.id);
  const nodes = (flow.nodes ?? []).filter((n) => n && n.id && n.lane);
  if (flow.screensDir) {
    const screensDir = resolve(dir, flow.screensDir);
    const manifest = await readJson<FbManifestEntry[]>(join(screensDir, "manifest.json"));
    if (Array.isArray(manifest)) {
      const extra = manifestNodes(manifest, screensDir, sections);
      const known = new Set(nodes.map((n) => n.id));
      lanes.push(...extra.lanes.filter((l) => !lanes.some((x) => x.id === l.id)));
      nodes.push(...extra.nodes.filter((n) => !known.has(n.id)));
    }
  }

  const laneApp = new Map(lanes.map((l) => [l.id, appForSection(deps.config, sections.get(l.section ?? ""), l.shape)]));
  const flowIdOf = (laneId: string) => `${IMPORTED_FLOW_PREFIX}${laneId}`;
  const nodesByLane = new Map<string, FbNode[]>();
  for (const n of nodes) nodesByLane.set(n.lane, [...(nodesByLane.get(n.lane) ?? []), n]);
  for (const list of nodesByLane.values()) list.sort((a, b) => (a.col ?? 0) - (b.col ?? 0));

  // Read every image first (async), then write rows in one transaction.
  const images = new Map<string, { hash: string; width: number; height: number; at: string | null; label: string }[]>();
  for (const n of nodes) {
    const list: FbVersion[] = [...(n.image ? [{ image: n.image, label: "Original", at: null }] : []), ...(Array.isArray(versionsBy[n.id]) ? versionsBy[n.id] : [])];
    const stored: { hash: string; width: number; height: number; at: string | null; label: string }[] = [];
    for (const v of list) {
      if (!v || typeof v.image !== "string") continue;
      const path = isAbsolute(v.image) ? v.image : resolve(v === list[0] && n.base ? n.base : imageDir, v.image);
      const bytes = await readFile(path).catch(() => null);
      if (!bytes) {
        ctx.log.warn(`flow-board import: missing image ${v.image}`, { screen: n.id });
        continue;
      }
      try {
        const s = await deps.images.store(project.id, bytes);
        stored.push({ ...s, at: v.at ?? n.addedAt ?? mtimeIso(path), label: v.label ? `${v.label} (imported)` : "imported" });
      } catch {
        ctx.log.warn(`flow-board import: ${v.image} is not a PNG`, { screen: n.id });
      }
    }
    images.set(n.id, stored);
  }

  const counts: ImportResult = { screens: 0, comments: 0, versions: 0 };
  const shotTimeline = new Map<string, { id: string; at: string }[]>();
  tx(ctx.db, () => {
    const appOrd = new Map<string, number>();
    for (const lane of lanes) {
      const app = laneApp.get(lane.id) as string;
      const ord = appOrd.get(app) ?? 0;
      appOrd.set(app, ord + 1);
      const ids = (nodesByLane.get(lane.id) ?? []).map((n) => deps.resolveScreen(project.id, n.id) ?? n.id);
      const name = [lane.who, lane.title ?? titleFromId(lane.id)].filter(Boolean).join(" · ");
      run(
        ctx.db,
        `INSERT INTO flows (project_id, id, app, path, name, watch, proposed_by, ord, quarantined, health, screen_ids, added_at, removed_at)
         VALUES (?, ?, ?, ?, ?, '[]', NULL, ?, 0, ?, ?, ?, NULL)
         ON CONFLICT (project_id, id) DO UPDATE SET app = excluded.app, name = excluded.name, screen_ids = excluded.screen_ids, removed_at = NULL`,
        project.id,
        flowIdOf(lane.id),
        app,
        flowIdOf(lane.id),
        name,
        ord,
        toJson(DEFAULT_HEALTH),
        toJson(ids),
        new Date().toISOString(),
      );
    }

    for (const n of nodes) {
      const existing = deps.resolveScreen(project.id, n.id);
      const id = existing ?? n.id;
      const title = (n.title ?? "").trim() || titleFromId(n.id);
      const pos = positions[n.id];
      const stored = images.get(n.id) ?? [];
      if (!existing) {
        run(
          ctx.db,
          `INSERT INTO screens (project_id, id, title, app, aliases, flow_id, ord, route, pos_x, pos_y, version_seq, first_seen_at, removed_at)
           VALUES (?, ?, ?, ?, '[]', ?, ?, ?, ?, ?, 0, ?, NULL)`,
          project.id,
          id,
          title,
          laneApp.get(n.lane) ?? "app",
          flowIdOf(n.lane),
          n.col ?? 0,
          n.route ?? null,
          pos && Number.isFinite(pos.x) ? pos.x : null,
          pos && Number.isFinite(pos.y) ? pos.y : null,
          n.addedAt ?? stored[0]?.at ?? new Date().toISOString(),
        );
        counts.screens += 1;
      } else {
        run(ctx.db, "UPDATE screens SET title = ? WHERE project_id = ? AND id = ? AND title = ?", title, project.id, id, titleFromId(id));
        if (pos && Number.isFinite(pos.x) && Number.isFinite(pos.y)) run(ctx.db, "UPDATE screens SET pos_x = ?, pos_y = ? WHERE project_id = ? AND id = ? AND pos_x IS NULL", pos.x, pos.y, project.id, id);
      }
      counts.versions += insertVersions(ctx, project, id, laneApp.get(n.lane) ?? "app", stored);
      shotTimeline.set(n.id, all<{ id: string; created_at: string }>(ctx.db, "SELECT id, created_at FROM shots WHERE project_id = ? AND screen_id = ? AND device = '' AND version IS NOT NULL ORDER BY version", project.id, id).map((r) => ({ id: r.id, at: r.created_at })));
    }

    const laneOf = new Map(nodes.map((n) => [n.id, n.lane]));
    for (const e of flow.edges ?? []) {
      if (!e || !laneOf.has(e.from) || !laneOf.has(e.to) || e.from === e.to) continue;
      const from = deps.resolveScreen(project.id, e.from) ?? e.from;
      const to = deps.resolveScreen(project.id, e.to) ?? e.to;
      const cross = e.cross ?? laneOf.get(e.from) !== laneOf.get(e.to);
      run(
        ctx.db,
        "INSERT OR IGNORE INTO edges (id, project_id, from_screen, to_screen, label, flow_id, cross_lane) VALUES (?, ?, ?, ?, ?, ?, ?)",
        newId("edg"),
        project.id,
        from,
        to,
        e.label?.trim() || null,
        flowIdOf(laneOf.get(e.from) as string),
        cross ? 1 : 0,
      );
    }
  });

  counts.comments = await importComments(deps, project, sourceComments, shotTimeline);
  ctx.bus.emit({ type: "board.changed", projectId: project.id, reason: "import" });
  return counts;
}

/** Versions in source order, on the primary device; images this screen already has from an earlier import are skipped. */
function insertVersions(ctx: Ctx, project: Project, screenId: string, app: string, stored: { hash: string; width: number; height: number; at: string | null; label: string }[]): number {
  let added = 0;
  const lastIndex = stored.length - 1;
  stored.forEach((img, i) => {
    const dup = get<{ id: string }>(ctx.db, "SELECT id FROM shots WHERE project_id = ? AND screen_id = ? AND run_id = ? AND image_hash = ?", project.id, screenId, IMPORT_RUN_ID, img.hash);
    if (dup) return;
    const seq = (get<{ v: number | null }>(ctx.db, "SELECT MAX(version) AS v FROM shots WHERE project_id = ? AND screen_id = ? AND device = ''", project.id, screenId)?.v ?? 0) + 1;
    const at = img.at ?? new Date().toISOString();
    // Explore pages' shots are current on their own page: an imported version does not replace them.
    if (i === lastIndex) run(ctx.db, "UPDATE shots SET state = 'superseded' WHERE project_id = ? AND screen_id = ? AND device = '' AND state = 'current' AND page_id IS NULL", project.id, screenId);
    insertShot(ctx.db, {
      id: newId("sht"),
      projectId: project.id,
      screenId,
      app,
      version: seq,
      runId: IMPORT_RUN_ID,
      imageHash: img.hash,
      width: img.width,
      height: img.height,
      kind: "baseline",
      state: i === lastIndex ? "current" : "superseded",
      // The flow board kept no git info: no head or tree, and "imported" in the label.
      git: { checkout: project.root, head: null, branch: project.baseBranch, tree: "", dirty: false, inputsKey: null, committedAs: null },
      tainted: false,
      flaky: false,
      taskId: null,
      iteration: null,
      label: img.label,
      diffFromPrev: null,
      unexpected: false,
      createdAt: at,
      confirmedAt: at,
    });
    run(ctx.db, "UPDATE screens SET version_seq = MAX(version_seq, ?) WHERE project_id = ? AND id = ?", seq, project.id, screenId);
    added += 1;
  });
  return added;
}

async function importComments(deps: ImportDeps, project: Project, source: FbComment[], timeline: Map<string, { id: string; at: string }[]>): Promise<number> {
  const { ctx } = deps;
  const comments = ctx.services.comments;
  if (source.length === 0) return 0;
  if (!comments) {
    ctx.log.warn("flow-board import: the comments service is not available; comments were not imported");
    return 0;
  }
  const mapPath = join(ctx.home, "projects", project.id, "imports", "flow-board.json");
  const mapping = ((await readJson<{ comments?: Record<string, string> }>(mapPath)) ?? {}).comments ?? {};
  const owner: Author = { kind: "owner", name: "Owner" };
  let imported = 0;
  for (const c of source) {
    if (!c || typeof c.id !== "string" || mapping[c.id]) continue;
    const text = (c.text ?? "").trim();
    if (!text) continue;
    const screenId = c.screen ? deps.resolveScreen(project.id, c.screen) : null;
    // The version a pin was made on: the last one taken at or before the comment.
    const versions = c.screen ? (timeline.get(c.screen) ?? []) : [];
    const pinned = c.createdAt ? [...versions].reverse().find((v) => v.at <= (c.createdAt as string)) : undefined;
    try {
      const created = comments.create(
        project.id,
        screenId
          ? { screenId, shotId: pinned?.id ?? versions[versions.length - 1]?.id ?? null, x: clamp(c.x, 0, 100), y: clamp(c.y, 0, 100), text }
          : { screenId: null, x: Number.isFinite(c.x) ? (c.x as number) : 40, y: Number.isFinite(c.y) ? (c.y as number) : 40, text: c.screen ? `[on ${c.screen}] ${text}` : text },
        authorOf(c.author),
      );
      for (const r of c.replies ?? []) {
        if (r && typeof r.text === "string" && r.text.trim()) comments.reply(created.id, r.text.trim(), authorOf(r.author));
      }
      if (c.approval === "pending" || c.approval === "rejected") comments.approve(created.id, c.approval);
      if (c.status === "resolved") comments.resolve(created.id, true, owner);
      mapping[c.id] = created.id;
      imported += 1;
      await saveMapping(mapPath, mapping);
    } catch (err) {
      ctx.log.warn(`flow-board import: comment ${c.id} skipped`, { error: (err as Error).message });
    }
  }
  return imported;
}

const clamp = (v: unknown, lo: number, hi: number): number => (typeof v === "number" && Number.isFinite(v) ? Math.min(hi, Math.max(lo, v)) : (lo + hi) / 2);

async function saveMapping(path: string, mapping: Record<string, string>): Promise<void> {
  await mkdir(dirname(path), { recursive: true });
  const tmp = `${path}.tmp`;
  await writeFile(tmp, JSON.stringify({ comments: mapping }, null, 2));
  await rename(tmp, path);
}
