// Keyboard keys. Key strings use the shortcut registry's syntax:
//   "mod+k"  ⌘K on macOS, Ctrl K elsewhere ·  "shift+?" · "g h" (a sequence) · "esc" · "left"
import type { ReactNode } from "react";
import { cx, isMac } from "./util";

const NAMES: Record<string, string> = {
  mod: isMac ? "⌘" : "Ctrl",
  meta: isMac ? "⌘" : "Win",
  ctrl: isMac ? "⌃" : "Ctrl",
  alt: isMac ? "⌥" : "Alt",
  shift: isMac ? "⇧" : "Shift",
  enter: "↵",
  esc: "Esc",
  escape: "Esc",
  tab: "Tab",
  space: "Space",
  up: "↑",
  down: "↓",
  left: "←",
  right: "→",
  backspace: "⌫",
  delete: "Del",
};

/** Split "mod+shift+k g" into display groups: [["⌘","⇧","K"],["G"]]. */
export function keyParts(keys: string): string[][] {
  return keys
    .trim()
    .split(/\s+/)
    .map((combo) =>
      combo
        .split("+")
        .filter(Boolean)
        .map((k) => NAMES[k.toLowerCase()] ?? (k.length === 1 ? k.toUpperCase() : k[0].toUpperCase() + k.slice(1))),
    );
}

/** Plain-text form for titles / aria: "⌘K", "Ctrl+K", "G then H". */
export function formatKeys(keys: string): string {
  return keyParts(keys)
    .map((g) => g.join(isMac ? "" : "+"))
    .join(" then ");
}

export function Kbd({ keys, tone = "default", className }: { keys: string; tone?: "default" | "inverse" | "subtle"; className?: string }) {
  const groups = keyParts(keys);
  return (
    <span className={cx("kbd-group", `kbd-group--${tone}`, className)} aria-label={formatKeys(keys)}>
      {groups.map((g, i) => (
        <span key={i} className="kbd-combo" aria-hidden="true">
          {i > 0 && <span className="kbd-then">then</span>}
          {g.map((k, j) => (
            <kbd key={j} className="kbd">
              {k}
            </kbd>
          ))}
        </span>
      ))}
    </span>
  );
}

/** Inline hint: <KeyHint keys="c">to comment</KeyHint> → "Press C to comment". */
export function KeyHint({ keys, children, className }: { keys: string; children?: ReactNode; className?: string }) {
  return (
    <span className={cx("key-hint", className)}>
      <span>Press</span>
      <Kbd keys={keys} tone="subtle" />
      {children && <span>{children}</span>}
    </span>
  );
}
