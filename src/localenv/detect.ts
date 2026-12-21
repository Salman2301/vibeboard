// What the repo already has for running its backing services locally, and the localEnv it suggests:
// compose files (root, docker/, .devcontainer/), the Supabase CLI's local stack (supabase/config.toml),
// a Prisma schema and seed, package.json scripts that start, seed or migrate the database, and the keys of
// the env example file that point at this machine. Reads files only; never runs anything.
import { createHash } from "node:crypto";
import { existsSync, readdirSync, readFileSync } from "node:fs";
import { basename, dirname, join } from "node:path";
import { parse as parseYaml } from "yaml";
import type { DetectedStack, LocalEnvConfig, LocalEnvScriptKind } from "../shared/localenv.ts";
import { absoluteFileUrl, composeCommand, quote } from "./config.ts";

const COMPOSE_NAMES = ["compose.yaml", "compose.yml", "docker-compose.yaml", "docker-compose.yml"];
const COMPOSE_DIRS = ["", "docker", ".devcontainer"];
const ENV_EXAMPLES = [".env.example", ".env.local.example", ".env.sample", ".env.template", ".env.dist"];
const LOCAL_HOST = /\b(localhost|127\.0\.0\.1|0\.0\.0\.0|host\.docker\.internal)\b/i;

function readJson(path: string): Record<string, unknown> | null {
  try {
    const data = JSON.parse(readFileSync(path, "utf8")) as unknown;
    return data && typeof data === "object" && !Array.isArray(data) ? (data as Record<string, unknown>) : null;
  } catch {
    return null;
  }
}

function readText(path: string): string | null {
  try {
    return readFileSync(path, "utf8");
  } catch {
    return null;
  }
}

/** The command that runs a package.json script with the repo's package manager. */
export function packageRunner(root: string): string {
  if (existsSync(join(root, "pnpm-lock.yaml"))) return "pnpm run";
  if (existsSync(join(root, "yarn.lock"))) return "yarn";
  if (existsSync(join(root, "bun.lockb")) || existsSync(join(root, "bun.lock"))) return "bun run";
  return "npm run";
}

/** What a script is for, from its name and command; null when it is not about the local stack. */
export function classifyScript(name: string, command: string): LocalEnvScriptKind | null {
  const n = name.toLowerCase();
  const c = command.toLowerCase();
  // A catch-all like `setup` (build, migrate, install browsers) is not a migrate or seed step: running it from
  // Setup would build the app. Only a script named after the step may do more than the step.
  if (/\bbuild\b|playwright install/.test(c) && !/(^|[:_-])(seed|migrat(e|ions?))([:_-]|$)/.test(n)) return null;
  const infra = /(^|[:_-])(db|database|docker|compose|services|infra|stack|supabase|postgres|pg|redis|backend|local)([:_-]|$)/.test(n);
  if (/(^|[:_-])seed([:_-]|$)/.test(n) || /prisma db seed|supabase db seed|\bseed\.(ts|js|mjs|sql)\b|\bseeder\b/.test(c)) return "seed";
  if (/(^|[:_-])reset([:_-]|$)/.test(n) && (infra || /prisma migrate reset|supabase db reset/.test(c))) return "reset";
  if (/(^|[:_-])migrat(e|ions?)([:_-]|$)/.test(n) || /prisma migrate|drizzle-kit (migrate|push)|knex migrate|supabase (db push|migration up)/.test(c)) return "migrate";
  if (/docker[ -]compose( -f \S+)* up|supabase start/.test(c) || (infra && /(^|[:_-])(up|start)([:_-]|$)/.test(n))) return "up";
  if (/docker[ -]compose( -f \S+)* (down|stop)|supabase stop/.test(c) || (infra && /(^|[:_-])(down|stop)([:_-]|$)/.test(n))) return "down";
  return null;
}

/**
 * A script that runs `docker compose up` in the foreground (no -d, --detach or --wait): it never returns, so
 * Start would wait for its timeout and then stop the containers it started.
 */
export function foregroundComposeUp(command: string): boolean {
  return /docker[ -]compose\b[^&|;]*\bup\b/.test(command) && !/docker[ -]compose\b[^&|;]*\bup\b[^&|;]*\s(-d|--detach|--wait|-[a-zA-Z]*d)\b/.test(command);
}

// Script names go into a shell command: plain names as they are, anything else quoted.
const runScript = (runner: string, name: string): string => `${runner} ${/^[\w:.@/+-]+$/.test(name) ? name : quote(name)}`;

/** KEY=value lines of an env example whose value points at this machine. */
export function localKeys(text: string): { key: string; value: string }[] {
  const keys: { key: string; value: string }[] = [];
  for (const raw of text.split("\n")) {
    const line = raw.trim();
    if (!line || line.startsWith("#")) continue;
    const match = /^(?:export\s+)?([A-Za-z_][A-Za-z0-9_]*)\s*=\s*(.*)$/.exec(line);
    if (!match) continue;
    let value = match[2].trim();
    if ((value.startsWith('"') && value.endsWith('"')) || (value.startsWith("'") && value.endsWith("'"))) value = value.slice(1, -1);
    else value = value.replace(/\s+#.*$/, "");
    if (LOCAL_HOST.test(value)) keys.push({ key: match[1], value });
  }
  return keys;
}

/** Packages that talk to Postgres: a repo with one of them and no way to start a database gets vibeboard's own. */
const POSTGRES_PACKAGES = ["postgres", "pg", "@neondatabase/serverless", "@vercel/postgres", "pg-promise", "slonik", "kysely-postgres-js"];
const DB_URL_KEY = /^(DATABASE|POSTGRES|POSTGRESQL|PG|DB)(_[A-Z0-9]+)*_URL$/;

/** The repo's package folders: the root, its first-level folders and apps/* and packages/* that have a package.json. */
function packageDirs(root: string): string[] {
  const dirs = [""];
  const list = (dir: string) => {
    try {
      return readdirSync(join(root, dir), { withFileTypes: true }).filter((e) => e.isDirectory() && !e.name.startsWith(".") && e.name !== "node_modules").map((e) => (dir ? `${dir}/${e.name}` : e.name));
    } catch {
      return [];
    }
  };
  for (const dir of [...list(""), ...list("apps"), ...list("packages")]) if (existsSync(join(root, dir, "package.json"))) dirs.push(dir);
  return dirs;
}

/** Env example files of every package folder (root first), relative to the repo root. */
function envExampleFiles(root: string): string[] {
  return packageDirs(root).flatMap((dir) => ENV_EXAMPLES.map((f) => (dir ? `${dir}/${f}` : f)).filter((f) => existsSync(join(root, f))));
}

const DB_PART_KEY = /^(DATABASE|POSTGRES|POSTGRESQL|PG|DB)_(HOST|PORT|USER|USERNAME|PASSWORD|PASS|NAME|DB|DATABASE)$/;

/** Database settings the app reads one by one (POSTGRES_HOST, DB_USER, ...), from the env examples of every package. */
function databasePartKeys(root: string): string[] {
  const keys = new Set<string>();
  for (const file of envExampleFiles(root)) for (const { key } of envLines(readText(join(root, file)) ?? "")) if (DB_PART_KEY.test(key)) keys.add(key);
  return [...keys];
}

/** The env var the app reads its database URL from: the env example's, the Prisma schema's, else DATABASE_URL. */
function databaseUrlKey(root: string, prismaSchema: string | null): string {
  for (const file of envExampleFiles(root)) {
    const text = readText(join(root, file));
    const key = text?.split("\n").map((l) => /^(?:export\s+)?([A-Z_][A-Z0-9_]*)\s*=/.exec(l.trim())?.[1]).find((k) => k && DB_URL_KEY.test(k));
    if (key) return key;
  }
  const fromPrisma = prismaSchema ? /url\s*=\s*env\("([A-Z_][A-Z0-9_]*)"\)/.exec(readText(join(root, prismaSchema)) ?? "")?.[1] : undefined;
  return fromPrisma ?? "DATABASE_URL";
}

/** The name of vibeboard's own Postgres container for a checkout (managedPostgres): it belongs to this project's stack. */
export function managedPostgresName(root: string): string {
  const hash = createHash("sha256").update(root).digest("hex");
  const slug = basename(root).toLowerCase().replace(/[^a-z0-9]+/g, "-").replace(/^-+|-+$/g, "").slice(0, 40) || "app";
  return `vibeboard-${slug}-${hash.slice(0, 6)}-postgres`;
}

/**
 * vibeboard's own Postgres for a repo that uses Postgres but has no compose file, Supabase project or start
 * script: one container per checkout (named after the folder, a port from its path), nothing written to the repo.
 */
export function managedPostgres(root: string, key: string, partKeys: readonly string[] = []): { container: string; port: number; up: string; down: string; env: Record<string, string> } {
  const hash = createHash("sha256").update(root).digest();
  const container = managedPostgresName(root);
  const port = 55000 + (hash.readUInt16BE(0) % 900);
  const up =
    `docker start ${container} >/dev/null 2>&1 || docker run -d --name ${container} -e POSTGRES_PASSWORD=postgres -p 127.0.0.1:${port}:5432 postgres:17 -c ssl=on -c ssl_cert_file=/etc/ssl/certs/ssl-cert-snakeoil.pem -c ssl_key_file=/etc/ssl/private/ssl-cert-snakeoil.key >/dev/null; ` +
    `for i in $(seq 1 60); do docker exec ${container} pg_isready -U postgres -q && exit 0; sleep 1; done; echo "Postgres did not get ready in 60 s"; exit 1`;
  const env: Record<string, string> = { [key]: `postgres://postgres:postgres@127.0.0.1:${port}/postgres` };
  if (partKeys.length) {
    // An app that reads host, port, user... one by one: those keys, and libpq's own PG* that pg and postgres.js read.
    const part = (k: string) => /HOST$/.test(k) ? "127.0.0.1" : /PORT$/.test(k) ? String(port) : /(USER|USERNAME|PASSWORD|PASS|NAME|DB|DATABASE)$/.test(k) ? "postgres" : "";
    for (const k of [...partKeys, "PGHOST", "PGPORT", "PGUSER", "PGPASSWORD", "PGDATABASE"]) env[k] = part(k);
  }
  return { container, port, up, down: `docker stop ${container}`, env };
}

/** The name of vibeboard's own MongoDB container for a checkout (managedMongo). */
export function managedMongoName(root: string): string {
  return managedPostgresName(root).replace(/-postgres$/, "-mongo");
}

/** vibeboard's own containers for a checkout that `up` starts (Postgres, MongoDB): they belong to its stack. */
export function managedContainers(root: string, up: string | null | undefined): string[] {
  return [managedPostgresName(root), managedMongoName(root)].filter((name) => !!up?.includes(name));
}

const MONGO_PACKAGES = ["mongoose", "mongodb", "@typegoose/typegoose"];
const MONGO_URL_KEY = /^MONGO\w*(URI|URL)$/;

/** The env key of the app's MongoDB URL: from an env example (MONGO_URI, MONGODB_URL...), else MONGO_URI. */
export function mongoUrlKey(root: string): string {
  for (const dir of packageDirs(root))
    for (const file of ENV_EXAMPLES) {
      const text = readText(join(root, dir, file));
      const key = text?.split("\n").map((l) => /^(?:export\s+)?([A-Z_][A-Z0-9_]*)\s*=/.exec(l.trim())?.[1]).find((k) => k && MONGO_URL_KEY.test(k));
      if (key) return key;
    }
  return "MONGO_URI";
}

/**
 * vibeboard's own MongoDB for a repo that uses mongoose or the mongodb driver but has no compose file or start script:
 * one mongo:7 container per checkout (a port from its path, away from managedPostgres's), nothing written to the repo.
 */
export function managedMongo(root: string, key: string): { container: string; port: number; up: string; down: string; env: Record<string, string> } {
  const hash = createHash("sha256").update(root).digest();
  const container = managedMongoName(root);
  const port = 56000 + (hash.readUInt16BE(0) % 900);
  const db = basename(root).toLowerCase().replace(/[^a-z0-9]+/g, "_").replace(/^_+|_+$/g, "").slice(0, 40) || "app";
  const up =
    `docker start ${container} >/dev/null 2>&1 || docker run -d --name ${container} -p 127.0.0.1:${port}:27017 mongo:7 >/dev/null; ` +
    `for i in $(seq 1 60); do docker exec ${container} mongosh --quiet --eval "db.adminCommand('ping').ok" >/dev/null 2>&1 && exit 0; sleep 1; done; echo "MongoDB did not get ready in 60 s"; exit 1`;
  return { container, port, up, down: `docker stop ${container}`, env: { [key]: `mongodb://127.0.0.1:${port}/${db}` } };
}

const SECRET_KEY = /(^|_)(SECRET|SESSION_SECRET|AUTH_SECRET|JWT_SECRET|COOKIE_SECRET|NEXTAUTH_SECRET)$/;

/** KEY=value lines of an env file (comments and blank lines skipped, quotes removed). */
function envLines(text: string): { key: string; value: string }[] {
  const out: { key: string; value: string }[] = [];
  for (const raw of text.split("\n")) {
    const m = /^(?:export\s+)?([A-Za-z_][A-Za-z0-9_]*)\s*=\s*(.*)$/.exec(raw.trim());
    if (!m || raw.trim().startsWith("#")) continue;
    let value = m[2].trim();
    if ((value.startsWith('"') && value.endsWith('"')) || (value.startsWith("'") && value.endsWith("'"))) value = value.slice(1, -1);
    else value = value.replace(/\s+#.*$/, "");
    out.push({ key: m[1], value });
  }
  return out;
}

/**
 * The env of a SQLite app (a Prisma sqlite provider, or a `file:` database URL in the env example): the database
 * URL with an absolute path under the repo, and the app's secrets (SESSION_SECRET and the like) with local values.
 * Nothing to start: the database is a file. Null when the app does not use SQLite.
 */
export function sqliteEnv(root: string, prismaSchema: string | null): Record<string, string> | null {
  const schemaText = prismaSchema ? (readText(join(root, prismaSchema)) ?? "") : "";
  const prismaSqlite = /provider\s*=\s*"sqlite"/.test(schemaText);
  const example = ENV_EXAMPLES.map((f) => readText(join(root, f))).find((t) => t !== null) ?? "";
  const lines = envLines(example);
  const fileUrl = lines.find((l) => DB_URL_KEY.test(l.key) && /^file:/i.test(l.value));
  if (!prismaSqlite && !fileUrl) return null;
  const key = fileUrl?.key ?? (/url\s*=\s*env\("([A-Z_][A-Z0-9_]*)"\)/.exec(schemaText)?.[1] ?? "DATABASE_URL");
  const base = prismaSqlite && prismaSchema ? dirname(join(root, prismaSchema)) : root;
  const env: Record<string, string> = { [key]: absoluteFileUrl(fileUrl?.value ?? "file:./dev.db", base) };
  for (const l of lines) if (SECRET_KEY.test(l.key)) env[l.key] = l.value || `local-${l.key.toLowerCase().replace(/_/g, "-")}-not-for-production`;
  return env;
}

/**
 * The Django settings file that keeps its database in a SQLite file (ENGINE django.db.backends.sqlite3), next to a
 * manage.py at the root; null otherwise. Such an app has nothing to start: migrate and a seed are its whole stack.
 */
export function djangoSqliteSettings(root: string): string | null {
  if (!existsSync(join(root, "manage.py"))) return null;
  const dirs = [""];
  try {
    for (const e of readdirSync(root, { withFileTypes: true })) if (e.isDirectory() && !e.name.startsWith(".") && e.name !== "node_modules") dirs.push(e.name);
  } catch {}
  for (const dir of dirs) {
    for (const name of ["settings.py", "settings/base.py", "settings/__init__.py"]) {
      const rel = dir ? `${dir}/${name}` : name;
      if (/django\.db\.backends\.sqlite3/.test(readText(join(root, rel)) ?? "")) return rel;
    }
  }
  return null;
}

/** [api] port = 54321 in supabase/config.toml. */
function supabaseApiPort(text: string): number | null {
  const section = /^\[api\]\s*$([\s\S]*?)(?=^\[|$(?![\s\S]))/m.exec(text)?.[1] ?? "";
  const port = /^\s*port\s*=\s*(\d+)/m.exec(section)?.[1];
  return port ? Number(port) : null;
}

export function detectStack(root: string): DetectedStack {
  const notes: string[] = [];
  const compose: string[] = [];
  for (const dir of COMPOSE_DIRS) {
    const name = COMPOSE_NAMES.find((n) => existsSync(join(root, dir, n)));
    if (!name) continue;
    const file = dir ? `${dir}/${name}` : name;
    if (buildsOnlyTheApp(join(root, file))) notes.push(`${file} only builds the app's own containers (no database or other service image): Start does not use it.`);
    else compose.push(file);
  }

  const supabaseText = readText(join(root, "supabase", "config.toml"));
  const supabase = supabaseText !== null ? { config: "supabase/config.toml", apiPort: supabaseApiPort(supabaseText) ?? 54321 } : null;

  const pkg = readJson(join(root, "package.json"));
  const prismaField = pkg?.prisma && typeof pkg.prisma === "object" ? (pkg.prisma as Record<string, unknown>) : null;
  const schemaPath = typeof prismaField?.schema === "string" ? prismaField.schema : ["prisma/schema.prisma", "schema.prisma"].find((p) => existsSync(join(root, p)));
  let prisma: DetectedStack["prisma"] = null;
  if (schemaPath && existsSync(join(root, schemaPath))) {
    const seedFile = ["prisma/seed.ts", "prisma/seed.js", "prisma/seed.mjs"].find((p) => existsSync(join(root, p))) ?? null;
    prisma = { schema: schemaPath, seed: typeof prismaField?.seed === "string" ? prismaField.seed : seedFile };
  }

  const runner = packageRunner(root);
  const scripts: DetectedStack["scripts"] = [];
  const pkgScripts = pkg?.scripts && typeof pkg.scripts === "object" ? (pkg.scripts as Record<string, unknown>) : {};
  for (const [name, command] of Object.entries(pkgScripts)) {
    if (typeof command !== "string") continue;
    const kind = classifyScript(name, command);
    if (kind) scripts.push({ name, command, kind, run: runScript(runner, name) });
  }

  let envExample: DetectedStack["envExample"] = null;
  for (const file of ENV_EXAMPLES) {
    const text = readText(join(root, file));
    if (text === null) continue;
    const keys = localKeys(text);
    if (keys.length) {
      envExample = { file, keys };
      break;
    }
  }

  const proposal: LocalEnvConfig = {};
  // A foreground compose up is listed but never the Start command (it would block until its timeout).
  const script = (kind: LocalEnvScriptKind) => scripts.find((s) => s.kind === kind && !(kind === "up" && foregroundComposeUp(s.command)))?.run;
  const base = composeCommand(compose.slice(0, 1));
  if (compose.length) proposal.compose = compose.slice(0, 1);
  proposal.up = script("up") ?? (supabase ? "npx supabase start" : compose.length ? `${base} up -d` : undefined);
  proposal.down = script("down") ?? (supabase ? "npx supabase stop" : compose.length ? `${base} down` : undefined);
  const migrate = script("migrate") ?? (prisma ? "npx prisma migrate deploy" : undefined);
  const seed = script("seed") ?? (prisma?.seed ? "npx prisma db seed" : supabase && existsSync(join(root, "supabase", "seed.sql")) ? "npx supabase db reset" : undefined);
  proposal.seed = seed && migrate && !/reset/.test(seed) ? `${migrate} && ${seed}` : seed;
  const deps: Record<string, unknown> = {};
  for (const dir of packageDirs(root)) {
    const p = dir ? readJson(join(root, dir, "package.json")) : pkg;
    Object.assign(deps, p?.dependencies, p?.devDependencies);
  }
  const usesPostgres = POSTGRES_PACKAGES.some((name) => name in deps) || (prisma ? /provider\s*=\s*"postgres(ql)?"/.test(readText(join(root, prisma.schema)) ?? "") : false);
  if (!proposal.up && usesPostgres) {
    const db = managedPostgres(root, databaseUrlKey(root, prisma?.schema ?? null), databasePartKeys(root));
    proposal.up = db.up;
    proposal.down = db.down;
    proposal.env = db.env;
    notes.push(`No compose file or database script, but the app uses Postgres: Start runs vibeboard's own Postgres container (${db.container}, port ${db.port}) and sets ${Object.keys(db.env).join(", ")} for captures, migrations and seeds. Nothing is written to the repo.`);
  }
  const usesMongo = !usesPostgres && MONGO_PACKAGES.some((name) => name in deps);
  if (!proposal.up && !compose.length && !supabase && usesMongo) {
    const db = managedMongo(root, mongoUrlKey(root));
    proposal.up = db.up;
    proposal.down = db.down;
    proposal.env = db.env;
    notes.push(`No compose file or database script, but the app uses MongoDB: Start runs vibeboard's own MongoDB container (${db.container}, port ${db.port}) and sets ${Object.keys(db.env).join(", ")} for captures and seeds. Nothing is written to the repo.`);
  }
  const sqlite = !usesPostgres && !usesMongo && !compose.length && !supabase ? sqliteEnv(root, prisma?.schema ?? null) : null;
  if (sqlite) {
    proposal.env = sqlite;
    notes.push(`The app's database is a SQLite file: nothing to start. Captures, migrations and seeds get ${Object.keys(sqlite).join(", ")} (the database at one path for every checkout, local secrets).`);
  }
  for (const key of Object.keys(proposal) as (keyof LocalEnvConfig)[]) if (proposal[key] === undefined) delete proposal[key];

  if (compose.length > 1) notes.push(`Several compose files: ${compose.join(", ")}. The first one is used; list the others in localEnv.compose if they belong together.`);
  if (supabase && compose.length) notes.push("Both Supabase and a compose file: the Supabase CLI starts its own containers.");
  if (prisma && !prisma.seed) notes.push(`${prisma.schema} has no seed script yet: "Set up with AI" can add one.`);
  for (const s of scripts.filter((x) => x.kind === "up" && foregroundComposeUp(x.command)))
    notes.push(`Script "${s.name}" runs docker compose in the foreground (no -d): ${proposal.up ? `Start runs ${proposal.up} instead` : "add -d to it, or set localEnv.up"}.`);
  if (!compose.length && !supabase && !scripts.some((x) => x.kind === "up") && !usesPostgres && !usesMongo && !sqlite) notes.push("No compose file, Supabase project or database script found.");
  return { compose, supabase, prisma, scripts, envExample, proposal, notes };
}

/** True when every service of the compose file is built from the repo (no image of its own): the app, not its services. */
function buildsOnlyTheApp(path: string): boolean {
  try {
    const doc = parseYaml(readFileSync(path, "utf8")) as { services?: Record<string, { build?: unknown; image?: unknown } | null> } | null;
    const services = Object.values(doc?.services ?? {});
    return services.length > 0 && services.every((svc) => !!svc?.build);
  } catch {
    return false;
  }
}
