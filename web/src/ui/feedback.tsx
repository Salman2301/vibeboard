// Loading, progress and empty states.
import type { CSSProperties, ReactNode } from "react";
import { Icon, type IconName } from "./icons";
import { cx } from "./util";

export function Spinner({ size = 16, label, className }: { size?: number; label?: string; className?: string }) {
  return (
    <svg
      className={cx("spinner", className)}
      width={size}
      height={size}
      viewBox="0 0 24 24"
      role={label ? "status" : undefined}
      aria-label={label}
      aria-hidden={label ? undefined : true}
    >
      <circle cx="12" cy="12" r="9" fill="none" stroke="currentColor" strokeOpacity="0.2" strokeWidth="2.5" />
      <path d="M12 3a9 9 0 0 1 9 9" fill="none" stroke="currentColor" strokeWidth="2.5" strokeLinecap="round" />
    </svg>
  );
}

/** A shimmering placeholder block. Use several to sketch the shape of what is loading. */
export function Skeleton({ width, height = 12, radius, className, style }: { width?: number | string; height?: number | string; radius?: number | string; className?: string; style?: CSSProperties }) {
  return <span className={cx("skeleton", className)} aria-hidden="true" style={{ width, height, borderRadius: radius, ...style }} />;
}

/** Lines of skeleton text. */
export function SkeletonText({ lines = 3, className }: { lines?: number; className?: string }) {
  return (
    <span className={cx("skeleton-text", className)} aria-hidden="true">
      {Array.from({ length: lines }, (_, i) => (
        <Skeleton key={i} width={i === lines - 1 ? "60%" : "100%"} height={10} />
      ))}
    </span>
  );
}

export type ProgressTone = "agent" | "done" | "error" | "neutral" | "accent" | "try";

/** value 0..1, or null for indeterminate. */
export function ProgressBar({ value, tone = "agent", label, size = "md", className }: { value: number | null; tone?: ProgressTone; label?: string; size?: "sm" | "md"; className?: string }) {
  const pct = value === null ? null : Math.max(0, Math.min(1, value)) * 100;
  return (
    <div
      className={cx("progress", `progress--${tone}`, `progress--${size}`, pct === null && "progress--indeterminate", className)}
      role="progressbar"
      aria-label={label}
      aria-valuemin={0}
      aria-valuemax={100}
      aria-valuenow={pct === null ? undefined : Math.round(pct)}
    >
      <span className="progress__bar" style={pct === null ? undefined : { width: `${pct}%` }} />
    </div>
  );
}

export interface EmptyStateProps {
  icon?: IconName;
  title: ReactNode;
  children?: ReactNode;
  actions?: ReactNode;
  /** compact: inside panels and popovers · page: centred in a page. */
  size?: "compact" | "default" | "page";
  tone?: "neutral" | "error";
  className?: string;
}

export function EmptyState({ icon = "sparkle", title, children, actions, size = "default", tone = "neutral", className }: EmptyStateProps) {
  return (
    <div className={cx("empty", `empty--${size}`, tone === "error" && "empty--error", className)} role={tone === "error" ? "alert" : undefined}>
      <span className="empty__icon" aria-hidden="true">
        <Icon name={icon} size={size === "compact" ? 18 : 22} />
      </span>
      <div className="empty__title">{title}</div>
      {children && <div className="empty__body">{children}</div>}
      {actions && <div className="empty__actions">{actions}</div>}
    </div>
  );
}

/** A centred loading state for a page or panel. */
export function LoadingState({ label = "Loading…", size = "default" }: { label?: string; size?: "compact" | "default" | "page" }) {
  return (
    <div className={cx("empty", `empty--${size}`, "empty--loading")} role="status" aria-live="polite">
      <Spinner size={size === "compact" ? 16 : 20} />
      <div className="empty__body">{label}</div>
    </div>
  );
}

/** Error state with a retry action. */
export function ErrorState({ title = "Couldn't load this", error, onRetry, size = "default" }: { title?: string; error?: string | null; onRetry?: () => void; size?: "compact" | "default" | "page" }) {
  return (
    <EmptyState
      icon="warning"
      tone="error"
      size={size}
      title={title}
      actions={
        onRetry ? (
          <button type="button" className="btn btn--secondary btn--sm" onClick={onRetry}>
            <span className="btn__label">Try again</span>
          </button>
        ) : undefined
      }
    >
      {error}
    </EmptyState>
  );
}

/** Inline notice bar (info / warning / error / success) for pages and dialogs. */
export function Callout({ tone = "info", title, children, actions, icon, className }: { tone?: "info" | "warning" | "error" | "success" | "agent"; title?: ReactNode; children?: ReactNode; actions?: ReactNode; icon?: IconName; className?: string }) {
  const ic: IconName = icon ?? (tone === "error" ? "error" : tone === "warning" ? "warning" : tone === "success" ? "check-circle" : tone === "agent" ? "sparkle" : "info");
  return (
    <div className={cx("callout", `callout--${tone}`, className)} role={tone === "error" ? "alert" : undefined}>
      <Icon name={ic} size={16} className="callout__icon" />
      <div className="callout__content">
        {title && <div className="callout__title">{title}</div>}
        {children && <div className="callout__body">{children}</div>}
      </div>
      {actions && <div className="callout__actions">{actions}</div>}
    </div>
  );
}
