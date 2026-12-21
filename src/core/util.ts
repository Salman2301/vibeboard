// Small runtime helpers shared by every module.
import { createHash, randomBytes, randomUUID } from "node:crypto";
import { existsSync } from "node:fs";
import { join } from "node:path";

/** Short random id with a readable prefix: "cmt_3f9a1c2b7d". */
export function newId(prefix: string): string {
  return `${prefix}_${randomBytes(6).toString("hex")}`;
}

export const uuid = (): string => randomUUID();

export const now = (): string => new Date().toISOString();

export function sha256(data: string | Buffer): string {
  return createHash("sha256").update(data).digest("hex");
}

/** Parse a JSON column, falling back when null/invalid. */
export function parseJson<T>(text: string | null | undefined, fallback: T): T {
  if (text == null || text === "") return fallback;
  try {
    return JSON.parse(text) as T;
  } catch {
    return fallback;
  }
}

export const toJson = (value: unknown): string => JSON.stringify(value ?? null);

export const bool = (v: unknown): boolean => v === 1 || v === true || v === "1";

/** "home-streak-week" -> "Home streak week" */
export function titleFromId(id: string): string {
  const words = id.replace(/^\d+[-_ ]*/, "").replace(/[-_]+/g, " ").trim();
  return words ? words[0].toUpperCase() + words.slice(1) : id;
}

/** URL-safe slug. */
export function slugify(text: string): string {
  return text.toLowerCase().replace(/[^a-z0-9]+/g, "-").replace(/^-+|-+$/g, "") || "project";
}

/** Fill ${name} / ${a.b} placeholders from a flat or nested map; unknown names are left as is. */
export function fillTemplate(template: string, vars: Record<string, unknown>): string {
  return template.replace(/\$\{([a-zA-Z0-9_.]+)\}/g, (match, path: string) => {
    let value: unknown = vars;
    for (const key of path.split(".")) {
      if (value && typeof value === "object" && key in (value as Record<string, unknown>)) value = (value as Record<string, unknown>)[key];
      else return match;
    }
    return value == null ? match : String(value);
  });
}

export const sleep = (ms: number): Promise<void> => new Promise((r) => setTimeout(r, ms));

/**
 * Env that lets pnpm (9 to 11) run dependencies' build scripts (esbuild, sharp, Prisma) when vibeboard installs or
 * runs a script in the owner's repo: pnpm 10 skips them and pnpm 11 fails (ERR_PNPM_IGNORED_BUILDS) and writes a
 * placeholder pnpm-workspace.yaml into the checkout. Other package managers ignore it.
 */
export const PNPM_ALLOW_BUILDS: Readonly<Record<string, string>> = { npm_config_dangerously_allow_all_builds: "true", pnpm_config_dangerously_allow_all_builds: "true" };

/** PNPM_ALLOW_BUILDS for a pnpm checkout (it has pnpm-lock.yaml), else nothing: npm warns about the unknown setting. */
export function pnpmAllowBuilds(dir: string | undefined): Record<string, string> {
  return dir && existsSync(join(dir, "pnpm-lock.yaml")) ? { ...PNPM_ALLOW_BUILDS } : {};
}
