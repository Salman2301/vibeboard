// Small helpers shared by the UI kit and the pages.
import { useCallback, useEffect, useLayoutEffect, useRef, useSyncExternalStore } from "react";

/** Join class names, skipping falsy ones: cx("btn", primary && "btn--primary"). */
export function cx(...parts: (string | false | null | undefined | 0)[]): string {
  let out = "";
  for (const p of parts) if (p) out = out ? `${out} ${p}` : p;
  return out;
}

export const isMac: boolean = typeof navigator !== "undefined" && /Mac|iPhone|iPad|iPod/.test(navigator.platform || navigator.userAgent);

/** The phone breakpoint (matches the CSS: bottom tabs and sheets below it). */
export const PHONE_QUERY = "(max-width: 760px)";

const mqlCache = new Map<string, MediaQueryList>();
function mql(query: string): MediaQueryList {
  let m = mqlCache.get(query);
  if (!m) {
    m = window.matchMedia(query);
    mqlCache.set(query, m);
  }
  return m;
}

/** Live media query match. */
export function useMediaQuery(query: string): boolean {
  return useSyncExternalStore(
    (cb) => {
      const m = mql(query);
      m.addEventListener("change", cb);
      return () => m.removeEventListener("change", cb);
    },
    () => mql(query).matches,
  );
}

/** True at phone widths (≤ 760 px): bottom tab bar, sheets instead of popovers. */
export function useIsPhone(): boolean {
  return useMediaQuery(PHONE_QUERY);
}

export function isPhoneNow(): boolean {
  return mql(PHONE_QUERY).matches;
}

export function usePrefersReducedMotion(): boolean {
  return useMediaQuery("(prefers-reduced-motion: reduce)");
}

/** A stable function identity that always calls the latest `fn`. */
export function useEvent<A extends unknown[], R>(fn: (...args: A) => R): (...args: A) => R {
  const ref = useRef(fn);
  useLayoutEffect(() => {
    ref.current = fn;
  });
  return useCallback((...args: A) => ref.current(...args), []);
}

/** Run `fn` on an interval while mounted (null pauses). */
export function useInterval(fn: () => void, ms: number | null): void {
  const cb = useEvent(fn);
  useEffect(() => {
    if (ms === null) return;
    const id = setInterval(cb, ms);
    return () => clearInterval(id);
  }, [ms, cb]);
}

/** True when the event target is a text field (shortcuts should not fire there). */
export function isEditableTarget(t: EventTarget | null): boolean {
  if (!(t instanceof HTMLElement)) return false;
  if (t.isContentEditable) return true;
  const tag = t.tagName;
  if (tag === "TEXTAREA" || tag === "SELECT") return true;
  if (tag === "INPUT") {
    const type = (t as HTMLInputElement).type;
    return !["checkbox", "radio", "button", "submit", "reset", "range", "color", "file"].includes(type);
  }
  return false;
}

export const FOCUSABLE =
  'a[href], area[href], button:not([disabled]), input:not([disabled]):not([type="hidden"]), select:not([disabled]), textarea:not([disabled]), [tabindex]:not([tabindex="-1"]), [contenteditable="true"]';

export function focusables(root: HTMLElement): HTMLElement[] {
  return [...root.querySelectorAll<HTMLElement>(FOCUSABLE)].filter((el) => !el.hasAttribute("inert") && el.getClientRects().length > 0);
}

/** "3 tries", "1 try". */
export function plural(n: number, one: string, many = `${one}s`): string {
  return `${n} ${n === 1 ? one : many}`;
}

/** Short git sha. */
export const shortSha = (sha: string | null | undefined): string => (sha ? sha.slice(0, 7) : "");
