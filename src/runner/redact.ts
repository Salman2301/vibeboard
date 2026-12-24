// Scrubs secret values out of stored run logs. Secrets are the values of env vars whose
// names match the project's redact globs (plus sensible defaults) and the values a
// fixture hook declared secret.
import { globToRegExp } from "./glob.ts";

const DEFAULT_SECRET_NAMES = [
  "*PASSWORD*",
  "*PASSWD*",
  "*SECRET*",
  "*TOKEN*",
  "*API_KEY*",
  "*APIKEY*",
  "*PRIVATE_KEY*",
  "*ACCESS_KEY*",
  "*SIGNING_KEY*",
  "*ENCRYPTION_KEY*",
  "*CREDENTIAL*",
  "*COOKIE*",
  "*SESSION_SECRET*",
  "*SESSION_TOKEN*",
  "*SESSION_KEY*",
  "*AUTH_SECRET*",
  "*AUTH_TOKEN*",
  "*BEARER*",
  "DATABASE_URL",
  "*POSTGRES*_URL*",
  "*REDIS_URL*",
  "*MONGODB_URI*",
  "*MYSQL_URL*",
  "*_DSN",
];
/** Shorter values are too likely to collide with ordinary text. */
const MIN_SECRET_LENGTH = 4;
const MASK = "•••";

function escapeRegExp(text: string): string {
  return text.replace(/[.*+?^${}()|[\]\\]/g, "\\$&");
}

export class Redactor {
  private readonly nameRes: RegExp[];
  private readonly valueSet = new Set<string>();
  private values: string[] = [];
  private pattern: RegExp | null = null;
  private dirty = false;

  constructor(redactGlobs: readonly string[] = []) {
    this.nameRes = [...DEFAULT_SECRET_NAMES, ...redactGlobs].map((g) => new RegExp(globToRegExp(g.toUpperCase()).source, "i"));
  }

  isSecretName(name: string): boolean {
    return this.nameRes.some((re) => re.test(name.toUpperCase()));
  }

  /** Remember the secret values of an env map (by name). */
  addEnv(env: Record<string, string | undefined>): void {
    for (const [name, value] of Object.entries(env)) if (value && this.isSecretName(name)) this.addValue(value);
  }

  addValue(value: string): void {
    this.remember(value);
    // A URL-encoded copy (a password with "@" in a connection string) must be masked too. Encode once:
    // encoding again would give a new string each time and never stop.
    const encoded = encodeURIComponent(value);
    if (encoded !== value) this.remember(encoded);
    // If the value is a URI with embedded credentials (DATABASE_URL, REDIS_URL, etc.), mask the password separately too.
    if (/^[a-z][a-z0-9+.-]*:\/\//i.test(value)) {
      try {
        const parsed = new URL(value);
        if (parsed.password) {
          this.remember(parsed.password);
          try {
            const decoded = decodeURIComponent(parsed.password);
            if (decoded !== parsed.password) this.remember(decoded);
          } catch {}
        }
      } catch {}
    }
  }

  private remember(value: string): void {
    if (value.length < MIN_SECRET_LENGTH || this.valueSet.has(value)) return;
    this.valueSet.add(value);
    this.values.push(value);
    this.dirty = true;
  }

  private compile(): RegExp | null {
    if (!this.dirty) return this.pattern;
    this.dirty = false;
    if (!this.values.length) {
      this.pattern = null;
      return null;
    }
    // Longest first so a secret containing another is masked whole.
    this.values.sort((a, b) => b.length - a.length);
    this.pattern = new RegExp(this.values.map(escapeRegExp).join("|"), "g");
    return this.pattern;
  }

  redact(text: string): string {
    const re = this.compile();
    if (!re || !text) return text;
    return text.replace(re, MASK);
  }
}

/** Replace absolute file system paths with "…" (messages shown to guests). */
export function scrubPaths(text: string): string {
  return text.replace(/(?:~|\/(?:Users|home|private|var|tmp|opt|Volumes|root|usr))(?:\/[^\s'"`:,;)\]]+)+/g, "…");
}
