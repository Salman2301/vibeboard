// Colour controls of the inspector: a swatch + hex + alpha field (ColorField) whose swatch opens a picker (saturation
// and value square, hue and alpha sliders, the EyeDropper API where the browser has one, hex input and the project's
// colour tokens). A picker drag is one undo step. Project tokens come from the board's design-system API
// (useProjectColors) and are written as var(--token, #value): the canvas and the export show the value, Build sees
// the token.
import { useEffect, useMemo, useRef, useState, type PointerEvent as ReactPointerEvent } from "react";
import type { DesignToken } from "../../../../src/shared/types";
import { useDesignSystem } from "../../board/itemsStore";
import { Popover, cx } from "../../ui";
import { beginTx, endTx, useDesign } from "../store";
import { formatColor, hsvToRgb, parseColor, rgbToHsv, round2, toHex, type Hsv, type Rgba } from "./css";
import { Glyph, MIXED, type Maybe } from "./fields";

export interface ProjectColor {
  name: string;
  value: string;
  /** What a click writes: var(--name, value) for custom properties, the value otherwise. */
  css: string;
}

/** The project's design system (owner only; guests get null). */
export function useProjectDesign() {
  const slug = useDesign((s) => s.slug);
  const owner = useDesign((s) => !s.readOnly);
  return useDesignSystem(slug, owner);
}

function resolveToken(t: DesignToken, all: DesignToken[], depth = 0): string | null {
  const v = t.value.trim();
  const ref = /^var\(\s*(--[\w-]+)\s*(?:,\s*(.+))?\)$/.exec(v);
  if (ref) {
    if (depth > 4) return null;
    const target = all.find((o) => o.name === ref[1]);
    if (target) return resolveToken(target, all, depth + 1);
    return ref[2] ?? null;
  }
  return parseColor(v) ? v : null;
}

/** The project's colour tokens that resolve to a colour, deduplicated by name. */
export function useProjectColors(): ProjectColor[] {
  const { data } = useProjectDesign();
  return useMemo(() => {
    if (!data) return [];
    const out: ProjectColor[] = [];
    const seen = new Set<string>();
    for (const t of data.tokens) {
      if (t.group !== "color" || seen.has(t.name)) continue;
      const value = resolveToken(t, data.tokens);
      if (!value) continue;
      seen.add(t.name);
      const css = t.name.startsWith("--") ? `var(${t.name}, ${formatColor(parseColor(value)!)})` : formatColor(parseColor(value)!);
      out.push({ name: t.name, value, css });
    }
    return out.slice(0, 60);
  }, [data]);
}

/** A colour's swatch (checkerboard under translucent colours). */
export function Swatch({ color, size = 16, className }: { color: string | null; size?: number; className?: string }) {
  return (
    <span className={cx("dzp-swatch", !color && "is-empty", className)} style={{ width: size, height: size }}>
      {color && <span style={{ background: color }} />}
    </span>
  );
}

// ---------------------------------------------------------------- picker

interface EyeDropperCtor {
  new (): { open: () => Promise<{ sRGBHex: string }> };
}

function Picker({ value, onChange, tokens }: { value: string; onChange: (css: string, live: boolean) => void; tokens: ProjectColor[] }) {
  const initial = parseColor(value) ?? { r: 255, g: 255, b: 255, a: 1 };
  const [hsv, setHsv] = useState<Hsv>(() => rgbToHsv(initial));
  const [alpha, setAlpha] = useState(initial.a);
  const [hex, setHex] = useState(toHex(initial));
  const drag = useRef<"sv" | "hue" | "alpha" | null>(null);
  const svRef = useRef<HTMLDivElement>(null);
  const hueRef = useRef<HTMLDivElement>(null);
  const alphaRef = useRef<HTMLDivElement>(null);

  // A colour set from outside (another field, undo) while open.
  useEffect(() => {
    if (drag.current) return;
    const c = parseColor(value);
    if (!c) return;
    const cur = hsvToRgb(hsv, alpha);
    if (formatColor(c) === formatColor(cur)) return;
    setHsv(rgbToHsv(c));
    setAlpha(c.a);
    setHex(toHex(c));
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [value]);

  const emit = (next: Hsv, a: number, live: boolean) => {
    const rgb = hsvToRgb(next, a);
    setHex(toHex(rgb));
    onChange(formatColor(rgb), live);
  };

  const at = (ref: HTMLDivElement | null, e: { clientX: number; clientY: number }) => {
    const r = ref?.getBoundingClientRect();
    if (!r) return { x: 0, y: 0 };
    return { x: Math.max(0, Math.min(1, (e.clientX - r.left) / r.width)), y: Math.max(0, Math.min(1, (e.clientY - r.top) / r.height)) };
  };

  const apply = (kind: "sv" | "hue" | "alpha", e: { clientX: number; clientY: number }) => {
    if (kind === "sv") {
      const p = at(svRef.current, e);
      const next = { ...hsv, s: p.x, v: 1 - p.y };
      setHsv(next);
      emit(next, alpha, true);
    } else if (kind === "hue") {
      const p = at(hueRef.current, e);
      const next = { ...hsv, h: Math.min(359.9, p.x * 360) };
      setHsv(next);
      emit(next, alpha, true);
    } else {
      const p = at(alphaRef.current, e);
      const a = round2(p.x);
      setAlpha(a);
      emit(hsv, a, true);
    }
  };

  const down = (kind: "sv" | "hue" | "alpha") => (e: ReactPointerEvent<HTMLDivElement>) => {
    e.preventDefault();
    e.currentTarget.setPointerCapture(e.pointerId);
    drag.current = kind;
    beginTx();
    apply(kind, e);
  };
  const move = (e: ReactPointerEvent<HTMLDivElement>) => {
    if (drag.current) apply(drag.current, e);
  };
  const up = () => {
    if (!drag.current) return;
    drag.current = null;
    endTx();
  };

  const pure = toHex(hsvToRgb({ h: hsv.h, s: 1, v: 1 }));
  const rgb = hsvToRgb(hsv, 1);
  const EyeDropper = (globalThis as { EyeDropper?: EyeDropperCtor }).EyeDropper;

  const commitHex = (text: string) => {
    const c = parseColor(text.startsWith("#") || !/^[0-9a-f]{3,8}$/i.test(text) ? text : `#${text}`);
    if (!c) {
      setHex(toHex(rgb));
      return;
    }
    const next = rgbToHsv(c);
    setHsv(next);
    const a = text.replace("#", "").length === 8 || c.a < 1 ? c.a : alpha;
    setAlpha(a);
    setHex(toHex(c));
    onChange(formatColor({ ...c, a }), false);
  };

  return (
    <div className="dzp-picker">
      <div ref={svRef} className="dzp-picker__sv" style={{ background: pure }} onPointerDown={down("sv")} onPointerMove={move} onPointerUp={up} onPointerCancel={up}>
        <div className="dzp-picker__sv-white" />
        <div className="dzp-picker__sv-black" />
        <span className="dzp-picker__thumb" style={{ left: `${hsv.s * 100}%`, top: `${(1 - hsv.v) * 100}%`, background: toHex(rgb) }} />
      </div>
      <div className="dzp-picker__sliders">
        {EyeDropper && (
          <button
            type="button"
            className="dzp-iconbtn"
            title="Pick a colour from the screen"
            aria-label="Pick a colour from the screen"
            onClick={() => {
              void new EyeDropper()
                .open()
                .then((r) => commitHex(r.sRGBHex))
                .catch(() => {});
            }}
          >
            <Glyph name="pipette" />
          </button>
        )}
        <div className="dzp-picker__tracks">
          <div ref={hueRef} className="dzp-picker__hue" onPointerDown={down("hue")} onPointerMove={move} onPointerUp={up} onPointerCancel={up} role="slider" aria-label="Hue" aria-valuemin={0} aria-valuemax={360} aria-valuenow={Math.round(hsv.h)}>
            <span className="dzp-picker__knob" style={{ left: `${(hsv.h / 360) * 100}%`, background: pure }} />
          </div>
          <div ref={alphaRef} className="dzp-picker__alpha" onPointerDown={down("alpha")} onPointerMove={move} onPointerUp={up} onPointerCancel={up} role="slider" aria-label="Opacity" aria-valuemin={0} aria-valuemax={100} aria-valuenow={Math.round(alpha * 100)}>
            <span className="dzp-picker__alpha-fill" style={{ background: `linear-gradient(to right, transparent, ${toHex(rgb)})` }} />
            <span className="dzp-picker__knob" style={{ left: `${alpha * 100}%`, background: formatColor({ ...rgb, a: alpha }) }} />
          </div>
        </div>
      </div>
      <div className="dzp-picker__inputs">
        <input className="dzp-picker__hex mono" aria-label="Hex" value={hex} spellCheck={false} onChange={(e) => setHex(e.target.value)} onBlur={(e) => commitHex(e.target.value.trim())} onKeyDown={(e) => e.key === "Enter" && commitHex(e.currentTarget.value.trim())} />
        <AlphaInput alpha={alpha} onAlpha={(a) => {
          setAlpha(a);
          emit(hsv, a, false);
        }} />
      </div>
      {tokens.length > 0 && (
        <div className="dzp-picker__tokens">
          <p className="dzp-picker__label">Project colours</p>
          <div className="dzp-picker__token-grid">
            {tokens.map((t) => (
              <button key={t.name} type="button" className="dzp-picker__token" title={`${t.name} · ${t.value}`} aria-label={t.name} onClick={() => onChange(t.css, false)}>
                <Swatch color={t.value} size={18} />
              </button>
            ))}
          </div>
        </div>
      )}
    </div>
  );
}

function AlphaInput({ alpha, onAlpha }: { alpha: number; onAlpha: (a: number) => void }) {
  const shown = String(Math.round(alpha * 100));
  const [text, setText] = useState(shown);
  useEffect(() => setText(shown), [shown]);
  const commit = () => {
    const n = Number(text.replace("%", ""));
    if (Number.isFinite(n)) onAlpha(Math.max(0, Math.min(100, n)) / 100);
    else setText(shown);
  };
  return (
    <label className="dzp-picker__a">
      <input aria-label="Opacity" value={text} inputMode="decimal" onChange={(e) => setText(e.target.value)} onBlur={commit} onKeyDown={(e) => e.key === "Enter" && commit()} />
      <span>%</span>
    </label>
  );
}

// ---------------------------------------------------------------- field

/**
 * Swatch (opens the picker), hex and alpha. `onChange(css, live)`: live while a picker drag runs (inside one undo
 * transaction), false for a typed or clicked value. An empty value shows `emptyText` ("None"); MIXED shows "Mixed".
 */
export function ColorField({ value, onChange, title, className, emptyText = "None" }: { value: Maybe<string | undefined>; onChange: (css: string, live: boolean) => void; title: string; className?: string; emptyText?: string }) {
  const tokens = useProjectColors();
  const raw = value === MIXED ? "" : (value ?? "");
  const c = parseColor(raw);
  const token = /^var\(\s*(--[\w-]+)/.exec(raw)?.[1] ?? null;
  const [hex, setHex] = useState(c ? toHex(c).slice(1).toUpperCase() : "");
  useEffect(() => setHex(c ? toHex(c).slice(1).toUpperCase() : ""), [raw]); // eslint-disable-line react-hooks/exhaustive-deps
  const commitHex = (t: string) => {
    const s = t.trim();
    const parsed = parseColor(/^[0-9a-f]{3,8}$/i.test(s) ? `#${s}` : s);
    if (!parsed) {
      setHex(c ? toHex(c).slice(1).toUpperCase() : "");
      return;
    }
    onChange(formatColor({ ...parsed, a: s.replace("#", "").length === 8 ? parsed.a : (c?.a ?? 1) }), false);
  };
  return (
    <div className={cx("dzp-color", className)}>
      <Popover
        title={title}
        placement="left-start"
        width={248}
        trigger={(p) => (
          <button {...p} type="button" className="dzp-color__swatch" aria-label={`${title}: pick a colour`}>
            <Swatch color={value === MIXED ? null : raw || null} size={16} />
          </button>
        )}
      >
        <Picker value={raw || "#ffffff"} tokens={tokens} onChange={onChange} />
      </Popover>
      {token ? (
        <span className="dzp-color__token" title={raw}>
          {token}
        </span>
      ) : (
        <input
          className="dzp-color__hex mono"
          aria-label={title}
          value={value === MIXED ? "" : hex}
          placeholder={value === MIXED ? "Mixed" : raw && !c ? raw : emptyText}
          spellCheck={false}
          onChange={(e) => setHex(e.target.value)}
          onBlur={(e) => e.target.value !== (c ? toHex(c).slice(1).toUpperCase() : "") && commitHex(e.target.value)}
          onKeyDown={(e) => e.key === "Enter" && e.currentTarget.blur()}
        />
      )}
      {c && !token && (
        <AlphaPct
          alpha={c.a}
          onAlpha={(a) => onChange(formatColor({ ...c, a }), false)}
        />
      )}
    </div>
  );
}

function AlphaPct({ alpha, onAlpha }: { alpha: number; onAlpha: (a: number) => void }) {
  const shown = `${Math.round(alpha * 100)}`;
  const [text, setText] = useState(shown);
  useEffect(() => setText(shown), [shown]);
  const commit = () => {
    const n = Number(text.replace("%", "").trim());
    if (Number.isFinite(n) && String(n) !== shown) onAlpha(Math.max(0, Math.min(100, n)) / 100);
    else setText(shown);
  };
  return (
    <label className="dzp-color__alpha" title="Opacity">
      <input aria-label="Opacity" value={text} inputMode="decimal" onChange={(e) => setText(e.target.value)} onBlur={commit} onKeyDown={(e) => e.key === "Enter" && e.currentTarget.blur()} />
      <span>%</span>
    </label>
  );
}

export type { Rgba };
