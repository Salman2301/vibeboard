// What a pin's x/y are measured against. Pins are in % of the whole shot. Pins put on a board card before
// schema v5 are in % of the card's crop of it (cards cut tall shots at the bottom), so their y, and their
// annotations' y, are converted when read: that is what renders, targets and agents all expect.
import type { Annotation } from "../shared/types.ts";

/** full: % of the whole shot · crop: % of the part a pre-v5 board card showed. */
export type PinSpace = "full" | "crop";

/**
 * The pre-v5 board cards (web/src/board/layout.ts then): the shot's width on the card, and the tallest it was
 * shown before the card cut it, over that width. Frozen here: later card layouts must not move old pins.
 */
const LEGACY_CARDS = { desk: { width: 498, maxRatio: 1.6 }, phone: { width: 230, maxRatio: 2.3 } } as const;

const round = (n: number): number => Math.round(n * 100) / 100;

/**
 * The share of the shot's height a pre-v5 board card showed (1 = all of it). Web apps had desktop cards,
 * every other platform (or an unknown one) phone cards.
 */
export function cropShare(shot: { width: number; height: number }, platform: string | null): number {
  if (!(shot.width > 0 && shot.height > 0)) return 1;
  const card = platform === "web" ? LEGACY_CARDS.desk : LEGACY_CARDS.phone;
  const ratio = shot.height / shot.width;
  if (ratio <= card.maxRatio) return 1;
  return Math.min(1, Math.round(card.width * card.maxRatio) / (card.width * ratio));
}

/** A crop-space pin in % of the whole shot, given the share of the shot its card showed. */
export function cropToFull<T extends { y: number; annotations: Annotation[] }>(pin: T, share: number): T {
  if (share >= 1) return pin;
  return {
    ...pin,
    y: round(pin.y * share),
    annotations: pin.annotations.map((a) => ({ ...a, points: a.points.map(([x, y]): [number, number] => [x, round(y * share)]) })),
  };
}
