// Makes a task worktree runnable before the first capture: copies gitignored files
// (env files) from the main checkout and installs dependencies when node_modules is
// missing or what the install depends on changed since the last one: the lockfile, the
// root package.json's dependencies and install scripts, .npmrc, the install command, the Node.
import { execFile } from "node:child_process";
import { existsSync } from "node:fs";
import { copyFile, mkdir, readdir, readFile } from "node:fs/promises";
import { homedir, arch as machineArch } from "node:os";
import { dirname, join, resolve } from "node:path";
import { promisify } from "node:util";
import type { DatabaseSync } from "node:sqlite";
import { now, parseJson, sha256, toJson } from "../core/util.ts";
import type { VibeBoardConfig } from "../shared/config.ts";
import { sh, type ProcessAdapter } from "./procs.ts";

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
    if (resolve(mainRoot) === resolve(checkout)) return { copied: [], installed: false, skipped: true };
    if (!existsSync(checkout)) throw new Error(`checkout ${checkout} does not exist`);
    const copied = await this.copyFiles(mainRoot, checkout, filesToCopy(config));
    for (const file of copied) log(`worktree setup: copied ${file} from the main checkout`);
    const install = config.worktree?.install;
    if (!install) return { copied, installed: false, skipped: false };
    const key = await installKey(checkout, install, config.worktree?.node ?? null);
    const record = this.record(checkout);
    const hasModules = existsSync(join(checkout, "node_modules"));
    if (hasModules && record?.key === key) return { copied, installed: false, skipped: false };
    log(`worktree setup: ${hasModules ? "the lockfile, package.json, .npmrc, the Prisma schema or the install command changed" : "node_modules missing"}, running \`${install}\``);
    // Dev servers running on this checkout would crash while node_modules is replaced under them.
    if (hasModules) await input.beforeInstall?.();
    // Forget the last install first: one that is cancelled or fails half-way must not look current next time.
    this.db.prepare("DELETE FROM kv WHERE key = ?").run(kvKey(checkout));
    const env: Record<string, string | undefined> = { ...process.env, CI: "1" };
    if (config.worktree?.node) {
      const bin = await nodeBinDir(config.worktree.node, this.nvmRoot);
      if (!bin) throw new Error(`worktree setup: no Node ${config.worktree.node} for this machine's architecture under ~/.nvm (install one, or change worktree.node)`);
      env.PATH = `${bin}:${process.env.PATH ?? ""}`;
      log(`worktree setup: using Node ${config.worktree.node} from ${bin}`);
    }
    const res = await sh(this.procs, install, {
      cwd: checkout,
      env,
      timeoutMs: INSTALL_TIMEOUT_MS,
      signal: input.signal,
      onLine: (line) => log(line),
    });
    if (res.timedOut) throw new Error(`worktree setup: \`${install}\` timed out after 15 min`);
    if (res.code !== 0) throw new Error(`worktree setup: \`${install}\` failed (exit ${res.code ?? res.signal})`);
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
    for (const file of files) {
      const from = resolve(mainRoot, file);
      const to = resolve(checkout, file);
      // Only paths inside both checkouts; never overwrite what the worktree has.
      if (!from.startsWith(resolve(mainRoot)) || !to.startsWith(resolve(checkout))) continue;
      if (existsSync(to) || !existsSync(from)) continue;
      await mkdir(dirname(to), { recursive: true });
      await copyFile(from, to);
      copied.push(file);
    }
    return copied;
  }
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
      const { stdout } = await execFileAsync(join(bin, "node"), ["-p", "process.arch"], { timeout: 10_000 });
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
 * package.json, its .npmrc, the install command and the Node it ran on. A change to any of them installs again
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
  return sha256(toJson({ lock: await lockfileHash(checkout), manifest, npmrc, install, node, ...(prisma ? { prisma } : {}) }));
}

export async function lockfileHash(checkout: string): Promise<string | null> {
  for (const name of LOCKFILES) {
    try {
      return sha256(await readFile(join(checkout, name)));
    } catch {}
  }
  return null;
}
