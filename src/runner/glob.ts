// A small glob matcher (no dependencies): ** across directories, * and ? within one,
// {a,b} alternatives and [abc] classes. Patterns are anchored at the root they apply to.
import { readdir } from "node:fs/promises";
import { join } from "node:path";

const cache = new Map<string, RegExp>();

export function globToRegExp(glob: string): RegExp {
  const hit = cache.get(glob);
  if (hit) return hit;
  const re = new RegExp(`^${translate(glob.replace(/^\.\//, ""))}$`);
  cache.set(glob, re);
  return re;
}

function translate(glob: string): string {
  let out = "";
  let i = 0;
  while (i < glob.length) {
    const c = glob[i];
    if (c === "*") {
      if (glob[i + 1] === "*") {
        const atSegmentStart = i === 0 || glob[i - 1] === "/";
        const next = glob[i + 2];
        if (atSegmentStart && next === "/") {
          // "**/" = zero or more whole directories
          out += "(?:[^/]*/)*";
          i += 3;
          continue;
        }
        if (atSegmentStart && next === undefined) {
          out += ".*";
          i += 2;
          continue;
        }
        out += "[^/]*";
        i += 2;
        continue;
      }
      out += "[^/]*";
      i += 1;
    } else if (c === "?") {
      out += "[^/]";
      i += 1;
    } else if (c === "{") {
      const end = matchingBrace(glob, i);
      if (end < 0) {
        out += "\\{";
        i += 1;
        continue;
      }
      const parts = splitTopLevel(glob.slice(i + 1, end));
      out += `(?:${parts.map(translate).join("|")})`;
      i = end + 1;
    } else if (c === "[") {
      const end = glob.indexOf("]", i + 2);
      if (end < 0) {
        out += "\\[";
        i += 1;
        continue;
      }
      let body = glob.slice(i + 1, end);
      if (body.startsWith("!")) body = `^${body.slice(1)}`;
      out += `[${body.replace(/\\/g, "\\\\")}]`;
      i = end + 1;
    } else {
      out += c.replace(/[.+^$()|\\/]/g, "\\$&");
      i += 1;
    }
  }
  return out;
}

function matchingBrace(text: string, open: number): number {
  let depth = 0;
  for (let i = open; i < text.length; i++) {
    if (text[i] === "{") depth++;
    else if (text[i] === "}") {
      depth--;
      if (depth === 0) return i;
    }
  }
  return -1;
}

function splitTopLevel(body: string): string[] {
  const parts: string[] = [];
  let depth = 0;
  let start = 0;
  for (let i = 0; i < body.length; i++) {
    if (body[i] === "{") depth++;
    else if (body[i] === "}") depth--;
    else if (body[i] === "," && depth === 0) {
      parts.push(body.slice(start, i));
      start = i + 1;
    }
  }
  parts.push(body.slice(start));
  return parts;
}

export function matchGlob(path: string, glob: string): boolean {
  return globToRegExp(glob).test(path);
}

export function matchesAny(path: string, globs: readonly string[]): boolean {
  return globs.some((g) => matchGlob(path, g));
}

const SKIP_DIRS = new Set(["node_modules", ".git"]);

/**
 * Every file under `dir` as posix paths relative to it. Skips node_modules, .git and
 * dot-directories below the root; bounded so a misconfigured flowsDir cannot walk a disk.
 */
export async function walkFiles(dir: string, limits: { maxDepth?: number; maxFiles?: number } = {}): Promise<string[]> {
  const maxDepth = limits.maxDepth ?? 12;
  const maxFiles = limits.maxFiles ?? 5000;
  const out: string[] = [];
  const visit = async (abs: string, rel: string, depth: number): Promise<void> => {
    if (depth > maxDepth || out.length >= maxFiles) return;
    let entries;
    try {
      entries = await readdir(abs, { withFileTypes: true });
    } catch {
      return;
    }
    entries.sort((a, b) => a.name.localeCompare(b.name));
    for (const entry of entries) {
      if (out.length >= maxFiles) return;
      const childRel = rel ? `${rel}/${entry.name}` : entry.name;
      if (entry.isDirectory()) {
        if (SKIP_DIRS.has(entry.name) || entry.name.startsWith(".")) continue;
        await visit(join(abs, entry.name), childRel, depth + 1);
      } else if (entry.isFile()) {
        out.push(childRel);
      }
    }
  };
  await visit(dir, "", 0);
  return out;
}
