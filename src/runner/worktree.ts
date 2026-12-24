// Makes a task worktree runnable before the first capture: copies gitignored files
// (env files) from the main checkout and installs dependencies when node_modules is
// missing or what the install depends on changed since the last one: the lockfile, the
// root package.json's dependencies and install scripts, .npmrc, the install command, the Node.
// ensureCheckoutDeps installs into the owner's own checkout too, but only when node_modules is missing and
// gitignored: a fresh clone captures and seeds without a manual install, and no tracked file is written.
import { execFile } from "node:child_process";
import { constants, existsSync } from "node:fs";
import { copyFile, lstat, mkdir, readdir, readFile, realpath } from "node:fs/promises";
import { homedir, arch as machineArch } from "node:os";
import { dirname, isAbsolute, join, relative, resolve, sep } from "node:path";
import { promisify } from "node:util";
import type { DatabaseSync } from "node:sqlite";
import { yarnFor } from "../core/yarn.ts";
import { now, parseJson, pnpmAllowBuilds, sha256, toJson } from "../core/util.ts";
import type { VibeBoardConfig } from "../shared/config.ts";
import { realProcesses, sh, type ExecResult, type ProcessAdapter } from "./procs.ts";

const LOCKFILES = ["pnpm-lock.yaml", "package-lock.json", "yarn.lock", "bun.lock", "bun.lockb"];
const INSTALL_TIMEOUT_MS = 15 * 60_000;
const execFileAsync = promisify(execFile);

export interface WorktreeSetupResult {
  copied: string[];
  installed: boolean;
  skipped: boolean;
}

interface SetupRecord {
  /** installKey() of the last install that finished. */
  key: string;
  at: string;
}

export class WorktreeSetup {
  private readonly db: DatabaseSync;
  private readonly procs: ProcessAdapter;
  private readonly inFlight = new Map<string, Promise<WorktreeSetupResult>>();
  private readonly nvmRoot: string;

  constructor(db: DatabaseSync, procs: ProcessAdapter, nvmRoot = join(homedir(), ".nvm", "versions", "node")) {
    this.db = db;
    this.procs = procs;
    this.nvmRoot = nvmRoot;
  }

  /** One setup per checkout at a time; concurrent callers share it. */
  ensure(input: { mainRoot: string; checkout: string; config: VibeBoardConfig; log: (line: string) => void; signal?: AbortSignal; beforeInstall?: () => Promise<void> }): Promise<WorktreeSetupResult> {
    const key = resolve(input.checkout);
    const running = this.inFlight.get(key);
    if (running) return running;
    const job = this.run(input).finally(() => this.inFlight.delete(key));
    this.inFlight.set(key, job);
    return job;
  }

  private async run(input: { mainRoot: string; checkout: string; config: VibeBoardConfig; log: (line: string) => void; signal?: AbortSignal; beforeInstall?: () => Promise<void> }): Promise<WorktreeSetupResult> {
    const { mainRoot, checkout, config, log } = input;
    if (resolve(mainRoot) === resolve(checkout)) {
      const installed = await ensureCheckoutDeps({ checkout, config, log, signal: input.signal, procs: this.procs });
      return { copied: [], installed, skipped: !installed };
    }
    if (!existsSync(checkout)) throw new Error(`checkout ${checkout} does not exist`);
    const copied = await this.copyFiles(mainRoot, checkout, filesToCopy(config));
    for (const file of copied) log(`worktree setup: copied ${file} from the main checkout`);
    const install = config.worktree?.install;
    if (!install) return { copied, installed: false, skipped: false };
    const key = await installKey(checkout, install, config.worktree?.node ?? null);
    const record = this.record(checkout);
    const hasModules = depsDirOf(checkout) !== null;
    if (hasModules && record?.key === key) return { copied, installed: false, skipped: false };
    log(`worktree setup: ${hasModules ? "the lockfile, the manifest (package.json, requirements, pyproject), .npmrc, the Prisma schema or the install command changed" : "dependencies missing (no node_modules or virtualenv)"}, running \`${install}\``);
    // Dev servers running on this checkout would crash while node_modules is replaced under them.
    if (hasModules) await input.beforeInstall?.();
    // Forget the last install first: one that is cancelled or fails half-way must not look current next time.
    this.db.prepare("DELETE FROM kv WHERE key = ?").run(kvKey(checkout));
    // pnpm 10 skips dependencies' build scripts (esbuild, sharp, Prisma) and pnpm 11 fails on them
    // (ERR_PNPM_IGNORED_BUILDS) and writes a pnpm-workspace.yaml into the checkout. A checkout of the owner's own
    // repo installs as their usual install would: builds allowed.
    const env: Record<string, string | undefined> = { ...process.env, CI: "1", ...pnpmAllowBuilds(checkout) };
    if (config.worktree?.node) {
      const bin = await nodeBinDir(config.worktree.node, this.nvmRoot);
      if (!bin) throw new Error(`worktree setup: no Node ${config.worktree.node} for this machine's architecture under ~/.nvm (install one, or change worktree.node)`);
      env.PATH = `${bin}:${process.env.PATH ?? ""}`;
      log(`worktree setup: using Node ${config.worktree.node} from ${bin}`);
    }
    const command = await yarnFor(install, checkout);
    if (command !== install) log(`worktree setup: yarn.lock is a Yarn 1 lockfile and yarn here is newer, running \`${command}\``);
    const res = await sh(this.procs, command, {
      cwd: checkout,
      env,
      timeoutMs: INSTALL_TIMEOUT_MS,
      signal: input.signal,
      onLine: (line) => log(line),
    });
    if (res.timedOut) throw new Error(`worktree setup: \`${install}\` timed out after 15 min`);
    if (res.code !== 0) throw new Error(`worktree setup: \`${install}\` failed (exit ${res.code ?? res.signal})${outputTail(res)}`);
    this.db
      .prepare("INSERT INTO kv (key, value, updated_at) VALUES (?, ?, ?) ON CONFLICT(key) DO UPDATE SET value = excluded.value, updated_at = excluded.updated_at")
      .run(kvKey(checkout), toJson({ key, at: now() } satisfies SetupRecord), now());
    return { copied, installed: true, skipped: false };
  }

  /** installKey() of the last install that finished in this checkout (null: none, or one that did not finish). */
  installedKey(checkout: string): string | null {
    return this.record(checkout)?.key ?? null;
  }

  private record(checkout: string): SetupRecord | null {
    const row = this.db.prepare("SELECT value FROM kv WHERE key = ?").get(kvKey(checkout)) as { value: string } | undefined;
    return parseJson<SetupRecord | null>(row?.value, null);
  }

  private async copyFiles(mainRoot: string, checkout: string, files: string[]): Promise<string[]> {
    const copied: string[] = [];
    const mainBase = await realpath(mainRoot).catch(() => resolve(mainRoot));
    const checkoutBase = await realpath(checkout).catch(() => resolve(checkout));
    const inside = (path: string, base: string) => path === base || path.startsWith(base.endsWith(sep) ? base : `${base}${sep}`);
    const hasSymlink = async (base: string, rel: string): Promise<boolean> => {
      let cur = base;
      for (const part of rel.split(/[\\/]/).filter((p) => p && p !== ".")) {
        cur = join(cur, part);
        const st = await lstat(cur).catch(() => null);
        if (!st) return false;
        if (st.isSymbolicLink()) return true;
      }
      return false;
    };
    for (const file of files) {
      if (!file || isAbsolute(file) || file.includes("\0") || file.split(/[\\/]/).includes("..")) continue;
      const from = resolve(mainBase, file);
      const to = resolve(checkoutBase, file);
      // Only paths strictly inside both checkouts; never follow symlinks or overwrite what the worktree has.
      if (!inside(from, mainBase) || !inside(to, checkoutBase)) continue;
      if (relative(mainBase, from).startsWith("..") || relative(checkoutBase, to).startsWith("..")) continue;
      if (await hasSymlink(checkoutBase, file)) continue;
      if (existsSync(to) || !existsSync(from)) continue;
      const realFrom = await realpath(from).catch(() => null);
      if (!realFrom || !inside(realFrom, mainBase)) continue;
      await mkdir(dirname(to), { recursive: true });
      const realToDir = await realpath(dirname(to)).catch(() => null);
      if (!realToDir || !inside(realToDir, checkoutBase)) continue;
      try {
        await copyFile(realFrom, to, constants.COPYFILE_EXCL);
      } catch (err) {
        if ((err as NodeJS.ErrnoException).code === "EEXIST") continue;
        throw err;
      }
      copied.push(file);
    }
    return copied;
  }
}

/** ": " and the last `n` non-empty lines a command printed (stdout and stderr), or "" when it printed nothing. */
export function outputTail(res: Pick<ExecResult, "stdout" | "stderr">, n = 5): string {
  const lines = `${res.stdout}\n${res.stderr}`.split("\n").map((l) => l.trimEnd()).filter((l) => l.trim());
  return lines.length ? `: ${lines.slice(-n).join("\n")}` : "";
}

const depsInFlight = new Map<string, Promise<boolean>>();

/**
 * Installs dependencies into a checkout that has a package.json but no node_modules, with config.worktree.install,
 * so the owner's fresh clone can start its dev servers and run seeds. Only when git ignores node_modules there, so no
 * tracked file is written. Returns true when it installed; throws "installing dependencies in <checkout> failed: …".
 * Concurrent callers for one checkout share one install.
 */
export function ensureCheckoutDeps(input: { checkout: string; config: VibeBoardConfig | null; log?: (line: string) => void; signal?: AbortSignal; procs?: ProcessAdapter }): Promise<boolean> {
  const key = resolve(input.checkout);
  const running = depsInFlight.get(key);
  if (running) return running;
  const job = installMissingDeps(input).finally(() => depsInFlight.delete(key));
  depsInFlight.set(key, job);
  return job;
}

async function installMissingDeps(input: { checkout: string; config: VibeBoardConfig | null; log?: (line: string) => void; signal?: AbortSignal; procs?: ProcessAdapter }): Promise<boolean> {
  const { checkout, config } = input;
  const install = config?.worktree?.install;
  if (!install) return false;
  const missing = missingDepsDir(checkout, install);
  if (!missing) return false;
  const procs = input.procs ?? realProcesses;
  const ignored = await procs.exec("git", ["check-ignore", "-q", missing], { cwd: checkout, timeoutMs: 10_000 });
  if (ignored.code !== 0) return false;
  input.log?.(`${missing} missing in ${checkout}: running \`${install}\``);
  const res = await sh(procs, await yarnFor(install, checkout), {
    cwd: checkout,
    env: { ...process.env, CI: "1", ...pnpmAllowBuilds(checkout) },
    timeoutMs: INSTALL_TIMEOUT_MS,
    signal: input.signal,
    onLine: (line) => input.log?.(line),
  });
  if (res.timedOut) throw new Error(`installing dependencies in ${checkout} failed: \`${install}\` timed out after 15 min`);
  if (res.code !== 0) throw new Error(`installing dependencies in ${checkout} failed: \`${install}\` exited ${res.code ?? res.signal}${outputTail(res)}`);
  return true;
}

/** Folders an install fills in the checkout: Node's node_modules, a Python virtualenv. */
export const DEPS_DIRS = ["node_modules", ".venv", "venv"];
/** Python manifests: their presence makes a checkout a Python one, and their contents are part of the install key. */
const PY_MANIFESTS = ["requirements.txt", "requirements-dev.txt", "pyproject.toml", "uv.lock", "poetry.lock", "Pipfile", "Pipfile.lock"];

/** The first install folder the checkout has (node_modules, .venv, venv); null when it has none. */
export function depsDirOf(checkout: string): string | null {
  return DEPS_DIRS.find((d) => existsSync(join(checkout, d))) ?? null;
}

const isPython = (checkout: string): boolean => PY_MANIFESTS.some((f) => existsSync(join(checkout, f)));

/** Files a package manager writes into node_modules when an install finishes (npm, pnpm, yarn classic, yarn berry). */
const INSTALL_DONE = [".package-lock.json", ".modules.yaml", ".yarn-integrity", ".yarn-state.yml"];

/**
 * Whether a checkout's node_modules is a finished install: one of the package managers' completion files, or at least
 * a .bin folder (bun writes no marker). An install cut off half way (a cancelled run, a restart) leaves neither.
 */
export function nodeModulesComplete(checkout: string): boolean {
  const dir = join(checkout, "node_modules");
  if (!existsSync(dir)) return false;
  return INSTALL_DONE.some((f) => existsSync(join(dir, f))) || existsSync(join(dir, ".bin"));
}

/**
 * The install folder a checkout lacks, for the install command: node_modules for a Node repo without it; for a
 * Python repo without a virtualenv, the one the command makes in place (`python -m venv .venv`, `uv sync`). null when
 * nothing is missing or the command installs somewhere vibeboard cannot see (pip into the system, poetry's cache).
 */
export function missingDepsDir(checkout: string, install: string): string | null {
  if (existsSync(join(checkout, "package.json"))) return nodeModulesComplete(checkout) ? null : "node_modules";
  if (!isPython(checkout) || existsSync(join(checkout, ".venv")) || existsSync(join(checkout, "venv"))) return null;
  if (/(?:^|[\s/])\.venv\b/.test(install) || /\buv\s+(?:sync|venv)\b/.test(install)) return ".venv";
  if (/-m\s+venv\s+venv\b|virtualenv\s+venv\b/.test(install)) return "venv";
  return null;
}

/**
 * The bin dir of the newest nvm install of Node `major` that runs on this machine's architecture
 * (an x64 build on an arm64 Mac fails with "bad CPU type"). Null when there is none.
 */
export async function nodeBinDir(major: string, nvmRoot: string): Promise<string | null> {
  let dirs: string[];
  try {
    dirs = await readdir(nvmRoot);
  } catch {
    return null;
  }
  const matching = dirs.filter((d) => d.startsWith(`v${major}.`)).sort((a, b) => compareVersions(b, a));
  for (const dir of matching) {
    const bin = join(nvmRoot, dir, "bin");
    try {
      const { stdout } = await execFileAsync(join(bin, "node"), ["-p", "process.arch"], { timeout: 10_000, windowsHide: true });
      if (stdout.trim() === machineArch()) return bin;
    } catch {}
  }
  return null;
}

/** Orders "v22.9.0" before "v22.21.1" (numeric, not lexical). */
function compareVersions(a: string, b: string): number {
  const pa = a.replace(/^v/, "").split(".").map(Number);
  const pb = b.replace(/^v/, "").split(".").map(Number);
  for (let i = 0; i < Math.max(pa.length, pb.length); i++) {
    const d = (pa[i] ?? 0) - (pb[i] ?? 0);
    if (d) return d;
  }
  return 0;
}

export function kvKey(checkout: string): string {
  return `worktree-setup:${resolve(checkout)}`;
}

/** worktree.copyFiles plus every app's envFiles (they are gitignored, so worktrees lack them). */
export function filesToCopy(config: VibeBoardConfig): string[] {
  const files = new Set<string>(config.worktree?.copyFiles ?? []);
  for (const app of Object.values(config.apps ?? {})) for (const f of app.envFiles ?? []) files.add(f);
  return [...files];
}

/** The fields of package.json an install depends on (not its other scripts, version or metadata). */
const INSTALL_FIELDS = ["dependencies", "devDependencies", "optionalDependencies", "peerDependencies", "bundleDependencies", "overrides", "resolutions", "pnpm", "workspaces", "packageManager", "engines"];
const INSTALL_SCRIPTS = ["preinstall", "install", "postinstall", "prepare"];

/**
 * What a finished install of a checkout stands for: its lockfile, the install-relevant part of its root
 * package.json, its .npmrc, its Python requirements and lockfiles, the install command and the Node it ran on. A change to any of them installs again
 * (a dependency added without a lockfile update, a postinstall added, `prisma generate` appended to the command).
 */
export async function installKey(checkout: string, install: string, node: string | null): Promise<string> {
  const pkg = parseJson<Record<string, unknown> | null>(await readFile(join(checkout, "package.json"), "utf8").catch(() => null), null);
  const scripts = (pkg?.scripts ?? {}) as Record<string, unknown>;
  const manifest = pkg ? { ...Object.fromEntries(INSTALL_FIELDS.map((k) => [k, pkg[k] ?? null])), scripts: Object.fromEntries(INSTALL_SCRIPTS.map((k) => [k, scripts[k] ?? null])) } : null;
  const npmrc = await readFile(join(checkout, ".npmrc"), "utf8").catch(() => null);
  // An install that runs `prisma generate` must run again when the schema changes, or the client lacks new models.
  const prismaPath = typeof (pkg?.prisma as { schema?: unknown } | undefined)?.schema === "string" ? String((pkg!.prisma as { schema: string }).schema) : "prisma/schema.prisma";
  const prisma = /\bprisma\b/.test(install) ? await readFile(join(checkout, prismaPath)).then(sha256).catch(() => null) : null;
  // A Python checkout installs again when its requirements or lockfile change (left out of Node keys, so they stay put).
  const python: Record<string, string> = {};
  const roots = await readdir(checkout).catch(() => [] as string[]);
  for (const name of new Set([...PY_MANIFESTS, ...roots.filter((f) => /^requirements[\w.-]*\.txt$/.test(f))])) {
    const hash = await readFile(join(checkout, name)).then(sha256).catch(() => null);
    if (hash) python[name] = hash;
  }
  return sha256(toJson({ lock: await lockfileHash(checkout), manifest, npmrc, install, node, ...(prisma ? { prisma } : {}), ...(Object.keys(python).length ? { python } : {}) }));
}

export async function lockfileHash(checkout: string): Promise<string | null> {
  for (const name of LOCKFILES) {
    try {
      return sha256(await readFile(join(checkout, name)));
    } catch {}
  }
  return null;
}
