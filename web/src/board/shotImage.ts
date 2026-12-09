// Shot images at the size they are shown: the image route's ?w= (the widest wanted, box-downscaled by a whole
// factor, never up) and ?fold= (image rows from the top). Cards load the fold at card size and thumbnails a
// small copy, never a 25,000 px full-page PNG. Asked sizes are rounded to the daemon's cached variants (one
// file per factor, folds in steps), so cards and thumbnails share them. Pure: test/unit/web/shot-image.test.ts.
import type { ShotRef } from "../../../src/shared/types.ts";

/** Folds are asked in steps of this many image rows (cached variants are shared). */
export const FOLD_STEP = 512;
/** The image route's limits (src/board/images.ts). */
const MAX_W = 4096;
const MAX_FOLD = 100_000;

type Image = Pick<ShotRef, "url" | "width" | "height">;

export interface ScaledOptions {
  /** Shown this many CSS px wide. */
  width: number;
  /** Image rows from the top that are shown (null: all of it). */
  rows?: number | null;
  /** Image px per CSS px shown (the screen's pixel ratio; default 2). */
  pixelRatio?: number;
}

/** The image URL for showing `shot` `width` CSS px wide (and only its top `rows` rows): the original when that is what it takes. */
export function scaledUrl(shot: Image, opts: ScaledOptions): string {
  const need = Math.max(1, Math.ceil(opts.width * (opts.pixelRatio ?? 2)));
  let factor = Math.max(1, Math.floor(shot.width / need));
  while (factor > 1 && Math.ceil(shot.width / factor) > MAX_W) factor++;
  const w = factor > 1 ? Math.ceil(shot.width / factor) : null;
  const rows = opts.rows ? Math.ceil(opts.rows / FOLD_STEP) * FOLD_STEP : null;
  const fold = rows !== null && rows < shot.height ? Math.min(rows, MAX_FOLD) : null;
  if (w === null && fold === null) return shot.url;
  const q = new URLSearchParams();
  if (w !== null) q.set("w", String(w));
  if (fold !== null) q.set("fold", String(fold));
  return `${shot.url}${shot.url.includes("?") ? "&" : "?"}${q.toString()}`;
}

/** A thumbnail `width` CSS px wide, cut at `maxRatio` times its width when given (a box that crops the top). */
export function thumbUrl(shot: Image, width: number, maxRatio: number | null = null): string {
  return scaledUrl(shot, { width, rows: maxRatio ? Math.ceil(shot.width * maxRatio) : null });
}
