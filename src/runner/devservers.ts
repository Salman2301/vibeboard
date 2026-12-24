// Dev servers belong to a checkout: one per (checkout, name), started lazily on an
// allocated port, verified to be served from that checkout (lsof cwd), stopped when
// idle or over the warm cap, restarted (with --clear for Metro) when their env changes.
import { closeSync, existsSync, mkdirSync, openSync, readFileSync, readSync, realpathSync, statSync } from "node:fs";
import { connect } from "node:net";
import { dirname, join, resolve, sep } from "node:path";
import type { DatabaseSync } from "node:sqlite";
import type { Logger } from "../core/context.ts";
import { yarnFor } from "../core/yarn.ts";
import { fillTemplate, newId, now, sha256 } from "../core/util.ts";
import type { PortSpec, ReadyCheck } from "../shared/config.ts";
import type { DevServer, Id } from "../shared/types.ts";
import type { PortAllocator } from "./ports.ts";
import { shellFor, stopGroup, tailLines, type ProcessAdapter } from "./procs.ts";
import { stripAnsi } from "./runlog.ts";

export interface DevServerSpec {
  start: string;
  cwd?: string;
  port: PortSpec;
  ready?: ReadyCheck;
  env?: Record<string, string>;
  envFile?: string;
  /** Metro: restart with --clear when the env changes (Expo inlines EXPO_PUBLIC_*). */
  clearOnEnvChange?: boolean;
  kind: "service" | "bundler";
}

export interface EnsureInput {
  projectId: Id;
  /** The checkout the server runs from. */
  checkout: string;
  /** The main checkout: env files are read from here. */
  mainRoot: string;
  name: string;
  spec: DevServerSpec;
  /** Template variables (services, bundler…); ${port} is added. */
  vars: Record<string, unknown>;
  log?: (line: string) => void;
  signal?: AbortSignal;
}

export interface DevServerUse {
  id: Id;
  name: string;
  port: number;
  url: string;
  pid: number | null;
  release(): void;
}

interface Row {
  id: string;
  project_id: string;
  checkout: string;
  name: string;
  port: number;
  pid: number | null;
  state: DevServer["state"];
  error: string | null;
  started_at: string | null;
  last_used_at: string | null;
  env_hash: string | null;
}

interface Live {
  inUse: number;
  memoryMb: number | null;
  listenerPid: number | null;
}

export interface DevServerDeps {
  db: DatabaseSync;
  home: string;
  procs: ProcessAdapter;
  ports: PortAllocator;
  log: Logger;
  fetch?: typeof fetch;
  onChange?: () => void;
}

const READY_POLL_MS = 1000;
const DEFAULT_READY_TIMEOUT_SEC = { service: 120, bundler: 180 };
/** Answers that mean "no such route": a server still booting refuses connections or answers 5xx, not these. */
const WRONG_ROUTE_STATUSES = [404, 405, 410];
/** How long a wrong-route answer may last before the start fails (a dev server may 404 until its first build). */
const WRONG_ROUTE_GRACE_MS = 45_000;

export interface ReadyProbe {
  ok: boolean;
  /** The HTTP status the ready URL answered, null when there was no HTTP answer. */
  status: number | null;
  /** What the check saw, for logs and errors. */
  seen: string;
}

/** Lines of a dev server's log that may say why it failed. */
const CAUSE_LINE = /\berror\b|cannot |not found|failed|No such file or directory|EADDRINUSE|ENOENT|EACCES/i;
/** Exit 127 from the shell: the start command's binary was not found. */
export const NOT_FOUND_HINT = " (the start command was not found: are dependencies installed in this checkout?)";
/** Package-manager epilogues ("npm error code 1", "ELIFECYCLE Command failed"): an error, never its cause. */
const EPILOGUE = /ELIFECYCLE|^npm (ERR!|error) (code|path|command|errno|Lifecycle|A complete log|signal)|^\s*error Command failed with exit code|exit code \d+\.?$/i;
/** How far back from the end of the log the cause is looked for (a stack trace follows it). */
const CAUSE_WINDOW = 60;

/**
 * Why a dev server failed to start, from the end of its log: the last error-looking line that is not a package
 * manager's epilogue, with the fix when vibeboard knows one. Null when the log says nothing that looks like it.
 * It is the first line of the start error, which is what a run keeps as its error.
 */
export function startFailureCause(log: string): string | null {
  const lines = tailLines(stripAnsi(log), CAUSE_WINDOW).map((l) => l.trim());
  const candidates = lines.filter((l) => CAUSE_LINE.test(l));
  const line = candidates.filter((l) => !EPILOGUE.test(l)).at(-1) ?? candidates.at(-1);
  if (!line) return null;
  const where = thrownAt(lines, lines.lastIndexOf(line));
  const cause = (line.length > 300 ? `${line.slice(0, 300)}…` : line) + (where ? ` (thrown at ${where})` : "");
  if (REMOVED_NODE_API.test(line)) return `${cause} (a dependency uses a Node.js API that Node ${process.versions.node} removed: upgrade that dependency, or run the app with the older Node it supports, e.g. pinned in .nvmrc)`;
  // Package managers that skip install scripts (an .npmrc with ignore-scripts, pnpm 10) never generate the Prisma client.
  if (/Cannot find module '\.prisma\/client/.test(log)) return `${cause} (the Prisma client is not generated: add \`prisma generate\` to worktree.install in vibeboard.config.json, e.g. "npm ci && npx prisma generate")`;
  const envVar = missingEnvVar(lines.join("\n"));
  if (envVar) return `${cause} (the app needs ${envVar}: start the local services on the Setup page, or set it in localEnv.env in vibeboard.config.json, or list the .env file that has it under worktree.copyFiles)`;
  return cause;
}

/** Errors of Node.js APIs that newer Node versions removed (SlowBuffer in Node 25, util.isArray and friends). */
const REMOVED_NODE_API = /\bSlowBuffer\b|\butil\.(is[A-Z]\w*|print|puts|debug|error|log|_extend)\b.* is not a function|\bprocess\.binding\b.*(not|no longer) (supported|a function)/;
/** `/abs/file.js:12` (the line Node prints above the code and its caret) or a stack frame's location. */
const FILE_LINE = /((?:file:\/\/)?(?:\/|[A-Za-z]:\\)[^\s()]+?:\d+)(?::\d+)?\)?$/;

/**
 * Where the error on line `at` was thrown, shortened (`node_modules/pkg/file.js:37`): the file:line Node prints a
 * few lines above an uncaught error, else its first stack frame outside Node's internals. Null when neither is there.
 */
export function thrownAt(lines: readonly string[], at: number): string | null {
  if (at < 0) return null;
  const caret = lines.slice(Math.max(0, at - 6), at).findIndex((l) => /^\^+$/.test(l.trim()));
  if (caret >= 0) {
    for (let i = Math.max(0, at - 6) + caret - 1; i >= Math.max(0, at - 8); i--) {
      const m = FILE_LINE.exec(lines[i].trim());
      if (m) return shortLocation(m[1]);
    }
  }
  for (const l of lines.slice(at + 1, at + 8)) {
    if (!/^at\s/.test(l.trim())) continue;
    if (/\(node:|^at node:|\bnode:internal/.test(l.trim())) continue;
    const m = /^at\s+(?:.*?\()?([^\s()]+?:\d+)(?::\d+)?\)?$/.exec(l.trim());
    if (m) return shortLocation(m[1]);
  }
  return null;
}

function shortLocation(loc: string): string {
  const path = loc.replace(/^file:\/\//, "");
  const nm = path.lastIndexOf("node_modules/");
  if (nm >= 0) return path.slice(nm);
  return path.split(/[\\/]/).slice(-3).join("/");
}

/** The env var an app's error says is missing ("POSTGRES_URL environment variable is not set"), or null. */
export function missingEnvVar(log: string): string | null {
  const m =
    /\b([A-Z][A-Z0-9_]{2,})\b (?:environment variable |env var(?:iable)? )?is (?:not set|missing|required|undefined)/.exec(log) ??
    /(?:missing|required|undefined) (?:environment variable|env var(?:iable)?)s?:? ['"`]?([A-Z][A-Z0-9_]{2,})/i.exec(log) ??
    /process\.env\.([A-Z][A-Z0-9_]{2,}) is (?:not set|undefined|missing)/.exec(log);
  return m?.[1] ?? null;
}

function errorReason(err: unknown): string {
  const e = err as { name?: string; message?: string; cause?: { code?: string; message?: string } };
  if (e?.name === "TimeoutError") return "timed out after 5 s";
  return e?.cause?.code ?? e?.cause?.message ?? e?.message ?? String(err);
}

export function serverUrl(port: number): string {
  return `http://localhost:${port}`;
}

/** KEY=VALUE lines (dotenv subset): comments, `export`, single/double quotes. */
export function parseEnvFile(text: string): Record<string, string> {
  const out: Record<string, string> = {};
  for (const raw of text.split(/\r?\n/)) {
    const line = raw.trim();
    if (!line || line.startsWith("#")) continue;
    const m = /^(?:export\s+)?([A-Za-z_][A-Za-z0-9_.-]*)\s*=\s*(.*)$/.exec(line);
    if (!m) continue;
    let value = m[2];
    if (value.startsWith('"') && value.lastIndexOf('"') > 0) value = value.slice(1, value.lastIndexOf('"')).replace(/\\n/g, "\n").replace(/\\"/g, '"');
    else if (value.startsWith("'") && value.lastIndexOf("'") > 0) value = value.slice(1, value.lastIndexOf("'"));
    else value = value.replace(/\s+#.*$/, "").trim();
    out[m[1]] = value;
  }
  return out;
}

export function resolveServerEnv(spec: DevServerSpec, vars: Record<string, unknown>, mainRoot: string): { env: Record<string, string>; hash: string } {
  let fileEnv: Record<string, string> = {};
  if (spec.envFile) {
    const path = resolve(mainRoot, spec.envFile);
    if (isWithin(path, mainRoot) && existsSync(path)) fileEnv = parseEnvFile(readFileSync(path, "utf8"));
  }
  const env: Record<string, string> = { BROWSER: "none", ...fileEnv };
  for (const [k, v] of Object.entries(spec.env ?? {})) env[k] = fillTemplate(String(v), vars);
  const sorted = Object.keys(env)
    .sort()
    .map((k) => `${k}=${env[k]}`)
    .join("\n");
  return { env, hash: sha256(`${spec.start}\n${spec.cwd ?? ""}\n${sorted}`).slice(0, 16) };
}

function realOrSelf(path: string): string {
  const target = resolve(path);
  try {
    return realpathSync(target);
  } catch {
    const parent = dirname(target);
    if (parent === target) return target;
    return join(realOrSelf(parent), target.slice(parent.length + (parent.endsWith(sep) ? 0 : 1)));
  }
}

const TAIL_READ_BYTES = 64 * 1024;

function readTailSlice(file: string, from: number): string {
  const size = statSync(file).size;
  const start = Math.max(from, size - TAIL_READ_BYTES);
  const length = size - start;
  if (length <= 0) return "";
  const fd = openSync(file, "r");
  try {
    const buf = Buffer.allocUnsafe(length);
    const bytesRead = readSync(fd, buf, 0, length, start);
    return buf.subarray(0, bytesRead).toString("utf8");
  } finally {
    closeSync(fd);
  }
}

export function isWithin(child: string, parent: string): boolean {
  const c = realOrSelf(child);
  const p = realOrSelf(parent);
  return c === p || c.startsWith(p.endsWith(sep) ? p : p + sep);
}

export class DevServerManager {
  private readonly deps: DevServerDeps;
  private readonly live = new Map<Id, Live>();
  private readonly locks = new Map<string, Promise<unknown>>();

  /** Overridable in tests. */
  readyPollMs = READY_POLL_MS;
  wrongRouteGraceMs = WRONG_ROUTE_GRACE_MS;

  constructor(deps: DevServerDeps) {
    this.deps = deps;
  }

  private get db(): DatabaseSync {
    return this.deps.db;
  }

  private liveOf(id: Id): Live {
    let l = this.live.get(id);
    if (!l) {
      l = { inUse: 0, memoryMb: null, listenerPid: null };
      this.live.set(id, l);
    }
    return l;
  }

  private changed(): void {
    this.deps.onChange?.();
  }

  /** On daemon start: keep servers whose process survived, forget the rest. */
  recover(): void {
    for (const row of this.rows()) {
      if (row.pid != null && row.state === "up" && this.deps.procs.alive(row.pid)) continue;
      this.db.prepare("DELETE FROM dev_servers WHERE id = ?").run(row.id);
    }
  }

  rows(): Row[] {
    return this.db.prepare("SELECT * FROM dev_servers ORDER BY checkout, name").all() as unknown as Row[];
  }

  list(projectId?: Id): DevServer[] {
    return this.rows()
      .filter((r) => !projectId || r.project_id === projectId)
      .map((r) => ({
        id: r.id,
        projectId: r.project_id,
        checkout: r.checkout,
        name: r.name,
        port: r.port,
        pid: r.pid,
        state: r.state,
        url: serverUrl(r.port),
        error: r.error,
        memoryMb: this.live.get(r.id)?.memoryMb ?? null,
        startedAt: r.started_at,
        lastUsedAt: r.last_used_at,
      }));
  }

  /** Make sure the server is up for this checkout and hold it for the caller's run. */
  ensure(input: EnsureInput): Promise<DevServerUse> {
    const key = `${input.checkout}\u0000${input.name}`;
    const prev = this.locks.get(key) ?? Promise.resolve();
    const next = prev.catch(() => {}).then(() => this.ensureLocked(input));
    this.locks.set(key, next);
    return next;
  }

  private async ensureLocked(input: EnsureInput): Promise<DevServerUse> {
    const say = input.log ?? (() => {});
    // Hashed before the port is known, so `${port}` stays literal and a new port is not an env change.
    const { hash } = resolveServerEnv(input.spec, input.vars, input.mainRoot);
    let row = this.find(input.checkout, input.name);
    let clear = false;
    if (row && row.state === "up" && row.pid != null && this.deps.procs.alive(row.pid)) {
      if (row.env_hash !== hash) {
        say(`${input.name}: env changed, restarting${input.spec.kind === "bundler" && input.spec.clearOnEnvChange !== false ? " with --clear" : ""}`);
        clear = input.spec.kind === "bundler" && input.spec.clearOnEnvChange !== false;
        await this.stopRow(row);
        row = null;
      } else if (await this.isReady(input.spec, row.port, input.vars)) {
        await this.verifyListener(row.port, input.checkout);
        return this.use(row);
      } else {
        say(`${input.name}: not answering on port ${row.port}, restarting`);
        await this.stopRow(row);
        row = null;
      }
    } else if (row) {
      this.db.prepare("DELETE FROM dev_servers WHERE id = ?").run(row.id);
      row = null;
    }
    return this.start(input, hash, clear);
  }

  private find(checkout: string, name: string): Row | null {
    return (this.db.prepare("SELECT * FROM dev_servers WHERE checkout = ? AND name = ?").get(checkout, name) as unknown as Row | undefined) ?? null;
  }

  private async start(input: EnsureInput, hash: string, clear: boolean): Promise<DevServerUse> {
    const say = input.log ?? (() => {});
    const { spec } = input;
    if (!/^[a-z0-9][a-z0-9_-]*$/i.test(input.name)) throw new Error(`Invalid dev server name "${input.name}"`);
    const cwd = resolve(input.checkout, spec.cwd ?? "");
    if (!isWithin(cwd, input.checkout)) throw new Error(`${input.name}: cwd "${spec.cwd}" must stay inside the checkout`);
    if (spec.port.fixed != null) await this.takeOverFixedPort(spec.port.fixed, input);
    const id = newId("dev");
    const port = await this.deps.ports.allocate(spec.port, (p) => {
      this.db
        .prepare("INSERT INTO dev_servers (id, project_id, checkout, name, port, pid, state, error, started_at, last_used_at, env_hash) VALUES (?, ?, ?, ?, ?, NULL, 'starting', NULL, ?, ?, ?)")
        .run(id, input.projectId, input.checkout, input.name, p, now(), now(), hash);
      return p;
    });
    this.changed();
    const vars = { ...input.vars, port };
    const { env } = resolveServerEnv(spec, vars, input.mainRoot);
    // yarn.lock sits next to the package, or at the root of a workspace.
    const start = await yarnFor(fillTemplate(spec.start, vars), input.checkout);
    const command = (spec.cwd ? await yarnFor(start, cwd) : start) + (clear ? " --clear" : "");
    const logDir = join(this.deps.home, "projects", input.projectId, "devservers");
    mkdirSync(logDir, { recursive: true });
    const logFile = resolve(logDir, `${input.name}-${port}.log`);
    if (!isWithin(logFile, logDir)) throw new Error(`Invalid dev server log path for "${input.name}"`);
    say(`${input.name}: starting on port ${port} in ${cwd}`);
    // The log is appended to across starts: the cause of a failed start is looked for in this start's part only.
    const logStart = fileSize(logFile);
    const shell = shellFor(command);
    const handle = this.deps.procs.spawn(shell.file, shell.args, { cwd, env: { ...process.env, ...env, PORT: String(port) }, logFile });
    this.db.prepare("UPDATE dev_servers SET pid = ? WHERE id = ?").run(handle.pid, id);
    let exited: { code: number | null } | null = null;
    void handle.done.then((r) => {
      exited = r;
      const row = this.db.prepare("SELECT state FROM dev_servers WHERE id = ?").get(id) as { state: string } | undefined;
      if (row && row.state !== "starting") {
        this.db.prepare("UPDATE dev_servers SET state = 'down', pid = NULL WHERE id = ?").run(id);
        this.changed();
      }
    });
    const timeoutSec = spec.ready?.timeoutSec ?? DEFAULT_READY_TIMEOUT_SEC[spec.kind];
    const deadline = Date.now() + timeoutSec * 1000;
    let lastSeen = "";
    // Since when the server has kept answering "no such route": it is up, the ready URL is wrong.
    let wrongRouteSince: number | null = null;
    // Since when it has kept answering 500 (not 502-504, which a booting server or proxy answers): the app is up
    // and failing, and its log says why.
    let serverErrorSince: number | null = null;
    try {
      while (true) {
        if (input.signal?.aborted) throw new Error("cancelled");
        if (exited) {
          const code = (exited as { code: number | null }).code;
          throw new Error(`${input.name} exited (code ${code}) before it was ready:${this.causeOf(logFile, logStart)}${code === 127 ? NOT_FOUND_HINT : ""}\n${this.logTail(logFile, logStart)}`);
        }
        const probe = await this.probe(spec, port, vars);
        if (probe.ok) break;
        if (probe.seen !== lastSeen) {
          say(`${input.name}: not ready yet, ${probe.seen}`);
          lastSeen = probe.seen;
        }
        const wrongRoute = probe.status != null && WRONG_ROUTE_STATUSES.includes(probe.status) && !spec.ready?.status?.length;
        wrongRouteSince = wrongRoute ? (wrongRouteSince ?? Date.now()) : null;
        if (wrongRouteSince != null && Date.now() - wrongRouteSince >= this.wrongRouteGraceMs) {
          const forSec = Math.round((Date.now() - wrongRouteSince) / 1000);
          throw new Error(
            `${input.name} is up on port ${port}, but its ready check keeps failing: ${probe.seen} for ${forSec} s. ` +
              `Point the ready url of ${input.name} in vibeboard.config.json at a route the server itself answers with 2xx/3xx in a fresh checkout ` +
              `(a health endpoint, not a build output: git-ignored files such as dist/ are not in worktrees), or list the status it answers in ready.status.\n${this.logTail(logFile, logStart)}`,
          );
        }
        serverErrorSince = probe.status === 500 && !spec.ready?.status?.length ? (serverErrorSince ?? Date.now()) : null;
        if (serverErrorSince != null && Date.now() - serverErrorSince >= this.wrongRouteGraceMs) {
          const forSec = Math.round((Date.now() - serverErrorSince) / 1000);
          throw new Error(`${input.name} is up on port ${port}, but it answers 500 (a server error) for ${forSec} s:${this.causeOf(logFile, logStart) || ` ${probe.seen}`}\n${this.logTail(logFile, logStart)}`);
        }
        if (Date.now() > deadline) {
          const cause = this.causeOf(logFile, logStart);
          throw new Error(`${input.name} was not ready after ${timeoutSec} s on port ${port} (last check: ${probe.seen})${cause ? `:${cause}` : "."}\n${this.logTail(logFile, logStart)}`);
        }
        await new Promise((r) => setTimeout(r, this.readyPollMs));
      }
      await this.verifyListener(port, input.checkout);
    } catch (err) {
      const message = (err as Error).message;
      if (handle.pid != null) await stopGroup(this.deps.procs, handle.pid);
      this.db.prepare("UPDATE dev_servers SET state = 'failed', pid = NULL, error = ? WHERE id = ?").run(message.split("\n")[0], id);
      this.changed();
      throw err;
    }
    this.db.prepare("UPDATE dev_servers SET state = 'up', error = NULL WHERE id = ?").run(id);
    say(`${input.name}: up at ${serverUrl(port)}`);
    this.changed();
    const row = this.find(input.checkout, input.name);
    if (!row) throw new Error(`${input.name} disappeared while starting`);
    const use = this.use(row);
    void this.enforceWarmCap();
    return use;
  }

  /** A fixed port is shared by every checkout: take it over from an idle server, refuse a busy one. */
  private async takeOverFixedPort(port: number, input: EnsureInput): Promise<void> {
    const holder = this.db.prepare("SELECT * FROM dev_servers WHERE port = ?").get(port) as unknown as Row | undefined;
    if (!holder) return;
    if ((this.live.get(holder.id)?.inUse ?? 0) > 0) throw new Error(`port ${port} is held by ${holder.name} of ${holder.checkout} for another run; ${input.name} of ${input.checkout} has to wait`);
    input.log?.(`${input.name}: stopping ${holder.name} of ${holder.checkout} to take port ${port}`);
    await this.stopRow(holder);
  }

  /** " <cause>" for the first line of a start error, "" when the log names none. */
  private causeOf(file: string, from: number): string {
    try {
      const cause = startFailureCause(readTailSlice(file, from));
      return cause ? ` ${cause}` : "";
    } catch {
      return "";
    }
  }

  /** The last lines this start wrote (the log file is appended to across starts: earlier ones are not shown). */
  private logTail(file: string, from: number): string {
    try {
      return tailLines(readTailSlice(file, from), 15).join("\n");
    } catch {
      return "";
    }
  }

  private use(row: Row): DevServerUse {
    const live = this.liveOf(row.id);
    live.inUse++;
    this.touch(row.id);
    let released = false;
    return {
      id: row.id,
      name: row.name,
      port: row.port,
      url: serverUrl(row.port),
      pid: row.pid,
      release: () => {
        if (released) return;
        released = true;
        live.inUse = Math.max(0, live.inUse - 1);
        this.touch(row.id);
      },
    };
  }

  private touch(id: Id): void {
    this.db.prepare("UPDATE dev_servers SET last_used_at = ? WHERE id = ?").run(now(), id);
  }

  async isReady(spec: DevServerSpec, port: number, vars: Record<string, unknown>): Promise<boolean> {
    return (await this.probe(spec, port, vars)).ok;
  }

  /** One ready check, with what it saw ("GET http://localhost:4400/ answered 404 Not Found"). */
  async probe(spec: DevServerSpec, port: number, vars: Record<string, unknown>): Promise<ReadyProbe> {
    const ready = spec.ready ?? (spec.kind === "bundler" ? { url: "http://127.0.0.1:${port}/status", contains: "packager-status:running" } : null);
    if (!ready) {
      const ok = await tcpAccepts(port);
      return { ok, status: null, seen: ok ? `port ${port} accepts connections` : `nothing listens on port ${port} yet` };
    }
    const url = fillTemplate(ready.url, { ...vars, port });
    try {
      const res = await (this.deps.fetch ?? fetch)(url, { redirect: "manual", signal: AbortSignal.timeout(5000) });
      const answered = `GET ${url} answered ${res.status}${res.statusText ? ` ${res.statusText}` : ""}`;
      // 401: the server is up and asks for a sign-in (an app whose every route is behind one); the flows sign in.
      const ok = ready.status?.length ? ready.status.includes(res.status) : (res.status >= 200 && res.status < 400) || res.status === 401;
      if (!ok) {
        await res.body?.cancel();
        return { ok: false, status: res.status, seen: answered };
      }
      if (ready.contains) {
        const has = (await res.text()).includes(ready.contains);
        return { ok: has, status: res.status, seen: has ? answered : `${answered} without "${ready.contains}" in the body` };
      }
      await res.body?.cancel();
      return { ok: true, status: res.status, seen: answered };
    } catch (err) {
      return { ok: false, status: null, seen: `GET ${url} got no answer (${errorReason(err)})` };
    }
  }

  /** The process listening on the port must run from the checkout (never screenshot another checkout's server). */
  async verifyListener(port: number, checkout: string): Promise<void> {
    const pid = await this.listenerPid(port);
    if (pid == null) return;
    const res = await this.deps.procs.exec("lsof", ["-a", "-p", String(pid), "-d", "cwd", "-Fn"], { timeoutMs: 10_000 });
    const cwd = res.stdout
      .split("\n")
      .find((l) => l.startsWith("n"))
      ?.slice(1);
    if (!cwd) return;
    if (!isWithin(cwd, checkout)) throw new Error(`port ${port} is served from ${cwd}, not from ${checkout}: refusing to capture another checkout's server`);
  }

  async listenerPid(port: number): Promise<number | null> {
    const res = await this.deps.procs.exec("lsof", ["-nP", "-a", `-iTCP:${port}`, "-sTCP:LISTEN", "-Fp"], { timeoutMs: 10_000 });
    if (res.code !== 0) return null;
    const line = res.stdout.split("\n").find((l) => /^p\d+$/.test(l));
    return line ? Number(line.slice(1)) : null;
  }

  private async stopRow(row: Row): Promise<void> {
    if (row.pid != null) await stopGroup(this.deps.procs, row.pid);
    this.db.prepare("DELETE FROM dev_servers WHERE id = ?").run(row.id);
    this.live.delete(row.id);
    this.changed();
  }

  async stopCheckout(checkout: string): Promise<void> {
    for (const row of this.rows()) if (row.checkout === checkout || isWithin(row.checkout, checkout)) await this.stopRow(row);
  }

  async stopAll(): Promise<void> {
    for (const row of this.rows()) await this.stopRow(row);
  }

  /** Stop servers idle longer than idleMin; forget failed ones. */
  async sweep(idleMin: number, nowMs = Date.now()): Promise<void> {
    for (const row of this.rows()) {
      if ((this.live.get(row.id)?.inUse ?? 0) > 0) continue;
      const last = Date.parse(row.last_used_at ?? row.started_at ?? "") || 0;
      const idle = nowMs - last > idleMin * 60_000;
      if (row.state === "failed" || row.state === "down" || (idle && row.state === "up")) {
        this.deps.log.info(`dev server ${row.name} of ${row.checkout} stopped (${row.state === "up" ? "idle" : row.state})`);
        await this.stopRow(row);
      }
    }
  }

  maxWarm = 4;

  /** LRU cap on how many servers stay warm. */
  async enforceWarmCap(maxWarm = this.maxWarm): Promise<void> {
    const up = this.rows()
      .filter((r) => r.state === "up" && (this.live.get(r.id)?.inUse ?? 0) === 0)
      .sort((a, b) => (a.last_used_at ?? "").localeCompare(b.last_used_at ?? ""));
    const total = this.rows().filter((r) => r.state === "up").length;
    let excess = total - maxWarm;
    for (const row of up) {
      if (excess <= 0) break;
      this.deps.log.info(`dev server ${row.name} of ${row.checkout} stopped (over the warm cap of ${maxWarm})`);
      await this.stopRow(row);
      excess--;
    }
  }

  /** Resident memory of each server's listening process. */
  async refreshMemory(): Promise<void> {
    for (const row of this.rows()) {
      if (row.state !== "up" || row.pid == null) continue;
      const live = this.liveOf(row.id);
      live.listenerPid = (await this.listenerPid(row.port)) ?? row.pid;
      const res = await this.deps.procs.exec("ps", ["-o", "rss=", "-p", String(live.listenerPid)], { timeoutMs: 5000 });
      const kb = Number(res.stdout.trim());
      live.memoryMb = Number.isFinite(kb) && kb > 0 ? Math.round(kb / 1024) : null;
    }
  }

  inUse(id: Id): number {
    return this.live.get(id)?.inUse ?? 0;
  }
}

function fileSize(path: string): number {
  try {
    return statSync(path).size;
  } catch {
    return 0;
  }
}

function tcpAccepts(port: number): Promise<boolean> {
  return new Promise((resolve) => {
    const socket = connect({ port, host: "127.0.0.1" });
    const done = (ok: boolean) => {
      socket.destroy();
      resolve(ok);
    };
    socket.setTimeout(2000, () => done(false));
    socket.once("connect", () => done(true));
    socket.once("error", () => done(false));
  });
}
