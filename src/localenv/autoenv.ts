// Env a fresh clone needs to boot that nobody has written yet. A README's first step is usually "cp .env.example .env",
// which never happens in vibeboard's checkouts, and an app that refuses a missing or placeholder secret (APP_SECRET,
// SESSION_SECRET) fails every capture. This fills that gap for captures only (nothing is written to the repo):
//   1. the env example's values, when the repo has no real .env of its own;
//   2. a generated local value for each secret that is empty or still a placeholder;
//   3. folders for *_DIR / *_PATH values that point outside the repo (LITEFS_DIR="/litefs/data"), moved under
//      vibeboard's data folder for the project;
//   4. secrets a dev server's start failure named ("APP_SECRET must be set"), remembered in auto-env.json.
// Everything here sits under a dev server's own env and the local environment's env: those always win.
import { createHash } from "node:crypto";
import { existsSync, mkdirSync, readFileSync, writeFileSync } from "node:fs";
import { dirname, isAbsolute, join } from "node:path";

const EXAMPLES = [".env.example", ".env.sample", ".env.local.example", ".env.template", ".env.dist", "example.env"];
const REAL_ENV = [".env", ".env.local", ".env.development", ".env.development.local"];
/** Keys vibeboard or the dev server decides: an example's PORT=3000 must not pin every checkout to one port. */
const NEVER = new Set(["PORT", "HOST", "HOSTNAME", "NODE_ENV", "CI", "BROWSER"]);
const SECRET = /(SECRET|_KEY$|^KEY$|TOKEN|SALT|PEPPER|PASSWORD|PASSPHRASE|SIGNING|ENCRYPTION)/;
/** Values an example ships as a stand-in for a real secret. */
const PLACEHOLDER = /^$|change|replace|your[_-]?|example|placeholder|xxx|<[^>]*>|\.\.\.|^secret$|^todo$|^null$|^none$|^undefined$/i;
const DIR_KEY = /(_DIR|_PATH|_FOLDER|_ROOT)$/;

/** KEY=value lines of an env file (export prefix, quotes and trailing comments handled). */
export function parseEnvText(text: string): Record<string, string> {
  const out: Record<string, string> = {};
  for (const raw of text.split(/\r?\n/)) {
    const line = raw.trim();
    if (!line || line.startsWith("#")) continue;
    const m = /^(?:export\s+)?([A-Za-z_][A-Za-z0-9_]*)\s*=\s*(.*)$/.exec(line);
    if (!m) continue;
    let value = m[2].trim();
    if ((value.startsWith('"') && value.endsWith('"')) || (value.startsWith("'") && value.endsWith("'"))) value = value.slice(1, -1);
    else value = value.replace(/\s+#.*$/, "");
    out[m[1]] = value;
  }
  return out;
}

/** Whether a variable name holds a secret the app can be given any long random value for. */
export const isSecretKey = (key: string): boolean => SECRET.test(key) && !/_URL$|_URI$|_HOST$|_PORT$|_USER(NAME)?$|_ID$|_REGION$|_BUCKET$/.test(key);

/** A stable local value for a secret: the same for a project and key on every capture (sessions survive restarts). */
export function localSecret(seed: string, key: string): string {
  return createHash("sha256").update(`vibeboard-local:${seed}:${key}`).digest("hex");
}

/** The secret-like variable a dev server's failure says is missing or unusable; null when it names none. */
export function secretNamedIn(message: string): string | null {
  const patterns = [
    /the app needs ([A-Z][A-Z0-9_]{2,})/,
    /\b([A-Z][A-Z0-9_]{2,}) (?:must be set|must be defined|is not set|is not defined|is required|is missing|environment variable is (?:not set|required|missing))/,
    /missing (?:required )?(?:env(?:ironment)? var(?:iable)?s?|secret)[:\s]+["'`]?([A-Z][A-Z0-9_]{2,})/i,
    /(?:set|define) (?:the )?["'`]?([A-Z][A-Z0-9_]{2,})["'`]? (?:env|environment)/i,
  ];
  for (const p of patterns) {
    const key = p.exec(message)?.[1];
    if (key && isSecretKey(key)) return key;
  }
  return null;
}

export interface AutoEnvInput {
  /** The main checkout. */
  root: string;
  /** vibeboard's folder for the project (<home>/projects/<id>): auto-env.json and remapped folders live there. */
  dataDir: string;
  /** A stable seed for generated secrets (the project id). */
  seed: string;
}

const storeFile = (dataDir: string) => join(dataDir, "auto-env.json");

function readStore(dataDir: string): Record<string, string> {
  try {
    const parsed = JSON.parse(readFileSync(storeFile(dataDir), "utf8")) as unknown;
    return parsed && typeof parsed === "object" && !Array.isArray(parsed) ? (parsed as Record<string, string>) : {};
  } catch {
    return {};
  }
}

/** Remember a generated value for `key` (a secret a start failure named); false when it was already there. */
export function rememberSecret(input: AutoEnvInput, key: string): boolean {
  const store = readStore(input.dataDir);
  if (store[key]) return false;
  store[key] = localSecret(input.seed, key);
  mkdirSync(input.dataDir, { recursive: true });
  writeFileSync(storeFile(input.dataDir), `${JSON.stringify(store, null, 2)}\n`);
  return true;
}

/**
 * The env captures get under everything else (see the file header). Folders it points at exist when it returns.
 * Empty for a repo with its own .env and nothing remembered.
 */
export function autoEnv(input: AutoEnvInput): Record<string, string> {
  const env: Record<string, string> = {};
  const hasRealEnv = REAL_ENV.some((f) => existsSync(join(input.root, f)));
  const example = EXAMPLES.map((f) => join(input.root, f)).find((p) => existsSync(p));
  if (example && !hasRealEnv) {
    let values: Record<string, string> = {};
    try {
      values = parseEnvText(readFileSync(example, "utf8"));
    } catch {}
    for (const [key, value] of Object.entries(values)) {
      if (NEVER.has(key)) continue;
      if (isSecretKey(key) && PLACEHOLDER.test(value)) env[key] = localSecret(input.seed, key);
      else if (DIR_KEY.test(key) && isAbsolute(value) && !value.startsWith(input.root) && !writableParent(value)) env[key] = join(input.dataDir, "env-dirs", key.toLowerCase());
      else if (value !== "") env[key] = value;
    }
  }
  Object.assign(env, readStore(input.dataDir));
  for (const [key, value] of Object.entries(env)) {
    if (DIR_KEY.test(key) && value.startsWith(input.dataDir)) mkdirSync(value, { recursive: true });
  }
  return env;
}

/** Whether a folder could be made where it says (its nearest existing parent is not the filesystem root). */
function writableParent(path: string): boolean {
  let dir = dirname(path);
  while (dir !== "/" && !existsSync(dir)) dir = dirname(dir);
  return dir !== "/";
}
