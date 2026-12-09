// The capture key: what a shot's pixels depend on besides the app (the capture runtime, the device preset,
// the hide list, the full-page cap). Ingest stores it on the shot; a recapture under another key is a new
// version, never "flaky" (the app's inputs did not change, the way it was photographed did).
import { sha256 } from "../core/util.ts";

/** The capture pipeline of today's shot() helper: the repo's own copy takes the screenshot as it is. */
export const LEGACY_RUNTIME = 1;

export interface CaptureSettings {
  /** Version of the pipeline that took the screenshot (LEGACY_RUNTIME: the repo's shot() helper alone). */
  runtime: number;
  /** The device preset the page was shown at, as configured (viewport, scale, mobile, touch); null = the browser project's own. */
  device?: Record<string, unknown> | null;
  /** Selectors hidden in the capture; order and repeats do not matter. */
  hide?: readonly string[];
  /** Full-page cap in screen heights; null = uncapped. */
  maxScreens?: number | null;
}

/** JSON with object keys sorted, so equal settings always hash the same. */
function canonical(value: unknown): string {
  if (Array.isArray(value)) return `[${value.map(canonical).join(",")}]`;
  if (value && typeof value === "object") {
    const entries = Object.entries(value as Record<string, unknown>).filter(([, v]) => v !== undefined);
    return `{${entries.sort(([a], [b]) => (a < b ? -1 : a > b ? 1 : 0)).map(([k, v]) => `${JSON.stringify(k)}:${canonical(v)}`).join(",")}}`;
  }
  return JSON.stringify(value ?? null);
}

/**
 * The key of a shot taken with these settings. null for the legacy pipeline with nothing configured: that is
 * what every shot before capture keys was taken with (their column is NULL), so they keep matching.
 */
export function captureKey(settings: CaptureSettings): string | null {
  const hide = [...new Set((settings.hide ?? []).map((s) => s.trim()).filter(Boolean))].sort();
  const device = settings.device ?? null;
  const maxScreens = settings.maxScreens ?? null;
  if (settings.runtime <= LEGACY_RUNTIME && device === null && hide.length === 0 && maxScreens === null) return null;
  return sha256(canonical({ runtime: settings.runtime, device, hide, maxScreens })).slice(0, 16);
}

/** Whether two shots were taken with the same capture settings (null = legacy, which only matches legacy). */
export function sameCaptureKey(a: string | null | undefined, b: string | null | undefined): boolean {
  return (a ?? null) === (b ?? null);
}
