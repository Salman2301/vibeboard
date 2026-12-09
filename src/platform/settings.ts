// Machine-wide settings: built-in defaults plus the owner's overrides (kv row "settings").
// Only overrides are stored, so improved defaults reach everyone who never changed a value.
import type { DatabaseSync } from "node:sqlite";
import { HttpError, type DeepPartial, type EventBus, type SettingsService } from "../core/context.ts";
import { now, parseJson, toJson } from "../core/util.ts";
import { PLATFORMS, type Settings } from "../shared/types.ts";

export const SETTINGS_KEY = "settings";

export function defaultSettings(): Settings {
  return {
    t3: { baseUrl: "http://127.0.0.1:3773", defaultModel: null, runtimeMode: null, taskMode: "worktree", captureOnTurnEnd: true, autoHeal: true, maxHealAttempts: 2, captureScope: "screen" },
    git: { applyMode: "ask", pushPolicy: "ask", cleanupGraceHours: 24, keepTryRefsDays: 30, autoRecaptureOnCommit: true, autoCaptureUncommitted: false, boardPush: false, recaptureOnSave: false },
    tables: { idleMin: 10, maxPerPlatform: {} },
    devServers: { idleMin: 10, maxWarm: 4 },
    diff: { threshold: 0.1, minChangedPercent: 0.1 },
    notifications: { browser: true, macos: false },
    share: { tunnel: "none", zrokShareName: null, autoSendApproved: false },
    ui: { theme: "system" },
    open: { idleMinutes: 30 },
    stations: { enabled: true, max: 4, autoPark: true, keepStackWarm: true },
  };
}

type Check = (value: unknown, path: string) => void;

const fail = (path: string, expected: string): never => {
  throw new HttpError(400, `Setting ${path} must be ${expected}.`, "bad_setting");
};
const oneOf =
  (...values: (string | null)[]): Check =>
  (v, path) => {
    if (!values.includes(v as string | null)) fail(path, values.map((x) => (x === null ? "null" : `"${x}"`)).join(" | "));
  };
const bool: Check = (v, path) => {
  if (typeof v !== "boolean") fail(path, "true or false");
};
const number =
  (min: number, max: number, integer = false): Check =>
  (v, path) => {
    if (typeof v !== "number" || !Number.isFinite(v) || v < min || v > max || (integer && !Number.isInteger(v))) {
      fail(path, `${integer ? "an integer" : "a number"} from ${min} to ${max}`);
    }
  };
const httpUrl: Check = (v, path) => {
  let ok = false;
  try {
    ok = typeof v === "string" && /^https?:$/.test(new URL(v).protocol);
  } catch {}
  if (!ok) fail(path, "an http(s) URL");
};
const shareName: Check = (v, path) => {
  if (v !== null && (typeof v !== "string" || !/^[a-z0-9][a-z0-9-]{0,62}$/i.test(v))) fail(path, "null or a zrok share name (letters, digits, dashes)");
};
const modelSelection: Check = (v, path) => {
  if (v === null) return;
  const m = v as { instanceId?: unknown; model?: unknown; options?: unknown };
  const optionsOk = m?.options === undefined || (Array.isArray(m.options) && m.options.every((o) => o && typeof o.id === "string" && ["string", "boolean"].includes(typeof o.value)));
  if (!m || typeof m !== "object" || typeof m.instanceId !== "string" || typeof m.model !== "string" || !optionsOk) {
    fail(path, "null or {instanceId, model, options?}");
  }
};
const perPlatform: Check = (v, path) => {
  if (!isPlainObject(v)) fail(path, "an object keyed by platform");
  for (const [key, value] of Object.entries(v as object)) {
    if (!PLATFORMS.includes(key as never)) fail(`${path}.${key}`, `one of ${PLATFORMS.join(", ")}`);
    if (value !== null) number(0, 64, true)(value, `${path}.${key}`);
  }
};

/** Leaf validators by path. Values at these paths are replaced whole, never merged. */
const LEAVES: Record<string, Check> = {
  "t3.baseUrl": httpUrl,
  "t3.defaultModel": modelSelection,
  "t3.runtimeMode": oneOf("approval-required", "auto-accept-edits", "auto", "full-access", null),
  "t3.taskMode": oneOf("worktree", "root"),
  "t3.captureOnTurnEnd": bool,
  "t3.autoHeal": bool,
  "t3.maxHealAttempts": number(0, 10, true),
  "t3.captureScope": oneOf("screen", "app"),
  "git.applyMode": oneOf("merge", "pr", "ask"),
  "git.pushPolicy": oneOf("ask", "always", "never"),
  "git.cleanupGraceHours": number(0, 24 * 365),
  "git.keepTryRefsDays": number(0, 3650),
  "git.autoRecaptureOnCommit": bool,
  "git.autoCaptureUncommitted": bool,
  "git.boardPush": bool,
  "git.recaptureOnSave": bool,
  "tables.idleMin": number(1, 24 * 60),
  "devServers.idleMin": number(1, 24 * 60),
  "devServers.maxWarm": number(0, 64, true),
  "diff.threshold": number(0, 1),
  "diff.minChangedPercent": number(0, 100),
  "notifications.browser": bool,
  "notifications.macos": bool,
  "share.tunnel": oneOf("zrok", "cloudflared", "tailscale", "none"),
  "share.zrokShareName": shareName,
  "share.autoSendApproved": bool,
  "ui.theme": oneOf("light", "dark", "system"),
  "open.idleMinutes": number(1, 24 * 60),
  "stations.enabled": bool,
  "stations.max": number(1, 6, true),
  "stations.autoPark": bool,
  "stations.keepStackWarm": bool,
};
/** Records merged key by key; a null value removes the key. */
const RECORDS: Record<string, Check> = { "tables.maxPerPlatform": perPlatform };

export function isPlainObject(v: unknown): v is Record<string, unknown> {
  return typeof v === "object" && v !== null && !Array.isArray(v) && Object.getPrototypeOf(v) === Object.prototype;
}

/** Validates `patch` against the settings shape; throws HttpError(400) naming the bad path. */
export function validatePatch(patch: unknown, prefix = ""): void {
  if (!isPlainObject(patch)) fail(prefix || "the patch", "an object");
  const defaults = defaultSettings() as unknown as Record<string, unknown>;
  const group = prefix ? (getPath(defaults, prefix) as Record<string, unknown>) : defaults;
  for (const [key, value] of Object.entries(patch as Record<string, unknown>)) {
    const path = prefix ? `${prefix}.${key}` : key;
    if (value === undefined) continue;
    if (LEAVES[path]) LEAVES[path](value, path);
    else if (RECORDS[path]) RECORDS[path](value, path);
    else if (group && key in group && isPlainObject(group[key])) validatePatch(value, path);
    else throw new HttpError(400, `Unknown setting ${path}.`, "unknown_setting");
  }
}

/** Deep merge for settings: plain objects merge, leaves replace, undefined is ignored, null in a record deletes. */
export function mergeSettings<T>(base: T, patch: unknown, prefix = ""): T {
  if (!isPlainObject(patch)) return base;
  const out: Record<string, unknown> = isPlainObject(base) ? { ...base } : {};
  for (const [key, value] of Object.entries(patch)) {
    const path = prefix ? `${prefix}.${key}` : key;
    if (value === undefined) continue;
    if (RECORDS[prefix] && value === null) delete out[key];
    else if (LEAVES[path] || !isPlainObject(value)) out[key] = value;
    else out[key] = mergeSettings(out[key], value, path);
  }
  return out as T;
}

function getPath(obj: Record<string, unknown>, path: string): unknown {
  return path.split(".").reduce<unknown>((o, k) => (isPlainObject(o) ? o[k] : undefined), obj);
}

export class SettingsStore implements SettingsService {
  #db: DatabaseSync;
  #bus: EventBus;
  #cache: Settings | null = null;

  constructor(db: DatabaseSync, bus: EventBus) {
    this.#db = db;
    this.#bus = bus;
  }

  get(): Settings {
    this.#cache ??= mergeSettings(defaultSettings(), this.#overrides());
    return structuredClone(this.#cache);
  }

  update(patch: DeepPartial<Settings>): Settings {
    validatePatch(patch);
    const overrides = mergeSettings(this.#overrides(), patch);
    const settings = mergeSettings(defaultSettings(), overrides);
    this.#db
      .prepare("INSERT INTO kv (key, value, updated_at) VALUES (?, ?, ?) ON CONFLICT(key) DO UPDATE SET value = excluded.value, updated_at = excluded.updated_at")
      .run(SETTINGS_KEY, toJson(overrides), now());
    this.#cache = settings;
    this.#bus.emit({ type: "settings.changed", settings: structuredClone(settings) });
    return structuredClone(settings);
  }

  #overrides(): Record<string, unknown> {
    const row = this.#db.prepare("SELECT value FROM kv WHERE key = ?").get(SETTINGS_KEY) as { value: string } | undefined;
    const stored = parseJson<unknown>(row?.value, {});
    if (!isPlainObject(stored)) return {};
    // Drop anything a newer or older vibeboard stored that this version does not understand.
    return pruneUnknown(stored, "");
  }
}

function pruneUnknown(stored: Record<string, unknown>, prefix: string): Record<string, unknown> {
  const defaults = defaultSettings() as unknown as Record<string, unknown>;
  const out: Record<string, unknown> = {};
  for (const [key, value] of Object.entries(stored)) {
    const path = prefix ? `${prefix}.${key}` : key;
    try {
      validatePatch({ [key]: value }, prefix);
      out[key] = value;
    } catch {
      const isGroup = !LEAVES[path] && !RECORDS[path] && isPlainObject(getPath(defaults, path));
      if (isGroup && isPlainObject(value)) out[key] = pruneUnknown(value, path);
    }
  }
  return out;
}
