// vibeboard.config.json `localEnv`: its validation (called from validateConfig in src/board/config-file.ts) and
// the plan the local environment runs: what the config says, with detection filling what it leaves out. The
// env merged into captures comes from the config, or from detection when the config names no start command
// (vibeboard's own Postgres, or a SQLite app's database file and local secrets). A relative SQLite `file:` URL
// becomes an absolute one under the project folder, so every checkout shares one database file.
import { dirname, isAbsolute, join } from "node:path";
import type { DetectedStack, LocalEnvConfig, LocalEnvPlan } from "../shared/localenv.ts";

const KEYS = ["enabled", "compose", "up", "down", "seed", "env", "migrate", "cleanup"];
const ENV_KEY = /^[A-Za-z_][A-Za-z0-9_]*$/;

export const quote = (path: string): string => (/^[\w./-]+$/.test(path) ? path : `'${path.replace(/'/g, "'\\''")}'`);

/** `docker compose -f a -f b` for these files (none: plain `docker compose`). */
export function composeCommand(files: string[]): string {
  return ["docker compose", ...files.map((f) => `-f ${quote(f)}`)].join(" ");
}

const isObject = (v: unknown): v is Record<string, unknown> => typeof v === "object" && v !== null && !Array.isArray(v);

/** Problems with a `localEnv` block, appended to errors (the config's own messages style). */
export function checkLocalEnv(value: unknown, errors: string[]): void {
  if (!isObject(value)) {
    errors.push(`localEnv must be an object, e.g. { "compose": ["compose.yaml"], "seed": "npm run db:seed", "env": { "DATABASE_URL": "postgres://postgres:postgres@localhost:5432/app" } }`);
    return;
  }
  if (value.enabled !== undefined && typeof value.enabled !== "boolean") errors.push(`localEnv.enabled must be true or false`);
  if (value.compose !== undefined) {
    const c = value.compose;
    if (!Array.isArray(c) || c.some((f) => typeof f !== "string" || !f.trim())) errors.push(`localEnv.compose must be a list of compose files, relative to the repo root`);
    else if (c.some((f: string) => f.startsWith("/") || f.split(/[\\/]/).includes(".."))) errors.push(`localEnv.compose: files must stay inside the repo (no absolute paths or "..")`);
  }
  for (const key of ["up", "down", "seed", "migrate", "cleanup"] as const) {
    const cmd = value[key];
    if (cmd !== undefined && (typeof cmd !== "string" || !cmd.trim())) errors.push(`localEnv.${key} must be a shell command`);
  }
  if (value.env !== undefined) {
    if (!isObject(value.env)) errors.push(`localEnv.env must be an object of strings, e.g. { "DATABASE_URL": "postgres://…@localhost:5432/app" }`);
    else
      for (const [k, v] of Object.entries(value.env)) {
        if (!ENV_KEY.test(k)) errors.push(`localEnv.env: "${k}" is not an env var name`);
        if (typeof v !== "string") errors.push(`localEnv.env.${k} must be a string`);
      }
  }
  for (const key of Object.keys(value)) if (!KEYS.includes(key)) errors.push(`localEnv: unknown key "${key}" (localEnv has ${KEYS.join(", ")})`);
}

// A value that connects to a database or backing service: a database URL scheme, or a *_URL/_URI/_DSN/_HOST
// key named after one (DATABASE_URL, PGHOST, SUPABASE_URL, REDIS_URL, …).
const SERVICE_SCHEME = /^(postgres(ql)?|mysql|mariadb|mongodb(\+srv)?|rediss?|amqps?|sqlserver|mssql|cockroachdb|clickhouse):\/\//i;
const SERVICE_KEY = /(^|_)(DATABASE|DB|POSTGRES|PG|MYSQL|MARIADB|MONGO|REDIS|SUPABASE|AMQP|RABBIT)\w*(URL|URI|DSN|HOST)$/i;
const LOCAL_HOST = /^(localhost|127(\.\d{1,3}){3}|0\.0\.0\.0|::1|host\.docker\.internal|[\w-]+\.localhost)$/i;

export function isServiceVar(key: string, value: string): boolean {
  return SERVICE_SCHEME.test(value) || SERVICE_KEY.test(key);
}

/** The value reaches this machine: a local host (URL or bare host[:port]), a socket path or a file (SQLite). */
export function pointsHere(value: string): boolean {
  const v = value.trim();
  if (!v || v.startsWith("/") || /^file:/i.test(v)) return true;
  if (v.includes("://")) {
    try {
      return LOCAL_HOST.test(new URL(v).hostname.replace(/^\[|\]$/g, ""));
    } catch {
      return false;
    }
  }
  return LOCAL_HOST.test(v.replace(/^\[|\]$/g, "").replace(/:\d+$/, ""));
}

/**
 * Why seeding with this env (localEnv.env, the only env a seed gets) could reach a database that is not on this
 * machine, or null. Without env the seed runs on the app's own settings (its .env), which may be production's.
 * Names keys only, never values.
 */
export function seedTargetProblem(env: Record<string, string>, productionData: boolean): string | null {
  const keys = Object.keys(env);
  if (!keys.length) return "localEnv.env in vibeboard.config.json is empty, so the seed would use the app's own settings (its .env), which may point at a real database. Add the local stack's DATABASE_URL (and the like) to localEnv.env, or use Set up with AI.";
  const services = keys.filter((k) => isServiceVar(k, env[k]));
  const remote = services.filter((k) => !pointsHere(env[k]));
  if (remote.length) return `localEnv.env ${remote.join(", ")} ${remote.length === 1 ? "does" : "do"} not point at this machine (localhost, 127.0.0.1, host.docker.internal): the seed only runs against the local stack.`;
  if (productionData && !services.length) return `The setup says this app runs against production data, and localEnv.env (${keys.join(", ")}) sets no database URL, so the seed could reach the live database through the app's own settings. Add the local DATABASE_URL (or the like) to localEnv.env.`;
  return null;
}

/**
 * A SQLite URL with an absolute path: `file:./data.db?x` relative to `base` (Prisma resolves it next to the schema,
 * other clients from the app's folder), so every checkout of the project reads and writes the same database file.
 */
export function absoluteFileUrl(value: string, base: string): string {
  const m = /^file:(?!\/\/)(.*?)(\?.*)?$/i.exec(value.trim());
  if (!m || !m[1] || isAbsolute(m[1])) return value;
  return `file:${join(base, m[1])}${m[2] ?? ""}`;
}

/** A database key's bare relative SQLite path (`DATABASE_URL=data/app.db`), made absolute under `base`; others as given. */
export function absoluteSqlitePath(key: string, value: string, base: string): string {
  const v = value.trim();
  if (!/(^|_)(DATABASE|DB|SQLITE)(_[A-Z0-9]+)*(_URL|_PATH|_FILE)?$/.test(key) || !/^[\w./-]+\.(db|sqlite3?|db3)$/i.test(v) || isAbsolute(v)) return value;
  return join(base, v);
}

/** The folders that the plan's SQLite files live in: they must exist before the app opens the file. */
export function sqliteDirs(env: Record<string, string>): string[] {
  const dirs = new Set<string>();
  for (const v of Object.values(env)) {
    const path = /^file:(\/[^?]*)/i.exec(v)?.[1] ?? (/^\/[^?]*\.(db|sqlite3?|db3)$/i.test(v) ? v : null);
    if (path) dirs.add(dirname(path));
  }
  return [...dirs];
}

/** The config's localEnv over the detected proposal; `root` (the project folder) makes SQLite file URLs absolute. */
export function planOf(configured: LocalEnvConfig | null | undefined, detected: DetectedStack, root?: string): { plan: LocalEnvPlan; source: "config" | "detected" | "none" } {
  const c = configured ?? {};
  const p = detected.proposal;
  const compose = c.compose ?? p.compose ?? [];
  // Compose files given in the config without commands: run compose on exactly those.
  const fromCompose = c.compose && c.compose.length ? composeCommand(c.compose) : null;
  // The detected env comes with vibeboard's own database (the managed Postgres) or a SQLite file: it applies
  // while the config names no other way to start the stack, under the config's own env.
  const detectedUp = !c.up && !fromCompose;
  const plan: LocalEnvPlan = {
    compose,
    up: c.up ?? (fromCompose ? `${fromCompose} up -d` : null) ?? p.up ?? null,
    down: c.down ?? (fromCompose ? `${fromCompose} down` : null) ?? p.down ?? null,
    seed: c.seed ?? p.seed ?? null,
    migrate: c.migrate ?? detected.scripts.find((x) => x.kind === "migrate")?.run ?? (detected.prisma ? "npx prisma migrate deploy" : null),
    cleanup: c.cleanup ?? null,
    env: { ...(detectedUp ? (p.env ?? {}) : {}), ...(c.env ?? {}) },
  };
  if (root) {
    const base = detected.prisma ? dirname(join(root, detected.prisma.schema)) : root;
    for (const [k, v] of Object.entries(plan.env)) plan.env[k] = absoluteSqlitePath(k, absoluteFileUrl(v, base), base);
  }
  const source = configured ? "config" : plan.up || plan.seed || compose.length || Object.keys(plan.env).length ? "detected" : "none";
  return { plan, source };
}
