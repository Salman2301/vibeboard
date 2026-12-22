// Inspect a repo and propose a vibeboard.config.json: Expo / React Native apps, web
// frameworks, existing .maestro dirs and Playwright configs, the package manager,
// env files and dev servers. Every guess is explained in `notes`.
import { execFileSync } from "node:child_process";
import { existsSync } from "node:fs";
import { readdir, readFile } from "node:fs/promises";
import { basename, dirname, join, posix } from "node:path";
import { parse as parseYaml } from "yaml";
import type { AppConfig, ServiceConfig, VibeBoardConfig } from "../shared/config.ts";
import { slugify } from "../core/util.ts";
import { shellFor } from "../platform/shell.ts";
import { matchesExactly } from "./globs.ts";
import { runGit } from "./git.ts";

const SKIP_DIRS = new Set([
  "node_modules", ".git", "Pods", "build", "dist", ".next", ".expo", ".turbo", "coverage", "DerivedData", ".output",
  ".vercel", ".svelte-kit", ".cache", "vendor", ".yarn", ".pnpm-store", "out", "tmp", ".idea", ".vscode", "target", ".gradle",
]);
const MAX_DEPTH = 5;
const MAX_ENTRIES = 30_000;

const WEB_PORTS: [number, number] = [4330, 4399];
const API_PORTS: [number, number] = [4400, 4469];
const API_FRAMEWORKS = ["express", "fastify", "hono", "koa", "@nestjs/core", "@hapi/hapi", "@adonisjs/core", "polka"];
const METRO_PORTS: [number, number] = [8090, 8199];

interface PackageJson {
  name?: string;
  workspaces?: string[] | { packages?: string[] };
  dependencies?: Record<string, string>;
  devDependencies?: Record<string, string>;
  scripts?: Record<string, string>;
  packageManager?: string;
  engines?: Record<string, string>;
}

interface Scan {
  packages: Map<string, PackageJson>;
  appJsons: Map<string, Record<string, unknown>>;
  appConfigs: Map<string, string>;
  maestroDirs: string[];
  playwrightConfigs: string[];
  envFiles: string[];
  rootFiles: Set<string>;
  rootDirs: Set<string>;
  /** Dirs with an index.html, and dirs with a vite.config.*: where a Vite app's root is. */
  htmlDirs: Set<string>;
  viteConfigDirs: Set<string>;
}

type PackageManager = "pnpm" | "yarn" | "npm" | "bun";

const rel = (dir: string, file: string): string => (dir ? `${dir}/${file}` : file);

async function readJson<T>(path: string): Promise<T | null> {
  try {
    return JSON.parse(await readFile(path, "utf8")) as T;
  } catch {
    return null;
  }
}

async function scanRepo(root: string): Promise<Scan> {
  const scan: Scan = { packages: new Map(), appJsons: new Map(), appConfigs: new Map(), maestroDirs: [], playwrightConfigs: [], envFiles: [], rootFiles: new Set(), rootDirs: new Set(), htmlDirs: new Set(), viteConfigDirs: new Set() };
  let visited = 0;
  const walk = async (dir: string, depth: number): Promise<void> => {
    if (visited > MAX_ENTRIES) return;
    const entries = await readdir(join(root, dir), { withFileTypes: true }).catch(() => []);
    visited += entries.length;
    for (const entry of entries) {
      const path = rel(dir, entry.name);
      if (entry.isDirectory()) {
        if (depth === 0) scan.rootDirs.add(entry.name);
        if (entry.name === ".maestro") scan.maestroDirs.push(path);
        else if (!SKIP_DIRS.has(entry.name) && !entry.name.startsWith(".") && depth < MAX_DEPTH) await walk(path, depth + 1);
        continue;
      }
      if (!entry.isFile()) continue;
      if (depth === 0) scan.rootFiles.add(entry.name);
      if (entry.name === "package.json") {
        const pkg = await readJson<PackageJson>(join(root, path));
        if (pkg) scan.packages.set(dir, pkg);
      } else if (entry.name === "app.json") {
        const json = await readJson<Record<string, unknown>>(join(root, path));
        if (json) scan.appJsons.set(dir, json);
      } else if (/^app\.config\.(js|ts|mjs|cjs)$/.test(entry.name)) scan.appConfigs.set(dir, path);
      else if (/^playwright\.config\.(ts|js|mjs|cjs|mts)$/.test(entry.name)) scan.playwrightConfigs.push(path);
      else if (entry.name === "index.html") scan.htmlDirs.add(dir);
      else if (/^vite\.config\.(ts|js|mjs|cjs|mts|cts)$/.test(entry.name)) scan.viteConfigDirs.add(dir);
      else if (/^\.env(\..+)?$/.test(entry.name) && depth <= 3) scan.envFiles.push(path);
    }
  };
  await walk("", 0);
  scan.maestroDirs.sort((a, b) => a.split("/").length - b.split("/").length || a.localeCompare(b));
  return scan;
}

async function workspaceGlobs(root: string, scan: Scan): Promise<string[]> {
  const globs: string[] = [];
  const ws = scan.packages.get("")?.workspaces;
  if (Array.isArray(ws)) globs.push(...ws);
  else if (ws && Array.isArray(ws.packages)) globs.push(...ws.packages);
  if (scan.rootFiles.has("pnpm-workspace.yaml")) {
    try {
      const doc = parseYaml(await readFile(join(root, "pnpm-workspace.yaml"), "utf8")) as { packages?: string[] } | null;
      if (doc && Array.isArray(doc.packages)) globs.push(...doc.packages);
    } catch {
      // A broken workspace file only loses the workspace hints.
    }
  }
  return globs.map((g) => g.replace(/^\.\//, "").replace(/\/+$/, ""));
}

function packageManager(scan: Scan): PackageManager | null {
  if (scan.rootFiles.has("pnpm-lock.yaml")) return "pnpm";
  if (scan.rootFiles.has("bun.lockb") || scan.rootFiles.has("bun.lock")) return "bun";
  if (scan.rootFiles.has("yarn.lock")) return "yarn";
  if (scan.rootFiles.has("package-lock.json")) return "npm";
  const declared = scan.packages.get("")?.packageManager?.split("@")[0];
  return declared === "pnpm" || declared === "yarn" || declared === "npm" || declared === "bun" ? declared : null;
}

const LOCKFILES = ["pnpm-lock.yaml", "bun.lockb", "bun.lock", "yarn.lock", "package-lock.json"];

/**
 * How to call pnpm for this repo: "pnpm", or a pinned older pnpm through npx when the lockfile is v5 (pnpm 7) or v6
 * (pnpm 8) and package.json names no packageManager. pnpm 9 and newer refuse those lockfiles
 * (ERR_PNPM_LOCKFILE_BREAKING_CHANGE), so a frozen install of an older template fails on today's pnpm.
 */
/**
 * The pnpm version a repo pins in engines.pnpm (exact, or ^/~); null when none, or when packageManager names one
 * (pnpm 9.7+ switches itself to that version, so plain pnpm works there).
 */
export function pinnedPnpm(pkg: PackageJson | undefined): string | null {
  if (pkg?.packageManager) return null;
  const engine = /^\s*[\^~=]?\s*v?(\d+(?:\.\d+){0,2})\s*$/.exec(pkg?.engines?.pnpm ?? "")?.[1];
  return engine ?? null;
}

function localPnpmVersion(): string | null {
  try {
    return execFileSync("pnpm", ["--version"], { encoding: "utf8", timeout: 5000, stdio: ["ignore", "pipe", "ignore"], windowsHide: true }).trim() || null;
  } catch {
    return null;
  }
}

/**
 * The pnpm to run: `npx -y pnpm@<pin>` when the repo pins a pnpm whose major differs from the one on this machine
 * (pnpm refuses to run as another version: "Got: 11.9.0"), or for lockfiles too old for pnpm 9+; else plain pnpm.
 */
export function pnpmFor(pin: string | null, local: string | null, lockfileVersion: string | undefined): string {
  if (pin && (!local || local.split(".")[0] !== pin.split(".")[0])) return `npx -y pnpm@${pin}`;
  if (pin) return "pnpm";
  if (lockfileVersion === "5") return "npx -y pnpm@7";
  if (lockfileVersion === "6") return "npx -y pnpm@8";
  return "pnpm";
}

async function pnpmCommand(root: string, scan: Scan): Promise<string> {
  if (!scan.rootFiles.has("pnpm-lock.yaml") || scan.packages.get("")?.packageManager) return "pnpm";
  const pin = pinnedPnpm(scan.packages.get(""));
  const head = (await readFile(join(root, "pnpm-lock.yaml"), "utf8").catch(() => "")).slice(0, 200);
  return pnpmFor(pin, pin ? localPnpmVersion() : null, /lockfileVersion:\s*['"]?(\d+)/.exec(head)?.[1]);
}

function installCommand(pm: PackageManager, scan: Scan, pnpm = "pnpm"): string {
  if (pm === "pnpm") return `${pnpm} install --frozen-lockfile`;
  if (pm === "bun") return "bun install --frozen-lockfile";
  if (pm === "npm") return "npm ci";
  return scan.rootFiles.has(".yarnrc.yml") ? "yarn install --immutable" : "yarn install --frozen-lockfile";
}

function execPrefix(pm: PackageManager | null, pnpm = "pnpm"): string {
  if (pm === "pnpm") return `${pnpm} exec`;
  if (pm === "yarn") return "yarn";
  if (pm === "bun") return "bunx";
  return "npx";
}

const isBelow = (child: string, parent: string): boolean => (parent ? child.startsWith(`${parent}/`) : child !== "");

/**
 * The root a Vite app in package dir `dir` is served from, relative to `dir`: "" when `dir` has its own index.html or
 * vite.config, else the one folder below it (no package.json in between) with both, as in a repo whose package.json
 * is at the root and whose app is in web/ (\`vite\` run from the root answers 404 for every page).
 */
function viteRootBelow(dir: string, scan: Scan): string {
  if (scan.htmlDirs.has(dir) || scan.viteConfigDirs.has(dir)) return "";
  const packageDirs = [...scan.packages.keys()];
  const roots = [...scan.viteConfigDirs].filter((d) => scan.htmlDirs.has(d) && isBelow(d, dir) && !packageDirs.some((p) => p !== dir && (p === d || (isBelow(d, p) && isBelow(p, dir)))));
  if (roots.length !== 1) return "";
  return dir ? roots[0].slice(dir.length + 1) : roots[0];
}

/** The root package uses Prisma with its schema where `prisma generate` at the root finds it. */
function usesPrisma(scan: Scan): boolean {
  const pkg = scan.packages.get("");
  const deps = depsOf(pkg);
  if (!deps.prisma && !deps["@prisma/client"]) return false;
  return scan.rootDirs.has("prisma") || scan.rootFiles.has("schema.prisma") || Boolean((pkg as { prisma?: { schema?: string } } | undefined)?.prisma?.schema);
}

/** The Prisma schema turns on TypedSQL (previewFeatures typedSql), or the repo has prisma/sql/ queries. */
async function usesTypedSql(root: string, scan: Scan): Promise<boolean> {
  if (!scan.rootDirs.has("prisma")) return false;
  if ((await readdir(join(root, "prisma", "sql")).catch(() => [])).length > 0) return true;
  const schema = await readFile(join(root, "prisma", "schema.prisma"), "utf8").catch(() => "");
  return /previewFeatures\s*=\s*\[[^\]]*["']typedSql["']/.test(schema);
}

/** How to run a package script: `npm run`, `pnpm run`, `yarn`, `bun run`. */
function runPrefix(pm: PackageManager | null, pnpm = "pnpm"): string {
  if (pm === "pnpm") return `${pnpm} run`;
  if (pm === "yarn") return "yarn";
  if (pm === "bun") return "bun run";
  return "npm run";
}

const depsOf = (pkg: PackageJson | undefined): Record<string, string> => ({ ...(pkg?.dependencies ?? {}), ...(pkg?.devDependencies ?? {}) });

interface WebFramework {
  name: string;
  start: string;
  env?: Record<string, string>;
}

/** A dev script that boots the app's own server file (`node ./server/dev.js`, `tsx server.ts`), not a framework CLI. */
export const CUSTOM_SERVER_SCRIPT = /\b(?:node|tsx|ts-node|bun|nodemon)\b(?:\s+--?[\w-]+(?:[= ][^\s]+)?)*\s+\.?\.?\/?[\w./-]*\.(?:[cm]?[jt]s)\b/;

/**
 * The dev server of a web app in package dir `dir`. React Router v7 framework apps whose dev script runs their own
 * server (Express, MSW mocks) start through that script with PORT; a Remix app is a Vite one only with a vite config.
 */
function webFramework(pkg: PackageJson | undefined, dir: string, scan: Scan, exec: string, run: string): WebFramework | null {
  const deps = depsOf(pkg);
  const dev = pkg?.scripts?.dev ?? "";
  if (deps.next) return { name: "Next.js", start: `${exec} next dev --port \${port}` };
  if (deps.astro) return { name: "Astro", start: `${exec} astro dev --port \${port}` };
  if (deps.nuxt) return { name: "Nuxt", start: `${exec} nuxt dev --port \${port}` };
  if (deps["@react-router/dev"]) {
    if (CUSTOM_SERVER_SCRIPT.test(dev)) return { name: "React Router", start: `${run} dev`, env: { PORT: "${port}" } };
    return { name: "React Router", start: `${exec} react-router dev --port \${port} --strictPort` };
  }
  if (deps["@remix-run/dev"] && deps.vite && scan.viteConfigDirs.has(dir)) return { name: "Remix", start: `${exec} remix vite:dev --port \${port} --strictPort` };
  // Classic Remix with its own server (`remix dev --manual -c "node ./build/server.js"`, no @remix-run/serve): `remix
  // dev` alone wants remix-serve, and the manual mode pins an HMR port two checkouts would share. Build and run the
  // app's server, which reads PORT.
  if (deps["@remix-run/dev"] && (!deps["@remix-run/serve"] || /\s(?:-c|--command)\s/.test(` ${scriptsText(pkg)} `)) && pkg?.scripts?.build && pkg.scripts.start)
    return { name: "Remix", start: `${run} build && ${run} start`, env: { PORT: "${port}", METRICS_PORT: "0" } };
  if (deps["@remix-run/dev"]) return { name: "Remix", start: `${exec} remix dev`, env: { PORT: "${port}" } };
  if (deps["@sveltejs/kit"]) return { name: "SvelteKit", start: `${exec} vite dev --port \${port} --strictPort` };
  if (deps.vite) return { name: "Vite", start: `${exec} vite --port \${port} --strictPort` };
  if (deps["react-scripts"]) return { name: "Create React App", start: `${exec} react-scripts start`, env: { PORT: "${port}", BROWSER: "none" } };
  // A server-rendered app (Express with Pug or EJS templates): its own server is the web app. Only with a view engine,
  // so an API beside a React client stays an API (apiScript).
  if (API_FRAMEWORKS.some((name) => deps[name]) && VIEW_ENGINES.some((name) => deps[name])) {
    const script = apiScript(pkg?.scripts ?? {}, []);
    if (script) return { name: "Server-rendered app", start: `${run} ${script}`, env: { PORT: "${port}" } };
  }
  return null;
}

/** Template engines of server-rendered Node apps. */
const VIEW_ENGINES = ["pug", "jade", "ejs", "hbs", "express-handlebars", "handlebars", "nunjucks", "eta", "mustache-express", "express-react-views", "@adonisjs/view", "edge.js"];

/**
 * The script that runs an API server alone: dev or start, unless it also starts the web app (concurrently "npm run
 * client", npm-run-all, a cd into the client folder): then a script named server/backend/api, else start.
 */
export function apiScript(scripts: Record<string, string>, webDirs: string[]): string | null {
  const both = (cmd: string) => /\b(concurrently|npm-run-all|run-p|turbo)\b/.test(cmd) || webDirs.some((d) => cmd.includes(d)) || /\b(client|frontend)\b/.test(cmd);
  for (const name of ["dev", "start"]) if (scripts[name] && !both(scripts[name])) return name;
  for (const name of ["server", "backend", "api", "dev:server", "start:server"]) if (scripts[name] && !both(scripts[name])) return name;
  return null;
}

const scriptsText = (pkg: PackageJson | undefined): string => Object.values(pkg?.scripts ?? {}).join(" ");

interface MobileInfo {
  scheme: string | null;
  /** The iOS bundle identifier. */
  iosId: string | null;
  /** The Android package name. */
  androidId: string | null;
}

function expoInfo(scan: Scan, dir: string): MobileInfo {
  const json = scan.appJsons.get(dir);
  const expo = (json && typeof json.expo === "object" && json.expo ? json.expo : json) as Record<string, unknown> | undefined;
  if (expo) {
    const scheme = Array.isArray(expo.scheme) ? (expo.scheme[0] as string) : typeof expo.scheme === "string" ? expo.scheme : null;
    const ios = expo.ios as { bundleIdentifier?: string } | undefined;
    const android = expo.android as { package?: string } | undefined;
    return { scheme, iosId: ios?.bundleIdentifier ?? null, androidId: android?.package ?? null };
  }
  return { scheme: null, iosId: null, androidId: null };
}

async function expoInfoFromCode(root: string, path: string): Promise<MobileInfo> {
  const text = await readFile(join(root, path), "utf8").catch(() => "");
  const scheme = /scheme\s*:\s*["'`]([^"'`$]+)["'`]/.exec(text)?.[1] ?? null;
  const iosId = /bundleIdentifier\s*:\s*["'`]([^"'`$]+)["'`]/.exec(text)?.[1] ?? null;
  const androidId = /\bpackage\s*:\s*["'`]([^"'`$]+)["'`]/.exec(text)?.[1] ?? null;
  return { scheme, iosId, androidId };
}

/** A native Android project's applicationId (android/app/build.gradle or .kts), for a bare React Native app. */
async function gradleApplicationId(root: string, dir: string): Promise<string | null> {
  for (const file of ["build.gradle", "build.gradle.kts"]) {
    const text = await readFile(join(root, dir, "android", "app", file), "utf8").catch(() => "");
    const id = /applicationId\s*=?\s*["']([\w.]+)["']/.exec(text)?.[1];
    if (id) return id;
  }
  return null;
}

/** The platform a detected mobile app captures on: iOS where Xcode can run (macOS), Android elsewhere. */
export function mobilePlatform(host: NodeJS.Platform = process.platform): "ios" | "android" {
  return host === "darwin" ? "ios" : "android";
}

async function gitignored(root: string, paths: string[]): Promise<Set<string>> {
  if (paths.length === 0) return new Set();
  const r = await runGit(root, ["check-ignore", "-z", "--stdin"], { input: paths.join("\0") + "\0" }).catch(() => null);
  if (!r || (r.code !== 0 && r.code !== 1)) return new Set();
  return new Set(r.stdout.split("\0").filter(Boolean));
}

/** Directories of workspace packages the app depends on, transitively. */
function workspaceDeps(dir: string, scan: Scan, byName: Map<string, string>): string[] {
  const seen = new Set<string>([dir]);
  const queue = [dir];
  const found: string[] = [];
  while (queue.length > 0 && found.length < 40) {
    const current = queue.shift() as string;
    for (const name of Object.keys(depsOf(scan.packages.get(current)))) {
      const depDir = byName.get(name);
      if (depDir === undefined || seen.has(depDir)) continue;
      seen.add(depDir);
      found.push(depDir);
      queue.push(depDir);
    }
  }
  return found;
}

const ROOT_SOURCE_DIRS = ["src", "app", "components", "lib", "assets", "public", "pages", "hooks", "constants", "styles", "screens", "navigation", "store", "utils"];
const ROOT_CONFIG_PATTERNS = [/^tsconfig.*\.json$/, /^tailwind\.config\./, /^postcss\.config\./, /^app\.json$/, /^app\.config\./, /^babel\.config\./, /^metro\.config\./, /^vite\.config\./, /^next\.config\./, /^astro\.config\./, /^index\.(js|ts|tsx)$/];

function appInputs(dir: string, scan: Scan, byName: Map<string, string>, lockfile: string | null): string[] {
  const inputs: string[] = [];
  if (dir === "") {
    for (const d of ROOT_SOURCE_DIRS) if (scan.rootDirs.has(d)) inputs.push(`${d}/**`);
    for (const f of [...scan.rootFiles].sort()) if (ROOT_CONFIG_PATTERNS.some((p) => p.test(f))) inputs.push(f);
  } else inputs.push(`${dir}/**`);
  for (const dep of workspaceDeps(dir, scan, byName)) if (dep !== "") inputs.push(`${dep}/**`);
  if (scan.rootFiles.has("package.json")) inputs.push("package.json");
  if (lockfile) inputs.push(lockfile);
  if (scan.rootFiles.has("pnpm-workspace.yaml")) inputs.push("pnpm-workspace.yaml");
  if (dir !== "") {
    if ([...scan.rootFiles].some((f) => /^tsconfig/.test(f))) inputs.push("tsconfig*");
    if ([...scan.rootFiles].some((f) => /^tailwind\.config\./.test(f))) inputs.push("tailwind.config.*");
    if ([...scan.rootFiles].some((f) => /^postcss\.config\./.test(f))) inputs.push("postcss.config.*");
  }
  return [...new Set(inputs)];
}

function uniqueId(base: string, taken: Set<string>): string {
  let id = slugify(base);
  for (let n = 2; taken.has(id); n++) id = `${slugify(base)}-${n}`;
  taken.add(id);
  return id;
}

/** The candidate app dir that contains `path` most specifically. */
function ownerDir(path: string, dirs: string[]): string | null {
  let best: string | null = null;
  for (const d of dirs) if ((d === "" || path === d || path.startsWith(`${d}/`)) && (best === null || d.length > best.length)) best = d;
  return best;
}

async function playwrightTestDir(root: string, configPath: string): Promise<string | null> {
  const text = await readFile(join(root, configPath), "utf8").catch(() => "");
  const m = /testDir\s*:\s*["'`]([^"'`]+)["'`]/.exec(text);
  if (!m) return null;
  return posix.normalize(posix.join(posix.dirname(configPath), m[1])).replace(/^\.\/?/, "").replace(/\/$/, "") || ".";
}

export async function detectConfig(root: string, opts: { baseBranch: string; host?: NodeJS.Platform }): Promise<{ config: VibeBoardConfig; notes: string[] }> {
  const notes: string[] = [];
  const platform = mobilePlatform(opts.host);
  const scan = await scanRepo(root);
  const pm = packageManager(scan);
  const pnpm = await pnpmCommand(root, scan);
  const exec = execPrefix(pm, pnpm);
  if (pm === "pnpm" && pnpm !== "pnpm")
    notes.push(pinnedPnpm(scan.packages.get("")) ? `The repo pins pnpm ${pinnedPnpm(scan.packages.get(""))}, another major than this machine's: installs and commands use \`${pnpm}\`.` : `pnpm-lock.yaml is an older lockfile that pnpm 9+ refuses: installs and commands use \`${pnpm}\`.`);
  const lockfile = LOCKFILES.find((f) => scan.rootFiles.has(f)) ?? null;
  const wsGlobs = await workspaceGlobs(root, scan);
  const include = wsGlobs.filter((g) => !g.startsWith("!"));
  const exclude = wsGlobs.filter((g) => g.startsWith("!")).map((g) => g.slice(1));
  const workspaceDirs = [...scan.packages.keys()].filter((d) => d !== "" && include.some((g) => matchesExactly(d, g)) && !exclude.some((g) => matchesExactly(d, g)));
  if (wsGlobs.length > 0) notes.push(`Monorepo: ${workspaceDirs.length} workspace package(s) from ${scan.rootFiles.has("pnpm-workspace.yaml") ? "pnpm-workspace.yaml" : "package.json workspaces"}.`);
  // Without workspaces every package.json (and Expo app.json) is a candidate app.
  const candidates = wsGlobs.length > 0 ? ["", ...workspaceDirs] : [...new Set(["", ...scan.packages.keys(), ...scan.appJsons.keys(), ...scan.appConfigs.keys()])];
  const byName = new Map<string, string>();
  for (const d of workspaceDirs) {
    const name = scan.packages.get(d)?.name;
    if (name) byName.set(name, d);
  }
  if (pm) notes.push(`Package manager: ${pm}${lockfile ? ` (${lockfile})` : " (packageManager field)"}.`);

  const envIgnored = await gitignored(root, scan.envFiles);
  const ignoredEnv = scan.envFiles.filter((f) => envIgnored.has(f));
  const envFor = (dir: string) => ignoredEnv.filter((f) => dirname(f) === (dir || ".") || dirname(f) === ".");

  const apps: Record<string, AppConfig> = {};
  const services: Record<string, ServiceConfig> = {};
  const ids = new Set<string>();
  const appDirs = new Map<string, string>(); // app id -> dir
  const mobileDirs = candidates.filter((d) => {
    const deps = depsOf(scan.packages.get(d));
    if (deps.expo || deps["react-native"]) return true;
    // A monorepo root often carries a stub app.json ({"expo": {}}) for the Expo CLI: not an app
    // unless it depends on Expo / React Native itself.
    if (d === "" && wsGlobs.length > 0) return false;
    const expoBlock = scan.appJsons.get(d)?.expo;
    const hasExpoBlock = Boolean(expoBlock && typeof expoBlock === "object" && Object.keys(expoBlock).length > 0);
    return hasExpoBlock || scan.appConfigs.has(d);
  });

  for (const dir of mobileDirs) {
    const deps = depsOf(scan.packages.get(dir));
    const isExpo = Boolean(deps.expo || scan.appJsons.get(dir)?.expo || scan.appConfigs.has(dir));
    const where = dir || "the repo root";
    let info = expoInfo(scan, dir);
    if (!info.scheme && scan.appConfigs.has(dir)) {
      info = await expoInfoFromCode(root, scan.appConfigs.get(dir) as string);
      if (info.scheme) notes.push(`${where}: scheme "${info.scheme}" read from ${scan.appConfigs.get(dir)} by pattern; check it.`);
    }
    const appKind: AppConfig["appKind"] = !isExpo ? "bare" : deps["expo-dev-client"] ? "expo-dev-client" : "expo-go";
    const id = uniqueId(mobileDirs.length === 1 ? "mobile" : basename(dir) || "mobile", ids);
    appDirs.set(id, dir);
    const app: AppConfig = {
      title: mobileDirs.length === 1 ? "Mobile app" : `${basename(dir) || "Mobile"} app`,
      platform,
      runner: "maestro",
      flowsDir: rel(dir, ".maestro"),
      exclude: ["subflows/**", "setup/**", "vibeboard/**", "config.yaml"],
      inputs: appInputs(dir, scan, byName, lockfile),
      appKind,
    };
    if (info.scheme) app.scheme = info.scheme;
    else if (appKind === "expo-dev-client") notes.push(`${id}: no "scheme" found in app.json; set apps.${id}.scheme so the dev client can be opened by deep link.`);
    if (platform === "android" && !info.androidId) info.androidId = await gradleApplicationId(root, dir);
    const appId = platform === "android" ? (info.androidId ?? info.iosId) : (info.iosId ?? info.androidId);
    if (appId) app.appId = appId;
    if (isExpo) {
      app.bundler = {
        kind: "metro",
        cwd: dir || undefined,
        start: appKind === "expo-dev-client" ? "npx expo start --port ${port} --dev-client" : "npx expo start --port ${port}",
        port: { range: METRO_PORTS },
        ready: { url: "http://localhost:${port}/status", contains: "packager-status:running" },
        env: { BROWSER: "none", CI: "1" },
        clearOnEnvChange: true,
      };
      notes.push(`${id}: Expo app in ${where} (${appKind}${info.scheme ? `, scheme ${info.scheme}` : ""}); Metro per checkout on ports ${METRO_PORTS[0]}-${METRO_PORTS[1]}.`);
    } else {
      notes.push(`${id}: bare React Native app in ${where}; bare builds load one Metro on 8081, so its runs are serialized. Configure "build" and "bundler" by hand.`);
    }
    notes.push(
      platform === "ios"
        ? `${id}: platform ios (iOS simulators). For Android emulators set "platform": "android"${info.androidId ? ` and "appId": "${info.androidId}"` : ""}; the same Maestro flows run on both.`
        : `${id}: platform android (Android emulators: iOS simulators need macOS with Xcode).${appId ? "" : ` Set apps.${id}.appId to the Android package name.`}`,
    );
    const env = envFor(dir);
    if (env.length > 0) app.envFiles = env;
    apps[id] = app;
  }

  const webDirs: { dir: string; fw: WebFramework }[] = [];
  for (const dir of candidates) {
    if (mobileDirs.includes(dir)) continue;
    const fw = webFramework(scan.packages.get(dir), dir, scan, exec, runPrefix(pm, pnpm));
    if (!fw) continue;
    const viteRoot = fw.name === "Vite" ? viteRootBelow(dir, scan) : "";
    webDirs.push({ dir, fw: viteRoot ? { ...fw, start: `${exec} vite ${viteRoot} --port \${port} --strictPort` } : fw });
    if (viteRoot) notes.push(`${basename(dir) || "web"}: the Vite app's index.html is in ${rel(dir, viteRoot)}, so the dev server is started with that root.`);
  }
  const webAppByDir = new Map<string, string>();
  for (const { dir, fw } of webDirs) {
    const id = uniqueId(basename(dir) || "web", ids);
    const serviceName = id;
    appDirs.set(id, dir);
    webAppByDir.set(dir, id);
    services[serviceName] = {
      ...(dir ? { cwd: dir } : {}),
      start: fw.start,
      port: { range: WEB_PORTS },
      ready: { url: "http://localhost:${port}/" },
      ...(fw.env ? { env: fw.env } : {}),
      scope: "worktree",
    };
    const app: AppConfig = {
      title: titleCase(basename(dir) || "Web"),
      platform: "web",
      runner: "playwright",
      flowsDir: rel(dir, "e2e"),
      inputs: appInputs(dir, scan, byName, lockfile),
      appKind: "web",
      playwright: { service: serviceName },
    };
    const env = envFor(dir);
    if (env.length > 0) {
      app.envFiles = env;
      services[serviceName].envFile = env.find((f) => dirname(f) === (dir || ".")) ?? env[0];
    }
    apps[id] = app;
    notes.push(`${id}: ${fw.name} app in ${dir || "the repo root"}; dev server "${serviceName}" on ports ${WEB_PORTS[0]}-${WEB_PORTS[1]} (\`${fw.start}\`).`);
  }

  // API servers beside the web apps (client/ + server/): their own dev server, started with every web app's captures.
  const apiServices: string[] = [];
  // The repo root counts too when the web app lives in a subfolder (an Express API at the root, React in frontend/).
  const subWebApps = [...webAppByDir.keys()].filter(Boolean);
  for (const dir of candidates) {
    if ((!dir && (webAppByDir.has("") || subWebApps.length === 0)) || webAppByDir.has(dir) || mobileDirs.includes(dir)) continue;
    const pkg = scan.packages.get(dir);
    const deps = depsOf(pkg);
    if (!API_FRAMEWORKS.some((name) => deps[name])) continue;
    const script = apiScript(pkg?.scripts ?? {}, subWebApps);
    if (!script) continue;
    const ownLock = LOCKFILES.find((f) => existsSync(join(root, dir, f)));
    const run = ownLock === "package-lock.json" ? "npm run" : ownLock === "yarn.lock" ? "yarn" : runPrefix(pm, pnpm);
    const fixed = await envExamplePort(root, dir);
    const id = uniqueId(basename(dir) || "api", ids);
    services[id] = {
      ...(dir ? { cwd: dir } : {}),
      start: `${run} ${script}`,
      port: fixed ? { fixed } : { range: API_PORTS },
      env: { PORT: "${port}" },
      // An API often answers 404 at its root: any answer means it is up.
      ready: { url: "http://localhost:${port}/", status: [200, 204, 301, 302, 304, 401, 403, 404] },
      scope: "worktree",
    };
    const env = envFor(dir).find((f) => dirname(f) === dir);
    if (env) services[id].envFile = env;
    apiServices.push(id);
    notes.push(`${id}: API server in ${dir || "the repo root"} (\`${run} ${script}\`) on ${fixed ? `port ${fixed} (its .env.example)` : `ports ${API_PORTS[0]}-${API_PORTS[1]}`}; it starts with the web app's captures.`);
    if (fixed === 5000 || fixed === 7000) notes.push(`${id}: port ${fixed} is taken by AirPlay Receiver on macOS. Turn it off (System Settings → General → AirDrop & Handoff), or change PORT and the client's proxy target.`);
  }
  if (apiServices.length) {
    for (const dir of webAppByDir.keys()) {
      const web = services[webAppByDir.get(dir) as string];
      // A reference to the API's URL is what makes vibeboard start it with the web app (runner servicesFor).
      web.env = { ...web.env, ...Object.fromEntries(apiServices.map((id) => [`VIBEBOARD_${id.toUpperCase().replace(/[^A-Z0-9]/g, "_")}_URL`, `\${services.${id}.url}`])) };
    }
  }

  const appDirList = [...appDirs.values()];
  const claimedMaestro = new Set<string>();
  for (const mdir of scan.maestroDirs) {
    const owner = ownerDir(dirname(mdir) === "." ? "" : dirname(mdir), appDirList);
    const appId = owner === null ? undefined : [...appDirs.entries()].find(([id, d]) => d === owner && apps[id].runner === "maestro")?.[0];
    if (appId && !claimedMaestro.has(appId)) {
      claimedMaestro.add(appId);
      apps[appId].flowsDir = mdir;
      notes.push(`${appId}: Maestro flows found in ${mdir}.`);
    } else if (appId) {
      notes.push(`${appId}: another Maestro dir at ${mdir} was not used; add it as a separate app if it holds flows.`);
    } else {
      const parent = dirname(mdir) === "." ? "" : dirname(mdir);
      const id = uniqueId(basename(parent) || "mobile", ids);
      apps[id] = { title: titleCase(id), platform, runner: "maestro", flowsDir: mdir, exclude: ["subflows/**", "setup/**", "vibeboard/**", "config.yaml"], inputs: appInputs(parent, scan, byName, lockfile) };
      notes.push(`${id}: Maestro flows in ${mdir} with no app detected next to them; set appId, build and bundler by hand.`);
    }
  }
  for (const id of appDirs.keys()) {
    if (apps[id].runner === "maestro" && !claimedMaestro.has(id)) notes.push(`${id}: no .maestro dir yet; flows go in ${apps[id].flowsDir} (Explore with T3 writes them).`);
  }

  for (const cfg of scan.playwrightConfigs) {
    const dir = dirname(cfg) === "." ? "" : dirname(cfg);
    const webIds = [...webAppByDir.values()];
    const appId = webAppByDir.get(dir) ?? (webIds.length === 1 ? webIds[0] : undefined);
    const testDir = await playwrightTestDir(root, cfg);
    if (appId) {
      apps[appId].playwright = { ...apps[appId].playwright, config: cfg };
      if (testDir) apps[appId].flowsDir = testDir;
      notes.push(`${appId}: Playwright config ${cfg}${testDir ? ` (testDir ${testDir})` : ""}.`);
    } else {
      const id = uniqueId(basename(dir) || "web", ids);
      apps[id] = { title: titleCase(id), platform: "web", runner: "playwright", flowsDir: testDir ?? rel(dir, "e2e"), inputs: appInputs(dir, scan, byName, lockfile), playwright: { config: cfg } };
      notes.push(`${id}: Playwright config ${cfg} with no web framework detected; add a service for its dev server.`);
    }
  }
  for (const [dir, id] of webAppByDir) {
    if (!apps[id].playwright?.config) notes.push(`${id}: no Playwright config found in ${dir || "the repo root"}; flows go in ${apps[id].flowsDir}.`);
  }

  // A Django app at the root (manage.py): a web app served by runserver from a virtualenv in each checkout.
  const django = Object.keys(apps).length === 0 ? await djangoApp(root, scan) : null;
  if (django) {
    const id = uniqueId("web", ids);
    services[id] = { start: django.start, port: { range: WEB_PORTS }, ready: { url: "http://localhost:${port}/" }, scope: "worktree" };
    apps[id] = { title: "Web", platform: "web", runner: "playwright", flowsDir: "e2e", inputs: django.inputs, appKind: "web", playwright: { service: id } };
    notes.push(`${id}: Django app (manage.py); dev server "${id}" on ports ${WEB_PORTS[0]}-${WEB_PORTS[1]} with ${django.python} in a .venv per checkout. Flows are Playwright specs in e2e/ (vibeboard brings Playwright).`);
  }

  const config: VibeBoardConfig = { version: 1, name: scan.packages.get("")?.name?.replace(/^@[^/]+\//, "") || basename(root), baseBranch: opts.baseBranch, apps };
  if (Object.keys(services).length > 0) config.services = services;
  const worktree: NonNullable<VibeBoardConfig["worktree"]> = {};
  if (django) worktree.install = django.install;
  else if (pm) worktree.install = installCommand(pm, scan, pnpm);
  else if (scan.packages.has("")) {
    // No lockfile to install from exactly: a plain install still gives the checkout its tools.
    worktree.install = "npm install --no-audit --no-fund";
    notes.push("No lockfile: checkouts install with `npm install` (versions may drift from what you have).");
  }
  if (wsGlobs.length === 0) {
    // No workspaces: a package with its own lockfile (client/ and server/ side by side) installs on its own.
    const own: string[] = [];
    for (const dir of [...scan.packages.keys()].filter((d) => d && !d.split("/").includes("node_modules")).sort()) {
      const lock = LOCKFILES.find((f) => existsSync(join(root, dir, f)));
      if (!lock) continue;
      const subPm: PackageManager = lock.startsWith("pnpm") ? "pnpm" : lock.startsWith("bun") ? "bun" : lock === "yarn.lock" ? "yarn" : "npm";
      own.push(`(cd ${shellQuote(dir)} && ${installCommand(subPm, scan, subPm === "pnpm" ? pnpm : "pnpm")})`);
    }
    if (own.length) {
      worktree.install = [...(worktree.install ? [worktree.install] : []), ...own].join(" && ");
      notes.push(`Packages with their own lockfile install on their own: ${own.length}.`);
    }
  }
  if (worktree.install && usesPrisma(scan)) {
    // An install that skips dependency scripts (.npmrc ignore-scripts, pnpm 10's default) never generates the client.
    const typedSql = await usesTypedSql(root, scan);
    worktree.install += ` && ${exec} prisma generate${typedSql ? " --sql" : ""}`;
    notes.push(
      typedSql
        ? "Prisma TypedSQL: the install runs `prisma generate --sql`, which needs DATABASE_URL (a .env listed in worktree.copyFiles, or the local database)."
        : "Prisma: the install also runs `prisma generate` (an install that skips dependency scripts leaves the client ungenerated).",
    );
  }
  if (ignoredEnv.length > 0) {
    worktree.copyFiles = ignoredEnv;
    notes.push(`Env files copied into task worktrees and hashed into app inputs (gitignored): ${ignoredEnv.join(", ")}.`);
  }
  if (Object.keys(worktree).length > 0) config.worktree = worktree;
  if (Object.keys(apps).length === 0) notes.push("No app detected (no Expo/React Native app, web framework, .maestro dir or Playwright config). Add one under \"apps\".");
  return { config, notes };
}

/** Python 3 interpreters to try, newest first (a command on PATH). */
const PYTHONS = ["python3.14", "python3.13", "python3.12", "python3.11", "python3.10"];

/** The newest Python on PATH at least `min` (3.x minor), else plain python3. */
export function pickPython(min: number, onPath: (cmd: string) => boolean): string {
  for (const cmd of PYTHONS) if (Number(cmd.slice("python3.".length)) >= min && onPath(cmd)) return cmd;
  return "python3";
}

function commandOnPath(cmd: string): boolean {
  try {
    const sh = shellFor(`command -v ${cmd}`);
    execFileSync(sh.file, sh.args, { stdio: "ignore", timeout: 3000, windowsHide: true });
    return true;
  } catch {
    return false;
  }
}

/**
 * A Django project at the repo root: manage.py plus django in requirements.txt or pyproject.toml. Its start command
 * migrates (a fresh checkout's SQLite has no tables) and runs runserver on ${port}; its install makes a .venv with the
 * newest Python the project allows (uv when it has a uv.lock and uv is there). null for anything else.
 */
async function djangoApp(root: string, scan: Scan, onPath: (cmd: string) => boolean = commandOnPath): Promise<{ start: string; install: string; inputs: string[]; python: string } | null> {
  if (!scan.rootFiles.has("manage.py")) return null;
  const req = scan.rootFiles.has("requirements.txt") ? await readFile(join(root, "requirements.txt"), "utf8").catch(() => "") : "";
  const pyproject = scan.rootFiles.has("pyproject.toml") ? await readFile(join(root, "pyproject.toml"), "utf8").catch(() => "") : "";
  if (!/^\s*django\b/im.test(req) && !/["']django\b/i.test(pyproject)) return null;
  const min = Number(/requires-python\s*=\s*["'][^"'\d]*3\.(\d+)/.exec(pyproject)?.[1] ?? 10);
  const python = pickPython(min, onPath);
  const venv = `test -x .venv/bin/python || ${python} -m venv .venv`;
  const install =
    scan.rootFiles.has("uv.lock") && onPath("uv")
      ? `uv sync --frozen --python ${python}`
      : req
        ? `${venv} && .venv/bin/pip install -q -r requirements.txt`
        : `${venv} && .venv/bin/python -c "import tomllib,subprocess,sys; d=tomllib.load(open('pyproject.toml','rb'))['project'].get('dependencies',[]); subprocess.check_call([sys.executable,'-m','pip','install','-q',*d])"`;
  return {
    start: ".venv/bin/python manage.py migrate --noinput && exec .venv/bin/python manage.py runserver 127.0.0.1:${port} --noreload",
    install,
    inputs: ["**/*.py", "templates/**", "static/**", "**/templates/**", "requirements*.txt", "pyproject.toml", "uv.lock"],
    python,
  };
}

function titleCase(text: string): string {
  const words = text.replace(/[-_]+/g, " ").trim();
  return words ? words[0].toUpperCase() + words.slice(1) : text;
}

/** A path for /bin/sh: bare when it is plain, single-quoted otherwise. */
function shellQuote(path: string): string {
  return /^[\w./-]+$/.test(path) ? path : `'${path.replace(/'/g, "'\\''")}'`;
}

/** The PORT an API's env example names (PORT=9000), when the web app likely calls it there; null otherwise. */
async function envExamplePort(root: string, dir: string): Promise<number | null> {
  for (const f of [".env.example", ".env.sample", ".env.local.example"]) {
    const text = await readFile(join(root, dir, f), "utf8").catch(() => "");
    const port = Number(/^\s*PORT\s*=\s*["']?(\d{2,5})/m.exec(text)?.[1] ?? 0);
    if (port >= 1024 && port < 65536) return port;
  }
  return null;
}
