import type { ButtonHTMLAttributes, ReactNode, Ref } from "react";
import { Icon, type IconName } from "./icons";
import { Spinner } from "./feedback";
import { Tooltip } from "./overlays";
import { cx } from "./util";

export type ButtonVariant = "primary" | "secondary" | "ghost" | "danger" | "accent";
export type ButtonSize = "sm" | "md" | "lg";

export interface ButtonProps extends ButtonHTMLAttributes<HTMLButtonElement> {
  variant?: ButtonVariant;
  size?: ButtonSize;
  /** Shows a spinner, keeps the width, disables the button and sets aria-busy. */
  loading?: boolean;
  icon?: IconName;
  iconRight?: IconName;
  /** Pressed / selected look (toggle buttons); sets aria-pressed. */
  pressed?: boolean;
  block?: boolean;
  ref?: Ref<HTMLButtonElement>;
}

export function Button({ variant = "secondary", size = "md", loading, icon, iconRight, pressed, block, className, children, disabled, type = "button", ...rest }: ButtonProps) {
  const iconSize = size === "lg" ? 18 : size === "sm" ? 14 : 16;
  return (
    <button
      type={type}
      className={cx("btn", `btn--${variant}`, `btn--${size}`, block && "btn--block", loading && "btn--loading", pressed && "is-pressed", className)}
      disabled={disabled || loading}
      aria-busy={loading || undefined}
      aria-pressed={pressed === undefined ? undefined : pressed}
      {...rest}
    >
      {loading && (
        <span className="btn__spinner">
          <Spinner size={iconSize} />
        </span>
      )}
      {icon && <Icon name={icon} size={iconSize} className="btn__icon" />}
      {children !== undefined && children !== null && children !== false && <span className="btn__label">{children}</span>}
      {iconRight && <Icon name={iconRight} size={iconSize} className="btn__icon" />}
    </button>
  );
}

export interface IconButtonProps extends Omit<ButtonHTMLAttributes<HTMLButtonElement>, "children"> {
  icon: IconName;
  /** Accessible name; also the tooltip unless tooltip={false}. */
  label: string;
  variant?: "ghost" | "secondary" | "primary" | "danger";
  size?: ButtonSize;
  pressed?: boolean;
  loading?: boolean;
  /** Keyboard shortcut shown in the tooltip ("mod+k", "c"). */
  shortcut?: string;
  tooltip?: boolean;
  /** A small count bubble on the corner. */
  badge?: number | null;
  badgeTone?: "accent" | "error" | "agent" | "try" | "neutral";
  ref?: Ref<HTMLButtonElement>;
}

export function IconButton({ icon, label, variant = "ghost", size = "md", pressed, loading, shortcut, tooltip = true, badge, badgeTone = "accent", className, type = "button", disabled, ...rest }: IconButtonProps) {
  const iconSize = size === "lg" ? 20 : size === "sm" ? 15 : 17;
  const btn = (
    <button
      type={type}
      aria-label={label}
      aria-pressed={pressed === undefined ? undefined : pressed}
      aria-busy={loading || undefined}
      disabled={disabled || loading}
      className={cx("icon-btn", `icon-btn--${variant}`, `icon-btn--${size}`, pressed && "is-pressed", className)}
      {...rest}
    >
      {loading ? <Spinner size={iconSize - 2} /> : <Icon name={icon} size={iconSize} />}
      {badge ? (
        <span className={cx("count-bubble", `count-bubble--${badgeTone}`)} aria-hidden="true">
          {badge > 99 ? "99+" : badge}
        </span>
      ) : null}
    </button>
  );
  return tooltip ? (
    <Tooltip label={label} shortcut={shortcut}>
      {btn}
    </Tooltip>
  ) : (
    btn
  );
}

/** Buttons joined into one control (toolbar groups). */
export function ButtonGroup({ children, label, className }: { children: ReactNode; label?: string; className?: string }) {
  return (
    <div role="group" aria-label={label} className={cx("btn-group", className)}>
      {children}
    </div>
  );
}
