// Pick a T3 model: provider → model → variant options (select options and boolean toggles),
// or "T3 default". Controlled: value / onChange with a ModelSelection (null = T3 default).
import type { ModelCatalog, ModelOptionDescriptor, ModelSelection } from "../../../src/shared/types";
import { Icon } from "./icons";
import { ModelBadge, ProviderGlyph, findModel, modelLabel } from "./identity";
import { Popover, type Placement } from "./overlays";
import { Switch } from "./fields";
import { Segmented } from "./Tabs";
import { cx } from "./util";

export interface ModelPickerProps {
  value: ModelSelection | null;
  onChange: (value: ModelSelection | null) => void;
  catalog: ModelCatalog | null;
  /** Offer "T3 default" (value null). Default true. */
  allowDefault?: boolean;
  defaultLabel?: string;
  /** Accessible label of the trigger. */
  label?: string;
  size?: "sm" | "md";
  disabled?: boolean;
  placement?: Placement;
  className?: string;
}

function defaultOptions(opts: ModelOptionDescriptor[]): ModelSelection["options"] {
  const out: NonNullable<ModelSelection["options"]> = [];
  for (const o of opts) {
    if (o.type === "boolean") out.push({ id: o.id, value: typeof o.currentValue === "boolean" ? o.currentValue : false });
    else {
      const def = o.options?.find((c) => c.isDefault) ?? o.options?.[0];
      const cur = typeof o.currentValue === "string" ? o.currentValue : def?.id;
      if (cur) out.push({ id: o.id, value: cur });
    }
  }
  return out;
}

function optionValue(sel: ModelSelection, id: string): string | boolean | undefined {
  return sel.options?.find((o) => o.id === id)?.value;
}

function withOption(sel: ModelSelection, id: string, value: string | boolean): ModelSelection {
  const rest = (sel.options ?? []).filter((o) => o.id !== id);
  return { ...sel, options: [...rest, { id, value }] };
}

export function ModelPicker({ value, onChange, catalog, allowDefault = true, defaultLabel = "T3 default", label = "Model", size = "md", disabled, placement = "bottom-start", className }: ModelPickerProps) {
  const current = findModel(catalog, value);
  return (
    <Popover
      title={label}
      placement={placement}
      width={340}
      trigger={(p, { open }) => (
        <button {...p} type="button" disabled={disabled} className={cx("btn btn--secondary", `btn--${size}`, "model-picker__trigger", open && "is-pressed", className)} aria-label={`${label}: ${modelLabel(value, catalog, defaultLabel)}`}>
          <ModelBadge selection={value} catalog={catalog} size={size === "md" ? "md" : "sm"} label={value ? undefined : defaultLabel} driver={value ? undefined : null} />
          <Icon name="chevron-down" size={14} className="btn__icon" />
        </button>
      )}
    >
      {(close) => (
        <div className="model-picker" role="group" aria-label={label}>
          {!catalog && <div className="model-picker__empty">Connect T3 to choose a model. Until then, T3's default is used.</div>}
          {allowDefault && (
            <button
              type="button"
              role="menuitemradio"
              aria-checked={value === null}
              className={cx("model-picker__row", value === null && "is-selected")}
              onClick={() => {
                onChange(null);
                close();
              }}
            >
              <span className="model-picker__radio" aria-hidden="true" />
              <Icon name="sparkle" size={14} />
              <span className="model-picker__name">{defaultLabel}</span>
              <span className="model-picker__meta">whatever T3 uses</span>
            </button>
          )}
          {catalog?.providers.map((prov) => (
            <div key={prov.instanceId} className={cx("model-picker__group", (!prov.enabled || !prov.available) && "is-disabled")}>
              <div className="model-picker__provider">
                <ProviderGlyph driver={prov.driver} size={13} />
                <span>{prov.displayName}</span>
                {!prov.available && <span className="model-picker__meta">unavailable</span>}
                {prov.available && !prov.enabled && <span className="model-picker__meta">disabled in T3</span>}
              </div>
              {prov.models.map((m) => {
                const selected = value?.instanceId === prov.instanceId && value.model === m.slug;
                return (
                  <div key={m.slug} className={cx("model-picker__model", selected && "is-selected")}>
                    <button
                      type="button"
                      role="menuitemradio"
                      aria-checked={selected}
                      disabled={!prov.enabled || !prov.available}
                      className={cx("model-picker__row", selected && "is-selected")}
                      onClick={() => {
                        if (!selected) onChange({ instanceId: prov.instanceId, model: m.slug, options: defaultOptions(m.options) });
                        if (m.options.length === 0) close();
                      }}
                    >
                      <span className="model-picker__radio" aria-hidden="true" />
                      <span className="model-picker__name">{m.name}</span>
                      {m.isDefault && <span className="model-picker__meta">default</span>}
                    </button>
                    {selected && value && m.options.length > 0 && (
                      <div className="model-picker__options">
                        {m.options.map((o) =>
                          o.type === "boolean" ? (
                            <Switch key={o.id} size="sm" label={o.label} checked={optionValue(value, o.id) === true} onChange={(v) => onChange(withOption(value, o.id, v))} />
                          ) : (
                            <div key={o.id} className="model-picker__option">
                              <span className="model-picker__option-label">{o.label}</span>
                              {(o.options?.length ?? 0) <= 4 ? (
                                <Segmented
                                  size="sm"
                                  label={o.label}
                                  value={String(optionValue(value, o.id) ?? "")}
                                  items={(o.options ?? []).map((c) => ({ id: c.id, label: c.label, title: c.description }))}
                                  onChange={(id) => onChange(withOption(value, o.id, id))}
                                />
                              ) : (
                                <div className="model-picker__chips" role="radiogroup" aria-label={o.label}>
                                  {(o.options ?? []).map((c) => {
                                    const on = optionValue(value, o.id) === c.id;
                                    return (
                                      <button key={c.id} type="button" role="radio" aria-checked={on} title={c.description} className={cx("model-picker__chip", on && "is-on")} onClick={() => onChange(withOption(value, o.id, c.id))}>
                                        {c.label}
                                      </button>
                                    );
                                  })}
                                </div>
                              )}
                            </div>
                          ),
                        )}
                      </div>
                    )}
                  </div>
                );
              })}
            </div>
          ))}
          {current && (
            <div className="model-picker__footer">
              <ModelBadge selection={value} catalog={catalog} />
              <button type="button" className="btn btn--primary btn--sm" onClick={close}>
                <span className="btn__label">Done</span>
              </button>
            </div>
          )}
        </div>
      )}
    </Popover>
  );
}
