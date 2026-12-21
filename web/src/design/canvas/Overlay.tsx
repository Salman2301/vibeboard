// The design canvas's selection overlay, drawn in screen space over the world so lines stay 1px at any zoom: the
// hover outline, the selection boxes with 8 resize handles and the W×H label, the marquee, smart guides with spacing
// labels, the auto layout insertion line, the drag ghost, the drawing preview and the ⌥ distance measure. Boxes are
// measured from the DOM after each commit (useLayoutEffect), so they match what the browser laid out.
import { useLayoutEffect, useState } from "react";
import { rectToCanvas, unionRect, worldRect } from "../dom";
import { measureBetween } from "../snap";
import { useDesign, type Guide, type Rect } from "../store";

const HANDLES = ["nw", "n", "ne", "e", "se", "s", "sw", "w"] as const;

interface Measured {
  hover: Rect | null;
  items: Rect[];
  box: Rect | null;
  /** World size of the selection, for the W×H label. */
  size: { w: number; h: number } | null;
  measure: Guide[];
}

const EMPTY: Measured = { hover: null, items: [], box: null, size: null, measure: [] };

export function Overlay() {
  const viewport = useDesign((s) => s.viewport);
  const frames = useDesign((s) => s.frames);
  const selection = useDesign((s) => s.selection);
  const hover = useDesign((s) => s.hover);
  const transient = useDesign((s) => s.transient);
  const interaction = useDesign((s) => s.interaction);
  const editing = useDesign((s) => s.editing);
  const readOnly = useDesign((s) => s.readOnly);
  const altDown = useDesign((s) => s.altDown);
  const tick = useDesign((s) => s.layoutTick);
  const [m, setM] = useState<Measured>(EMPTY);

  useLayoutEffect(() => {
    const items = selection.map((id) => worldRect(id)).filter((r): r is Rect => !!r);
    const box = unionRect(items);
    const hr = hover && !selection.includes(hover) ? worldRect(hover) : null;
    const measure = altDown && hr && box && !interaction ? measureBetween(box, hr) : [];
    setM({
      hover: hr ? rectToCanvas(hr, viewport) : null,
      items: items.map((r) => rectToCanvas(r, viewport)),
      box: box ? rectToCanvas(box, viewport) : null,
      size: box ? { w: Math.round(box.w), h: Math.round(box.h) } : null,
      measure,
    });
  }, [viewport, frames, selection, hover, tick, altDown, interaction, transient]);

  const toScreen = (g: Guide) => ({ x1: g.x1 * viewport.zoom + viewport.x, y1: g.y1 * viewport.zoom + viewport.y, x2: g.x2 * viewport.zoom + viewport.x, y2: g.y2 * viewport.zoom + viewport.y });
  const showHandles = !readOnly && !editing && m.box && interaction !== "move" && interaction !== "marquee" && selection.length > 0;
  const small = m.box ? m.box.w < 20 || m.box.h < 20 : false;
  const sizeText = transient.sizeLabel ?? (m.size ? `${m.size.w} × ${m.size.h}` : null);
  const draw = transient.draw ? rectToCanvas(transient.draw, viewport) : null;
  const drawLine = transient.draw?.line ? toScreen(transient.draw.line) : null;
  const ghost = transient.ghost ? rectToCanvas(transient.ghost, viewport) : null;
  const marquee = transient.marquee ? rectToCanvas(transient.marquee, viewport) : null;
  const guides = [...transient.guides, ...m.measure];

  return (
    <div className="dz-overlay">
      <svg className="dz-overlay__svg" width="100%" height="100%">
        {m.hover && !interaction && <rect className="dz-ov-hover" x={m.hover.x + 0.5} y={m.hover.y + 0.5} width={Math.max(0, m.hover.w - 1)} height={Math.max(0, m.hover.h - 1)} />}
        {m.items.length > 1 && m.items.map((r, i) => <rect key={i} className="dz-ov-item" x={r.x + 0.5} y={r.y + 0.5} width={Math.max(0, r.w - 1)} height={Math.max(0, r.h - 1)} />)}
        {m.box && !editing && <rect className="dz-ov-sel" x={m.box.x + 0.5} y={m.box.y + 0.5} width={Math.max(0, m.box.w - 1)} height={Math.max(0, m.box.h - 1)} />}
        {editing && m.box && <rect className="dz-ov-editing" x={m.box.x - 1.5} y={m.box.y - 1.5} width={m.box.w + 3} height={m.box.h + 3} />}
        {marquee && <rect className="dz-ov-marquee" x={marquee.x + 0.5} y={marquee.y + 0.5} width={marquee.w} height={marquee.h} />}
        {ghost && <rect className="dz-ov-ghost" x={ghost.x + 0.5} y={ghost.y + 0.5} width={ghost.w} height={ghost.h} />}
        {transient.insertion && (() => {
          const l = toScreen(transient.insertion);
          return <line className="dz-ov-insert" x1={l.x1} y1={l.y1} x2={l.x2} y2={l.y2} />;
        })()}
        {draw && !drawLine && <rect className={transient.draw?.tool === "ellipse" ? "dz-ov-draw dz-ov-draw--ellipse" : "dz-ov-draw"} x={draw.x + 0.5} y={draw.y + 0.5} width={draw.w} height={draw.h} rx={transient.draw?.tool === "ellipse" ? draw.w / 2 : 0} ry={transient.draw?.tool === "ellipse" ? draw.h / 2 : 0} />}
        {drawLine && <line className="dz-ov-insert" x1={drawLine.x1} y1={drawLine.y1} x2={drawLine.x2} y2={drawLine.y2} />}
        {guides.map((g, i) => {
          const l = toScreen(g);
          return <line key={i} className={g.label ? "dz-ov-gap" : "dz-ov-guide"} x1={Math.round(l.x1) + 0.5} y1={Math.round(l.y1) + 0.5} x2={Math.round(l.x2) + 0.5} y2={Math.round(l.y2) + 0.5} />;
        })}
      </svg>
      {guides.map((g, i) => {
        if (!g.label) return null;
        const l = toScreen(g);
        return (
          <span key={`l${i}`} className="dz-ov-label dz-ov-label--guide" style={{ left: (l.x1 + l.x2) / 2, top: (l.y1 + l.y2) / 2 }}>
            {g.label}
          </span>
        );
      })}
      {showHandles &&
        m.box &&
        HANDLES.filter((h) => !small || h.length === 2).map((h) => {
          const b = m.box!;
          const x = h.includes("w") ? b.x : h.includes("e") ? b.x + b.w : b.x + b.w / 2;
          const y = h.startsWith("n") ? b.y : h.startsWith("s") ? b.y + b.h : b.y + b.h / 2;
          return <span key={h} className={`dz-handle dz-handle--${h}`} data-handle={h} style={{ left: x, top: y }} />;
        })}
      {(m.box || draw) && sizeText && !editing && !m.measure.length && (interaction === "resize" || interaction === "draw" || interaction === null || interaction === "move") && (
        <span className="dz-ov-label" style={draw ? { left: draw.x + draw.w / 2, top: draw.y + draw.h + 8 } : { left: m.box!.x + m.box!.w / 2, top: m.box!.y + m.box!.h + 8 }}>
          {draw && transient.draw ? `${Math.round(transient.draw.w)} × ${Math.round(transient.draw.h)}` : sizeText}
        </span>
      )}
    </div>
  );
}
