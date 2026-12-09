// Scrubs secret values out of stored run logs. Secrets are the values of env vars whose
// names match the project's redact globs (plus sensible defaults) and the values a
// fixture hook declared secret.
import { globToRegExp } from "./glob.ts";

const DEFAULT_SECRET_NAMES = ["*PASSWORD*", "*PASSWD*", "*SECRET*", "*TOKEN*", "*API_KEY*", "*APIKEY*", "*PRIVATE_KEY*", "*CREDENTIAL*", "DATABASE_URL", "*_DSN"];
/** Shorter values are too likely to collide with ordinary text. */
const MIN_SECRET_LENGTH = 4;
const MASK = "•••";

export class Redactor {
  private readonly nameRes: RegExp[];
  private values: string[] = [];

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
  }

  private remember(value: string): void {
    if (value.length < MIN_SECRET_LENGTH || this.values.includes(value)) return;
    this.values.push(value);
    // Longest first so a secret containing another is masked whole.
    this.values.sort((a, b) => b.length - a.length);
  }

  redact(text: string): string {
    let out = text;
    for (const value of this.values) if (out.includes(value)) out = out.split(value).join(MASK);
    return out;
  }
}

/** Replace absolute file system paths with "…" (messages shown to guests). */
export function scrubPaths(text: string): string {
  return text.replace(/(?:~|\/(?:Users|home|private|var|tmp|opt|Volumes|root|usr))(?:\/[^\s'"`:,;)\]]+)+/g, "…");
}
