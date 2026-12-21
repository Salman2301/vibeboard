// The inspector's controls, compact (28px rows, 12px text) in vibeboard's tokens: a number field that scrubs on drag
// of its label (one undo step per scrub) and accepts arithmetic ("16*2", "+8"), a text field that commits on Enter or
// blur, a select, icon toggles, sections, and the small glyphs the panels draw (align, distribute, sides, corners).
// "Mixed" shows where a multi-selection disagrees (MIXED).
import { useEffect, useRef, useState, type ReactNode, type PointerEvent as ReactPointerEvent } from "react";
import { cx } from "../../ui";
import { beginTx, endTx } from "../store";
import { evalMath, round2 } from "./css";

/** A multi-selection whose values differ. */
export const MIXED = Symbol("mixed");
export type Maybe<T> = T | typeof MIXED;

/** The one value every item gives, MIXED when they differ, `empty` for no items. */
export function common<T, E = undefined>(items: readonly unknown[], get: (item: never) => T, empty?: E): Maybe<T> | E {
  if (!items.length) return empty as E;
  const first = get(items[0] as never);
  for (let i = 1; i < items.length; i++) if (!Object.is(get(items[i] as never), first)) return MIXED;
  return first;
}

// ---------------------------------------------------------------- layout

export function Section({ title, actions, children, className }: { title: ReactNode; actions?: ReactNode; children?: ReactNode; className?: string }) {
  return (
    <section className={cx("dzp-section", className)}>
      <header className="dzp-section__head">
        <h3 className="dzp-section__title">{title}</h3>
        {actions && <div className="dzp-section__actions">{actions}</div>}
      </header>
      {children && <div className="dzp-section__body">{children}</div>}
    </section>
  );
}

export function Row({ children, className, label }: { children: ReactNode; className?: string; label?: string }) {
  return (
    <div className={cx("dzp-row", className)}>
      {label && <span className="dzp-row__label">{label}</span>}
      {children}
    </div>
  );
}

// ---------------------------------------------------------------- number field

export interface NumFieldProps {
  /** Short label or glyph: drag it to scrub. */
  label?: ReactNode;
  /** Accessible name and tooltip. */
  title: string;
  value: Maybe<number | null | undefined>;
  onChange: (v: number) => void;
  /** Text shown when value is null (an "auto" or a non-px value). */
  emptyText?: string;
  /** Text that is not a number ("auto", "50%", "1.2em"): handed over as typed. Without it such text is refused. */
  onRaw?: (text: string) => void;
  min?: number;
  max?: number;
  /** Scrub and arrow-key step (default 1). */
  step?: number;
  /** Shown after the number ("%"). */
  suffix?: string;
  disabled?: boolean;
  className?: string;
}

const clamp = (v: number, min?: number, max?: number) => Math.min(max ?? Infinity, Math.max(min ?? -Infinity, v));

export function NumField({ label, title, value, onChange, emptyText, onRaw, min, max, step = 1, suffix, disabled, className }: NumFieldProps) {
  const shown = value === MIXED ? "" : value == null ? (emptyText ?? "") : String(round2(value));
  const [text, setText] = useState(shown);
  const [focused, setFocused] = useState(false);
  const inputRef = useRef<HTMLInputElement>(null);
  const scrub = useRef<{ x: number; start: number; moved: boolean; id: number } | null>(null);
  useEffect(() => {
    if (!focused) setText(shown);
  }, [shown, focused]);

  const base = typeof value === "number" ? value : undefined;
  const commit = () => {
    const t = text.trim();
    if (t === shown || t === "") {
      setText(shown);
      return;
    }
    const n = evalMath(t, base);
    if (n !== null) onChange(clamp(round2(n), min, max));
    else if (onRaw) onRaw(t);
    else setText(shown);
  };

  const onPointerDown = (e: ReactPointerEvent<HTMLElement>) => {
    if (disabled || e.button !== 0) return;
    e.preventDefault();
    (e.currentTarget as HTMLElement).setPointerCapture(e.pointerId);
    scrub.current = { x: e.clientX, start: typeof value === "number" ? value : 0, moved: false, id: e.pointerId };
  };
  const onPointerMove = (e: ReactPointerEvent<HTMLElement>) => {
    const s = scrub.current;
    if (!s) return;
    const dx = e.clientX - s.x;
    if (!s.moved && Math.abs(dx) < 2) return;
    if (!s.moved) {
      s.moved = true;
      beginTx();
      document.body.classList.add("dzp-scrubbing");
    }
    const mult = e.shiftKey ? 10 : e.altKey ? 0.1 : 1;
    onChange(clamp(round2(s.start + Math.round(dx / 2) * step * mult), min, max));
  };
  const onPointerUp = () => {
    const s = scrub.current;
    scrub.current = null;
    if (!s) return;
    if (s.moved) {
      endTx();
      document.body.classList.remove("dzp-scrubbing");
    } else inputRef.current?.focus();
  };

  return (
    <label className={cx("dzp-num", disabled && "is-disabled", className)} title={title}>
      {label !== undefined && (
        <span className="dzp-num__label" onClick={(e) => e.preventDefault()} onPointerDown={onPointerDown} onPointerMove={onPointerMove} onPointerUp={onPointerUp} onPointerCancel={onPointerUp} aria-hidden="true">
          {label}
        </span>
      )}
      <input
        ref={inputRef}
        className="dzp-num__input"
        aria-label={title}
        value={text}
        placeholder={value === MIXED ? "Mixed" : (emptyText ?? "")}
        disabled={disabled}
        inputMode="decimal"
        spellCheck={false}
        onFocus={(e) => {
          setFocused(true);
          e.currentTarget.select();
        }}
        onBlur={() => {
          setFocused(false);
          commit();
        }}
        onChange={(e) => setText(e.target.value)}
        onKeyDown={(e) => {
          if (e.key === "Enter") {
            commit();
            e.currentTarget.blur();
          } else if (e.key === "Escape") {
            setText(shown);
            e.currentTarget.blur();
          } else if (e.key === "ArrowUp" || e.key === "ArrowDown") {
            e.preventDefault();
            const cur = evalMath(text, base) ?? (typeof value === "number" ? value : 0);
            const next = clamp(round2(cur + (e.key === "ArrowUp" ? 1 : -1) * step * (e.shiftKey ? 10 : 1)), min, max);
            setText(String(next));
            onChange(next);
          }
        }}
      />
      {suffix && text !== "" && <span className="dzp-num__suffix">{suffix}</span>}
    </label>
  );
}

// ---------------------------------------------------------------- text field

export function TextInput({
  value,
  onCommit,
  placeholder,
  title,
  mono,
  multiline,
  error,
  className,
  disabled,
}: {
  value: Maybe<string | undefined>;
  onCommit: (v: string) => void;
  placeholder?: string;
  title: string;
  mono?: boolean;
  multiline?: boolean;
  error?: string | null;
  className?: string;
  disabled?: boolean;
}) {
  const shown = value === MIXED ? "" : (value ?? "");
  const [text, setText] = useState(shown);
  const [focused, setFocused] = useState(false);
  useEffect(() => {
    if (!focused) setText(shown);
  }, [shown, focused]);
  const commit = () => {
    if (text !== shown) onCommit(text);
  };
  const common = {
    className: cx("dzp-text__input", mono && "mono"),
    "aria-label": title,
    "aria-invalid": error ? true : undefined,
    value: text,
    disabled,
    spellCheck: false,
    placeholder: value === MIXED ? "Mixed" : placeholder,
    onFocus: () => setFocused(true),
    onBlur: () => {
      setFocused(false);
      commit();
    },
  };
  return (
    <div className={cx("dzp-text", multiline && "dzp-text--multi", error && "is-invalid", className)}>
      {multiline ? (
        <textarea
          {...common}
          rows={3}
          onChange={(e) => setText(e.target.value)}
          onKeyDown={(e) => {
            if (e.key === "Escape") {
              setText(shown);
              (e.target as HTMLElement).blur();
            } else if (e.key === "Enter" && (e.metaKey || e.ctrlKey)) (e.target as HTMLElement).blur();
          }}
        />
      ) : (
        <input
          {...common}
          onChange={(e) => setText(e.target.value)}
          onKeyDown={(e) => {
            if (e.key === "Enter") e.currentTarget.blur();
            else if (e.key === "Escape") {
              setText(shown);
              e.currentTarget.blur();
            }
          }}
        />
      )}
      {error && <p className="dzp-text__error">{error}</p>}
    </div>
  );
}

// ---------------------------------------------------------------- select and toggles

export interface Opt<T extends string> {
  value: T;
  label: string;
  group?: string;
}

export function SelectField<T extends string>({ value, options, onChange, title, className, disabled }: { value: Maybe<T | "" | undefined>; options: Opt<T>[]; onChange: (v: T) => void; title: string; className?: string; disabled?: boolean }) {
  const groups = [...new Set(options.map((o) => o.group ?? ""))];
  const render = (list: Opt<T>[]) => list.map((o) => <option key={o.value} value={o.value}>{o.label}</option>);
  return (
    <div className={cx("dzp-select", className)}>
      <select aria-label={title} title={title} disabled={disabled} value={value === MIXED ? "__mixed" : value} onChange={(e) => e.target.value !== "__mixed" && onChange(e.target.value as T)}>
        {value === MIXED && <option value="__mixed">Mixed</option>}
        {value === "" && !options.some((o) => o.value === "") && <option value="">None</option>}
        {groups.length > 1 ? groups.map((g) => <optgroup key={g} label={g}>{render(options.filter((o) => (o.group ?? "") === g))}</optgroup>) : render(options)}
      </select>
      <svg className="dzp-select__caret" viewBox="0 0 16 16" aria-hidden="true">
        <path d="m4.5 6.5 3.5 3.5 3.5-3.5" />
      </svg>
    </div>
  );
}

/** A row of mutually exclusive icon buttons (radio). */
export function IconChoice<T extends string>({ value, items, onChange, title, className }: { value: Maybe<T | null | undefined>; items: { value: T; glyph: ReactNode; title: string }[]; onChange: (v: T) => void; title: string; className?: string }) {
  return (
    <div className={cx("dzp-choice", className)} role="radiogroup" aria-label={title}>
      {items.map((it) => (
        <button key={it.value} type="button" role="radio" aria-checked={value === it.value} title={it.title} aria-label={it.title} className={cx("dzp-choice__item", value === it.value && "is-on")} onClick={() => onChange(it.value)}>
          {it.glyph}
        </button>
      ))}
    </div>
  );
}

export function IconToggle({ on, onClick, title, children, className, disabled }: { on?: boolean; onClick: () => void; title: string; children: ReactNode; className?: string; disabled?: boolean }) {
  return (
    <button type="button" className={cx("dzp-iconbtn", on && "is-on", className)} aria-pressed={on} title={title} aria-label={title} onClick={onClick} disabled={disabled}>
      {children}
    </button>
  );
}

// ---------------------------------------------------------------- glyphs

const GLYPHS: Record<string, ReactNode> = {
  "align-left": <><path d="M2.5 2v12" /><rect x="5" y="4" width="8" height="3" rx="1" /><rect x="5" y="9" width="5" height="3" rx="1" /></>,
  "align-hcenter": <><path d="M8 2v12" /><rect x="3" y="4" width="10" height="3" rx="1" /><rect x="5" y="9" width="6" height="3" rx="1" /></>,
  "align-right": <><path d="M13.5 2v12" /><rect x="3" y="4" width="8" height="3" rx="1" /><rect x="6" y="9" width="5" height="3" rx="1" /></>,
  "align-top": <><path d="M2 2.5h12" /><rect x="4" y="5" width="3" height="8" rx="1" /><rect x="9" y="5" width="3" height="5" rx="1" /></>,
  "align-vcenter": <><path d="M2 8h12" /><rect x="4" y="3" width="3" height="10" rx="1" /><rect x="9" y="5" width="3" height="6" rx="1" /></>,
  "align-bottom": <><path d="M2 13.5h12" /><rect x="4" y="3" width="3" height="8" rx="1" /><rect x="9" y="6" width="3" height="5" rx="1" /></>,
  "dist-x": <><path d="M2 2v12M14 2v12" /><rect x="6.5" y="4" width="3" height="8" rx="1" /></>,
  "dist-y": <><path d="M2 2h12M2 14h12" /><rect x="4" y="6.5" width="8" height="3" rx="1" /></>,
  "dir-row": <path d="M2.5 8h10m-3-3 3 3-3 3" />,
  "dir-col": <path d="M8 2.5v10m-3-3 3 3 3-3" />,
  wrap: <><path d="M2.5 4.5h9a2.5 2.5 0 0 1 0 5H5" /><path d="m7 7.5-2 2 2 2" /></>,
  gap: <><path d="M3 3v10M13 3v10" /><path d="M6 8h4" /></>,
  "gap-v": <><path d="M3 3h10M3 13h10" /><path d="M8 6v4" /></>,
  "pad-x": <><rect x="4" y="4" width="8" height="8" rx="1" /><path d="M1.5 3v10M14.5 3v10" /></>,
  "pad-y": <><rect x="4" y="4" width="8" height="8" rx="1" /><path d="M3 1.5h10M3 14.5h10" /></>,
  "pad-t": <><rect x="3" y="5" width="10" height="8" rx="1" /><path d="M3 2h10" /></>,
  "pad-r": <><rect x="3" y="3" width="8" height="10" rx="1" /><path d="M14 3v10" /></>,
  "pad-b": <><rect x="3" y="3" width="10" height="8" rx="1" /><path d="M3 14h10" /></>,
  "pad-l": <><rect x="5" y="3" width="8" height="10" rx="1" /><path d="M2 3v10" /></>,
  sides: <><rect x="3" y="3" width="10" height="10" rx="1" strokeDasharray="2 2" /></>,
  radius: <path d="M3 13V8a5 5 0 0 1 5-5h5" />,
  corners: <><path d="M2.5 6V4a1.5 1.5 0 0 1 1.5-1.5h2M10 2.5h2A1.5 1.5 0 0 1 13.5 4v2M13.5 10v2a1.5 1.5 0 0 1-1.5 1.5h-2M6 13.5H4A1.5 1.5 0 0 1 2.5 12v-2" /></>,
  "c-tl": <path d="M4 13V7a3 3 0 0 1 3-3h6" />,
  "c-tr": <path d="M3 4h6a3 3 0 0 1 3 3v6" />,
  "c-br": <path d="M12 3v6a3 3 0 0 1-3 3H3" />,
  "c-bl": <path d="M13 12H7a3 3 0 0 1-3-3V3" />,
  ratio: <><path d="M6.5 9.5 9.5 6.5" /><path d="M7 4.5 8.3 3.2a2.5 2.5 0 0 1 3.5 3.5L10.5 8M9 11.5l-1.3 1.3a2.5 2.5 0 0 1-3.5-3.5L5.5 8" /></>,
  "ratio-off": <><path d="M7 4.5 8.3 3.2a2.5 2.5 0 0 1 3.5 3.5L10.5 8M9 11.5l-1.3 1.3a2.5 2.5 0 0 1-3.5-3.5L5.5 8" /></>,
  opacity: <><circle cx="8" cy="8" r="5.5" /><path d="M8 2.5v11" /><path d="M8 4h3M8 6.5h4.5M8 9h4.5M8 11.5h3" /></>,
  plus: <path d="M8 3.5v9M3.5 8h9" />,
  minus: <path d="M3.5 8h9" />,
  x: <path d="m4.5 4.5 7 7m0-7-7 7" />,
  eye: <><path d="M1.8 8S4 3.8 8 3.8 14.2 8 14.2 8 12 12.2 8 12.2 1.8 8 1.8 8Z" /><circle cx="8" cy="8" r="1.8" /></>,
  "eye-off": <><path d="M6.3 4a6.6 6.6 0 0 1 1.7-.2C12 3.8 14.2 8 14.2 8a10 10 0 0 1-1.6 2.1M4.3 5.1A10 10 0 0 0 1.8 8S4 12.2 8 12.2a6.3 6.3 0 0 0 3-.8" /><path d="m2.5 2.5 11 11" /></>,
  lock: <><rect x="3.5" y="7" width="9" height="6.5" rx="1.5" /><path d="M5.5 7V5a2.5 2.5 0 0 1 5 0v2" /></>,
  unlock: <><rect x="3.5" y="7" width="9" height="6.5" rx="1.5" /><path d="M5.5 7V5a2.5 2.5 0 0 1 4.9-.7" /></>,
  chevron: <path d="m6 4 4 4-4 4" />,
  pipette: <><path d="m9.5 3.5 3 3" /><path d="M11.8 2.2a1.5 1.5 0 0 1 2 2L12 6l-2-2 1.8-1.8Z" /><path d="M10.5 5.5 4 12l-1.5 1.5L2 14l.5-.5L4 12" /></>,
  rotate: <><path d="M12.5 7.5A4.5 4.5 0 1 1 10.7 4" /><path d="M11 1.8v2.7H8.3" /></>,
  fill: <><path d="M3 8.5 8.5 3 13 7.5 7.5 13Z" /><path d="M13 10.5s1.2 1.4 1.2 2.2a1.2 1.2 0 0 1-2.4 0c0-.8 1.2-2.2 1.2-2.2Z" /></>,
  link: <><path d="M6.5 9.5 9.5 6.5" /><path d="M7 4.5 8.3 3.2a2.5 2.5 0 0 1 3.5 3.5L10.5 8M9 11.5l-1.3 1.3a2.5 2.5 0 0 1-3.5-3.5L5.5 8" /></>,
  text: <path d="M3.5 4V3h9v1M8 3v10M6 13h4" />,
  "t-left": <path d="M2.5 4h11M2.5 8h7M2.5 12h9" />,
  "t-center": <path d="M2.5 4h11M4.5 8h7M3.5 12h9" />,
  "t-right": <path d="M2.5 4h11M6.5 8h7M4.5 12h9" />,
  "t-justify": <path d="M2.5 4h11M2.5 8h11M2.5 12h11" />,
  underline: <><path d="M4.5 2.5v5a3.5 3.5 0 0 0 7 0v-5" /><path d="M3.5 14h9" /></>,
  strike: <><path d="M2.5 8h11" /><path d="M11 4.5A3 3 0 0 0 8.2 3C6.4 3 5 4 5 5.5c0 1 .6 1.7 1.6 2.1M5 11.5A3 3 0 0 0 7.8 13c1.8 0 3.2-1 3.2-2.5" /></>,
  none: <path d="M3.5 12.5l9-9" />,
  upper: <text x="1.5" y="11.5" fontSize="8.5" fontWeight="600" stroke="none" fill="currentColor">AA</text>,
  lower: <text x="2" y="11.5" fontSize="9" fontWeight="600" stroke="none" fill="currentColor">aa</text>,
  title: <text x="1.5" y="11.5" fontSize="9" fontWeight="600" stroke="none" fill="currentColor">Aa</text>,
  "space-between": <><path d="M2 3v10M14 3v10" /><rect x="4" y="5.5" width="2.5" height="5" rx=".8" /><rect x="9.5" y="5.5" width="2.5" height="5" rx=".8" /></>,
  frame: <path d="M5 2v12M11 2v12M2 5h12M2 11h12" />,
  play: <path d="M5 3.5v9l7-4.5-7-4.5Z" />,
  code: <path d="m5.5 4.5-3.5 3.5 3.5 3.5M10.5 4.5 14 8l-3.5 3.5" />,
};

export type GlyphName = keyof typeof GLYPHS;

/** A 16px inspector glyph (stroked, currentColor). */
export function Glyph({ name, size = 16, className }: { name: string; size?: number; className?: string }) {
  return (
    <svg className={cx("dzp-glyph", className)} width={size} height={size} viewBox="0 0 16 16" fill="none" stroke="currentColor" strokeWidth={1.3} strokeLinecap="round" strokeLinejoin="round" aria-hidden="true">
      {GLYPHS[name] ?? GLYPHS.none}
    </svg>
  );
}
