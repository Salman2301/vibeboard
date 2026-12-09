// Resizable panels whose width is saved across reloads (decision 20 of docs/plans/core-flow-redesign.md).
//
//   const [width, setWidth, reset] = usePanelWidth("panel");
//   <aside style={{ width }}>… <ResizeHandle target="panel" side="left" onCollapse={closePanel} /></aside>
//
// The handle is a 6px separator on one edge of its panel (the panel needs position: relative): drag it,
// use the arrow keys (±16px), double-click to reset. Dragging below the collapse point calls onCollapse
// (the nav collapses by itself when no onCollapse is given). AppLayout writes the panel and nav widths
// into --sidebar-w and --nav-w on .app, and the thread page's column into --task-side-w.
import { createElement, useCallback, useRef, useSyncExternalStore, type KeyboardEvent, type PointerEvent } from "react";
import { cx } from "./util.ts";

export type PanelKey = "panel" | "nav" | "task-side";

export interface PanelSpec {
  /** localStorage key of the saved width. */
  storage: string;
  /** The default width, and what double-click resets to. */
  def: number;
  min: number;
  /** The widest it may be at this viewport width. */
  max: (viewport: number) => number;
  /** Dragging below this collapses the panel; null: it only clamps. */
  collapseBelow: number | null;
  label: string;
}

export const PANEL_SPECS: Record<PanelKey, PanelSpec> = {
  panel: { storage: "vibeboard:shell:panel-w", def: 360, min: 300, max: (vw) => Math.max(300, Math.min(720, Math.round(vw * 0.55))), collapseBelow: 260, label: "Resize the side panel" },
  nav: { storage: "vibeboard:shell:nav-w", def: 248, min: 200, max: () => 360, collapseBelow: 160, label: "Resize the pages" },
  "task-side": { storage: "vibeboard:task:side-w", def: 420, min: 320, max: (vw) => Math.max(320, Math.min(760, Math.round(vw * 0.6))), collapseBelow: null, label: "Resize the conversation" },
};

/** The arrow keys move the edge by this much. */
export const RESIZE_STEP = 16;

/** A width kept between the panel's min and its max at this viewport width. */
export function clampWidth(key: PanelKey, width: number, viewport: number): number {
  const s = PANEL_SPECS[key];
  return Math.round(Math.min(s.max(viewport), Math.max(s.min, width)));
}

/** Where a drag of `delta` px from `start` lands: a new width, or "collapse" when it went below the collapse point. */
export function dragWidth(key: PanelKey, start: number, delta: number, viewport: number): number | "collapse" {
  const raw = start + delta;
  const c = PANEL_SPECS[key].collapseBelow;
  if (c !== null && raw < c) return "collapse";
  return clampWidth(key, raw, viewport);
}

// ---------------------------------------------------------------- store

const saved = new Map<PanelKey, number>();
const listeners = new Set<() => void>();
const emit = () => {
  for (const l of [...listeners]) l();
};

function readSaved(key: PanelKey): number {
  if (!saved.has(key)) {
    let n = Number.NaN;
    try {
      n = Number(localStorage.getItem(PANEL_SPECS[key].storage));
    } catch {
      /* private mode */
    }
    saved.set(key, Number.isFinite(n) && n > 0 ? n : PANEL_SPECS[key].def);
  }
  return saved.get(key)!;
}

const viewport = (): number => (typeof window === "undefined" ? 1440 : window.innerWidth);

/** The width to draw right now (the saved width, clamped to this viewport). */
export function panelWidth(key: PanelKey): number {
  return clampWidth(key, readSaved(key), viewport());
}

/** Set a width; persist: save it (false while a drag is still moving). */
export function setPanelWidth(key: PanelKey, width: number, persist = true): void {
  const w = clampWidth(key, width, viewport());
  if (saved.get(key) !== w) {
    saved.set(key, w);
    emit();
  }
  if (!persist) return;
  try {
    localStorage.setItem(PANEL_SPECS[key].storage, String(w));
  } catch {
    /* private mode */
  }
}

export function resetPanelWidth(key: PanelKey): void {
  saved.set(key, PANEL_SPECS[key].def);
  emit();
  try {
    localStorage.removeItem(PANEL_SPECS[key].storage);
  } catch {
    /* private mode */
  }
}

function subscribe(listener: () => void): () => void {
  listeners.add(listener);
  window.addEventListener("resize", listener);
  return () => {
    listeners.delete(listener);
    window.removeEventListener("resize", listener);
  };
}

/** The panel's width (re-renders when it changes or the window resizes), a setter and a reset. */
export function usePanelWidth(key: PanelKey): [width: number, set: (width: number) => void, reset: () => void] {
  const width = useSyncExternalStore(subscribe, () => panelWidth(key));
  const set = useCallback((w: number) => setPanelWidth(key, w), [key]);
  const reset = useCallback(() => resetPanelWidth(key), [key]);
  return [width, set, reset];
}

// ---------------------------------------------------------------- handle

/** Collapsing the nav without an onCollapse: registered by the shell (it owns the nav's state). */
let navCollapse: (() => void) | null = null;
export function setNavCollapseHandler(fn: (() => void) | null): void {
  navCollapse = fn;
}

export interface ResizeHandleProps {
  target: PanelKey;
  /** The panel edge the handle sits on: "left" for a panel on the right of the screen (dragging left widens it). */
  side: "left" | "right";
  /** Dragging (or stepping) below the collapse point. */
  onCollapse?: () => void;
  className?: string;
}

export function ResizeHandle({ target, side, onCollapse, className }: ResizeHandleProps) {
  const [width, , reset] = usePanelWidth(target);
  const spec = PANEL_SPECS[target];
  const drag = useRef<{ x: number; start: number; collapse: boolean } | null>(null);
  const dir = side === "left" ? -1 : 1;
  const collapse = () => (onCollapse ?? (target === "nav" ? navCollapse : null))?.();
  const collapsible = spec.collapseBelow !== null && (!!onCollapse || target === "nav");

  const onPointerDown = (e: PointerEvent<HTMLDivElement>) => {
    if (e.button !== 0) return;
    e.preventDefault();
    e.currentTarget.setPointerCapture(e.pointerId);
    drag.current = { x: e.clientX, start: width, collapse: false };
    document.documentElement.classList.add("is-resizing");
  };
  const onPointerMove = (e: PointerEvent<HTMLDivElement>) => {
    const d = drag.current;
    if (!d) return;
    const next = dragWidth(target, d.start, (e.clientX - d.x) * dir, viewport());
    d.collapse = next === "collapse" && collapsible;
    e.currentTarget.classList.toggle("is-collapsing", d.collapse);
    setPanelWidth(target, next === "collapse" ? spec.min : next, false);
  };
  const end = (e: PointerEvent<HTMLDivElement>) => {
    const d = drag.current;
    if (!d) return;
    drag.current = null;
    document.documentElement.classList.remove("is-resizing");
    e.currentTarget.classList.remove("is-collapsing");
    if (d.collapse) {
      // Reopening shows the panel at the width it had before the drag.
      setPanelWidth(target, d.start);
      collapse();
    } else setPanelWidth(target, panelWidth(target));
  };
  const onKeyDown = (e: KeyboardEvent<HTMLDivElement>) => {
    const step = e.key === "ArrowLeft" ? -RESIZE_STEP : e.key === "ArrowRight" ? RESIZE_STEP : 0;
    if (e.key === "Home" || e.key === "End") {
      e.preventDefault();
      setPanelWidth(target, (e.key === "Home") === (dir === 1) ? spec.min : spec.max(viewport()));
      return;
    }
    if (!step) return;
    e.preventDefault();
    const next = width + step * dir;
    if (collapsible && next < spec.min && width <= spec.min) collapse();
    else setPanelWidth(target, next);
  };

  return createElement("div", {
    role: "separator",
    "aria-orientation": "vertical",
    "aria-label": spec.label,
    "aria-valuenow": width,
    "aria-valuemin": spec.min,
    "aria-valuemax": spec.max(viewport()),
    tabIndex: 0,
    title: "Drag to resize · double-click to reset",
    className: cx("resize-handle", `resize-handle--${side}`, className),
    onPointerDown,
    onPointerMove,
    onPointerUp: end,
    onPointerCancel: end,
    onDoubleClick: reset,
    onKeyDown,
  });
}
