// What the repo already has for running its backing services locally, and the localEnv it suggests:
// compose files (root, docker/, .devcontainer/), the Supabase CLI's local stack (supabase/config.toml),
// a Prisma schema and seed, package.json scripts that start, seed or migrate the database, and the keys of
// the env example file that point at this machine. Reads files only; never runs anything.
import { existsSync, readFileSync } from "node:fs";
import { join } from "node:path";
import type { DetectedStack, LocalEnvConfig, LocalEnvScriptKind } from "../shared/localenv.ts";
import { composeCommand, quote } from "./config.ts";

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
  const infra = /(^|[:_-])(db|database|docker|compose|services|infra|stack|supabase|postgres|pg|redis|backend|local)([:_-]|$)/.test(n);
  if (/(^|[:_-])seed([:_-]|$)/.test(n) || /prisma db seed|supabase db seed|\bseed\.(ts|js|mjs|sql)\b/.test(c)) return "seed";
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
    if (name) compose.push(dir ? `${dir}/${name}` : name);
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
  for (const key of Object.keys(proposal) as (keyof LocalEnvConfig)[]) if (proposal[key] === undefined) delete proposal[key];

  if (compose.length > 1) notes.push(`Several compose files: ${compose.join(", ")}. The first one is used; list the others in localEnv.compose if they belong together.`);
  if (supabase && compose.length) notes.push("Both Supabase and a compose file: the Supabase CLI starts its own containers.");
  if (prisma && !prisma.seed) notes.push(`${prisma.schema} has no seed script yet: "Set up with AI" can add one.`);
  for (const s of scripts.filter((x) => x.kind === "up" && foregroundComposeUp(x.command)))
    notes.push(`Script "${s.name}" runs docker compose in the foreground (no -d): ${proposal.up ? `Start runs ${proposal.up} instead` : "add -d to it, or set localEnv.up"}.`);
  if (!compose.length && !supabase && !scripts.some((x) => x.kind === "up")) notes.push("No compose file, Supabase project or database script found.");
  return { compose, supabase, prisma, scripts, envExample, proposal, notes };
}
