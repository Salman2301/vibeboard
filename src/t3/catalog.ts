// T3's provider/model catalog (server.getConfig) and "Claude Opus 5.5 · High" labels.
import type { ModelCatalog, ModelOptionDescriptor, ModelOptionValue, ModelSelection } from "../shared/types.ts";
import type { WireModelSelection, WireServerProvider, WireServerSettings } from "./wire.ts";

export function catalogFromProviders(providers: WireServerProvider[], fetchedAt: string): ModelCatalog {
  return {
    providers: providers.map((p) => ({
      instanceId: p.instanceId,
      displayName: p.displayName ?? p.instanceId,
      driver: p.driver,
      enabled: p.enabled,
      available: p.enabled && p.installed && p.availability !== "unavailable" && p.status !== "error" && p.status !== "disabled",
      models: p.models.map((m) => ({
        slug: m.slug,
        name: m.name,
        isDefault: m.isDefault === true,
        options: (m.capabilities?.optionDescriptors ?? []).map(toDescriptor),
      })),
    })),
    fetchedAt,
  };
}

function toDescriptor(d: NonNullable<NonNullable<WireServerProvider["models"][number]["capabilities"]>["optionDescriptors"]>[number]): ModelOptionDescriptor {
  const descriptor: ModelOptionDescriptor = { id: d.id, label: d.label, type: d.type };
  if (d.type === "select") descriptor.options = (d.options ?? []).map((o) => ({ id: o.id, label: o.label, ...(o.description ? { description: o.description } : {}), ...(o.isDefault ? { isDefault: true } : {}) }));
  if (d.currentValue !== undefined) descriptor.currentValue = d.currentValue;
  return descriptor;
}

/**
 * Normalize a selection from T3 data: `{provider, model}` (legacy) or an options object
 * (`{effort:"high"}`) become the canonical `{instanceId, model, options:[{id,value}]}`.
 */
export function normalizeSelection(raw: unknown): ModelSelection | null {
  if (!raw || typeof raw !== "object") return null;
  const r = raw as Record<string, unknown>;
  const instanceId = typeof r.instanceId === "string" ? r.instanceId : typeof r.provider === "string" ? r.provider : null;
  if (!instanceId || typeof r.model !== "string" || !r.model) return null;
  const selection: ModelSelection = { instanceId, model: r.model };
  const options = normalizeOptions(r.options);
  if (options) selection.options = options;
  return selection;
}

function normalizeOptions(raw: unknown): ModelOptionValue[] | null {
  if (Array.isArray(raw)) {
    return raw.filter((o): o is ModelOptionValue => !!o && typeof o.id === "string" && (typeof o.value === "string" || typeof o.value === "boolean"));
  }
  if (raw && typeof raw === "object") {
    const out: ModelOptionValue[] = [];
    for (const [id, value] of Object.entries(raw as Record<string, unknown>)) {
      if (typeof value === "string" && value.trim()) out.push({ id, value: value.trim() });
      else if (typeof value === "boolean") out.push({ id, value });
    }
    return out;
  }
  return null;
}

/** The wire form T3 expects (options omitted when there are none). */
export function toWireSelection(sel: ModelSelection): WireModelSelection {
  const wire: WireModelSelection = { instanceId: sel.instanceId, model: sel.model };
  if (sel.options && sel.options.length > 0) wire.options = sel.options.map((o) => ({ id: o.id, value: o.value }));
  return wire;
}

/**
 * "Claude Opus 5.5 · High · Fast": the model's name, then per option descriptor (in T3's order) the chosen
 * choice's label — the selection's value, else the descriptor's current value, else the default choice;
 * booleans show their label only when on. Without a catalog entry, falls back to the raw ids.
 */
export function modelLabel(catalog: ModelCatalog | null, sel: ModelSelection | null): string | null {
  if (!sel) return null;
  const provider = catalog?.providers.find((p) => p.instanceId === sel.instanceId);
  const model = provider?.models.find((m) => m.slug === sel.model);
  const chosen = new Map((sel.options ?? []).map((o) => [o.id, o.value]));
  if (!model) {
    const raw = (sel.options ?? []).filter((o) => o.value !== false).map((o) => (o.value === true ? o.id : String(o.value)));
    return [sel.model, ...raw].join(" · ");
  }
  const parts = [model.name];
  for (const descriptor of model.options) {
    const value = chosen.has(descriptor.id) ? chosen.get(descriptor.id) : descriptor.currentValue;
    if (descriptor.type === "boolean") {
      if (value === true) parts.push(descriptor.label);
      continue;
    }
    const choices = descriptor.options ?? [];
    const choice = (typeof value === "string" ? choices.find((c) => c.id === value) : undefined) ?? (value === undefined ? choices.find((c) => c.isDefault) : undefined);
    if (choice) parts.push(choice.label);
    else if (typeof value === "string") parts.push(value);
  }
  return parts.join(" · ");
}

function usable(catalog: ModelCatalog | null, sel: ModelSelection | null | undefined): sel is ModelSelection {
  if (!sel) return false;
  if (!catalog) return true;
  const provider = catalog.providers.find((p) => p.instanceId === sel.instanceId);
  return !!provider && provider.enabled;
}

/**
 * The model a new thread gets when the caller has no preference: vibeboard's own setting, then the T3 project's
 * default, then T3's per-project and global settings, then the first usable provider's default model.
 */
export function pickDefaultModel(input: {
  override: ModelSelection | null | undefined;
  catalog: ModelCatalog | null;
  settings: WireServerSettings | null;
  projectDefault?: unknown;
  t3ProjectId?: string | null;
}): ModelSelection | null {
  const candidates: unknown[] = [input.override, input.projectDefault];
  if (input.t3ProjectId) candidates.push(input.settings?.projectSettingsOverrides?.[input.t3ProjectId]?.defaultModelSelection);
  candidates.push(input.settings?.defaultModelSelection);
  for (const candidate of candidates) {
    const sel = candidate && typeof candidate === "object" ? normalizeSelection(candidate) : null;
    if (usable(input.catalog, sel)) return sel;
  }
  const providers = input.catalog?.providers ?? [];
  const provider = providers.find((p) => p.available && p.models.length > 0) ?? providers.find((p) => p.enabled && p.models.length > 0);
  if (!provider) return null;
  const model = provider.models.find((m) => m.isDefault) ?? provider.models[0];
  return { instanceId: provider.instanceId, model: model.slug };
}
