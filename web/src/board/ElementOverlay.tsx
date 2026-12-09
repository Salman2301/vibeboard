// The element map over a screenshot: hovering outlines the element under the cursor, a click picks it
// (comment mode: pin the comment to it · inspect: show its selector, component, source and styles).
// Absolutely positioned over the shot image, which its parent shows top-aligned at full width (the board
// crops tall shots at the bottom); rendered when the shot has a map (`shot.mapHash`), which loads on the
// first hover. Touch: a tap selects, the "Pin to element" chip pins. Where nothing is hit, clicks fall
// through to the parent (a plain pin).
import { useEffect, useRef, useState, type MouseEvent as ReactMouseEvent, type PointerEvent as ReactPointerEvent } from "react";
import type { ElementMap, ElementTarget, MapElement, ShotRef } from "../../../src/shared/types";
import { useShotMap } from "../state/maps";
import { Icon, cx, useLayer } from "../ui";
import { elementLabel, hitTest, targetOf } from "./elementPick";
import "./elements.css";

export interface ElementOverlayProps {
  slug: string;
  shot: ShotRef;
  mode: "comment" | "inspect";
  /**
   * An element was picked at x, y (% of the whole shot, also where the parent crops it). `target` is the client's copy for
   * display; `ref` is what a comment draft sends (`target`): the server builds the comment's ElementTarget
   * from the stored map, never from the client's copy.
   */
  onPick: (target: ElementTarget, x: number, y: number, ref: { mapHash: string; element: number }) => void;
  /** Inspect: the element shown in the inspector, kept outlined. */
  selected?: number | null;
  /** Owner: an Alt-click (Option-click) on an element opens its code instead of picking it. */
  onCode?: ((map: ElementMap, element: number) => void) | null;
  /** Elements outlined together (a component's elements, picked in the components panel). */
  highlight?: number[] | null;
}

interface Hit {
  element: number | null;
  /** % of the whole page (the map's document, the shot's full size), not of the overlay's box. */
  x: number;
  y: number;
}

const pct = (n: number, of: number): number => Math.round(Math.max(0, Math.min(100, (n / of) * 100)) * 10) / 10;

export function ElementOverlay({ slug, shot, mode, onPick, selected = null, onCode = null, highlight = null }: ElementOverlayProps) {
  const ref = useRef<HTMLDivElement>(null);
  const [armed, setArmed] = useState(false);
  // Highlights (the components panel) need the map before any hover.
  const { map, error } = useShotMap(slug, shot.mapHash, armed || !!highlight?.length);
  const [hover, setHover] = useState<number | null>(null);
  // Touch: the tapped element waits for the chip.
  const [pending, setPending] = useState<Hit | null>(null);
  const touch = useRef(false);
  // Touch has no hover to load the map ahead: the first tap waits for it (client px).
  const queued = useRef<{ x: number; y: number } | null>(null);
  // The overlay's px per document px at the last hit (where the label goes).
  const [scale, setScale] = useState(1);

  // Another shot (a recapture, another version) has another map.
  useEffect(() => {
    setHover(null);
    setPending(null);
  }, [shot.id]);

  // Esc drops the outline (the board's own Esc still leaves comment mode).
  useEffect(() => {
    if (hover === null) return;
    const onKey = (e: KeyboardEvent) => e.key === "Escape" && setHover(null);
    window.addEventListener("keydown", onKey);
    return () => window.removeEventListener("keydown", onKey);
  }, [hover]);
  // A tapped element is a layer of its own: Esc lets go of it before anything else.
  useLayer(pending !== null, { onEscape: () => setPending(null) });

  const locate = (clientX: number, clientY: number): Hit | null => {
    const box = ref.current?.getBoundingClientRect();
    if (!box || !map || !box.width || !box.height) return null;
    const s = box.width / Math.max(1, map.page.w);
    if (s !== scale) setScale(s);
    const dx = clientX - box.left;
    const dy = clientY - box.top;
    return { element: hitTest(map, dx / s, dy / s), x: pct(dx / s, Math.max(1, map.page.w)), y: pct(dy / s, Math.max(1, map.page.h)) };
  };

  const pick = (hit: Hit) => {
    const el = map && hit.element !== null ? map.elements[hit.element] : null;
    if (!map || !el || !shot.mapHash) return;
    setPending(null);
    setHover(null);
    onPick(targetOf(map, el), hit.x, hit.y, { mapHash: shot.mapHash, element: el.i });
  };

  const onPointerMove = (e: ReactPointerEvent<HTMLDivElement>) => {
    if (!armed) setArmed(true);
    if (e.pointerType === "touch") return;
    setHover(locate(e.clientX, e.clientY)?.element ?? null);
  };

  // The map a first tap waited for is here: select what was tapped.
  useEffect(() => {
    const q = queued.current;
    if (!map || !q) return;
    queued.current = null;
    const hit = locate(q.x, q.y);
    if (hit?.element != null) setPending(hit);
    // eslint-disable-next-line react-hooks/exhaustive-deps -- runs once per map arrival
  }, [map]);

  const onClick = (e: ReactMouseEvent<HTMLDivElement>) => {
    const hit = locate(e.clientX, e.clientY);
    if (onCode && e.altKey && !touch.current && map && hit?.element != null) {
      e.stopPropagation();
      e.preventDefault();
      setHover(null);
      onCode(map, hit.element);
      return;
    }
    if (touch.current && mode === "comment") {
      if (!map && !error) {
        e.stopPropagation();
        queued.current = { x: e.clientX, y: e.clientY };
        return;
      }
      // An empty spot with nothing selected is a plain pin (the parent's click).
      if (!pending && hit?.element == null) return;
      e.stopPropagation();
      setPending(hit?.element != null ? hit : null);
      return;
    }
    if (hit?.element == null) return;
    e.stopPropagation();
    pick(hit);
  };

  const shown = pending?.element ?? hover;
  const shownEl = map && shown !== null ? map.elements[shown] : null;
  const selectedEl = map && selected !== null ? map.elements[selected] : null;

  return (
    <div
      ref={ref}
      className={cx("el-overlay", `el-overlay--${mode}`, "nodrag", "nopan")}
      onPointerEnter={() => setArmed(true)}
      onPointerDown={(e) => {
        touch.current = e.pointerType === "touch";
        if (!armed) setArmed(true);
      }}
      onPointerMove={onPointerMove}
      onPointerLeave={() => setHover(null)}
      onClick={onClick}
    >
      {map && (selectedEl || shownEl || highlight?.length) && (
        <div className="el-overlay__doc" style={{ aspectRatio: `${map.page.w} / ${map.page.h}` }} aria-hidden={!pending}>
          {highlight?.map((i) => {
            const el = map.elements[i];
            return el && el !== selectedEl && el !== shownEl ? <Outline key={`h${i}`} map={map} el={el} kind="component" scale={scale} /> : null;
          })}
          {selectedEl && selectedEl !== shownEl && <Outline map={map} el={selectedEl} kind="selected" scale={scale} />}
          {shownEl && <Outline map={map} el={shownEl} kind={shownEl === selectedEl ? "selected" : pending ? "pending" : "hover"} scale={scale} />}
          {pending && shownEl && (
            <PinChip
              map={map}
              el={shownEl}
              onPin={() => pick(pending)}
              onCancel={() => setPending(null)}
            />
          )}
        </div>
      )}
    </div>
  );
}

/** The outline and its label, placed in % of the document layer (so zoom never moves it). */
function Outline({ map, el, kind, scale }: { map: ElementMap; el: MapElement; kind: "hover" | "selected" | "pending" | "component"; scale: number }) {
  const [x, y, w, h] = el.box;
  const pw = Math.max(1, map.page.w);
  const ph = Math.max(1, map.page.h);
  // The label sits above the box, below it when there is no room above; right-aligned near the right edge.
  const below = y * scale < 22;
  const right = x / pw > 0.62;
  return (
    <div className={cx("el-outline", `el-outline--${kind}`)} style={{ left: `${(x / pw) * 100}%`, top: `${(y / ph) * 100}%`, width: `${(w / pw) * 100}%`, height: `${(h / ph) * 100}%` }}>
      {kind !== "pending" && kind !== "component" && <span className={cx("el-outline__label", below && "is-below", right && "is-right")}>{elementLabel(el, 32)}</span>}
    </div>
  );
}

/** Touch: "Pin to element" under the tapped element (above it near the bottom of the page). */
function PinChip({ map, el, onPin, onCancel }: { map: ElementMap; el: MapElement; onPin: () => void; onCancel: () => void }) {
  const [x, y, w, h] = el.box;
  const pw = Math.max(1, map.page.w);
  const ph = Math.max(1, map.page.h);
  const below = (y + h) / ph < 0.86;
  const style = below ? { top: `${((y + h) / ph) * 100}%` } : { bottom: `${(1 - y / ph) * 100}%` };
  const left = Math.min(Math.max(0, x / pw), 0.55);
  return (
    <div className={cx("el-chip", below ? "is-below" : "is-above")} style={{ ...style, left: `${left * 100}%`, maxWidth: `${Math.max(w / pw, 0.45) * 100}%` }} role="group" aria-label="Pin to the selected element" onClick={(e) => e.stopPropagation()}>
      <button type="button" className="el-chip__pin" onClick={onPin}>
        <Icon name="pin" size={12} stroke={2.2} />
        <span className="el-chip__text">Pin to {elementLabel(el, 24)}</span>
      </button>
      <button type="button" className="el-chip__x" onClick={onCancel} aria-label="Cancel">
        <Icon name="x" size={11} stroke={2.4} />
      </button>
    </div>
  );
}
