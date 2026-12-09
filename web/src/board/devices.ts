// Capture devices on the board: which devices it shows (?devices=desktop,mobile), always in the order
// desktop → tablet → mobile, which device columns a card of an app gets, and how a configured device id
// ("desktop") maps to the stored one ("" = the app's primary device). Without ?devices= every app shows its
// primary device only, as before devices. A stored device may be a role variant's key ("@member",
// "tablet@member": src/shared/variants.ts): labels name the role ("Tablet · as member") and anything about the
// device itself reads its device part. Pure (no DOM, no React): test/unit/web/devices.test.ts.
import { PRESET_IDS } from "../../../src/shared/devices.ts";
import { deviceOf, parseVariant, variantKey } from "../../../src/shared/variants.ts";
import type { AppInfo, BoardScreen, ScreenDevice, Shot } from "../../../src/shared/types.ts";

export type DeviceApp = Pick<AppInfo, "runner" | "devices">;

/** A device column of a card: the configured id (null for apps without devices) and the stored one. */
export interface DeviceColumn {
  id: string | null;
  stored: string;
}

const LABELS: Record<string, string> = { desktop: "Desktop", tablet: "Tablet", mobile: "Mobile" };

/**
 * "Desktop", "Tablet", "Mobile"; a custom device's id with a capital. A role variant's key names the role, never
 * the raw key: "Tablet · as member", and "as member" for the primary device of an app without devices.
 */
export function deviceLabel(id: string | null): string {
  if (!id) return "";
  const { device, role } = parseVariant(id);
  const name = device ? (LABELS[device] ?? device.charAt(0).toUpperCase() + device.slice(1)) : "";
  if (!role) return name;
  return name ? `${name} · as ${role}` : `as ${role}`;
}

/** Presets in board order first, then custom devices in the order given; duplicates dropped. */
export function orderDevices(ids: Iterable<string>): string[] {
  const rank = (id: string) => {
    const i = PRESET_IDS.indexOf(id);
    return i < 0 ? PRESET_IDS.length : i;
  };
  const unique = [...new Set(ids)].filter(Boolean);
  return unique.map((id, i) => ({ id, i })).sort((a, b) => rank(a.id) - rank(b.id) || a.i - b.i).map((d) => d.id);
}

/** The app's primary device: its first configured one, "desktop" for a Playwright app without devices, null for others. */
export function primaryDevice(app: DeviceApp): string | null {
  if (app.devices?.length) return app.devices[0];
  return app.runner === "playwright" ? "desktop" : null;
}

/** Every device the app captures, primary first; [] for apps without devices (mobile runners). */
export function appDeviceIds(app: DeviceApp): string[] {
  if (app.devices?.length) return [...app.devices];
  const primary = primaryDevice(app);
  return primary ? [primary] : [];
}

/** How shots and comments store a device of the app: "" for its primary device ("desktop@member" → "@member"). */
export function storedOf(app: DeviceApp, id: string | null): string {
  const { device, role } = parseVariant(id ?? "");
  const stored = !device || device === primaryDevice(app) ? "" : device;
  return role ? variantKey(stored, role) : stored;
}

/** The configured id of a stored device ("" → the app's primary); a role variant keeps its role ("@member" → "desktop@member"). */
export function idOfStored(app: DeviceApp, stored: string | null): string | null {
  const { device, role } = parseVariant(stored ?? "");
  const id = device || primaryDevice(app);
  return role ? variantKey(id ?? "", role) : id;
}

/** The devices the board's apps have, in board order: the choices of the device filter. */
export function boardDevices(apps: Iterable<DeviceApp>): string[] {
  return orderDevices([...apps].flatMap(appDeviceIds));
}

/** What the board shows without ?devices=: each app's primary device. */
export function defaultDevices(apps: Iterable<DeviceApp>): string[] {
  return orderDevices([...apps].map(primaryDevice).filter((d): d is string => !!d));
}

/** ?devices= → the checked devices the board knows, in board order; null when absent or naming none (the default). */
export function parseDevices(raw: string | null | undefined, known: readonly string[]): string[] | null {
  if (!raw) return null;
  const ids = raw.split(",").map((s) => s.trim().toLowerCase()).filter((id) => known.includes(id));
  const out = orderDevices(ids);
  return out.length ? out : null;
}

/**
 * The ?devices= value for a choice: null when the cards show what they show without it, each app's primary
 * device only (the URL stays as before devices). Comparing with defaultDevices is not enough: on a board where
 * one app's primary device is another's second one, checking both shows two columns on that app.
 */
export function formatDevices(ids: readonly string[], apps: Iterable<DeviceApp>): string | null {
  const next = orderDevices(ids);
  if (!next.length || isPrimaryOnly(apps, next)) return null;
  return next.join(",");
}

/**
 * Checked devices that some app having them does not show: only in the default view of a board whose apps
 * have different primary devices (desktop for one, mobile for another). The filter marks them half-checked;
 * clicking one checks it on every app.
 */
export function partlyShown(apps: Iterable<DeviceApp>, checked: readonly string[] | null): string[] {
  if (checked) return [];
  const list = [...apps];
  return defaultDevices(list).filter((id) => list.some((app) => appDeviceIds(app).includes(id) && primaryDevice(app) !== id));
}

/** Tick or untick a device; the last checked one stays checked. */
export function toggleDevice(checked: readonly string[], id: string): string[] {
  if (checked.includes(id)) return checked.length > 1 ? checked.filter((d) => d !== id) : [...checked];
  return orderDevices([...checked, id]);
}

/** The device columns a card of the app shows: the checked devices it has, else its primary device. */
export function columnsFor(app: DeviceApp, checked: readonly string[] | null): DeviceColumn[] {
  const primary = primaryDevice(app);
  const ids = checked ? appDeviceIds(app).filter((id) => checked.includes(id)) : [];
  if (!ids.length) return [{ id: primary, stored: "" }];
  return orderDevices(ids).map((id) => ({ id, stored: storedOf(app, id) }));
}

/** Every app shows just its primary device: the board as before devices (saved positions, dragging). */
export function isPrimaryOnly(apps: Iterable<DeviceApp>, checked: readonly string[] | null): boolean {
  if (!checked) return true;
  return [...apps].every((app) => {
    const cols = columnsFor(app, checked);
    return cols.length === 1 && cols[0].stored === "";
  });
}

/**
 * The checked devices with a stored device of an app added, so a comment on it shows (a comment link, a
 * thread opened from the side panel); null when it shows already.
 */
export function withDevice(checked: readonly string[] | null, apps: Iterable<DeviceApp>, app: DeviceApp, stored: string): string[] | null {
  // A role variant shows in its device's column (the card's role switcher picks the role).
  const device = deviceOf(stored);
  if (columnsFor(app, checked).some((c) => c.stored === device)) return null;
  const id = idOfStored(app, device);
  if (!id || !appDeviceIds(app).includes(id)) return null;
  return orderDevices([...(checked ?? defaultDevices(apps)), id]);
}

/** A screen on one stored device: the primary's fields, or its entry in `devices` (null: never captured on it). */
export function screenOn(screen: Pick<BoardScreen, "current" | "versions" | "candidates" | "badges" | "devices" | "primaryStale">, stored: string): ScreenDevice | null {
  // The badges speak for the key a card shows first, which is another one when the primary role is not the flow's own.
  if (!stored) return { current: screen.current, versions: screen.versions, candidates: screen.candidates, stale: screen.primaryStale ?? screen.badges.includes("stale") };
  return screen.devices?.[stored] ?? null;
}

/**
 * The shot a device column shows: on work pages the card's side (each device's before is the explore page's
 * pick on it), elsewhere the device's current one.
 */
export function columnShot(screen: Pick<BoardScreen, "current" | "before" | "versions" | "candidates" | "badges" | "devices">, stored: string, side: "before" | "after" | null): Shot | null {
  if (!stored) return (side === "before" ? screen.before : screen.current) ?? null;
  const on = screen.devices?.[stored];
  return (side === "before" ? on?.before : on?.current) ?? null;
}

/** A device's current shot when it changed unexpectedly and the owner has not called it yet (Intended / Send to T3). */
export function unexpectedOn(screen: Pick<BoardScreen, "current" | "badges" | "devices">, stored: string): Shot | null {
  if (!stored) return screen.current && screen.badges.includes("unexpected") ? screen.current : null;
  const cur = screen.devices?.[stored]?.current;
  return cur?.unexpected && cur.intended === null ? cur : null;
}
