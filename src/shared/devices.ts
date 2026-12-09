// Capture devices: the screen sizes a Playwright app's flows run at (apps.<id>.devices). The presets are
// Playwright's Chromium devices without their userAgent (repos set their own to get past "HeadlessChrome"
// blocks) or browser type (the repo's project keeps its browser). An app's first device is its primary:
// its shots are stored with device "" and keep the history from before devices.
import type { AppConfig, CustomDevice } from "./config.ts";

/** A device as the runner applies it (Playwright `use` options) and as a shot's capture key records it. */
export interface CaptureDevice {
  id: string;
  viewport: { width: number; height: number };
  deviceScaleFactor: number;
  isMobile: boolean;
  hasTouch: boolean;
}

/** Board order, widest first: desktop → tablet → mobile. */
export const DEVICE_PRESETS: readonly CaptureDevice[] = [
  // Playwright "Desktop Chrome".
  { id: "desktop", viewport: { width: 1280, height: 720 }, deviceScaleFactor: 1, isMobile: false, hasTouch: false },
  // "Nexus 10": wide enough for the usual 768 px tablet breakpoint (Galaxy Tab S4/S9 are not).
  { id: "tablet", viewport: { width: 800, height: 1280 }, deviceScaleFactor: 2, isMobile: true, hasTouch: true },
  // "Pixel 7".
  { id: "mobile", viewport: { width: 412, height: 839 }, deviceScaleFactor: 2.625, isMobile: true, hasTouch: true },
];

export const PRESET_IDS: readonly string[] = DEVICE_PRESETS.map((d) => d.id);

/** Device ids: lower-case letters, digits and "-", starting with a letter (never "", the stored primary). */
export const DEVICE_ID = /^[a-z][a-z0-9-]{0,31}$/;

/** The stored device of a shot taken on the primary device. */
export const PRIMARY = "";

function fromConfig(entry: string | CustomDevice): CaptureDevice | null {
  if (typeof entry === "string") return DEVICE_PRESETS.find((d) => d.id === entry) ?? null;
  return {
    id: entry.id,
    viewport: { width: entry.viewport.width, height: entry.viewport.height },
    deviceScaleFactor: entry.deviceScaleFactor ?? 1,
    isMobile: entry.isMobile ?? false,
    hasTouch: entry.hasTouch ?? false,
  };
}

/**
 * The app's capture devices, primary first; null when it names none (one device and the repo's own
 * browser settings, as before devices). Unknown entries are skipped (the config validation reports them).
 */
export function appDevices(app: Pick<AppConfig, "devices">): CaptureDevice[] | null {
  if (!Array.isArray(app.devices) || !app.devices.length) return null;
  const out: CaptureDevice[] = [];
  for (const entry of app.devices) {
    const device = fromConfig(entry);
    if (device && !out.some((d) => d.id === device.id)) out.push(device);
  }
  return out.length ? out : null;
}

/**
 * The ids a request may name for an app: its devices, or "desktop" for a Playwright app that names none (its
 * one device). Other runners have none.
 */
export function deviceIdsOf(app: Pick<AppConfig, "devices" | "runner">): string[] {
  const devices = appDevices(app);
  if (devices) return devices.map((d) => d.id);
  return app.runner === "playwright" ? ["desktop"] : [];
}

/** How a shot taken on device `id` is stored: "" for the app's primary device (or an app without devices). */
export function storedDevice(app: Pick<AppConfig, "devices">, id: string | null | undefined): string {
  const devices = appDevices(app);
  if (!id || !devices || devices[0].id === id) return PRIMARY;
  return id;
}

/**
 * A stored device as people and agents name it: its id ("mobile"), or the app's first device for "" ("desktop").
 * Null for the primary device of an app without devices: it has one device, so there is nothing to name.
 */
export function deviceName(app: Pick<AppConfig, "devices"> | null | undefined, stored: string | null | undefined): string | null {
  if (stored) return stored;
  return (app && appDevices(app)?.[0]?.id) || null;
}

/**
 * The stored device a request names ("desktop", "mobile"): "" for the app's primary device. A device the config
 * no longer lists still finds its old shots; null for anything that is not a device id.
 */
export function resolveDevice(app: Pick<AppConfig, "devices" | "runner"> | null | undefined, id: string): string | null {
  const name = id.trim().toLowerCase();
  if (app && deviceIdsOf(app).includes(name)) return storedDevice(app, name);
  return DEVICE_ID.test(name) ? name : null;
}
