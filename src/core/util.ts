// Small runtime helpers shared by every module.
import { createHash, randomBytes, randomUUID } from "node:crypto";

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
