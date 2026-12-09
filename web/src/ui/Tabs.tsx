// Tabs (a tablist with arrow-key navigation) and Segmented (a compact radio group).
import { useRef, type KeyboardEvent, type ReactNode } from "react";
import { Count } from "./Badge";
import { Icon, type IconName } from "./icons";
import { cx } from "./util";

export interface TabItem<T extends string = string> {
  id: T;
  label: ReactNode;
  icon?: IconName;
  count?: number | null;
  countTone?: "neutral" | "accent" | "error" | "agent" | "try" | "needs";
  disabled?: boolean;
}

function arrowNav(e: KeyboardEvent<HTMLElement>, container: HTMLElement | null, vertical = false) {
  if (!container) return;
  const items = [...container.querySelectorAll<HTMLElement>('[role="tab"]:not([disabled]), [role="radio"]:not([disabled])')];
  const i = items.indexOf(document.activeElement as HTMLElement);
  if (i < 0) return;
  const prev = vertical ? "ArrowUp" : "ArrowLeft";
  const next = vertical ? "ArrowDown" : "ArrowRight";
  let j = -1;
  if (e.key === next) j = (i + 1) % items.length;
  else if (e.key === prev) j = (i - 1 + items.length) % items.length;
  else if (e.key === "Home") j = 0;
  else if (e.key === "End") j = items.length - 1;
  if (j >= 0) {
    e.preventDefault();
    items[j].focus();
    items[j].click();
  }
}

export interface TabsProps<T extends string> {
  items: TabItem<T>[];
  value: T;
  onChange: (id: T) => void;
  label: string;
  /** Id prefix for aria-controls: panels should use id={`${idPrefix}-${tab}`}. */
  idPrefix?: string;
  size?: "sm" | "md";
  /** Stretch tabs to fill the width (phone sheets). */
  fill?: boolean;
  className?: string;
}

export function Tabs<T extends string>({ items, value, onChange, label, idPrefix, size = "md", fill, className }: TabsProps<T>) {
  const ref = useRef<HTMLDivElement>(null);
  return (
    <div ref={ref} role="tablist" aria-label={label} className={cx("tabs", `tabs--${size}`, fill && "tabs--fill", className)} onKeyDown={(e) => arrowNav(e, ref.current)}>
      {items.map((t) => {
        const selected = t.id === value;
        return (
          <button
            key={t.id}
            type="button"
            role="tab"
            id={idPrefix ? `${idPrefix}-tab-${t.id}` : undefined}
            aria-selected={selected}
            aria-controls={idPrefix ? `${idPrefix}-${t.id}` : undefined}
            tabIndex={selected ? 0 : -1}
            disabled={t.disabled}
            className={cx("tab", selected && "is-selected")}
            onClick={() => onChange(t.id)}
          >
            {t.icon && <Icon name={t.icon} size={15} />}
            <span>{t.label}</span>
            {t.count !== undefined && t.count !== null && <Count n={t.count} tone={selected ? (t.countTone ?? "neutral") : (t.countTone ?? "neutral")} />}
          </button>
        );
      })}
    </div>
  );
}

export interface SegmentedProps<T extends string> {
  items: { id: T; label: ReactNode; icon?: IconName; title?: string; disabled?: boolean }[];
  value: T;
  onChange: (id: T) => void;
  label: string;
  size?: "sm" | "md";
  /** Icon-only segments (labels become aria-labels / tooltips via title). */
  iconOnly?: boolean;
  className?: string;
}

export function Segmented<T extends string>({ items, value, onChange, label, size = "md", iconOnly, className }: SegmentedProps<T>) {
  const ref = useRef<HTMLDivElement>(null);
  return (
    <div ref={ref} role="radiogroup" aria-label={label} className={cx("segmented", `segmented--${size}`, className)} onKeyDown={(e) => arrowNav(e, ref.current)}>
      {items.map((it) => {
        const on = it.id === value;
        return (
          <button
            key={it.id}
            type="button"
            role="radio"
            aria-checked={on}
            aria-label={iconOnly && typeof it.label === "string" ? it.label : undefined}
            title={it.title ?? (iconOnly && typeof it.label === "string" ? it.label : undefined)}
            tabIndex={on ? 0 : -1}
            disabled={it.disabled}
            className={cx("segmented__item", on && "is-on")}
            onClick={() => onChange(it.id)}
          >
            {it.icon && <Icon name={it.icon} size={size === "sm" ? 13 : 15} />}
            {!iconOnly && <span>{it.label}</span>}
          </button>
        );
      })}
    </div>
  );
}
