// Git-style path globs, matched the way `git` matches `:(glob)` pathspecs: "*" and "?"
// stay inside one path segment, "**/" spans directories, and a pattern that names a
// directory also matches everything below it. A leading "!" excludes.
//
// A submodule is one path to git (a gitlink: `libs/ui`), but its files are under it: `libs/ui/**` or
// `**/*.tsx` never match the gitlink itself, yet they are about what is inside it. coversPath says
// whether globs reach inside such a folder; pathMatcher uses it for the submodule paths it is given
// and matchesAny for every other path (a file is never "a folder something could be under").

const compiled = new Map<string, RegExp>();

function escapeRegExp(ch: string): string {
  return /[\\^$.*+?()[\]{}|/]/.test(ch) ? `\\${ch}` : ch;
}

function charClass(glob: string, start: number): { source: string; end: number } | null {
  let i = start + 1;
  let negate = false;
  if (glob[i] === "!" || glob[i] === "^") {
    negate = true;
    i++;
  }
  let body = "";
  if (glob[i] === "]") {
    body += "\\]";
    i++;
  }
  while (i < glob.length && glob[i] !== "]") {
    const ch = glob[i];
    body += ch === "\\" || ch === "^" || ch === "[" ? `\\${ch}` : ch;
    i++;
  }
  if (i >= glob.length) return null;
  return { source: `[${negate ? "^" : ""}${body}]`, end: i };
}

/** True when the glob matches `path` itself (no "everything below a matched directory" rule). */
export function matchesExactly(path: string, glob: string): boolean {
  const source = globToRegExp(glob).source.replace(/\(\?:\/\.\*\)\?\$$/, "$");
  return new RegExp(source).test(path);
}

export function globToRegExp(glob: string): RegExp {
  const cached = compiled.get(glob);
  if (cached) return cached;
  const g = glob.replace(/^\.\//, "").replace(/^\/+/, "").replace(/\/+$/, "");
  let re = "";
  for (let i = 0; i < g.length; i++) {
    const ch = g[i];
    if (ch === "*") {
      const segmentStart = i === 0 || g[i - 1] === "/";
      if (g[i + 1] === "*" && segmentStart && (i + 2 === g.length || g[i + 2] === "/")) {
        if (i + 2 === g.length) {
          re += ".*";
          i += 1;
        } else {
          re += "(?:.*/)?";
          i += 2;
        }
        continue;
      }
      while (g[i + 1] === "*") i++;
      re += "[^/]*";
    } else if (ch === "?") {
      re += "[^/]";
    } else if (ch === "[") {
      const cls = charClass(g, i);
      if (cls) {
        re += cls.source;
        i = cls.end;
      } else re += "\\[";
    } else if (ch === "\\" && i + 1 < g.length) {
      re += escapeRegExp(g[++i]);
    } else re += escapeRegExp(ch);
  }
  const regexp = new RegExp(`^${re}(?:/.*)?$`);
  compiled.set(glob, regexp);
  return regexp;
}

/** True when `path` (repo-relative, "/" separated) is selected by `globs` ("!glob" excludes). */
export function matchesAny(path: string, globs: readonly string[]): boolean {
  let included = false;
  for (const glob of globs) {
    if (glob.startsWith("!")) {
      if (globToRegExp(glob.slice(1)).test(path)) return false;
    } else if (!included && globToRegExp(glob).test(path)) included = true;
  }
  return included;
}

/** A glob's segments as matchesAny reads them ("./", leading and trailing "/" dropped). */
function segmentsOf(glob: string): string[] {
  return glob
    .replace(/^\.\//, "")
    .replace(/^\/+/, "")
    .replace(/\/+$/, "")
    .split("/")
    .filter((s) => s !== "");
}

/**
 * True when `glob` can match something under `dir/` (an include glob, without its "!"): its leading segments match
 * dir's, `**` standing for zero or more of them; a glob that matches dir or one of its parents counts too (it matches
 * everything below). `libs/ui/**`, `libs/**`, `**\/*.tsx` and `libs` reach inside `libs/ui`; `src/**` does not.
 */
export function reachesInside(dir: string, glob: string): boolean {
  const d = dir.split("/").filter((s) => s !== "");
  const g = segmentsOf(glob);
  if (d.length === 0 || g.length === 0) return false;
  const reach = (i: number, j: number): boolean => {
    // dir is used up (the rest of the glob can match a name under it), or the glob is (it matched a parent of dir).
    if (i === d.length || j === g.length) return true;
    if (g[j] === "**") return reach(i, j + 1) || reach(i + 1, j);
    return globToRegExp(g[j]).test(d[i]) && reach(i + 1, j + 1);
  };
  return reach(0, 0);
}

/** An exclude glob ("!" dropped) that leaves out everything under `dir`: it matches dir itself, with any trailing `/**` dropped. */
function excludesAll(dir: string, glob: string): boolean {
  let g = glob.replace(/\/+$/, "");
  while (g.endsWith("/**")) g = g.slice(0, -3);
  return g !== "" && globToRegExp(g).test(dir);
}

/**
 * True when `globs` select the folder-like `path` (a submodule's gitlink): no exclude glob leaves all of it out (that
 * wins over every include, even one matching the gitlink itself: `libs/**` with `!libs/ui/**` leaves `libs/ui` out),
 * and matchesAny or some include glob reaches inside it. For a gitlink only: a file path is matched with matchesAny
 * (`**\/*.tsx` "reaches inside" `src/a.ts` too). See pathMatcher.
 */
export function coversPath(path: string, globs: readonly string[]): boolean {
  if (globs.some((g) => g.startsWith("!") && excludesAll(path, g.slice(1)))) return false;
  if (matchesAny(path, globs)) return true;
  return globs.some((g) => !g.startsWith("!") && g.trim() !== "" && reachesInside(path, g));
}

/**
 * A matcher for changed paths: for the given submodule paths, coversPath or what git's own pathspecs select (a gitlink
 * `libs/**` lists is in the inputs key's listing even with `!libs/ui/**`); matchesAny for every other path.
 */
export function pathMatcher(submodules: Iterable<string>): (path: string, globs: readonly string[]) => boolean {
  const folders = new Set(submodules);
  if (folders.size === 0) return matchesAny;
  return (path, globs) => (folders.has(path) ? matchesAny(path, globs) || coversPath(path, globs) : matchesAny(path, globs));
}

/** Globs as git pathspecs with glob magic, so git and matchesAny agree. */
export function toPathspecs(globs: readonly string[]): string[] {
  const specs = globs.filter((g) => g.trim() !== "").map((g) => (g.startsWith("!") ? `:(exclude,glob)${g.slice(1)}` : `:(glob)${g}`));
  // A pathspec list made only of exclusions would select everything; select nothing instead.
  return specs.some((s) => s.startsWith(":(glob)")) ? specs : [];
}
