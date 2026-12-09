// Repo-relative path matching for app inputs, flow watch globs and flow files.
// Globs: `**` any depth, `*` within a segment, `?` one char, `{a,b}` alternatives; a pattern
// without wildcards matches that file or anything under that directory.
import type { AppConfig, VibeBoardConfig } from "../shared/config.ts";

const cache = new Map<string, RegExp>();

function expandBraces(pattern: string): string[] {
  const match = /\{([^{}]*)\}/.exec(pattern);
  if (!match) return [pattern];
  const [whole, body] = match;
  return body.split(",").flatMap((alt) => expandBraces(pattern.replace(whole, alt)));
}

function toRegExp(glob: string): RegExp {
  let out = "";
  for (let i = 0; i < glob.length; i++) {
    const c = glob[i];
    if (c === "*" && glob[i + 1] === "*") {
      const slash = glob[i + 2] === "/";
      out += slash ? "(?:.*/)?" : ".*";
      i += slash ? 2 : 1;
    } else if (c === "*") out += "[^/]*";
    else if (c === "?") out += "[^/]";
    else out += c.replace(/[.+^${}()|[\]\\]/g, "\\$&");
  }
  return new RegExp(`^${out}$`);
}

const normalize = (p: string): string => p.replace(/\\/g, "/").replace(/^\.\//, "").replace(/\/+$/, "");

export function matchesGlob(path: string, glob: string): boolean {
  const file = normalize(path);
  return expandBraces(normalize(glob)).some((g) => {
    if (!/[*?]/.test(g)) return file === g || file.startsWith(`${g}/`);
    let re = cache.get(g);
    if (!re) {
      re = toRegExp(g);
      cache.set(g, re);
    }
    return re.test(file);
  });
}

export const matchesAny = (path: string, globs: readonly string[]): boolean => globs.some((g) => matchesGlob(path, g));

/** Under the app's flows dir (flows are part of what the board shows). */
export function inFlowsDir(path: string, app: AppConfig): boolean {
  const dir = normalize(app.flowsDir);
  return !dir || dir === "." || normalize(path).startsWith(`${dir}/`);
}

/** Apps whose inputs (or flows) include this path. */
export function appsForPath(config: VibeBoardConfig | null, path: string): string[] {
  return Object.entries(config?.apps ?? {})
    .filter(([, app]) => matchesAny(path, app.inputs ?? []) || inFlowsDir(path, app))
    .map(([id]) => id);
}

/** A file that looks like a flow of this app (the runner validates it before running). */
export function looksLikeFlow(path: string, app: AppConfig): boolean {
  const p = normalize(path);
  if (!inFlowsDir(p, app)) return false;
  if (app.exclude?.length && matchesAny(p, app.exclude)) return false;
  if (app.include?.length) return matchesAny(p, app.include);
  if (app.runner === "maestro") return /\.ya?ml$/.test(p) && !/(^|\/)vibeboard\//.test(p) && !/(^|\/)config\.ya?ml$/.test(p);
  if (app.runner === "playwright") return /\.(spec|test)\.[cm]?[jt]sx?$/.test(p);
  return false;
}
