// The project flow store: flows that live outside the repo, in vibeboard's own data folder
// (~/.vibeboard/projects/<id>/flows/<app>/*.yaml). Apps come from flows/apps.json and are merged
// over vibeboard.config.json. Their flow ids use a virtual prefix so the rest of vibeboard treats them
// like repo flows; only the file lookup differs (see flowFileAt).
import { existsSync, readFileSync } from "node:fs";
import { isAbsolute, join, relative, sep } from "node:path";
import type { AppConfig, VibeBoardConfig } from "../shared/config.ts";
import { flowPath, flowsDirOf } from "./discovery.ts";

export const STORE_PREFIX = "vibeboard-store";
export const STORE_APPS_FILE = "apps.json";

/** The store folder of a project: ~/.vibeboard/projects/<id>/flows. */
export function flowStoreDir(home: string, projectId: string): string {
  return join(home, "projects", projectId, "flows");
}

/** The apps the store adds, with their virtual flowsDir and absolute flowStore folder filled in. */
export function readStoreApps(dir: string): { apps: Record<string, AppConfig>; error: string | null } {
  const file = join(dir, STORE_APPS_FILE);
  if (!existsSync(file)) return { apps: {}, error: null };
  let parsed: unknown;
  try {
    parsed = JSON.parse(readFileSync(file, "utf8"));
  } catch (err) {
    return { apps: {}, error: `${join(dir, STORE_APPS_FILE)} is not valid JSON: ${(err as Error).message}` };
  }
  const raw = (parsed as { apps?: Record<string, Partial<AppConfig>> } | null)?.apps;
  if (!raw || typeof raw !== "object") return { apps: {}, error: `${join(dir, STORE_APPS_FILE)} needs an "apps" object` };
  const apps: Record<string, AppConfig> = {};
  for (const [id, app] of Object.entries(raw)) {
    if (!/^[a-z0-9][a-z0-9_-]*$/i.test(id)) return { apps: {}, error: `store app id "${id}" may only contain letters, digits, "-" and "_"` };
    if (!app || typeof app !== "object") return { apps: {}, error: `store app "${id}" must be an object` };
    apps[id] = { ...(app as AppConfig), flowsDir: `${STORE_PREFIX}/${id}`, flowStore: join(dir, id) };
  }
  return { apps, error: null };
}

/** The config with the store's apps merged over the repo's apps. */
export function mergeStoreApps(config: VibeBoardConfig, storeApps: Record<string, AppConfig>): VibeBoardConfig {
  if (Object.keys(storeApps).length === 0) return config;
  return { ...config, apps: { ...config.apps, ...storeApps } };
}

/** Absolute file of a flow id: store flows live in the store folder, repo flows in the checkout. */
export function flowFileAt(root: string, app: AppConfig, repoRelPath: string): string {
  if (app.flowStore) {
    const dir = flowsDirOf(app);
    if (repoRelPath.startsWith(`${dir}/`)) return join(app.flowStore, repoRelPath.slice(dir.length + 1));
  }
  return join(root, repoRelPath);
}

/** Flow id of an absolute subflow path (a store file maps back to its virtual id). */
export function flowIdOf(root: string, app: AppConfig, abs: string): string {
  if (app.flowStore && abs.startsWith(app.flowStore + sep)) return flowPath(app, relative(app.flowStore, abs).split(sep).join("/"));
  return relative(root, abs).split(sep).join("/");
}

/** The folder a flows directory is read from: the store folder for store apps, else under the checkout. */
export function flowsFolderOf(root: string, app: AppConfig): string {
  return app.flowStore ?? (isAbsolute(app.flowsDir) ? app.flowsDir : join(root, app.flowsDir));
}
