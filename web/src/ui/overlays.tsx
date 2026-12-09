// Floating UI: Tooltip, Popover, Menu, Dialog, Sheet.
//
// All of them portal into #vibeboard-layers (see layers.tsx), close on Esc (topmost first) and
// restore focus to their trigger. On phones, Popover and Menu render as bottom sheets.
import {
  cloneElement,
  isValidElement,
  useCallback,
  useEffect,
  useId,
  useLayoutEffect,
  useMemo,
  useRef,
  useState,
  type CSSProperties,
  type KeyboardEvent as ReactKeyboardEvent,
  type PointerEvent as ReactPointerEvent,
  type ReactElement,
  type ReactNode,
  type Ref,
  type RefCallback,
} from "react";
import { Icon, type IconName } from "./icons";
import { Portal, useFocusTrap, useLayer, usePresence, useScrollLock } from "./layers";
import { Kbd } from "./Kbd";
import { cx, focusables, useIsPhone } from "./util";

// ---------------------------------------------------------------- refs and positioning

export function mergeRefs<T>(...refs: (Ref<T> | undefined | null)[]): RefCallback<T> {
  return (value: T | null) => {
    for (const r of refs) {
      if (!r) continue;
      if (typeof r === "function") r(value);
      else (r as { current: T | null }).current = value;
    }
  };
}

export type Placement = "bottom-start" | "bottom" | "bottom-end" | "top-start" | "top" | "top-end" | "right-start" | "right" | "left-start" | "left";

const MARGIN = 8;

function place(anchor: DOMRect, el: HTMLElement, placement: Placement, offset: number): { top: number; left: number; side: string } {
  const w = el.offsetWidth;
  const h = el.offsetHeight;
  const vw = window.innerWidth;
  const vh = window.innerHeight;
  let [side, align] = placement.split("-") as [string, string | undefined];
  // Flip when there is no room.
  if (side === "bottom" && anchor.bottom + offset + h > vh - MARGIN && anchor.top - offset - h > MARGIN) side = "top";
  else if (side === "top" && anchor.top - offset - h < MARGIN && anchor.bottom + offset + h < vh - MARGIN) side = "bottom";
  else if (side === "right" && anchor.right + offset + w > vw - MARGIN) side = "left";
  else if (side === "left" && anchor.left - offset - w < MARGIN) side = "right";
  let top = 0;
  let left = 0;
  if (side === "bottom" || side === "top") {
    top = side === "bottom" ? anchor.bottom + offset : anchor.top - offset - h;
    left = align === "start" ? anchor.left : align === "end" ? anchor.right - w : anchor.left + anchor.width / 2 - w / 2;
  } else {
    left = side === "right" ? anchor.right + offset : anchor.left - offset - w;
    top = align === "start" ? anchor.top - 4 : anchor.top + anchor.height / 2 - h / 2;
  }
  left = Math.max(MARGIN, Math.min(left, vw - w - MARGIN));
  top = Math.max(MARGIN, Math.min(top, vh - h - MARGIN));
  return { top, left, side };
}

/** Position `floating` next to `anchor` while open; follows scroll and resize. */
function useAnchoredPosition(anchor: HTMLElement | null, floating: HTMLElement | null, open: boolean, placement: Placement, offset: number): void {
  useLayoutEffect(() => {
    if (!open || !anchor || !floating) return;
    let raf = 0;
    const update = () => {
      cancelAnimationFrame(raf);
      raf = requestAnimationFrame(() => {
        const r = anchor.getBoundingClientRect();
        const p = place(r, floating, placement, offset);
        floating.style.top = `${Math.round(p.top)}px`;
        floating.style.left = `${Math.round(p.left)}px`;
        floating.dataset.side = p.side;
      });
    };
    // First placement synchronously, so there is no flash at 0,0.
    const r = anchor.getBoundingClientRect();
    const p = place(r, floating, placement, offset);
    floating.style.top = `${Math.round(p.top)}px`;
    floating.style.left = `${Math.round(p.left)}px`;
    floating.dataset.side = p.side;
    window.addEventListener("scroll", update, true);
    window.addEventListener("resize", update);
    const ro = new ResizeObserver(update);
    ro.observe(floating);
    return () => {
      cancelAnimationFrame(raf);
      window.removeEventListener("scroll", update, true);
      window.removeEventListener("resize", update);
      ro.disconnect();
    };
  }, [anchor, floating, open, placement, offset]);
}

/** Close when a pointer goes down outside every given element. */
function useOutsidePress(open: boolean, els: (HTMLElement | null)[], onOutside: () => void): void {
  const cb = useRef(onOutside);
  cb.current = onOutside;
  const elsRef = useRef(els);
  elsRef.current = els;
  useEffect(() => {
    if (!open) return;
    const onDown = (e: PointerEvent) => {
      const t = e.target as Node | null;
      if (!t) return;
      if (elsRef.current.some((el) => el && el.contains(t))) return;
      // Presses inside a layer opened above us (a nested popover) don't count.
      const layer = (t as Element).closest?.("[data-layer]");
      const mine = elsRef.current.find((el) => el?.hasAttribute("data-layer"));
      if (layer && mine && layer !== mine && mine.compareDocumentPosition(layer) & Node.DOCUMENT_POSITION_FOLLOWING) return;
      cb.current();
    };
    // Next tick so the opening click does not close it.
    const t = setTimeout(() => document.addEventListener("pointerdown", onDown, true));
    return () => {
      clearTimeout(t);
      document.removeEventListener("pointerdown", onDown, true);
    };
  }, [open]);
}

// ---------------------------------------------------------------- Tooltip

const canHover = typeof window !== "undefined" && window.matchMedia("(hover: hover)").matches;

export interface TooltipProps {
  label: ReactNode;
  /** Shortcut shown after the label: "mod+k", "c", "?" */
  shortcut?: string;
  placement?: Placement;
  /** ms before showing on hover (focus shows at once). */
  delay?: number;
  children: ReactElement;
  disabled?: boolean;
}

export function Tooltip({ label, shortcut, placement = "bottom", delay = 450, children, disabled }: TooltipProps) {
  const [open, setOpen] = useState(false);
  const [anchor, setAnchor] = useState<HTMLElement | null>(null);
  const [tip, setTip] = useState<HTMLElement | null>(null);
  const timer = useRef<ReturnType<typeof setTimeout> | null>(null);
  const id = useId();
  useAnchoredPosition(anchor, tip, open, placement, 6);

  const clear = () => {
    if (timer.current) clearTimeout(timer.current);
    timer.current = null;
  };
  useEffect(() => clear, []);
  useEffect(() => {
    if (!open) return;
    const onKey = (e: KeyboardEvent) => {
      if (e.key === "Escape") setOpen(false);
    };
    window.addEventListener("keydown", onKey);
    return () => window.removeEventListener("keydown", onKey);
  }, [open]);

  const childRef = isValidElement(children) ? ((children.props as { ref?: Ref<HTMLElement> }).ref ?? null) : null;
  const ref = useMemo(() => mergeRefs<HTMLElement>(childRef, setAnchor), [childRef]);
  if (!isValidElement(children)) return children;
  const child = children as ReactElement<Record<string, unknown> & { ref?: Ref<HTMLElement> }>;
  const p = child.props;
  const call = (name: string, e: unknown) => (p[name] as ((e: unknown) => void) | undefined)?.(e);
  if (disabled) return child;

  return (
    <>
      {cloneElement(child, {
        ref,
        "aria-describedby": open ? id : (p["aria-describedby"] as string | undefined),
        onPointerEnter: (e: ReactPointerEvent) => {
          call("onPointerEnter", e);
          if (!canHover || e.pointerType !== "mouse") return;
          clear();
          timer.current = setTimeout(() => setOpen(true), delay);
        },
        onPointerLeave: (e: ReactPointerEvent) => {
          call("onPointerLeave", e);
          clear();
          setOpen(false);
        },
        onPointerDown: (e: ReactPointerEvent) => {
          call("onPointerDown", e);
          clear();
          setOpen(false);
        },
        onFocus: (e: FocusEvent & { currentTarget: HTMLElement }) => {
          call("onFocus", e);
          try {
            if (e.currentTarget.matches(":focus-visible")) setOpen(true);
          } catch {
            /* :focus-visible unsupported */
          }
        },
        onBlur: (e: unknown) => {
          call("onBlur", e);
          clear();
          setOpen(false);
        },
      })}
      {open && label && (
        <Portal>
          <div ref={setTip} id={id} role="tooltip" className="tooltip" style={{ top: -9999, left: -9999 }}>
            <span>{label}</span>
            {shortcut && <Kbd keys={shortcut} tone="inverse" />}
          </div>
        </Portal>
      )}
    </>
  );
}

// ---------------------------------------------------------------- Popover

export interface TriggerProps {
  ref: RefCallback<HTMLElement>;
  onClick: (e: { preventDefault(): void }) => void;
  "aria-expanded": boolean;
  "aria-haspopup": "menu" | "dialog" | "listbox";
  "aria-controls": string | undefined;
}

export interface PopoverProps {
  /** Render the trigger, spreading the given props onto a button. */
  trigger: (props: TriggerProps, state: { open: boolean }) => ReactNode;
  children: ReactNode | ((close: () => void) => ReactNode);
  open?: boolean;
  onOpenChange?: (open: boolean) => void;
  placement?: Placement;
  /** Accessible name; also the sheet title on phones. */
  title?: string;
  /** Show the title as a header inside the popover on desktop too. */
  showTitle?: boolean;
  width?: number | string;
  maxHeight?: number | string;
  className?: string;
  /** On phones render as a bottom sheet (default true). */
  sheetOnPhone?: boolean;
  role?: "dialog" | "menu" | "listbox";
  /** Move focus into the popover on open (default true). */
  autoFocus?: boolean;
  /** Extra header content (right side) for the sheet / titled popover. */
  headerActions?: ReactNode;
}

export function Popover({
  trigger,
  children,
  open: openProp,
  onOpenChange,
  placement = "bottom-start",
  title,
  showTitle,
  width,
  maxHeight,
  className,
  sheetOnPhone = true,
  role = "dialog",
  autoFocus = true,
  headerActions,
}: PopoverProps) {
  const [openState, setOpenState] = useState(false);
  const open = openProp ?? openState;
  const setOpen = useCallback(
    (v: boolean) => {
      if (openProp === undefined) setOpenState(v);
      onOpenChange?.(v);
    },
    [openProp, onOpenChange],
  );
  const close = useCallback(() => setOpen(false), [setOpen]);
  const [anchor, setAnchor] = useState<HTMLElement | null>(null);
  const phone = useIsPhone();
  const asSheet = sheetOnPhone && phone;
  const id = useId();

  const triggerProps: TriggerProps = {
    ref: setAnchor,
    onClick: () => setOpen(!open),
    "aria-expanded": open,
    "aria-haspopup": role,
    "aria-controls": open ? id : undefined,
  };
  const content = typeof children === "function" ? children(close) : children;

  return (
    <>
      {trigger(triggerProps, { open })}
      {asSheet ? (
        <Sheet open={open} onClose={close} title={title ?? ""} id={id} headerActions={headerActions}>
          {content}
        </Sheet>
      ) : (
        <PopoverPanel open={open} anchor={anchor} onClose={close} placement={placement} title={title} showTitle={showTitle} width={width} maxHeight={maxHeight} className={className} role={role} id={id} autoFocus={autoFocus} headerActions={headerActions}>
          {content}
        </PopoverPanel>
      )}
    </>
  );
}

interface PopoverPanelProps {
  open: boolean;
  anchor: HTMLElement | null;
  onClose: () => void;
  placement: Placement;
  title?: string;
  showTitle?: boolean;
  width?: number | string;
  maxHeight?: number | string;
  className?: string;
  role: string;
  id: string;
  autoFocus: boolean;
  headerActions?: ReactNode;
  children: ReactNode;
}

/** The floating panel itself; use Popover unless you manage the anchor yourself. */
export function PopoverPanel({ open, anchor, onClose, placement, title, showTitle, width, maxHeight, className, role, id, autoFocus, headerActions, children }: PopoverPanelProps) {
  const [mounted, state] = usePresence(open, 120);
  const [panel, setPanel] = useState<HTMLElement | null>(null);
  const panelRef = useRef<HTMLDivElement | null>(null);
  const setRefs = useMemo(() => mergeRefs<HTMLDivElement>(setPanel, panelRef), []);
  useLayer(open, { onEscape: onClose });
  useAnchoredPosition(anchor, panel, mounted, placement, 6);
  useOutsidePress(open, [panel, anchor], onClose);
  useFocusTrap(panelRef, open && mounted && autoFocus, { autoFocus: true, restore: true });
  if (!mounted) return null;
  const style: CSSProperties = { top: -9999, left: -9999, width, maxHeight: maxHeight ?? "min(70vh, 560px)" };
  return (
    <Portal>
      <div
        ref={setRefs}
        id={id}
        role={role}
        aria-label={title}
        tabIndex={-1}
        data-layer=""
        data-state={state}
        className={cx("popover", className)}
        style={style}
        onKeyDown={(e) => {
          if (e.key === "Tab" && role === "menu") onClose();
        }}
      >
        {showTitle && title && (
          <div className="popover__header">
            <span className="popover__title">{title}</span>
            {headerActions}
          </div>
        )}
        {children}
      </div>
    </Portal>
  );
}

// ---------------------------------------------------------------- Menu

export type MenuItem =
  | {
      type?: "item";
      id: string;
      label: ReactNode;
      icon?: IconName;
      /** Secondary text under or after the label. */
      hint?: ReactNode;
      shortcut?: string;
      danger?: boolean;
      disabled?: boolean;
      /** Shows a check mark (radio / toggle items). */
      checked?: boolean;
      onSelect: () => void;
    }
  | { type: "separator"; id?: string }
  | { type: "label"; id?: string; label: string };

export interface MenuProps {
  trigger: PopoverProps["trigger"];
  items: MenuItem[];
  /** Accessible name; also the sheet title on phones. */
  label: string;
  placement?: Placement;
  width?: number | string;
  open?: boolean;
  onOpenChange?: (open: boolean) => void;
}

export function Menu({ trigger, items, label, placement = "bottom-end", width = 240, open, onOpenChange }: MenuProps) {
  return (
    <Popover trigger={trigger} title={label} role="menu" placement={placement} width={width} open={open} onOpenChange={onOpenChange} className="menu">
      {(close) => <MenuList items={items} onDone={close} label={label} />}
    </Popover>
  );
}

/** The items of a menu, with arrow-key navigation. Usable inside any popover or sheet. */
export function MenuList({ items, onDone, label }: { items: MenuItem[]; onDone?: () => void; label?: string }) {
  const ref = useRef<HTMLDivElement>(null);
  const onKeyDown = (e: ReactKeyboardEvent) => {
    const el = ref.current;
    if (!el) return;
    const all = focusables(el).filter((x) => x.getAttribute("role")?.startsWith("menuitem"));
    const i = all.indexOf(document.activeElement as HTMLElement);
    let next = -1;
    if (e.key === "ArrowDown") next = i < 0 ? 0 : (i + 1) % all.length;
    else if (e.key === "ArrowUp") next = i <= 0 ? all.length - 1 : i - 1;
    else if (e.key === "Home") next = 0;
    else if (e.key === "End") next = all.length - 1;
    else if (e.key.length === 1 && /\S/.test(e.key)) {
      const k = e.key.toLowerCase();
      const start = i + 1;
      for (let j = 0; j < all.length; j++) {
        const cand = all[(start + j) % all.length];
        if ((cand.textContent ?? "").trim().toLowerCase().startsWith(k)) {
          next = (start + j) % all.length;
          break;
        }
      }
    }
    if (next >= 0 && all[next]) {
      e.preventDefault();
      all[next].focus();
    }
  };
  return (
    <div ref={ref} className="menu__list" role="none" aria-label={label} onKeyDown={onKeyDown}>
      {items.map((item, idx) => {
        if (item.type === "separator") return <div key={item.id ?? `sep-${idx}`} className="menu__sep" role="separator" />;
        if (item.type === "label")
          return (
            <div key={item.id ?? `label-${idx}`} className="menu__label" role="presentation">
              {item.label}
            </div>
          );
        return (
          <button
            key={item.id}
            type="button"
            role={item.checked === undefined ? "menuitem" : "menuitemcheckbox"}
            aria-checked={item.checked === undefined ? undefined : item.checked}
            disabled={item.disabled}
            className={cx("menu__item", item.danger && "menu__item--danger")}
            onClick={() => {
              onDone?.();
              item.onSelect();
            }}
          >
            <span className="menu__icon" aria-hidden="true">
              {item.checked ? <Icon name="check" size={15} /> : item.icon ? <Icon name={item.icon} size={15} /> : null}
            </span>
            <span className="menu__text">
              <span className="menu__item-label">{item.label}</span>
              {item.hint && <span className="menu__hint">{item.hint}</span>}
            </span>
            {item.shortcut && <Kbd keys={item.shortcut} />}
          </button>
        );
      })}
    </div>
  );
}

// ---------------------------------------------------------------- Dialog

export interface DialogProps {
  open: boolean;
  onClose: () => void;
  title: ReactNode;
  description?: ReactNode;
  children?: ReactNode;
  footer?: ReactNode;
  size?: "sm" | "md" | "lg" | "xl";
  /** Esc / scrim / × close it (default true). Set false while something is in flight. */
  dismissible?: boolean;
  icon?: IconName;
  tone?: "default" | "danger" | "agent";
  className?: string;
}

export function Dialog({ open, onClose, title, description, children, footer, size = "md", dismissible = true, icon, tone = "default", className }: DialogProps) {
  const [mounted, state] = usePresence(open, 160);
  const ref = useRef<HTMLDivElement>(null);
  const titleId = useId();
  const descId = useId();
  useLayer(open, { modal: true, onEscape: dismissible ? onClose : () => {} });
  useFocusTrap(ref, open && mounted);
  useScrollLock(open);
  if (!mounted) return null;
  return (
    <Portal>
      <div className="overlay overlay--dialog" data-state={state} data-layer="">
        <div className="overlay__scrim" onClick={dismissible ? onClose : undefined} aria-hidden="true" />
        <div
          ref={ref}
          role="dialog"
          aria-modal="true"
          aria-labelledby={titleId}
          aria-describedby={description ? descId : undefined}
          tabIndex={-1}
          className={cx("dialog", `dialog--${size}`, tone !== "default" && `dialog--${tone}`, className)}
        >
          <header className="dialog__header">
            {icon && (
              <span className="dialog__icon" aria-hidden="true">
                <Icon name={icon} size={18} />
              </span>
            )}
            <div className="dialog__heading">
              <h2 id={titleId} className="dialog__title">
                {title}
              </h2>
              {description && (
                <p id={descId} className="dialog__description">
                  {description}
                </p>
              )}
            </div>
            {dismissible && (
              <button type="button" className="icon-btn icon-btn--ghost icon-btn--sm dialog__close" aria-label="Close" onClick={onClose}>
                <Icon name="x" size={16} />
              </button>
            )}
          </header>
          {children !== undefined && <div className="dialog__body">{children}</div>}
          {footer && <footer className="dialog__footer">{footer}</footer>}
        </div>
      </div>
    </Portal>
  );
}

/** A yes/no confirmation (replaces window.confirm). */
export function ConfirmDialog({
  open,
  onClose,
  onConfirm,
  title,
  children,
  confirmLabel = "Confirm",
  danger,
  busy,
}: {
  open: boolean;
  onClose: () => void;
  onConfirm: () => void;
  title: ReactNode;
  children?: ReactNode;
  confirmLabel?: string;
  danger?: boolean;
  busy?: boolean;
}) {
  return (
    <Dialog
      open={open}
      onClose={onClose}
      title={title}
      size="sm"
      tone={danger ? "danger" : "default"}
      dismissible={!busy}
      footer={
        <>
          <button type="button" className="btn btn--ghost btn--md" onClick={onClose} disabled={busy}>
            <span className="btn__label">Cancel</span>
          </button>
          <button type="button" data-autofocus className={cx("btn btn--md", danger ? "btn--danger" : "btn--primary", busy && "btn--loading")} onClick={onConfirm} disabled={busy} aria-busy={busy || undefined}>
            <span className="btn__label">{confirmLabel}</span>
          </button>
        </>
      }
    >
      {children}
    </Dialog>
  );
}

// ---------------------------------------------------------------- Sheet

export interface SheetProps {
  open: boolean;
  onClose: () => void;
  title: ReactNode;
  /** Small text under the title. */
  subtitle?: ReactNode;
  children?: ReactNode;
  footer?: ReactNode;
  headerActions?: ReactNode;
  /** Desktop: a side panel on this side (default right). Phones always get a bottom sheet. */
  side?: "right" | "left";
  /** Desktop panel width (default 420). */
  width?: number;
  /** Phone sheet height: auto (fit content, max 85 %), half (62 %), full (94 %). */
  height?: "auto" | "half" | "full";
  /** Hide the scrim on desktop and keep the page interactive (a docked inspector). */
  modal?: boolean;
  id?: string;
  className?: string;
  /** Back button in the header (e.g. "‹ All comments" on phones). */
  onBack?: () => void;
  backLabel?: string;
}

export function Sheet({ open, onClose, title, subtitle, children, footer, headerActions, side = "right", width = 420, height = "auto", modal = true, id, className, onBack, backLabel = "Back" }: SheetProps) {
  const phone = useIsPhone();
  const [mounted, state] = usePresence(open, phone ? 220 : 180);
  const ref = useRef<HTMLDivElement>(null);
  const titleId = useId();
  const isModal = phone || modal;
  useLayer(open, { modal: isModal, onEscape: onClose });
  useFocusTrap(ref, open && mounted && isModal);
  useScrollLock(open && phone);

  // Swipe down to close (phones), from the handle or the header.
  const drag = useRef<{ y: number; t: number; dy: number; h: number } | null>(null);
  const onPointerDown = (e: ReactPointerEvent) => {
    if (!phone) return;
    const t = e.target as HTMLElement;
    if (t.closest("button, a, input, textarea, select")) return;
    drag.current = { y: e.clientY, t: performance.now(), dy: 0, h: ref.current?.offsetHeight ?? 400 };
    (e.currentTarget as HTMLElement).setPointerCapture(e.pointerId);
  };
  const onPointerMove = (e: ReactPointerEvent) => {
    const d = drag.current;
    if (!d || !ref.current) return;
    d.dy = Math.max(0, e.clientY - d.y);
    ref.current.style.transition = "none";
    ref.current.style.transform = `translateY(${d.dy}px)`;
  };
  const onPointerUp = () => {
    const d = drag.current;
    drag.current = null;
    if (!d || !ref.current) return;
    const v = d.dy / Math.max(1, performance.now() - d.t);
    ref.current.style.transition = "";
    ref.current.style.transform = "";
    if (d.dy > d.h / 4 || v > 0.6) onClose();
  };

  if (!mounted) return null;
  const sideClass = phone ? "sheet--bottom" : `sheet--${side}`;
  return (
    <Portal>
      <div className={cx("overlay overlay--sheet", !isModal && "overlay--passthrough")} data-state={state} data-layer="">
        {isModal && <div className="overlay__scrim" onClick={onClose} aria-hidden="true" />}
        <div
          ref={ref}
          id={id}
          role="dialog"
          aria-modal={isModal || undefined}
          aria-labelledby={titleId}
          tabIndex={-1}
          className={cx("sheet", sideClass, phone && `sheet--h-${height}`, className)}
          style={phone ? undefined : { width }}
        >
          <div className="sheet__grab" onPointerDown={onPointerDown} onPointerMove={onPointerMove} onPointerUp={onPointerUp} onPointerCancel={onPointerUp}>
            {phone && <span className="sheet__handle" aria-hidden="true" />}
            <header className="sheet__header">
              {onBack && (
                <button type="button" className="btn btn--ghost btn--sm sheet__back" onClick={onBack}>
                  <Icon name="chevron-left" size={14} />
                  <span className="btn__label">{backLabel}</span>
                </button>
              )}
              <div className="sheet__heading">
                <h2 id={titleId} className="sheet__title">
                  {title}
                </h2>
                {subtitle && <div className="sheet__subtitle">{subtitle}</div>}
              </div>
              {headerActions}
              <button type="button" className="icon-btn icon-btn--ghost icon-btn--sm" aria-label="Close" onClick={onClose}>
                <Icon name="x" size={16} />
              </button>
            </header>
          </div>
          <div className="sheet__body">{children}</div>
          {footer && <footer className="sheet__footer">{footer}</footer>}
        </div>
      </div>
    </Portal>
  );
}
