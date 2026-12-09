// Board layout: sections (apps) stacked vertically; within a section, lanes (flows) grouped in role
// bands (the sign-in role a flow uses), each band followed by its frontier lane on the base explore
// page; screens in flow order in columns. Saved positions win over the auto layout.
// All geometry is in board px and must match board.css (node chrome sizes are fixed px).
import type { Edge as RFEdge, Node as RFNode } from "@xyflow/react";
import type { AppInfo, Board, BoardItem, BoardLane, BoardScreen, Comment, FrontierItem } from "../../../src/shared/types";
import { deviceOf } from "../../../src/shared/variants";
import { columnsFor } from "./devices";
import { shownRole } from "./variants";
import { FRONTIER_LANE_H, frontierBands, frontierKey, frontierLaneWidth, frontierNodes, type FrontierNode } from "./frontier";
import { DESK_NODE_W, PHONE_NODE_W, belowFold, frameOf, screenGeo, type Frame, type ShotGeo } from "./geometry";
import { boardBands, laneRole, type BandNode } from "./roles";
import type { AnnotationNode } from "./Annotate";

// Node chrome, the card geometry and the fold are geometry.ts's (pure, unit-tested).
export * from "./geometry";

export const LANES_X = 372;
const COL_GAP = { phone: 132, desk: 156 };
const LANE_PAD_TOP = 44;
const LANE_PAD_BOTTOM = 60;
const SECTION_HEAD_H = 152;
const SECTION_GAP = 96;
const HIDDEN_SECTION_H = 96;
/** Keep in sync with .role-band in board.css. */
const BAND_HEAD_H = 64;
const MIN_COLS = 4;

// ---------------------------------------------------------------- node data

export interface SectionData extends Record<string, unknown> {
  app: AppInfo;
  hidden: boolean;
  screens: number;
  flows: number;
  width: number;
  dimmed: number;
}

export interface LaneData extends Record<string, unknown> {
  lane: BoardLane;
  app: AppInfo;
  width: number;
  height: number;
  /** Screens of the lane hidden by narrowing. */
  narrowed: number;
}

export interface ScreenData extends Record<string, unknown> {
  screen: BoardScreen;
  app: AppInfo | null;
  geo: ShotGeo;
}

export interface NoteData extends Record<string, unknown> {
  comment: Comment;
  /** The note being written (comment mode): a ghost at the clicked spot. */
  draft?: boolean;
}

/** Something the owner put on the whiteboard (BoardItems.tsx): an image, a text block, a sticky or a label. */
export interface ItemData extends Record<string, unknown> {
  item: BoardItem;
}

export type SectionNode = RFNode<SectionData, "section">;
export type LaneNode = RFNode<LaneData, "lane">;
export type ScreenNode = RFNode<ScreenData, "screen">;
export type NoteNode = RFNode<NoteData, "note">;
export type ItemNode = RFNode<ItemData, "item">;
export type BoardNode = SectionNode | LaneNode | ScreenNode | NoteNode | BandNode | FrontierNode | ItemNode | AnnotationNode;

export interface StepEdgeData extends Record<string, unknown> {
  label: string | null;
  cross: boolean;
}
export type StepEdge = RFEdge<StepEdgeData, "step">;

export interface SectionBounds {
  app: string;
  title: string;
  y: number;
  height: number;
  hidden: boolean;
}

export interface Layout {
  nodes: BoardNode[];
  edges: StepEdge[];
  sections: SectionBounds[];
  width: number;
  height: number;
  /**
   * screen id → node geometry (for fly-to and pin anchors). `dy`: how far the screen's lane sits below
   * where the plain layout puts it (role band headers, frontier lanes); a moved screen saves `y - dy`.
   */
  screens: Map<string, { x: number; y: number; geo: ShotGeo; dy: number }>;
}

export interface LayoutOptions {
  hidden: Record<string, boolean>;
  /** Only these screens (narrowing); null = all. */
  only: Set<string> | null;
  /** Board notes to draw (live from the comments store); defaults to board.notes. */
  notes?: Comment[];
  /** Only the lanes (and frontier) of this role band (?role=); null = every band. */
  role?: string | null;
  /** Apps not drawn at all (an explore page's hiddenApps). */
  drop?: readonly string[];
  /** Draw the frontier lanes (the base explore page). */
  frontier?: boolean;
  /** Saved positions win (default true). Off on work pages: they show a narrowed board, positions are project-wide. */
  saved?: boolean;
  /** The checked devices (?devices=); null = each app's primary device. Saved positions are the primary-only view's. */
  devices?: readonly string[] | null;
  /** Screens shown unfolded (Show full page). */
  open?: Readonly<Record<string, boolean>>;
  /** Role variants: the role picked on a card (absent: its primary). Its shots size the card, as unfolding does. */
  roles?: Readonly<Record<string, string>>;
  /** Per screen, the roles its card offers for pins besides the ticked ones (variants.ts strayRoles). */
  strays?: ReadonlyMap<string, readonly string[]>;
  /** Points that must be in view (the selected comment, the draft pin): a card folded above one unfolds. */
  reveal?: readonly { screenId: string; device: string | null; y: number }[];
}

export function layoutBoard(board: Board, opts: LayoutOptions): Layout {
  const byId = new Map(board.screens.map((s) => [s.id, s]));
  const nodes: BoardNode[] = [];
  const sections: SectionBounds[] = [];
  const screens: Layout["screens"] = new Map();
  const drop = new Set(opts.drop ?? []);
  const role = opts.role ?? null;
  // Narrowed boards compress: saved positions (made on the full board) would land in the wrong lane.
  const narrowed = !!opts.only || !!role;
  const saved = opts.saved !== false && !narrowed;
  const bands = boardBands(board);
  const frontier = opts.frontier && !opts.only ? frontierBands(board) : new Map<string, FrontierItem[]>();
  const appOf = new Map(board.sections.map((sec) => [sec.app.id, sec.app]));

  // Each card's geometry: its device columns, folded unless shown whole or a revealed point is below the fold.
  const geos = new Map<string, ShotGeo>();
  const folded = new Map<string, ShotGeo>();
  const geoOf = (s: BoardScreen, app: AppInfo | null): ShotGeo => {
    const known = geos.get(s.id);
    if (known) return known;
    const columns = app ? columnsFor(app, opts.devices ?? null) : [{ id: null, stored: "" }];
    const cardRole = shownRole(s.variants, opts.roles?.[s.id], opts.strays?.get(s.id));
    const fold = screenGeo(s, app, columns, { role: cardRole });
    const reveal = (opts.reveal ?? []).some((p) => {
      // A role variant's comment is in its device's column.
      const col = p.screenId === s.id ? fold.cols.find((c) => c.stored === deviceOf(p.device ?? "")) : undefined;
      return !!col && col.folds && belowFold(col, p.y);
    });
    const geo = opts.open?.[s.id] || reveal ? screenGeo(s, app, columns, { open: true, role: cardRole }) : fold;
    folded.set(s.id, fold);
    geos.set(s.id, geo);
    return geo;
  };
  /** A lane's cards side by side: x offsets from LANES_X (stride per frame; device columns make cards wider). */
  const laneXs = (ids: string[], app: AppInfo, slots = ids.length): { xs: number[]; end: number } => {
    const frame = frameOf(app.platform);
    let x = 0;
    const xs = ids.map((id) => {
      const at = x;
      x += geoOf(byId.get(id)!, app).width + COL_GAP[frame];
      return at;
    });
    const nodeW = frame === "phone" ? PHONE_NODE_W : DESK_NODE_W;
    return { xs, end: x + Math.max(0, Math.max(MIN_COLS, slots) - ids.length) * (nodeW + COL_GAP[frame]) };
  };

  // Board width: the widest lane or frontier lane (so section bands and lane rules line up).
  let width = 0;
  for (const sec of board.sections) {
    for (const lane of sec.lanes) width = Math.max(width, LANES_X + laneXs(lane.screenIds.filter((id) => byId.has(id)), sec.app, lane.screenIds.length).end);
  }
  for (const items of frontier.values()) width = Math.max(width, frontierLaneWidth(items.length, LANES_X));
  width = Math.max(width, 1800);

  // Saved positions are board px of the plain layout (lanes in flow order, no band headers, no frontier
  // lanes): a saved screen moves with its lane when bands and frontier lanes push the lane down.
  const plainY = new Map<string, number>();
  if (saved) {
    let py = 0;
    for (const sec of board.sections) {
      if (drop.has(sec.app.id)) continue;
      const hidden = !!opts.hidden[sec.app.id];
      py += hidden ? HIDDEN_SECTION_H : SECTION_HEAD_H;
      if (!hidden) {
        for (const lane of sec.lanes) {
          plainY.set(lane.flow.id, py);
          // Folded: unfolding a card pushes the lanes below it down without moving what was saved in them.
          const ids = lane.screenIds.filter((id) => byId.has(id));
          ids.forEach((id) => geoOf(byId.get(id)!, sec.app));
          py += laneHeight(ids.map((id) => folded.get(id)!), frameOf(sec.app.platform));
        }
      }
      py += SECTION_GAP;
    }
  }

  const frontierAt = new Map<string, { x: number; y: number }>();
  let y = 0;
  for (const sec of board.sections) {
    const app = sec.app;
    if (drop.has(app.id)) continue;
    const hidden = !!opts.hidden[app.id];
    const frame = frameOf(app.platform);
    const allScreens = sec.lanes.reduce((n, l) => n + l.screenIds.length, 0);
    const sectionY = y;
    // Lanes per role band, in band order. A band can be just a frontier lane (nothing captured for that role yet).
    const byBand = new Map<string, { lane: BoardLane; ids: string[] }[]>();
    for (const lane of sec.lanes) {
      const band = laneRole(lane.flow, bands.rank);
      if (role && band !== role) continue;
      const ids = lane.screenIds.filter((id) => byId.has(id) && (!opts.only || opts.only.has(id)));
      if (opts.only && ids.length === 0) continue;
      byBand.set(band, [...(byBand.get(band) ?? []), { lane, ids }]);
    }
    const rows = bands.all
      .filter((b) => !role || b.id === role)
      .map((band) => ({ band, lanes: byBand.get(band.id) ?? [], frontier: frontier.has(frontierKey(app.id, band.id)) }))
      .filter((r) => r.lanes.length > 0 || r.frontier);
    // Narrowed: a section with nothing affected (or nothing of the role) drops out entirely.
    if (narrowed && rows.length === 0) continue;
    const shown = rows.reduce((n, r) => n + r.lanes.reduce((m, l) => m + l.ids.length, 0), 0);
    const sectionNode: SectionNode = {
      id: `section:${app.id}`,
      type: "section",
      position: { x: 0, y: sectionY },
      data: { app, hidden, screens: allScreens, flows: sec.lanes.length, width, dimmed: opts.only ? allScreens - shown : 0 },
      draggable: false,
      selectable: false,
      zIndex: 0,
      width,
      height: hidden ? HIDDEN_SECTION_H : SECTION_HEAD_H,
    };
    nodes.push(sectionNode);
    y += hidden ? HIDDEN_SECTION_H : SECTION_HEAD_H;
    if (!hidden) {
      for (const row of rows) {
        if (bands.banded) {
          const band: BandNode = {
            id: `band:${app.id}:${row.band.id}`,
            type: "band",
            position: { x: 0, y },
            data: {
              app,
              band: row.band,
              flows: row.lanes.length,
              screens: row.lanes.reduce((n, l) => n + l.ids.length, 0),
              needsSignIn: row.lanes.some((l) => !!l.lane.flow.health.needsSignIn),
              width,
              height: BAND_HEAD_H,
            },
            draggable: false,
            selectable: false,
            zIndex: 0,
            width,
            height: BAND_HEAD_H,
          };
          nodes.push(band);
          y += BAND_HEAD_H;
        }
        for (const { lane, ids } of row.lanes) {
          const { xs } = laneXs(ids, app);
          const laneH = laneHeight(ids.map((id) => geoOf(byId.get(id)!, app)), frame);
          const dy = y - (plainY.get(lane.flow.id) ?? y);
          nodes.push({
            id: `lane:${lane.flow.id}`,
            type: "lane",
            position: { x: 0, y },
            data: { lane, app, width, height: laneH, narrowed: lane.screenIds.length - ids.length },
            draggable: false,
            selectable: false,
            zIndex: 0,
            width,
            height: laneH,
          });
          ids.forEach((id, col) => {
            const s = byId.get(id)!;
            const geo = geoOf(s, app);
            const pos = s.position && saved ? { x: s.position.x, y: s.position.y + dy } : { x: LANES_X + xs[col], y: y + LANE_PAD_TOP };
            screens.set(id, { ...pos, geo, dy: saved ? dy : 0 });
            nodes.push({ id, type: "screen", position: pos, data: { screen: s, app, geo }, draggable: false, selectable: false, zIndex: 2, width: geo.width, height: geo.height });
          });
          y += laneH;
        }
        if (row.frontier) {
          frontierAt.set(frontierKey(app.id, row.band.id), { x: 0, y });
          y += FRONTIER_LANE_H;
        }
      }
    }
    sections.push({ app: app.id, title: app.title, y: sectionY, height: y - sectionY, hidden });
    y += SECTION_GAP;
  }
  nodes.push(...frontierNodes(board, (app, band) => frontierAt.get(frontierKey(app, band)) ?? null, { width, cardsX: LANES_X }));

  // Screens not in any lane (a flow went away): park them in a last row.
  const placed = new Set(screens.keys());
  const loose = board.screens.filter((s) => !placed.has(s.id) && !narrowed && !drop.has(s.app) && !board.sections.some((sec) => sec.lanes.some((l) => l.screenIds.includes(s.id))));
  if (loose.length) {
    let x = LANES_X;
    loose.forEach((s) => {
      const app = appOf.get(s.app) ?? null;
      const geo = geoOf(s, app);
      const pos = s.position && saved ? s.position : { x, y: y + LANE_PAD_TOP };
      x += geo.width + 120;
      screens.set(s.id, { ...pos, geo, dy: 0 });
      nodes.push({ id: s.id, type: "screen", position: pos, data: { screen: s, app, geo }, draggable: false, selectable: false, zIndex: 2, width: geo.width, height: geo.height });
    });
    y += 700;
  }

  // Board notes.
  for (const c of opts.notes ?? board.notes) {
    nodes.push({ id: `note:${c.id}`, type: "note", position: { x: c.x, y: c.y }, data: { comment: c }, draggable: false, selectable: false, zIndex: 3 });
  }

  const edges: StepEdge[] = [];
  for (const e of board.edges) {
    if (!screens.has(e.from) || !screens.has(e.to)) continue;
    edges.push({ id: e.id, source: e.from, target: e.to, type: "step", data: { label: e.label, cross: e.crossLane }, selectable: false, focusable: false, zIndex: 1 });
  }

  return { nodes, edges, sections, width, height: Math.max(y, 800), screens };
}

/** A lane's height (the tallest card sets it). */
function laneHeight(geos: ShotGeo[], frame: Frame): number {
  const tallest = geos.reduce((m, g) => Math.max(m, g.height), frame === "phone" ? 420 : 300);
  return LANE_PAD_TOP + tallest + LANE_PAD_BOTTOM;
}

/** The section whose band is at or above 30% of the viewport (for the top bar tabs). */
export function sectionAt(sections: SectionBounds[], worldY: number): string | null {
  let cur: string | null = sections[0]?.app ?? null;
  for (const s of sections) if (s.y <= worldY) cur = s.app;
  return cur;
}
