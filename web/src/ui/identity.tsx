// Who and what: Avatar (author kinds), Monogram (project icon), ProviderGlyph, ModelBadge.
import type { Author, ModelCatalog, ModelSelection } from "../../../src/shared/types";
import { Icon } from "./icons";
import { cx } from "./util";

// ---------------------------------------------------------------- colours

/** Readable text colour (ink or white) on a hex background. */
export function onColor(hex: string): string {
  const m = /^#?([0-9a-f]{6})$/i.exec(hex.trim());
  if (!m) return "#ffffff";
  const n = parseInt(m[1], 16);
  const lin = (c: number) => {
    const v = c / 255;
    return v <= 0.03928 ? v / 12.92 : ((v + 0.055) / 1.055) ** 2.4;
  };
  const L = 0.2126 * lin((n >> 16) & 255) + 0.7152 * lin((n >> 8) & 255) + 0.0722 * lin(n & 255);
  return L > 0.4 ? "#16161a" : "#ffffff";
}

const GUEST_COLORS = ["#c2410c", "#0f766e", "#7c3aed", "#b45309", "#be185d", "#1d4ed8", "#15803d", "#9333ea"];

function hashColor(s: string): string {
  let h = 0;
  for (let i = 0; i < s.length; i++) h = (h * 31 + s.charCodeAt(i)) >>> 0;
  return GUEST_COLORS[h % GUEST_COLORS.length];
}

/** "MyApp" → "MA", "web" → "W", "my app" → "MA". */
export function initials(name: string, max = 2): string {
  const words = name.trim().split(/[\s_\-./]+/).filter(Boolean);
  if (words.length > 1) return words.slice(0, max).map((w) => w[0].toUpperCase()).join("");
  const w = words[0] ?? "?";
  const caps = w.match(/[A-Z]/g);
  if (caps && caps.length > 1) return caps.slice(0, max).join("");
  return w[0].toUpperCase();
}

// ---------------------------------------------------------------- Avatar

export interface AvatarProps {
  author: Pick<Author, "kind" | "name">;
  size?: number;
  className?: string;
  /** Add a title tooltip with the name and kind. */
  titled?: boolean;
}

const KIND_LABEL: Record<Author["kind"], string> = { owner: "Owner", guest: "Guest", agent: "Agent", system: "vibeboard" };

export function Avatar({ author, size = 24, className, titled = true }: AvatarProps) {
  const style = { width: size, height: size, fontSize: Math.max(9, Math.round(size * 0.42)) };
  const title = titled ? `${author.name} · ${KIND_LABEL[author.kind]}` : undefined;
  if (author.kind === "agent")
    return (
      <span className={cx("avatar avatar--agent", className)} style={style} title={title} role="img" aria-label={title ?? author.name}>
        <Icon name="sparkle" size={Math.round(size * 0.6)} stroke={2} />
      </span>
    );
  if (author.kind === "system")
    return (
      <span className={cx("avatar avatar--system", className)} style={style} title={title} role="img" aria-label={title ?? author.name}>
        <Icon name="settings" size={Math.round(size * 0.6)} />
      </span>
    );
  const bg = author.kind === "guest" ? hashColor(author.name) : undefined;
  return (
    <span className={cx("avatar", `avatar--${author.kind}`, className)} style={{ ...style, background: bg, color: bg ? onColor(bg) : undefined }} title={title} role="img" aria-label={title ?? author.name}>
      {initials(author.name)}
    </span>
  );
}

// ---------------------------------------------------------------- Monogram

export interface MonogramProps {
  name: string;
  color: string;
  size?: number;
  /** Image URL (a project favicon) instead of letters. */
  src?: string | null;
  className?: string;
}

export function Monogram({ name, color, size = 32, src, className }: MonogramProps) {
  const style = { width: size, height: size, borderRadius: Math.round(size * 0.28), fontSize: Math.round(size * (initials(name).length > 1 ? 0.38 : 0.46)) };
  if (src)
    return (
      <span className={cx("monogram monogram--img", className)} style={style} aria-hidden="true">
        <img src={src} alt="" width={size} height={size} />
      </span>
    );
  return (
    <span className={cx("monogram", className)} style={{ ...style, background: color, color: onColor(color) }} aria-hidden="true">
      {initials(name)}
    </span>
  );
}

// ---------------------------------------------------------------- providers and models

/** A small glyph per provider driver (Claude, Codex, OpenCode, Cursor…). */
export function ProviderGlyph({ driver, size = 14, className }: { driver: string | null | undefined; size?: number; className?: string }) {
  const d = (driver ?? "").toLowerCase();
  if (d.includes("claude") || d.includes("anthropic"))
    return (
      <svg width={size} height={size} viewBox="0 0 24 24" className={cx("provider-glyph provider-glyph--claude", className)} aria-hidden="true">
        <g stroke="currentColor" strokeWidth="2.4" strokeLinecap="round">
          <path d="M12 3v18M3 12h18M5.6 5.6l12.8 12.8M18.4 5.6 5.6 18.4" />
        </g>
      </svg>
    );
  if (d.includes("codex") || d.includes("openai"))
    return (
      <svg width={size} height={size} viewBox="0 0 24 24" className={cx("provider-glyph provider-glyph--codex", className)} aria-hidden="true">
        <path d="M12 3.5 19.4 7.75v8.5L12 20.5l-7.4-4.25v-8.5L12 3.5Z" fill="none" stroke="currentColor" strokeWidth="2" strokeLinejoin="round" />
        <path d="M9 10.5 11 12l-2 1.5M12.5 14h3" fill="none" stroke="currentColor" strokeWidth="1.8" strokeLinecap="round" strokeLinejoin="round" />
      </svg>
    );
  if (d.includes("opencode"))
    return (
      <svg width={size} height={size} viewBox="0 0 24 24" className={cx("provider-glyph provider-glyph--opencode", className)} aria-hidden="true">
        <rect x="4" y="4" width="16" height="16" rx="3" fill="none" stroke="currentColor" strokeWidth="2" />
        <rect x="8.5" y="8.5" width="7" height="7" rx="1" fill="currentColor" />
      </svg>
    );
  return <Icon name="robot" size={size} className={cx("provider-glyph", className)} />;
}

/** Find the provider + model descriptors of a selection in the catalog. */
export function findModel(catalog: ModelCatalog | null | undefined, sel: ModelSelection | null | undefined) {
  if (!catalog || !sel) return null;
  const provider = catalog.providers.find((p) => p.instanceId === sel.instanceId);
  const model = provider?.models.find((m) => m.slug === sel.model);
  return provider && model ? { provider, model } : null;
}

/**
 * "Claude Opus 5.5 · High" (· Fast when fastMode is on). Falls back to the slug when the
 * catalog does not know the model; null selection → "T3 default".
 */
export function modelLabel(sel: ModelSelection | null | undefined, catalog?: ModelCatalog | null, fallback = "T3 default"): string {
  if (!sel) return fallback;
  const found = findModel(catalog, sel);
  const name = found?.model.name ?? sel.model;
  const parts: string[] = [name];
  for (const opt of sel.options ?? []) {
    const desc = found?.model.options.find((o) => o.id === opt.id);
    if (typeof opt.value === "boolean") {
      if (opt.value && desc) parts.push(desc.label.replace(/ mode$/i, ""));
      continue;
    }
    if (desc?.options) {
      const choice = desc.options.find((c) => c.id === opt.value);
      if (choice) parts.push(choice.label);
    } else if (opt.value) parts.push(String(opt.value));
  }
  return parts.join(" · ");
}

export interface ModelBadgeProps {
  /** A selection resolved through the catalog, or a ready label ("Claude Opus 5.5 · High"). */
  selection?: ModelSelection | null;
  label?: string | null;
  catalog?: ModelCatalog | null;
  /** The provider driver for the glyph when only a label is given. */
  driver?: string | null;
  size?: "sm" | "md";
  className?: string;
}

export function ModelBadge({ selection, label, catalog, driver, size = "sm", className }: ModelBadgeProps) {
  const found = findModel(catalog, selection);
  const text = label ?? modelLabel(selection, catalog);
  const drv = driver ?? found?.provider.driver ?? (selection?.instanceId ?? (/claude/i.test(text) ? "claude" : null));
  const isDefault = !selection && !label;
  return (
    <span className={cx("model-badge", `model-badge--${size}`, isDefault && "model-badge--default", className)} title={text}>
      {isDefault ? <Icon name="sparkle" size={size === "md" ? 14 : 12} /> : <ProviderGlyph driver={drv} size={size === "md" ? 14 : 12} />}
      <span className="model-badge__label">{text}</span>
    </span>
  );
}
