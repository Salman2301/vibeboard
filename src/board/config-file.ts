// Read and validate <repo>/vibeboard.config.json with messages a person can act on.
import { rename, writeFile } from "node:fs/promises";
import { join } from "node:path";
import { ACCOUNT_ID, CONFIG_FILE } from "../shared/config.ts";
import type { VibeBoardConfig } from "../shared/config.ts";
import { DEVICE_ID, PRESET_IDS } from "../shared/devices.ts";
import { checkLocalEnv } from "../localenv/config.ts";
import { PLATFORMS } from "../shared/types.ts";

const RUNNERS = ["maestro", "playwright", "custom"];
const APP_KINDS = ["expo-dev-client", "expo-go", "bare", "web"];

const isObject = (v: unknown): v is Record<string, unknown> => typeof v === "object" && v !== null && !Array.isArray(v);
const isStringArray = (v: unknown): v is string[] => Array.isArray(v) && v.every((x) => typeof x === "string");

function checkPort(path: string, port: unknown, errors: string[]): void {
  if (!isObject(port)) {
    errors.push(`${path} must be an object with "fixed" or "range"`);
    return;
  }
  const valid = (n: unknown) => typeof n === "number" && Number.isInteger(n) && n > 0 && n < 65536;
  if (port.fixed !== undefined && !valid(port.fixed)) errors.push(`${path}.fixed must be a port number`);
  if (port.range !== undefined) {
    const r = port.range;
    if (!Array.isArray(r) || r.length !== 2 || !valid(r[0]) || !valid(r[1]) || (r[0] as number) > (r[1] as number)) errors.push(`${path}.range must be [low, high] port numbers`);
  }
  if (port.fixed === undefined && port.range === undefined) errors.push(`${path} needs "fixed" or "range"`);
}

const DEVICE_KEYS = ["id", "viewport", "deviceScaleFactor", "isMobile", "hasTouch"];

/** apps.<id>.devices: preset ids or custom devices, unique ids, Playwright apps only. */
function checkDevices(at: string, app: Record<string, unknown>, errors: string[]): void {
  const devices = app.devices;
  if (!Array.isArray(devices) || devices.length === 0) {
    errors.push(`${at}.devices must be a non-empty list, e.g. ["desktop", "mobile"] (presets: ${PRESET_IDS.join(", ")})`);
    return;
  }
  if (app.runner !== "playwright") errors.push(`${at}.devices: only Playwright apps are captured per device`);
  const seen = new Set<string>();
  for (const [i, entry] of devices.entries()) {
    const path = `${at}.devices[${i}]`;
    let id: unknown;
    if (typeof entry === "string") {
      id = entry;
      if (!PRESET_IDS.includes(entry)) errors.push(`${path}: unknown device "${entry}" (presets: ${PRESET_IDS.join(", ")}; or { "id", "viewport": { "width", "height" } })`);
    } else if (isObject(entry)) {
      id = entry.id;
      if (typeof entry.id !== "string" || !DEVICE_ID.test(entry.id)) errors.push(`${path}.id must be lower-case letters, digits and "-", starting with a letter`);
      const v = entry.viewport;
      const size = (n: unknown) => typeof n === "number" && Number.isInteger(n) && n > 0 && n <= 10_000;
      if (!isObject(v) || !size(v.width) || !size(v.height)) errors.push(`${path}.viewport must be { "width", "height" } in CSS px`);
      if (entry.deviceScaleFactor !== undefined && (typeof entry.deviceScaleFactor !== "number" || !(entry.deviceScaleFactor > 0) || entry.deviceScaleFactor > 5)) errors.push(`${path}.deviceScaleFactor must be a number above 0, at most 5`);
      for (const key of ["isMobile", "hasTouch"]) if (entry[key] !== undefined && typeof entry[key] !== "boolean") errors.push(`${path}.${key} must be true or false`);
      if ("userAgent" in entry) errors.push(`${path}.userAgent: devices never set one; the repo's Playwright config keeps its own`);
      for (const key of Object.keys(entry)) if (key !== "userAgent" && !DEVICE_KEYS.includes(key)) errors.push(`${path}: unknown key "${key}" (a device has ${DEVICE_KEYS.join(", ")})`);
    } else {
      errors.push(`${path} must be a preset id (${PRESET_IDS.join(", ")}) or { "id", "viewport": { "width", "height" } }`);
      continue;
    }
    if (typeof id === "string" && seen.has(id)) errors.push(`${path}: device "${id}" is listed twice`);
    if (typeof id === "string") seen.add(id);
  }
}

/** A `capture` block, at the top level or per app. */
function checkCapture(at: string, capture: unknown, errors: string[]): void {
  if (!isObject(capture)) {
    errors.push(`${at} must be an object, e.g. { "hide": ["#intercom-frame"], "maxScreens": 10 }`);
    return;
  }
  if (capture.hide !== undefined && (!isStringArray(capture.hide) || capture.hide.some((s) => !s.trim()))) errors.push(`${at}.hide must be a list of CSS selectors`);
  const max = capture.maxScreens;
  if (max !== undefined && (typeof max !== "number" || !Number.isInteger(max) || max < 1 || max > 100)) errors.push(`${at}.maxScreens must be a whole number of screen heights from 1 to 100`);
  for (const key of Object.keys(capture)) if (key !== "hide" && key !== "maxScreens") errors.push(`${at}: unknown key "${key}" (capture has hide, maxScreens)`);
}

/** `designSystem`: globs of token and component files, the Storybook folder or false. */
function checkDesignSystem(ds: unknown, errors: string[]): void {
  if (!isObject(ds)) {
    errors.push(`designSystem must be an object, e.g. { "tokens": ["src/styles/tokens.css"], "components": ["src/components/ui/**"] }`);
    return;
  }
  for (const key of ["tokens", "components"] as const) {
    const v = ds[key];
    if (v !== undefined && (!isStringArray(v) || v.some((s) => !s.trim()))) errors.push(`designSystem.${key} must be a list of globs`);
  }
  if (ds.storybook !== undefined && ds.storybook !== false && (typeof ds.storybook !== "string" || !ds.storybook.trim())) errors.push(`designSystem.storybook must be the Storybook config folder (e.g. ".storybook") or false`);
  for (const key of Object.keys(ds)) if (!["tokens", "components", "storybook"].includes(key)) errors.push(`designSystem: unknown key "${key}" (designSystem has tokens, components, storybook)`);
}

function isSafeRelativePath(value: string): boolean {
  if (!value || value.startsWith("/") || value.startsWith("\\") || /^[A-Za-z]:/.test(value) || value.includes("\0")) return false;
  return !value.split(/[\\/]/).includes("..");
}

function checkProcess(path: string, value: unknown, errors: string[]): void {
  if (!isObject(value)) {
    errors.push(`${path} must be an object`);
    return;
  }
  if (typeof value.start !== "string" || value.start.trim() === "") errors.push(`${path}.start must be a shell command`);
  checkPort(`${path}.port`, value.port, errors);
  if (value.cwd !== undefined && (typeof value.cwd !== "string" || (value.cwd !== "" && !isSafeRelativePath(value.cwd)))) {
    errors.push(`${path}.cwd must be a relative path inside the repo`);
  }
  if (value.envFile !== undefined && (typeof value.envFile !== "string" || !isSafeRelativePath(value.envFile))) {
    errors.push(`${path}.envFile must be a relative path inside the repo`);
  }
  if (value.env !== undefined && !isObject(value.env)) errors.push(`${path}.env must be an object of strings`);
  if (value.ready !== undefined && (!isObject(value.ready) || typeof value.ready.url !== "string")) errors.push(`${path}.ready.url must be a URL`);
}

/** All problems with a parsed config; empty when it is valid. */
export function validateConfig(value: unknown): string[] {
  const errors: string[] = [];
  if (!isObject(value)) return ["the config must be a JSON object"];
  if (value.version !== 1) errors.push(`"version" must be 1 (got ${JSON.stringify(value.version)})`);
  if (!isObject(value.apps) || Object.keys(value.apps).length === 0) {
    errors.push(`"apps" must list at least one app, e.g. { "mobile": { "platform": "ios", "runner": "maestro", "flowsDir": ".maestro", "inputs": ["src/**"] } }`);
  } else {
    for (const [id, app] of Object.entries(value.apps)) {
      const at = `apps.${id}`;
      if (!/^[a-z0-9][a-z0-9_-]*$/i.test(id)) errors.push(`${at}: app ids may only contain letters, digits, "-" and "_"`);
      if (!isObject(app)) {
        errors.push(`${at} must be an object`);
        continue;
      }
      if (!PLATFORMS.includes(app.platform as never)) errors.push(`${at}.platform must be one of ${PLATFORMS.join(", ")} (got ${JSON.stringify(app.platform)})`);
      if (!RUNNERS.includes(app.runner as string)) errors.push(`${at}.runner must be one of ${RUNNERS.join(", ")} (got ${JSON.stringify(app.runner)})`);
      if (typeof app.flowsDir !== "string" || app.flowsDir.trim() === "") errors.push(`${at}.flowsDir must be the flows directory, relative to the repo root`);
      if (!isStringArray(app.inputs) || app.inputs.length === 0) errors.push(`${at}.inputs must be a non-empty list of globs (the files this app's UI depends on)`);
      if (app.title !== undefined && typeof app.title !== "string") errors.push(`${at}.title must be a string`);
      if (app.envFiles !== undefined && !isStringArray(app.envFiles)) errors.push(`${at}.envFiles must be a list of paths`);
      if (app.include !== undefined && !isStringArray(app.include)) errors.push(`${at}.include must be a list of globs`);
      if (app.exclude !== undefined && !isStringArray(app.exclude)) errors.push(`${at}.exclude must be a list of globs`);
      if (app.appKind !== undefined && !APP_KINDS.includes(app.appKind as string)) errors.push(`${at}.appKind must be one of ${APP_KINDS.join(", ")}`);
      if (app.runner === "custom" && (typeof app.command !== "string" || app.command.trim() === "")) errors.push(`${at}.command is required for the custom runner`);
      if (app.bundler !== undefined) checkProcess(`${at}.bundler`, app.bundler, errors);
      if (app.devices !== undefined) checkDevices(at, app, errors);
      if (app.capture !== undefined) checkCapture(`${at}.capture`, app.capture, errors);
    }
  }
  if (value.capture !== undefined) checkCapture("capture", value.capture, errors);
  if (value.designSystem !== undefined) checkDesignSystem(value.designSystem, errors);
  if (value.localEnv !== undefined) checkLocalEnv(value.localEnv, errors);
  if (value.services !== undefined) {
    if (!isObject(value.services)) errors.push(`"services" must be an object`);
    else
      for (const [name, svc] of Object.entries(value.services)) {
        if (!/^[a-z0-9][a-z0-9_-]*$/i.test(name)) errors.push(`services.${name}: service names may only contain letters, digits, "-" and "_"`);
        checkProcess(`services.${name}`, svc, errors);
      }
  }
  if (value.baseBranch !== undefined && typeof value.baseBranch !== "string") errors.push(`"baseBranch" must be a branch name`);
  if (value.diff !== undefined) {
    const d = value.diff;
    if (!isObject(d)) errors.push(`"diff" must be an object`);
    else {
      if (d.threshold !== undefined && (typeof d.threshold !== "number" || d.threshold < 0 || d.threshold > 1)) errors.push(`diff.threshold must be between 0 and 1`);
      if (d.minChangedPercent !== undefined && (typeof d.minChangedPercent !== "number" || d.minChangedPercent < 0 || d.minChangedPercent > 100)) errors.push(`diff.minChangedPercent must be between 0 and 100`);
    }
  }
  if (value.screens !== undefined && isObject(value.screens) && value.screens.masks !== undefined) {
    const masks = value.screens.masks;
    if (!isObject(masks)) errors.push(`screens.masks must map screen ids to rect lists`);
    else
      for (const [screen, rects] of Object.entries(masks)) {
        const ok = Array.isArray(rects) && rects.every((r) => isObject(r) && ["x", "y", "w", "h"].every((k) => typeof r[k] === "number"));
        if (!ok) errors.push(`screens.masks.${screen} must be a list of {x, y, w, h} in percent`);
      }
  }
  if (value.accounts !== undefined) {
    if (!isObject(value.accounts)) errors.push(`"accounts" must map role ids to { title, description, apps }`);
    else
      for (const [id, role] of Object.entries(value.accounts)) {
        const at = `accounts.${id}`;
        if (!ACCOUNT_ID.test(id)) errors.push(`${at}: role ids are lower-case letters, digits and "-", starting with a letter`);
        if (!isObject(role)) {
          errors.push(`${at} must be an object`);
          continue;
        }
        if ("email" in role || "password" in role) errors.push(`${at}: credentials do not belong in the config; enter them on the board (Capture → Sign-in accounts)`);
        if (role.title !== undefined && typeof role.title !== "string") errors.push(`${at}.title must be a string`);
        if (role.description !== undefined && typeof role.description !== "string") errors.push(`${at}.description must be a string`);
        if (role.apps !== undefined && !isStringArray(role.apps)) errors.push(`${at}.apps must be a list of app ids`);
      }
  }
  if (value.worktree !== undefined && isObject(value.worktree)) {
    const w = value.worktree;
    if (w.install !== undefined && typeof w.install !== "string") errors.push(`worktree.install must be a shell command`);
    if (w.copyFiles !== undefined) {
      if (!isStringArray(w.copyFiles)) errors.push(`worktree.copyFiles must be a list of paths`);
      else if (w.copyFiles.some((p) => !isSafeRelativePath(p))) errors.push(`worktree.copyFiles paths must be relative paths inside the repo`);
    }
    if (w.node !== undefined && (typeof w.node !== "string" || !/^\d+$/.test(w.node))) errors.push(`worktree.node must be a Node major version, e.g. "22"`);
    if (w.stations !== undefined && w.stations !== false && !(typeof w.stations === "number" && Number.isInteger(w.stations) && w.stations >= 1 && w.stations <= 6)) errors.push(`worktree.stations must be a number from 1 to 6, or false`);
  }
  return errors;
}

export type ConfigRead = { config: VibeBoardConfig; error: null } | { config: null; error: string };

export function parseConfigText(text: string): ConfigRead {
  let parsed: unknown;
  try {
    parsed = JSON.parse(text);
  } catch (err) {
    return { config: null, error: `${CONFIG_FILE} is not valid JSON: ${(err as Error).message}` };
  }
  const errors = validateConfig(parsed);
  if (errors.length > 0) return { config: null, error: `${CONFIG_FILE}: ${errors.join("; ")}` };
  return { config: parsed as VibeBoardConfig, error: null };
}

export async function writeConfigFile(root: string, config: VibeBoardConfig): Promise<void> {
  const path = join(root, CONFIG_FILE);
  const tmp = `${path}.${process.pid}.tmp`;
  await writeFile(tmp, `${JSON.stringify(config, null, 2)}\n`);
  await rename(tmp, path);
}
