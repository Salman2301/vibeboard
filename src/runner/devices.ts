// Devices in the runner: what a Playwright run captures (its devices, the hide list, the cut) and how the shot
// runtime learns it (VIBEBOARD_CAPTURE), plus the devices a run was asked for (kv run-devices:<id>; none =
// all of the app's). The device registry itself is src/shared/devices.ts.
import type { DatabaseSync } from "node:sqlite";
import { now, parseJson, toJson } from "../core/util.ts";
import type { AppConfig, VibeBoardConfig } from "../shared/config.ts";
import { appDevices, type CaptureDevice } from "../shared/devices.ts";
import type { Id } from "../shared/types.ts";

/** How a Playwright run captures. */
export interface CapturePlan {
  /** The devices this run captures, in the app's order; null when the app names none (the repo's own settings). */
  devices: CaptureDevice[] | null;
  /** The app's primary device id (its shots are stored as device ""); null without devices. */
  primary: string | null;
  /** capture.hide of the project and the app, then the machine's own hides ("Hide in captures"). */
  hide: string[];
  /** The app's capture.maxScreens, else the project's; null = the runtime's default. */
  maxScreens: number | null;
}

/** The plan of a run of `app`: all its devices, or only `only` (ids; unknown ones are ignored). */
export function capturePlan(input: { config: VibeBoardConfig; app: AppConfig; localHide?: string[]; only?: string[] | null }): CapturePlan {
  const all = appDevices(input.app);
  const devices = all && input.only?.length ? all.filter((d) => input.only?.includes(d.id)) : all;
  const hide = [...(input.config.capture?.hide ?? []), ...(input.app.capture?.hide ?? []), ...(input.localHide ?? [])].map((s) => s.trim()).filter(Boolean);
  return {
    devices: devices?.length ? devices : all,
    primary: all?.[0]?.id ?? null,
    hide: [...new Set(hide)],
    maxScreens: input.app.capture?.maxScreens ?? input.config.capture?.maxScreens ?? null,
  };
}

/**
 * VIBEBOARD_CAPTURE for the shot runtime (captureSettings in shot-runtime.mjs): `{hide?, maxScreens?, devices?}`,
 * devices by id (the runtime finds its own from the Playwright project name, "<project>@<device>"). Null when
 * there is nothing to say: the runtime's defaults are today's captures.
 */
export function captureEnv(plan: CapturePlan): string | null {
  const out: Record<string, unknown> = {};
  if (plan.hide.length) out.hide = plan.hide;
  if (plan.maxScreens != null) out.maxScreens = plan.maxScreens;
  if (plan.devices) out.devices = Object.fromEntries(plan.devices.map((d) => [d.id, d]));
  return Object.keys(out).length ? JSON.stringify(out) : null;
}

// ---------------------------------------------------------------- the devices a run was asked for

const devicesKey = (runId: Id): string => `run-devices:${runId}`;

/** Remember the devices a run captures; null (or every device of the app) stores nothing. */
export function setRunDevices(db: DatabaseSync, runId: Id, devices: string[] | null): void {
  if (!devices?.length) {
    db.prepare("DELETE FROM kv WHERE key = ?").run(devicesKey(runId));
    return;
  }
  db.prepare("INSERT INTO kv (key, value, updated_at) VALUES (?, ?, ?) ON CONFLICT(key) DO UPDATE SET value = excluded.value, updated_at = excluded.updated_at").run(
    devicesKey(runId),
    toJson(devices),
    now(),
  );
}

/** The devices a run was asked for; null = every device of its app. */
export function runDevices(db: DatabaseSync, runId: Id): string[] | null {
  const row = db.prepare("SELECT value FROM kv WHERE key = ?").get(devicesKey(runId)) as { value: string } | undefined;
  const list = parseJson<unknown>(row?.value, null);
  return Array.isArray(list) && list.length ? list.filter((d): d is string => typeof d === "string") : null;
}

/** Two runs merged into one (coalesced): every device either asked for; null when one of them wanted all. */
export function mergeDevices(a: string[] | null, b: string[] | null): string[] | null {
  if (!a || !b) return null;
  return [...new Set([...a, ...b])];
}
