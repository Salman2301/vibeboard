// Settings plumbing: optimistic saves with a "Saved" indicator, and the row/card layout.
import { useSyncExternalStore, type ReactNode } from "react";
import type { Settings } from "../../../../src/shared/types";
import { api, errorMessage } from "../../api";
import { getState, useAppStore } from "../../state";
import { Icon, Spinner, cx, toast } from "../../ui";

// ---------------------------------------------------------------- save status

type SaveStatus = { status: "idle" | "saving" | "saved" | "error"; at: number };
let save: SaveStatus = { status: "idle", at: 0 };
const subs = new Set<() => void>();
function setSave(s: SaveStatus) {
  save = s;
  subs.forEach((f) => f());
}
export function useSaveStatus(): SaveStatus {
  return useSyncExternalStore(
    (f) => {
      subs.add(f);
      return () => subs.delete(f);
    },
    () => save,
  );
}

function isObj(v: unknown): v is Record<string, unknown> {
  return typeof v === "object" && v !== null && !Array.isArray(v);
}
function deepMerge<T>(base: T, patch: unknown): T {
  if (!isObj(base) || !isObj(patch)) return patch as T;
  const out: Record<string, unknown> = { ...base };
  for (const [k, v] of Object.entries(patch)) out[k] = isObj(v) && isObj(out[k]) ? deepMerge(out[k], v) : v;
  return out as T;
}

export type SettingsPatch = { [K in keyof Settings]?: Partial<Settings[K]> };

let inflight = 0;
let hideTimer: ReturnType<typeof setTimeout> | null = null;

/** Save a settings patch: applied at once (optimistic), rolled back with a toast on failure. */
export async function saveSettings(patch: SettingsPatch): Promise<boolean> {
  const before = getState().settings;
  if (before) useAppStore.setState({ settings: deepMerge(before, patch) });
  inflight++;
  setSave({ status: "saving", at: Date.now() });
  try {
    const next = await api.updateSettings(patch);
    useAppStore.setState({ settings: next });
    if (--inflight === 0) setSave({ status: "saved", at: Date.now() });
    if (hideTimer) clearTimeout(hideTimer);
    hideTimer = setTimeout(() => inflight === 0 && setSave({ status: "idle", at: Date.now() }), 2400);
    return true;
  } catch (err) {
    inflight = Math.max(0, inflight - 1);
    if (before) useAppStore.setState({ settings: before });
    setSave({ status: "error", at: Date.now() });
    toast.error("Couldn't save the setting", errorMessage(err));
    return false;
  }
}

export function SavedIndicator() {
  const s = useSaveStatus();
  return (
    <span className={cx("saved", s.status === "saved" && "saved--ok", s.status === "idle" && "is-hidden")} role="status" aria-live="polite">
      {s.status === "saving" ? (
        <>
          <Spinner size={12} /> Saving…
        </>
      ) : s.status === "saved" ? (
        <>
          <Icon name="check" size={13} stroke={2.4} /> Saved
        </>
      ) : s.status === "error" ? (
        <>
          <Icon name="warning" size={13} /> Not saved
        </>
      ) : (
        "Saved"
      )}
    </span>
  );
}

// ---------------------------------------------------------------- layout

export function SetCard({ title, description, actions, children, className, id }: { title?: ReactNode; description?: ReactNode; actions?: ReactNode; children?: ReactNode; className?: string; id?: string }) {
  return (
    <section className={cx("set-card", className)} aria-labelledby={id ? `${id}-t` : undefined}>
      {(title || actions) && (
        <header className="set-card__head">
          <div className="set-card__id">
            {title && (
              <h3 className="set-card__title" id={id ? `${id}-t` : undefined}>
                {title}
              </h3>
            )}
            {description && <p className="set-card__desc">{description}</p>}
          </div>
          {actions && <div className="set-card__actions">{actions}</div>}
        </header>
      )}
      {children}
    </section>
  );
}

/** One setting: label + description on the left, the control on the right. */
export function SetRow({ label, description, children, htmlFor, stack }: { label: ReactNode; description?: ReactNode; children: ReactNode; htmlFor?: string; stack?: boolean }) {
  return (
    <div className={cx("set-row", stack && "set-row--stack")}>
      <div className="set-row__text">
        {htmlFor ? (
          <label className="set-row__label" htmlFor={htmlFor}>
            {label}
          </label>
        ) : (
          <span className="set-row__label">{label}</span>
        )}
        {description && <span className="set-row__desc">{description}</span>}
      </div>
      <div className="set-row__control">{children}</div>
    </div>
  );
}

/** A number input that saves on blur / Enter, clamped. */
export function NumberSetting({ id, value, min, max, step = 1, suffix, onSave, label }: { id: string; value: number; min: number; max: number; step?: number; suffix?: string; onSave: (n: number) => void; label: string }) {
  return (
    <span className="input input--sm num-setting">
      <input
        id={id}
        key={value}
        className="num-setting__input"
        type="number"
        inputMode="decimal"
        min={min}
        max={max}
        step={step}
        defaultValue={value}
        aria-label={label}
        onBlur={(e) => {
          const n = Math.min(max, Math.max(min, Number(e.currentTarget.value)));
          if (!Number.isFinite(n)) {
            e.currentTarget.value = String(value);
            return;
          }
          e.currentTarget.value = String(n);
          if (n !== value) onSave(n);
        }}
        onKeyDown={(e) => {
          if (e.key === "Enter") e.currentTarget.blur();
        }}
      />
      {suffix && <span className="input__suffix num-setting__suffix">{suffix}</span>}
    </span>
  );
}
