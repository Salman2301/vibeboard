// Overlay plumbing: one portal root for every floating layer (dialogs, sheets, popovers,
// toasts, tooltips), a stack so Esc closes only the topmost layer, and a focus trap.
//
// While any *modal* layer is open, the app root (#root) is made `inert`, so focus, clicks and
// screen readers stay inside the overlay. Layers stack by DOM order (later = on top).
import { useEffect, useLayoutEffect, useRef, useState, type ReactNode, type RefObject } from "react";
import { createPortal } from "react-dom";
import { focusables } from "./util";

let layerRoot: HTMLElement | null = null;
export function getLayerRoot(): HTMLElement {
  if (layerRoot && document.body.contains(layerRoot)) return layerRoot;
  layerRoot = document.getElementById("vibeboard-layers");
  if (!layerRoot) {
    layerRoot = document.createElement("div");
    layerRoot.id = "vibeboard-layers";
    document.body.appendChild(layerRoot);
  }
  return layerRoot;
}

export function Portal({ children }: { children: ReactNode }) {
  return createPortal(children, getLayerRoot());
}

interface LayerEntry {
  id: number;
  modal: boolean;
  onEscape: (() => void) | null;
}

const stack: LayerEntry[] = [];
let nextId = 1;

function syncInert(): void {
  const app = document.getElementById("root");
  if (!app) return;
  const modal = stack.some((l) => l.modal);
  if (modal) app.setAttribute("inert", "");
  else app.removeAttribute("inert");
  document.documentElement.classList.toggle("has-modal", modal);
}

let escBound = false;
function bindEscape(): void {
  if (escBound) return;
  escBound = true;
  window.addEventListener(
    "keydown",
    (e) => {
      if (e.key !== "Escape" || e.defaultPrevented) return;
      for (let i = stack.length - 1; i >= 0; i--) {
        const l = stack[i];
        if (l.onEscape) {
          e.preventDefault();
          e.stopPropagation();
          l.onEscape();
          return;
        }
      }
    },
    true,
  );
}

/** True when any layer (popover, dialog, sheet) is open: global shortcuts should yield. */
export function hasOpenLayer(): boolean {
  return stack.length > 0;
}

/**
 * Register an open layer. `onEscape` is called when Esc is pressed and this is the topmost
 * layer with a handler. `modal` makes the app root inert while open.
 */
export function useLayer(open: boolean, opts: { modal?: boolean; onEscape?: (() => void) | null }): void {
  const onEscRef = useRef(opts.onEscape ?? null);
  onEscRef.current = opts.onEscape ?? null;
  const modal = !!opts.modal;
  useLayoutEffect(() => {
    if (!open) return;
    bindEscape();
    const entry: LayerEntry = { id: nextId++, modal, onEscape: () => onEscRef.current?.() };
    stack.push(entry);
    syncInert();
    return () => {
      const i = stack.indexOf(entry);
      if (i >= 0) stack.splice(i, 1);
      syncInert();
    };
  }, [open, modal]);
}

/**
 * Keep Tab focus inside `ref` while active; focus the first [data-autofocus] or focusable
 * element on open and restore focus to whatever had it before on close.
 */
export function useFocusTrap(ref: RefObject<HTMLElement | null>, active: boolean, opts: { autoFocus?: boolean; restore?: boolean } = {}): void {
  const { autoFocus = true, restore = true } = opts;
  useEffect(() => {
    if (!active) return;
    const el = ref.current;
    if (!el) return;
    const previous = document.activeElement as HTMLElement | null;
    if (autoFocus) {
      const target = el.querySelector<HTMLElement>("[data-autofocus]") ?? focusables(el)[0] ?? el;
      // Next frame: let enter animations attach first.
      requestAnimationFrame(() => target.focus({ preventScroll: true }));
    }
    const onKey = (e: KeyboardEvent) => {
      if (e.key !== "Tab") return;
      const items = focusables(el);
      if (items.length === 0) {
        e.preventDefault();
        el.focus();
        return;
      }
      const first = items[0];
      const last = items[items.length - 1];
      const activeEl = document.activeElement;
      if (e.shiftKey && (activeEl === first || !el.contains(activeEl))) {
        e.preventDefault();
        last.focus();
      } else if (!e.shiftKey && (activeEl === last || !el.contains(activeEl))) {
        e.preventDefault();
        first.focus();
      }
    };
    el.addEventListener("keydown", onKey);
    return () => {
      el.removeEventListener("keydown", onKey);
      if (restore && previous && document.contains(previous)) requestAnimationFrame(() => previous.focus({ preventScroll: true }));
    };
  }, [active, ref, autoFocus, restore]);
}

/** Lock body scroll while active (phones: stops the board scrolling under a sheet). */
export function useScrollLock(active: boolean): void {
  useEffect(() => {
    if (!active) return;
    const prev = document.body.style.overflow;
    document.body.style.overflow = "hidden";
    return () => {
      document.body.style.overflow = prev;
    };
  }, [active]);
}

/**
 * Keep a component mounted while it animates out: returns [mounted, state] where state is
 * "open" | "closing". Pair with CSS: [data-state="closing"] runs the exit animation.
 */
export function usePresence(open: boolean, exitMs = 180): [boolean, "open" | "closing"] {
  const [mounted, setMounted] = useState(open);
  const [closing, setClosing] = useState(false);
  useEffect(() => {
    if (open) {
      setMounted(true);
      setClosing(false);
      return;
    }
    if (!mounted) return;
    const reduce = window.matchMedia("(prefers-reduced-motion: reduce)").matches;
    if (reduce) {
      setMounted(false);
      return;
    }
    setClosing(true);
    const t = setTimeout(() => {
      setMounted(false);
      setClosing(false);
    }, exitMs);
    return () => clearTimeout(t);
  }, [open]);
  return [mounted, closing ? "closing" : "open"];
}
