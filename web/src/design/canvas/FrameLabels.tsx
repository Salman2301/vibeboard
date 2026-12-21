// Frame labels above each frame on the design canvas, in screen space so they keep their size at any zoom: the
// frame's name and device, and its build status chip (flows/FrameStatus.tsx). A click selects the frame, a drag
// moves it (interactions.ts reads the .dz-label element), a double-click renames it inline.
import { useEffect, useRef, useState } from "react";
import { designDevice, type DesignFrame } from "../../../../src/shared/design";
import { cx } from "../../ui";
import { FrameStatus } from "../flows/FrameStatus";
import { rename } from "../ops";
import { useDesign } from "../store";
import { stopRename, useDesignUi } from "../uiStore";

export function FrameLabels({ frames }: { frames: DesignFrame[] }) {
  const viewport = useDesign((s) => s.viewport);
  const selection = useDesign((s) => s.selection);
  const hover = useDesign((s) => s.hover);
  const renaming = useDesignUi((s) => s.renaming);
  return (
    <div className="dz-labels" aria-hidden={false}>
      {frames.map((f) => {
        const w = f.width * viewport.zoom;
        if (w < 36 && renaming !== f.id) return null;
        const x = f.x * viewport.zoom + viewport.x;
        const y = f.y * viewport.zoom + viewport.y;
        const dev = designDevice(f.device);
        return (
          <div
            key={f.id}
            className={cx("dz-label", selection.includes(f.id) && "is-selected", hover === f.id && "is-hover")}
            data-frame={f.id}
            style={{ transform: `translate(${Math.round(x)}px, ${Math.round(y) - 22}px)`, width: Math.max(36, w) }}
          >
            {renaming === f.id ? (
              <RenameInput frame={f} />
            ) : (
              <>
                <span className="dz-label__name">{f.name}</span>
                {w > 140 && <span className="dz-label__meta">{dev ? dev.label : `${f.width} × ${f.height}`}</span>}
              </>
            )}
            {w > 90 && renaming !== f.id && (
              <span className="dz-label__status">
                <FrameStatus frame={f} />
              </span>
            )}
          </div>
        );
      })}
    </div>
  );
}

function RenameInput({ frame }: { frame: DesignFrame }) {
  const ref = useRef<HTMLInputElement>(null);
  const [value, setValue] = useState(frame.name);
  const done = useRef(false);
  useEffect(() => {
    ref.current?.focus();
    ref.current?.select();
  }, []);
  const commit = (save: boolean) => {
    if (done.current) return;
    done.current = true;
    if (save && value.trim() && value.trim() !== frame.name) rename(frame.id, value);
    stopRename();
  };
  return (
    <input
      ref={ref}
      className="dz-label__input"
      data-dz-ui=""
      value={value}
      aria-label="Frame name"
      maxLength={120}
      onChange={(e) => setValue(e.target.value)}
      onPointerDown={(e) => e.stopPropagation()}
      onKeyDown={(e) => {
        e.stopPropagation();
        if (e.key === "Enter") commit(true);
        if (e.key === "Escape") commit(false);
      }}
      onBlur={() => commit(true)}
    />
  );
}
