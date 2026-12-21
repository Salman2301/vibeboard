// A frame drawn outside the canvas (Play, Compare) with the canvas's own renderer (NodeView), so it looks exactly like
// the canvas and the HTML export: the same reset (.dz-frame), the same fonts. Scaled with a transform; the box it
// takes in the layout is the scaled size. Inert: the elements keep data-nid for hit testing by the caller.
import { forwardRef, type CSSProperties } from "react";
import type { DesignFrame } from "../../../../src/shared/design";
import { cx } from "../../ui";
import { ensureFrameReset } from "../canvas/frameReset";
import { NodeView } from "../canvas/NodeView";

ensureFrameReset();

export interface FrameRenderProps {
  frame: DesignFrame;
  /** CSS px per frame px (default 1). */
  scale?: number;
  className?: string;
  style?: CSSProperties;
}

export const FrameRender = forwardRef<HTMLDivElement, FrameRenderProps>(function FrameRender({ frame, scale = 1, className, style }, ref) {
  return (
    <div className={cx("dz-render-box", className)} style={{ width: frame.width * scale, height: frame.height * scale, ...style }}>
      <div ref={ref} className="dz-frame dz-render" data-render={frame.id} style={{ width: frame.width, height: frame.height, transform: scale === 1 ? undefined : `scale(${scale})` }}>
        <NodeView node={frame.root} rootW={frame.width} rootH={frame.height} />
      </div>
    </div>
  );
});
