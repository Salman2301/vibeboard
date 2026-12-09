// Mount once (the shell does). Renders the toast queue bottom-right (top on phones).
import { useEffect, useRef, useState } from "react";
import { useStore } from "zustand";
import { Icon, type IconName } from "./icons";
import { Portal } from "./layers";
import { dismissToast, toastStore, type Toast } from "./toast";
import { cx } from "./util";

const ICON: Record<Toast["tone"], IconName> = {
  neutral: "info",
  success: "check-circle",
  error: "error",
  warning: "warning",
  agent: "sparkle",
  try: "layers",
};

function ToastItem({ t }: { t: Toast }) {
  const [paused, setPaused] = useState(false);
  const [leaving, setLeaving] = useState(false);
  const remaining = useRef(t.duration);
  const startedAt = useRef(Date.now());

  useEffect(() => {
    if (t.duration === 0 || paused) return;
    startedAt.current = Date.now();
    const timer = setTimeout(() => setLeaving(true), remaining.current);
    return () => {
      clearTimeout(timer);
      remaining.current -= Date.now() - startedAt.current;
    };
  }, [paused, t.duration]);

  useEffect(() => {
    if (!leaving) return;
    const reduce = window.matchMedia("(prefers-reduced-motion: reduce)").matches;
    const timer = setTimeout(() => dismissToast(t.id), reduce ? 0 : 160);
    return () => clearTimeout(timer);
  }, [leaving, t.id]);

  return (
    <div
      className={cx("toast", `toast--${t.tone}`)}
      data-state={leaving ? "closing" : "open"}
      role={t.tone === "error" ? "alert" : "status"}
      onPointerEnter={() => setPaused(true)}
      onPointerLeave={() => setPaused(false)}
      onFocus={() => setPaused(true)}
      onBlur={() => setPaused(false)}
    >
      <Icon name={ICON[t.tone]} size={16} className="toast__icon" />
      <div className="toast__content">
        <div className="toast__title">{t.title}</div>
        {t.body && <div className="toast__body">{t.body}</div>}
      </div>
      {t.action && (
        <button
          type="button"
          className="btn btn--secondary btn--sm toast__action"
          onClick={() => {
            t.action?.onClick();
            setLeaving(true);
          }}
        >
          <span className="btn__label">{t.action.label}</span>
        </button>
      )}
      <button type="button" className="icon-btn icon-btn--ghost icon-btn--sm toast__close" aria-label="Dismiss" onClick={() => setLeaving(true)}>
        <Icon name="x" size={14} />
      </button>
    </div>
  );
}

export function Toaster() {
  const toasts = useStore(toastStore, (s) => s.toasts);
  return (
    <Portal>
      <div className="toaster" aria-live="polite" aria-relevant="additions">
        {toasts.map((t) => (
          <ToastItem key={t.id} t={t} />
        ))}
      </div>
    </Portal>
  );
}
