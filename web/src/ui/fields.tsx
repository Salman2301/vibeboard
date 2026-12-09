// Form controls: TextField, TextArea (autosize), Select (native), Switch, Checkbox, Field wrapper.
import { useId, useLayoutEffect, useRef, type InputHTMLAttributes, type ReactNode, type Ref, type SelectHTMLAttributes, type TextareaHTMLAttributes } from "react";
import { Icon, type IconName } from "./icons";
import { mergeRefs } from "./overlays";
import { cx } from "./util";

export interface FieldProps {
  label?: ReactNode;
  /** Help text under the control. */
  hint?: ReactNode;
  /** Error text (sets aria-invalid). */
  error?: ReactNode;
  /** Visually hide the label (still announced). */
  hideLabel?: boolean;
  /** Right side of the label row (e.g. a counter or a link). */
  labelAside?: ReactNode;
  className?: string;
}

/** Label + control + hint/error, wired with ids. `children` gets the ids to spread. */
export function Field({ label, hint, error, hideLabel, labelAside, className, children }: FieldProps & { children: (ids: { id: string; describedBy: string | undefined; invalid: boolean }) => ReactNode }) {
  const id = useId();
  const hintId = useId();
  const describedBy = error || hint ? hintId : undefined;
  return (
    <div className={cx("field", error ? "field--error" : undefined, className)}>
      {(label || labelAside) && (
        <div className={cx("field__label-row", hideLabel && "sr-only")}>
          {label && (
            <label htmlFor={id} className="field__label">
              {label}
            </label>
          )}
          {labelAside}
        </div>
      )}
      {children({ id, describedBy, invalid: !!error })}
      {(error || hint) && (
        <div id={hintId} className={error ? "field__error" : "field__hint"}>
          {error && <Icon name="warning" size={12} />}
          {error || hint}
        </div>
      )}
    </div>
  );
}

export interface TextFieldProps extends FieldProps, Omit<InputHTMLAttributes<HTMLInputElement>, "size" | "prefix"> {
  icon?: IconName;
  /** Content inside the field on the right (a button, a unit). */
  suffix?: ReactNode;
  size?: "sm" | "md" | "lg";
  mono?: boolean;
  ref?: Ref<HTMLInputElement>;
}

export function TextField({ label, hint, error, hideLabel, labelAside, className, icon, suffix, size = "md", mono, ref, ...input }: TextFieldProps) {
  return (
    <Field label={label} hint={hint} error={error} hideLabel={hideLabel} labelAside={labelAside} className={className}>
      {({ id, describedBy, invalid }) => (
        <div className={cx("input", `input--${size}`, icon && "input--has-icon", mono && "input--mono")}>
          {icon && <Icon name={icon} size={15} className="input__icon" />}
          <input ref={ref} id={input.id ?? id} aria-describedby={describedBy} aria-invalid={invalid || undefined} {...input} />
          {suffix && <span className="input__suffix">{suffix}</span>}
        </div>
      )}
    </Field>
  );
}

export interface TextAreaProps extends FieldProps, TextareaHTMLAttributes<HTMLTextAreaElement> {
  /** Grow with the content up to maxRows (default 12). */
  autosize?: boolean;
  minRows?: number;
  maxRows?: number;
  mono?: boolean;
  ref?: Ref<HTMLTextAreaElement>;
}

export function TextArea({ label, hint, error, hideLabel, labelAside, className, autosize = true, minRows = 2, maxRows = 12, mono, ref, ...ta }: TextAreaProps) {
  const inner = useRef<HTMLTextAreaElement | null>(null);
  useLayoutEffect(() => {
    const el = inner.current;
    if (!el || !autosize) return;
    const cs = getComputedStyle(el);
    const lh = parseFloat(cs.lineHeight) || 20;
    const pad = parseFloat(cs.paddingTop) + parseFloat(cs.paddingBottom) + parseFloat(cs.borderTopWidth) + parseFloat(cs.borderBottomWidth);
    el.style.height = "auto";
    const h = Math.min(Math.max(el.scrollHeight + parseFloat(cs.borderTopWidth) + parseFloat(cs.borderBottomWidth), minRows * lh + pad), maxRows * lh + pad);
    el.style.height = `${h}px`;
    el.style.overflowY = el.scrollHeight + pad > maxRows * lh + pad ? "auto" : "hidden";
  }, [ta.value, autosize, minRows, maxRows]);
  return (
    <Field label={label} hint={hint} error={error} hideLabel={hideLabel} labelAside={labelAside} className={className}>
      {({ id, describedBy, invalid }) => (
        <textarea
          ref={mergeRefs(ref, inner)}
          id={ta.id ?? id}
          rows={minRows}
          aria-describedby={describedBy}
          aria-invalid={invalid || undefined}
          className={cx("textarea", mono && "textarea--mono")}
          {...ta}
        />
      )}
    </Field>
  );
}

export interface SelectOption {
  value: string;
  label: string;
  disabled?: boolean;
}

export interface SelectProps extends FieldProps, Omit<SelectHTMLAttributes<HTMLSelectElement>, "size"> {
  options: (SelectOption | { group: string; options: SelectOption[] })[];
  size?: "sm" | "md";
  ref?: Ref<HTMLSelectElement>;
}

/** A styled native <select>: accessible and right on every phone. */
export function Select({ label, hint, error, hideLabel, labelAside, className, options, size = "md", ref, ...sel }: SelectProps) {
  return (
    <Field label={label} hint={hint} error={error} hideLabel={hideLabel} labelAside={labelAside} className={className}>
      {({ id, describedBy, invalid }) => (
        <div className={cx("select", `select--${size}`)}>
          <select ref={ref} id={sel.id ?? id} aria-describedby={describedBy} aria-invalid={invalid || undefined} {...sel}>
            {options.map((o) =>
              "group" in o ? (
                <optgroup key={o.group} label={o.group}>
                  {o.options.map((x) => (
                    <option key={x.value} value={x.value} disabled={x.disabled}>
                      {x.label}
                    </option>
                  ))}
                </optgroup>
              ) : (
                <option key={o.value} value={o.value} disabled={o.disabled}>
                  {o.label}
                </option>
              ),
            )}
          </select>
          <Icon name="chevrons-up-down" size={14} className="select__chevron" />
        </div>
      )}
    </Field>
  );
}

export interface SwitchProps {
  checked: boolean;
  onChange: (checked: boolean) => void;
  label: ReactNode;
  description?: ReactNode;
  disabled?: boolean;
  /** Visually hide the label (still announced). */
  hideLabel?: boolean;
  size?: "sm" | "md";
  className?: string;
}

export function Switch({ checked, onChange, label, description, disabled, hideLabel, size = "md", className }: SwitchProps) {
  const id = useId();
  const descId = useId();
  return (
    <div className={cx("switch-row", disabled && "is-disabled", className)}>
      <span className={cx("switch-row__text", hideLabel && "sr-only")}>
        <label htmlFor={id} className="switch-row__label">
          {label}
        </label>
        {description && (
          <span id={descId} className="switch-row__desc">
            {description}
          </span>
        )}
      </span>
      <button
        id={id}
        type="button"
        role="switch"
        aria-checked={checked}
        aria-describedby={description ? descId : undefined}
        disabled={disabled}
        className={cx("switch", `switch--${size}`, checked && "is-on")}
        onClick={() => onChange(!checked)}
      >
        <span className="switch__thumb" />
      </button>
    </div>
  );
}

export function Checkbox({ checked, onChange, label, description, disabled, className }: { checked: boolean | "mixed"; onChange: (checked: boolean) => void; label: ReactNode; description?: ReactNode; disabled?: boolean; className?: string }) {
  const ref = useRef<HTMLInputElement>(null);
  useLayoutEffect(() => {
    if (ref.current) ref.current.indeterminate = checked === "mixed";
  }, [checked]);
  return (
    <label className={cx("checkbox", disabled && "is-disabled", className)}>
      <input ref={ref} type="checkbox" checked={checked === true} disabled={disabled} onChange={(e) => onChange(e.target.checked)} />
      <span className="checkbox__box" aria-hidden="true">
        <Icon name={checked === "mixed" ? "minus" : "check"} size={12} stroke={3} />
      </span>
      <span className="checkbox__text">
        <span className="checkbox__label">{label}</span>
        {description && <span className="checkbox__desc">{description}</span>}
      </span>
    </label>
  );
}
