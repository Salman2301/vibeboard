// The "something is working" animation: a stroke that runs along the outline of the thing that works, with a fading
// tail and a lime spark at its head. The outline itself never turns, so it always fits what it surrounds.
//   <PathLoader shape="tile" />   around the rail's logo
//   <PathLoader shape="pin" />    around a comment pin
//   <PathLoader shape="mini" />   a small comment pin on its own, in the text colour (badges)
// It fills its container; the place that uses it sets the size and position. The motion is in ui.css.
import { cx } from "./util";

export type PathLoaderShape = "tile" | "pin" | "mini";

/** Each outline is drawn clockwise from the middle of its top edge. The pin has the logo pin's one sharp corner. */
const SHAPES: Record<PathLoaderShape, { box: number; stroke: number; d: string }> = {
  tile: { box: 36, stroke: 2, d: "M18 1H25A10 10 0 0 1 35 11V25A10 10 0 0 1 25 35H11A10 10 0 0 1 1 25V11A10 10 0 0 1 11 1Z" },
  pin: { box: 40, stroke: 2.5, d: "M20 2A18 18 0 0 1 38 20A18 18 0 0 1 20 38H10A8 8 0 0 1 2 30V20A18 18 0 0 1 20 2Z" },
  mini: { box: 12, stroke: 1.75, d: "M6 1A5 5 0 0 1 11 6A5 5 0 0 1 6 11H2.5A1.5 1.5 0 0 1 1 9.5V6A5 5 0 0 1 6 1Z" },
};

export function PathLoader({ shape, className }: { shape: PathLoaderShape; className?: string }) {
  const { box, stroke, d } = SHAPES[shape];
  // pathLength makes every outline 100 long, so one set of keyframes fits them all.
  const line = (part: string) => <path className={`path-loader__${part}`} d={d} pathLength={100} />;
  return (
    <svg className={cx("path-loader", `path-loader--${shape}`, className)} viewBox={`0 0 ${box} ${box}`} strokeWidth={stroke} aria-hidden="true">
      {line("track")}
      {line("tail")}
      {line("body")}
      {shape !== "mini" && line("spark")}
    </svg>
  );
}
