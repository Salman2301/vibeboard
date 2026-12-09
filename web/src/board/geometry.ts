// Screen card geometry: the node chrome, the shot rectangle of each device column, the fold. One device
// (the board as before devices) keeps the fixed card per frame (phone bezel, desk window). Several devices
// sit side by side at one CSS-px scale with their tops aligned, the widest at the desk card's shot width.
// Tall captures are folded (cropped from the bottom) until the card is unfolded. All numbers are board px
// and must match board.css. Pure (no DOM, no React): test/unit/web/geometry.test.ts.
import { DEVICE_PRESETS } from "../../../src/shared/devices.ts";
import { deviceOf, variantKey } from "../../../src/shared/variants.ts";
import type { AppInfo, BoardScreen, Platform, ShotRef } from "../../../src/shared/types.ts";
import type { DeviceColumn } from "./devices.ts";

// ---------------------------------------------------------------- node chrome (keep in sync with board.css)

export const HEADER_H = 58;
export const SHOT_PAD = 10;
export const BEZEL = 7;
export const CHROME_H = 24;
export const PHONE_NODE_W = 264;
export const DESK_NODE_W = 520;
/** Between device columns (.screen-node__cols gap). */
export const COLS_GAP = 12;
/** Tall captures are folded (top first) so a full-page shot doesn't stretch the lane. */
const MAX_RATIO = { phone: 2.3, desk: 1.6 };
/** The desk card's shot width: the widest device column of a multi-device card. */
const DESK_SHOT_W = DESK_NODE_W - 2 * SHOT_PAD - 2;

export type Frame = "phone" | "desk";

export const frameOf = (p: Platform): Frame => (p === "web" ? "desk" : "phone");

type Rect = { x: number; y: number; w: number; h: number };

/** One device column of a card. */
export interface ColGeo {
  /** The configured device ("desktop"); null on cards of apps without devices. */
  device: string | null;
  /** As shots and comments store it: "" for the app's primary device. */
  stored: string;
  /** The image rectangle inside the node (node-local px): the fold, or the whole capture once unfolded. */
  shot: Rect;
  /**
   * The whole capture's height at the column's width (node px), from the shot rectangle's top: taller than `shot.h`
   * while folded. Pins and annotations are in % of this box (w x pageH), never of the fold.
   */
  pageH: number;
  /** Natural size of the capture. */
  natural: { w: number; h: number };
  /** The capture runs past the fold (the card can unfold). */
  folds: boolean;
}

export interface ShotGeo {
  frame: Frame;
  width: number;
  height: number;
  /** The first column's image rectangle (node-local px). */
  shot: Rect;
  /** The first column's `pageH`. */
  pageH: number;
  /** Natural size of the first column's capture. */
  natural: { w: number; h: number };
  /** Device columns, in board order (one on boards without several devices). */
  cols: ColGeo[];
  /** Unfolded: every column shows its whole capture. */
  open: boolean;
}

export interface GeoOptions {
  /** Show the whole capture (Show full page). */
  open?: boolean;
  /** The single column's device (default: none, stored ""). */
  column?: DeviceColumn;
}

/** The fixed card of one shot (phone bezel or desk window), folded at MAX_RATIO unless open. */
export function shotGeo(frame: Frame, natural: { w: number; h: number } | null, opts: GeoOptions = {}): ShotGeo {
  const nat = natural ?? (frame === "phone" ? { w: 390, h: 844 } : { w: 1440, h: 900 });
  const ratio = Math.min(nat.h / nat.w, MAX_RATIO[frame]);
  const phone = frame === "phone";
  const w = phone ? PHONE_NODE_W - 2 * SHOT_PAD - 2 * BEZEL : DESK_SHOT_W;
  const fold = Math.round(w * ratio);
  const pageH = pageHeight(w, fold, nat);
  const folds = pageH > fold + 1;
  const open = !!opts.open && folds;
  const h = open ? Math.round(pageH) : fold;
  const shot = phone ? { x: SHOT_PAD + BEZEL, y: HEADER_H + SHOT_PAD + BEZEL, w, h } : { x: SHOT_PAD + 1, y: HEADER_H + SHOT_PAD + 1 + CHROME_H, w, h };
  const width = phone ? PHONE_NODE_W : DESK_NODE_W;
  const height = HEADER_H + 2 * SHOT_PAD + (phone ? 2 * BEZEL : 2 + CHROME_H) + h;
  const col: ColGeo = { device: opts.column?.id ?? null, stored: opts.column?.stored ?? "", shot, pageH, natural: nat, folds };
  return { frame, width, height, shot, pageH, natural: nat, cols: [col], open };
}

/** A device column's capture for multiGeo: its natural size (null: not captured) and its width in CSS px. */
export interface ColInput {
  column: DeviceColumn;
  natural: { w: number; h: number } | null;
  cssW: number;
}

/**
 * Several device columns side by side in desk windows, at one CSS-px scale (the widest column is the desk card's
 * shot width), tops aligned; folded at the same CSS height (the widest column's MAX_RATIO crop) unless open.
 */
export function multiGeo(inputs: ColInput[], opts: { open?: boolean } = {}): ShotGeo {
  const widest = Math.max(1, ...inputs.map((c) => c.cssW));
  const scale = DESK_SHOT_W / widest;
  const foldCss = widest * MAX_RATIO.desk;
  const y = HEADER_H + SHOT_PAD + 1 + CHROME_H;
  let x = SHOT_PAD + 1;
  let tallest = 0;
  const anyFolds = inputs.some((c) => c.natural && c.natural.w > 0 && (c.natural.h / c.natural.w) * c.cssW > foldCss + 1);
  const open = !!opts.open && anyFolds;
  const cols = inputs.map(({ column, natural, cssW }): ColGeo => {
    const w = Math.max(24, Math.round(cssW * scale));
    const nat = natural ?? { w: cssW, h: cssW * 0.75 };
    const fold = Math.round(Math.min((w * nat.h) / nat.w, foldCss * scale));
    const pageH = pageHeight(w, fold, nat);
    const folds = pageH > fold + 1;
    const h = open && folds ? Math.round(pageH) : fold;
    const col: ColGeo = { device: column.id, stored: column.stored, shot: { x, y, w, h }, pageH, natural: nat, folds };
    x += w + 2 + COLS_GAP;
    tallest = Math.max(tallest, h);
    return col;
  });
  const width = x - COLS_GAP - 1 + SHOT_PAD;
  const first = cols[0];
  return { frame: "desk", width, height: HEADER_H + 2 * SHOT_PAD + 2 + CHROME_H + tallest, shot: first.shot, pageH: first.pageH, natural: first.natural, cols, open };
}

/** The height of an image of natural size `nat` shown `w` px wide, top-aligned in a `h` px tall crop (object-fit: cover). */
export function pageHeight(w: number, h: number, nat: { w: number; h: number } | null): number {
  return nat && nat.w > 0 ? Math.max(h, (w * nat.h) / nat.w) : h;
}

/** A point in % of the whole capture (pins, annotations) as node px below the top of the shot rectangle, kept inside the fold. */
export function cropY(geo: Pick<ColGeo, "shot" | "pageH">, yPercent: number): number {
  return Math.min((yPercent / 100) * geo.pageH, geo.shot.h);
}

/** A point in % of the whole capture lies below what the column shows (the fold). */
export function belowFold(col: Pick<ColGeo, "shot" | "pageH">, yPercent: number): boolean {
  return (yPercent / 100) * col.pageH > col.shot.h + 0.5;
}

/**
 * The column of a stored device ("" = the primary; a role variant's key is in its device's column); the first
 * column when the card has no such column.
 */
export function colOf(geo: Pick<ShotGeo, "cols">, stored: string | null | undefined): ColGeo {
  const device = deviceOf(stored ?? "");
  return geo.cols.find((c) => c.stored === device) ?? geo.cols[0];
}

/**
 * A full-page web capture longer than its first screen (its element map has the fold). Phone screenshots and
 * shots from before capture maps have no fold: they are not, however tall.
 */
export function isFullPage(shot: Pick<ShotRef, "height" | "capture">): boolean {
  const cap = shot.capture;
  return !!cap?.fold && cap.dpr > 0 && cap.fold < shot.height / cap.dpr - 1;
}

/** A shot's width in CSS px: from its capture, else the device preset's viewport (older shots), else its pixels. */
export function cssWidth(shot: Pick<ShotRef, "width" | "capture"> | null, device: string | null): number {
  if (shot?.capture && shot.capture.dpr > 0) return shot.width / shot.capture.dpr;
  const preset = DEVICE_PRESETS.find((d) => d.id === device);
  if (preset) return preset.viewport.width;
  return shot?.width || 1280;
}

type GeoScreen = Pick<BoardScreen, "current" | "devices"> & Partial<Pick<BoardScreen, "variants">>;

/**
 * The shot a device column is sized by: the shot of the role the card shows on that device (its switcher, default
 * the primary role: decision 9), else the primary role's (a pair never captured keeps its column's size), else the
 * flow's own role's.
 */
function sizingShot(s: GeoScreen, stored: string, role: string | null | undefined): ShotRef | null {
  const own = stored ? (s.devices?.[stored]?.current ?? null) : s.current;
  const v = s.variants;
  if (!v) return own;
  const as = (r: string) => (r === v.base ? own : (s.devices?.[variantKey(stored, r, v.base)]?.current ?? null));
  return (role ? as(role) : null) ?? as(v.primary) ?? own;
}

/**
 * A screen's card: today's fixed card for one column on the primary device, else device columns at one scale.
 * `role`: the role the card shows (role variants; default its primary).
 */
export function screenGeo(s: GeoScreen, app: Pick<AppInfo, "platform"> | null, columns: DeviceColumn[], opts: { open?: boolean; role?: string | null } = {}): ShotGeo {
  const size = (shot: ShotRef | null | undefined) => (shot ? { w: shot.width, h: shot.height } : null);
  if (columns.length <= 1 && (columns[0]?.stored ?? "") === "") return shotGeo(frameOf(app?.platform ?? "ios"), size(sizingShot(s, "", opts.role)), { open: opts.open, column: columns[0] });
  return multiGeo(
    columns.map((column) => {
      const shot = sizingShot(s, column.stored, opts.role);
      const preset = DEVICE_PRESETS.find((d) => d.id === column.id);
      return { column, natural: size(shot) ?? (preset ? { w: preset.viewport.width, h: preset.viewport.height } : null), cssW: cssWidth(shot, column.id) };
    }),
    { open: opts.open },
  );
}
