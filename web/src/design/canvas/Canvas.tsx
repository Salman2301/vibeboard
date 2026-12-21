// The design canvas surface: an infinite plane with a world transform (pan, zoom 2%–6400% at the pointer), a dot
// grid that thins out as you zoom out, the frames as real DOM (frames far outside the view are skipped), their
// labels, and the selection overlay in screen space. Pointer input goes to interactions.ts; the wheel, trackpad
// pinch (ctrl+wheel, Safari gestures) and touch are handled here.
import { memo, useEffect, useLayoutEffect, useMemo, useRef, useState, type ReactNode } from "react";
import type { DesignFrame, DesignNode } from "../../../../src/shared/design";
import { fontFamiliesOf, googleFontsHref } from "../../../../src/shared/design-html";
import { cx } from "../../ui";
import { setCanvasEl } from "../dom";
import { panBy, zoomBy } from "../ops";
import { getDesign, setDesign, useDesign } from "../store";
import { ensureFrameReset } from "./frameReset";
import { FrameLabels } from "./FrameLabels";
import { onContextMenu, onDoubleClick, onPointerCancel, onPointerDown, onPointerMove, onPointerUp } from "./interactions";
import { NodeView } from "./NodeView";
import { Overlay } from "./Overlay";

ensureFrameReset();

/** A frame on the canvas: positioned in world px, its root drawn as DOM. */
const FrameView = memo(function FrameView({ frame }: { frame: DesignFrame }) {
  return (
    <div className="dz-frame" data-frame={frame.id} style={{ left: frame.x, top: frame.y, width: frame.width, height: frame.height }}>
      <NodeView node={frame.root} rootW={frame.width} rootH={frame.height} />
    </div>
  );
});

const familiesCache = new WeakMap<DesignNode, string[]>();

/** Load the Google Fonts the frames use (the same stylesheet the HTML export links), so the canvas matches it. */
function useFrameFonts(frames: Record<string, DesignFrame>): void {
  const href = useMemo(() => {
    const all = new Set<string>();
    for (const f of Object.values(frames)) {
      let fams = familiesCache.get(f.root);
      if (!fams) {
        fams = fontFamiliesOf(f.root);
        familiesCache.set(f.root, fams);
      }
      for (const x of fams) all.add(x);
    }
    return googleFontsHref([...all].sort());
  }, [frames]);
  useEffect(() => {
    if (!href) return;
    let link = document.getElementById("dz-fonts") as HTMLLinkElement | null;
    if (!link) {
      link = document.createElement("link");
      link.id = "dz-fonts";
      link.rel = "stylesheet";
      document.head.appendChild(link);
    }
    if (link.getAttribute("href") !== href) link.setAttribute("href", href);
  }, [href]);
}

/** The grid's dot spacing in screen px: 24 world px, doubled until it is at least 12 px apart. */
function gridStep(zoom: number): number {
  let step = 24 * zoom;
  while (step < 12) step *= 2;
  while (step > 96) step /= 2;
  return step;
}

export function Canvas({ children, onMount }: { children?: ReactNode; /** Called once the canvas is in the page (its size is known). */ onMount?: () => void }) {
  const ref = useRef<HTMLDivElement>(null);
  const viewport = useDesign((s) => s.viewport);
  const frames = useDesign((s) => s.frames);
  const order = useDesign((s) => s.order);
  const selection = useDesign((s) => s.selection);
  const tool = useDesign((s) => s.tool);
  const spaceDown = useDesign((s) => s.spaceDown);
  const interaction = useDesign((s) => s.interaction);
  const editing = useDesign((s) => s.editing);
  const [size, setSize] = useState({ w: 1200, h: 800 });
  useFrameFonts(frames);

  useLayoutEffect(() => {
    const el = ref.current;
    if (!el) return;
    setCanvasEl(el);
    onMount?.();
    const ro = new ResizeObserver(() => {
      const r = el.getBoundingClientRect();
      setSize({ w: r.width, h: r.height });
    });
    ro.observe(el);
    const down = (e: PointerEvent) => onPointerDown(e, el);
    const move = (e: PointerEvent) => onPointerMove(e);
    const up = (e: PointerEvent) => onPointerUp(e);
    const cancel = (e: PointerEvent) => onPointerCancel(e);
    // No focus, text selection or native drag from the design content.
    const mouseDown = (e: MouseEvent) => {
      const t = e.target as Element;
      if (t.closest(".dz-text-editing") || t.closest("[data-dz-ui]") || t.closest(".dz-label input")) return;
      e.preventDefault();
    };
    const wheel = (e: WheelEvent) => {
      if ((e.target as Element).closest("[data-dz-ui]")) return;
      e.preventDefault();
      const scale = e.deltaMode === 1 ? 16 : e.deltaMode === 2 ? 400 : 1;
      const r = el.getBoundingClientRect();
      const anchor = { x: e.clientX - r.left, y: e.clientY - r.top };
      if (e.ctrlKey || e.metaKey) {
        const d = Math.max(-60, Math.min(60, e.deltaY * scale));
        zoomBy(Math.exp(-d * 0.0125), anchor);
        return;
      }
      let dx = e.deltaX * scale;
      let dy = e.deltaY * scale;
      if (e.shiftKey && !dx) {
        dx = dy;
        dy = 0;
      }
      panBy(-dx, -dy);
    };
    // Safari's trackpad pinch.
    let gestureZoom = 1;
    const gStart = (e: Event) => {
      e.preventDefault();
      gestureZoom = 1;
    };
    const gChange = (e: Event) => {
      e.preventDefault();
      const ge = e as Event & { scale: number; clientX: number; clientY: number };
      const r = el.getBoundingClientRect();
      zoomBy(ge.scale / gestureZoom, { x: ge.clientX - r.left, y: ge.clientY - r.top });
      gestureZoom = ge.scale;
    };
    // Images and fonts change the layout without a doc change: the overlay re-measures.
    const loaded = () => setDesign((s) => ({ layoutTick: s.layoutTick + 1 }));
    el.addEventListener("pointerdown", down);
    el.addEventListener("pointermove", move);
    el.addEventListener("pointerup", up);
    el.addEventListener("pointercancel", cancel);
    el.addEventListener("lostpointercapture", cancel as EventListener);
    el.addEventListener("mousedown", mouseDown);
    el.addEventListener("wheel", wheel, { passive: false });
    el.addEventListener("gesturestart", gStart);
    el.addEventListener("gesturechange", gChange);
    el.addEventListener("load", loaded, true);
    el.addEventListener("dblclick", onDoubleClick);
    el.addEventListener("contextmenu", onContextMenu);
    void document.fonts?.ready.then(loaded);
    document.fonts?.addEventListener?.("loadingdone", loaded);
    return () => {
      ro.disconnect();
      setCanvasEl(null);
      el.removeEventListener("pointerdown", down);
      el.removeEventListener("pointermove", move);
      el.removeEventListener("pointerup", up);
      el.removeEventListener("pointercancel", cancel);
      el.removeEventListener("lostpointercapture", cancel as EventListener);
      el.removeEventListener("mousedown", mouseDown);
      el.removeEventListener("wheel", wheel);
      el.removeEventListener("gesturestart", gStart);
      el.removeEventListener("gesturechange", gChange);
      el.removeEventListener("load", loaded, true);
      el.removeEventListener("dblclick", onDoubleClick);
      el.removeEventListener("contextmenu", onContextMenu);
      document.fonts?.removeEventListener?.("loadingdone", loaded);
    };
    // Mount only.
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, []);

  // Pointer leaves the canvas: no hover outline.
  useEffect(() => {
    const el = ref.current;
    if (!el) return;
    const leave = () => getDesign().hover && setDesign({ hover: null });
    el.addEventListener("pointerleave", leave);
    return () => el.removeEventListener("pointerleave", leave);
  }, []);

  // Frames far outside the view are not rendered (the selection's frames always are, so they can be measured).
  const z = viewport.zoom;
  const margin = Math.max(size.w, size.h) / z;
  const vx = -viewport.x / z - margin;
  const vy = -viewport.y / z - margin;
  const vw = size.w / z + margin * 2;
  const vh = size.h / z + margin * 2;
  const keep = new Set<string>();
  for (const id of selection) {
    if (frames[id]) keep.add(id);
  }
  const visible: DesignFrame[] = [];
  for (const id of order) {
    const f = frames[id];
    if (!f) continue;
    const onScreen = f.x < vx + vw && f.x + f.width > vx && f.y < vy + vh && f.y + f.height > vy;
    // Tiny on screen: still drawn (a few px of DOM is cheap) unless far away.
    if (onScreen || keep.has(id)) visible.push(f);
  }

  const step = gridStep(z);
  const cursor = interaction === "pan" ? "grabbing" : spaceDown || tool === "hand" ? "grab" : tool === "move" ? "default" : tool === "text" ? "text" : "crosshair";
  return (
    <div
      ref={ref}
      className={cx("dz-canvas", editing && "is-editing")}
      style={{
        cursor,
        backgroundSize: `${step}px ${step}px`,
        backgroundPosition: `${viewport.x % step}px ${viewport.y % step}px`,
      }}
      role="application"
      aria-label="Design canvas"
    >
      <div className="dz-world" style={{ transform: `translate(${viewport.x}px, ${viewport.y}px) scale(${z})` }}>
        {visible.map((f) => (
          <FrameView key={f.id} frame={f} />
        ))}
      </div>
      <FrameLabels frames={visible} />
      <Overlay />
      {children}
    </div>
  );
}
