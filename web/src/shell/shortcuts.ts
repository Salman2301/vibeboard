// Global keyboard shortcut registry. One keydown listener; every shortcut registered here shows
// up in the "?" dialog, grouped.
//
//   useShortcut("c", () => setMode("comment"), { description: "Comment mode", group: "Board" });
//   useShortcut("mod+k", openPalette, { description: "Command palette", group: "General", allowInInput: true });
//   useShortcut("g h", () => navigate("/"), { description: "Go to Home", group: "Navigation" });
//
// Keys: "mod" = ⌘ on macOS, Ctrl elsewhere; "shift", "alt", "ctrl"; named keys: esc, enter,
// left/right/up/down, space, tab, backspace. A space separates a sequence ("g h": g, then h).
// Shortcuts don't fire while typing in a field (unless allowInInput) or while a dialog,
// sheet or popover is open (unless allowInLayer).
import { useEffect, useRef, useSyncExternalStore } from "react";
import { hasOpenLayer } from "../ui/layers";
import { isEditableTarget, isMac } from "../ui/util";

export interface ShortcutOptions {
  description: string;
  group?: string;
  /** Default true; false unregisters (keeps the hook call unconditional). */
  enabled?: boolean;
  allowInInput?: boolean;
  allowInLayer?: boolean;
  /** Not listed in the "?" dialog. */
  hidden?: boolean;
}

export interface Shortcut extends Required<Omit<ShortcutOptions, "enabled">> {
  id: number;
  keys: string;
  handler: (e: KeyboardEvent) => void;
}

const registry = new Map<number, Shortcut>();
let version = 0;
const subs = new Set<() => void>();
const changed = () => {
  version++;
  for (const s of subs) s();
};

interface Combo {
  key: string;
  mod: boolean;
  shift: boolean;
  alt: boolean;
  ctrl: boolean;
}

const ALIASES: Record<string, string> = { esc: "escape", left: "arrowleft", right: "arrowright", up: "arrowup", down: "arrowdown", space: " ", return: "enter", plus: "+" };

function parseCombo(s: string): Combo {
  const parts = s.toLowerCase().split("+");
  // "shift++" style: a trailing empty part means the key is "+"
  let key = parts.pop() ?? "";
  if (key === "" && parts.length) key = "+";
  return { key: ALIASES[key] ?? key, mod: parts.includes("mod"), shift: parts.includes("shift"), alt: parts.includes("alt"), ctrl: parts.includes("ctrl") };
}

function eventKey(e: KeyboardEvent): string {
  // Use the physical letter for alt combos on macOS (alt+c gives "ç").
  if (e.altKey && /^Key[A-Z]$/.test(e.code)) return e.code.slice(3).toLowerCase();
  return e.key.toLowerCase();
}

function matches(c: Combo, e: KeyboardEvent): boolean {
  const key = eventKey(e);
  if (key !== c.key) return false;
  const modPressed = isMac ? e.metaKey : e.ctrlKey;
  if (c.mod !== modPressed) return false;
  if (!c.mod && (isMac ? e.ctrlKey !== c.ctrl : false)) return false;
  if (isMac && e.metaKey && !c.mod) return false;
  if (c.alt !== e.altKey) return false;
  // Punctuation keys ("?", "/", "[") are typed with or without shift depending on the layout.
  const printablePunct = c.key.length === 1 && !/[a-z0-9]/.test(c.key);
  if (!printablePunct && c.shift !== e.shiftKey) return false;
  return true;
}

let pending: { first: string; at: number } | null = null;
let bound = false;

function onKeyDown(e: KeyboardEvent): void {
  if (e.defaultPrevented || e.isComposing) return;
  const inInput = isEditableTarget(e.target);
  const inLayer = hasOpenLayer();
  const list = [...registry.values()];
  const eligible = (s: Shortcut) => (!inInput || s.allowInInput) && (!inLayer || s.allowInLayer);

  // Second key of a sequence.
  if (pending && Date.now() - pending.at < 1200) {
    const first = pending.first;
    pending = null;
    for (const s of list) {
      const seq = s.keys.trim().split(/\s+/);
      if (seq.length === 2 && seq[0] === first && eligible(s) && matches(parseCombo(seq[1]), e)) {
        e.preventDefault();
        s.handler(e);
        return;
      }
    }
  }
  pending = null;

  for (const s of list) {
    const seq = s.keys.trim().split(/\s+/);
    if (!eligible(s)) continue;
    if (seq.length === 1 && matches(parseCombo(seq[0]), e)) {
      e.preventDefault();
      s.handler(e);
      return;
    }
  }
  // Start of a sequence?
  for (const s of list) {
    const seq = s.keys.trim().split(/\s+/);
    if (seq.length === 2 && eligible(s) && matches(parseCombo(seq[0]), e)) {
      pending = { first: seq[0], at: Date.now() };
      return;
    }
  }
}

let nextId = 1;

/** Register a shortcut imperatively. Returns unregister. */
export function registerShortcut(keys: string, handler: (e: KeyboardEvent) => void, opts: ShortcutOptions): () => void {
  if (!bound) {
    bound = true;
    window.addEventListener("keydown", onKeyDown);
  }
  const id = nextId++;
  registry.set(id, { id, keys, handler, description: opts.description, group: opts.group ?? "General", allowInInput: !!opts.allowInInput, allowInLayer: !!opts.allowInLayer, hidden: !!opts.hidden });
  changed();
  return () => {
    registry.delete(id);
    changed();
  };
}

/** Register a shortcut while the component is mounted (and `enabled`). */
export function useShortcut(keys: string, handler: (e: KeyboardEvent) => void, opts: ShortcutOptions): void {
  const ref = useRef(handler);
  ref.current = handler;
  const { description, group, enabled = true, allowInInput, allowInLayer, hidden } = opts;
  useEffect(() => {
    if (!enabled) return;
    return registerShortcut(keys, (e) => ref.current(e), { description, group, allowInInput, allowInLayer, hidden });
  }, [keys, description, group, enabled, allowInInput, allowInLayer, hidden]);
}

/** Every visible shortcut, for the help dialog; re-renders when the registry changes. */
export function useShortcutList(): Shortcut[] {
  useSyncExternalStore(
    (cb) => {
      subs.add(cb);
      return () => subs.delete(cb);
    },
    () => version,
  );
  const seen = new Set<string>();
  return [...registry.values()].filter((s) => {
    if (s.hidden) return false;
    const k = `${s.group}|${s.keys}`;
    if (seen.has(k)) return false;
    seen.add(k);
    return true;
  });
}
