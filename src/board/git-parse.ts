// Parsers for git's machine-readable outputs (NUL, unit and record separated), with the format strings they
// expect exported beside them so every caller runs git with the same one. All pure: tests feed them real output.
import type { ChangedFile, CommitRef, FileChangeKind, GitWorktree } from "../shared/types.ts";

// ------------------------------------------------------------------ status

export interface StatusEntry {
  type: "changed" | "renamed" | "unmerged" | "untracked";
  /**
   * Index (staged) and worktree (unstaged) status letters; "." = unchanged. Unmerged entries: the conflict's
   * XY letters (UU, AA, DD, AU, UA, DU, UD).
   */
  x: string;
  y: string;
  /**
   * Porcelain v2's submodule field: "N..." for a normal path (and every untracked entry), "S<c><m><u>" for a
   * submodule: c = "C" when its commit changed, m = "M" with tracked changes inside, u = "U" with untracked
   * files inside ("." for each when not). See submoduleChange.
   */
  sub: string;
  path: string;
  origPath: string | null;
}

export interface PorcelainStatus {
  head: string | null;
  branch: string | null;
  /** The branch's upstream ("origin/main"); null when it has none or HEAD is detached. */
  upstream: string | null;
  /** Commits on HEAD the upstream lacks (to push) and the reverse (to pull); null without an upstream or when it is gone. */
  ahead: number | null;
  behind: number | null;
  entries: StatusEntry[];
}

/** Not a submodule: porcelain v2's sub field of a normal path. */
const NOT_SUBMODULE = "N...";

/** `git status --porcelain=v2 -z --branch`. */
export function parsePorcelainV2(out: string): PorcelainStatus {
  const records = out.split("\0");
  const status: PorcelainStatus = { head: null, branch: null, upstream: null, ahead: null, behind: null, entries: [] };
  for (let i = 0; i < records.length; i++) {
    const rec = records[i];
    if (!rec) continue;
    if (rec.startsWith("# branch.oid ")) {
      const oid = rec.slice("# branch.oid ".length);
      status.head = oid === "(initial)" ? null : oid;
    } else if (rec.startsWith("# branch.head ")) {
      const name = rec.slice("# branch.head ".length);
      status.branch = name === "(detached)" ? null : name;
    } else if (rec.startsWith("# branch.upstream ")) {
      status.upstream = rec.slice("# branch.upstream ".length) || null;
    } else if (rec.startsWith("# branch.ab ")) {
      const ab = /^\+(\d+) -(\d+)$/.exec(rec.slice("# branch.ab ".length));
      if (ab) [status.ahead, status.behind] = [Number(ab[1]), Number(ab[2])];
    } else if (rec.startsWith("#")) {
      continue;
    } else if (rec.startsWith("1 ")) {
      // 1 <XY> <sub> <mH> <mI> <mW> <hH> <hI> <path>
      const f = splitFields(rec, 9);
      status.entries.push({ type: "changed", x: f[1][0], y: f[1][1], sub: f[2], path: f[8], origPath: null });
    } else if (rec.startsWith("2 ")) {
      // 2 <XY> <sub> <mH> <mI> <mW> <hH> <hI> <X><score> <path> NUL <origPath>
      const f = splitFields(rec, 10);
      status.entries.push({ type: "renamed", x: f[1][0], y: f[1][1], sub: f[2], path: f[9], origPath: records[++i] ?? null });
    } else if (rec.startsWith("u ")) {
      // u <XY> <sub> <m1> <m2> <m3> <mW> <h1> <h2> <h3> <path>
      const f = splitFields(rec, 11);
      status.entries.push({ type: "unmerged", x: f[1][0], y: f[1][1], sub: f[2], path: f[10], origPath: null });
    } else if (rec.startsWith("? ")) {
      status.entries.push({ type: "untracked", x: "?", y: "?", sub: NOT_SUBMODULE, path: rec.slice(2), origPath: null });
    }
  }
  return status;
}

/** A status entry's submodule flags (from StatusEntry.sub); null when the entry is not a submodule. */
export function submoduleChange(sub: string): { commit: boolean; tracked: boolean; untracked: boolean } | null {
  if (sub[0] !== "S") return null;
  return { commit: sub[1] === "C", tracked: sub[2] === "M", untracked: sub[3] === "U" };
}

/** Split into `count` space-separated fields; the last one (the path) may contain spaces. */
function splitFields(rec: string, count: number): string[] {
  const fields: string[] = [];
  let rest = rec;
  for (let k = 0; k < count - 1; k++) {
    const sp = rest.indexOf(" ");
    fields.push(rest.slice(0, sp));
    rest = rest.slice(sp + 1);
  }
  fields.push(rest);
  return fields;
}

/** A status letter (A, C, D, R, M, T…) as a change kind. */
export function kindOf(letter: string): FileChangeKind {
  if (letter === "A" || letter === "C") return "added";
  if (letter === "D") return "deleted";
  if (letter === "R") return "renamed";
  return "modified";
}

/** Working-tree changes as staged / unstaged / untracked files. */
export function workingFiles(entries: StatusEntry[]): ChangedFile[] {
  const files: ChangedFile[] = [];
  for (const e of entries) {
    if (e.type === "untracked") files.push({ path: e.path, kind: "untracked", where: "untracked" });
    else if (e.type === "unmerged") files.push({ path: e.path, kind: "modified", where: "unstaged" });
    else {
      if (e.x !== ".") files.push({ path: e.path, kind: e.type === "renamed" ? "renamed" : kindOf(e.x), where: "staged" });
      if (e.y !== ".") files.push({ path: e.path, kind: kindOf(e.y), where: "unstaged" });
    }
  }
  return files;
}

/** `git diff-tree -r -z --name-status [-M] a b`. */
export function parseNameStatus(out: string): { path: string; kind: FileChangeKind }[] {
  const parts = out.split("\0");
  const files: { path: string; kind: FileChangeKind }[] = [];
  for (let i = 0; i < parts.length; i++) {
    const code = parts[i];
    if (!code) continue;
    const letter = code[0];
    if (letter === "R" || letter === "C") {
      i += 2;
      files.push({ path: parts[i], kind: letter === "R" ? "renamed" : "added" });
    } else {
      i += 1;
      files.push({ path: parts[i], kind: kindOf(letter) });
    }
  }
  return files.filter((f) => f.path);
}

// ------------------------------------------------------------------ worktrees

/** `git worktree list --porcelain -z`: one record per worktree, the main checkout first. */
export function parseWorktrees(out: string): GitWorktree[] {
  const list: GitWorktree[] = [];
  let current: GitWorktree | null = null;
  for (const field of out.split("\0")) {
    if (field === "") {
      if (current) list.push(current);
      current = null;
      continue;
    }
    if (field.startsWith("worktree ")) {
      if (current) list.push(current);
      current = { path: field.slice("worktree ".length), head: null, branch: null, detached: false, locked: null, prunable: null, bare: false };
    } else if (!current) continue;
    // An unborn branch (a fresh repo, an --orphan worktree) prints the null id: no commit, as parsePorcelainV2 says.
    else if (field.startsWith("HEAD ")) current.head = /^0+$/.test(field.slice(5)) ? null : field.slice(5);
    else if (field.startsWith("branch ")) current.branch = field.slice(7).replace(/^refs\/heads\//, "");
    else if (field === "detached") current.detached = true;
    else if (field === "bare") current.bare = true;
    // "locked" / "prunable" alone, or followed by the reason (which -z leaves unquoted, newlines included).
    else if (field === "locked" || field.startsWith("locked ")) current.locked = field.slice("locked ".length) || "locked";
    else if (field === "prunable" || field.startsWith("prunable ")) current.prunable = field.slice("prunable ".length) || "prunable";
  }
  if (current) list.push(current);
  return list;
}

// ------------------------------------------------------------------ stashes

/** For `git stash list --format=<STASH_FORMAT>`: sha, selector, reflog subject, date, parents. */
export const STASH_FORMAT = "%H%x1f%gd%x1f%gs%x1f%cI%x1f%P%x1e";

export interface GitStash {
  sha: string;
  /** n of `stash@{n}`: 0 is the newest. It shifts as entries are pushed and dropped; the sha does not. */
  index: number;
  /** The reflog subject: "WIP on main: 1a2b3c4 subject" or "On main: <message>". */
  message: string;
  /** The branch it was made on; null on a detached HEAD ("(no branch)") or for a message git did not write. */
  branch: string | null;
  createdAt: string;
  /** HEAD when it was made, its index commit, and its untracked-files commit (only with -u / -a). */
  parents: string[];
}

/** `git stash list --format=<STASH_FORMAT>`, newest first. */
export function parseStashList(out: string): GitStash[] {
  return out
    .split("\x1e")
    .map((rec) => rec.replace(/^\n+/, ""))
    .filter((rec) => rec !== "")
    .map((rec, position) => {
      const [sha, selector, message = "", createdAt = "", parents = ""] = rec.split("\x1f");
      const n = /^stash@\{(\d+)\}$/.exec(selector ?? "");
      const on = /^(?:WIP on|On) ([^:]+): /.exec(message);
      return {
        sha,
        index: n ? Number(n[1]) : position,
        message,
        branch: on && on[1] !== "(no branch)" ? on[1] : null,
        createdAt,
        parents: parents.split(" ").filter(Boolean),
      };
    })
    .filter((s) => /^[0-9a-f]{40,64}$/.test(s.sha));
}

// ------------------------------------------------------------------ submodules

export interface GitSubmodule {
  /** Relative to the superproject's top (nested ones with --recursive: "libs/ui/vendor/x"). */
  path: string;
  /**
   * The checked-out commit; for "uninitialized" the recorded one. A conflict prints the null id (zeros): read the
   * stages from the index instead.
   */
  sha: string;
  /** out-of-sync: the checked-out commit differs from the one the superproject records. */
  state: "clean" | "uninitialized" | "out-of-sync" | "conflict";
  /** `git describe` of the checked-out commit ("heads/main", "v1.2-3-gabc1234"); null when uninitialized. */
  describe: string | null;
}

const SUBMODULE_STATE: Record<string, GitSubmodule["state"]> = { " ": "clean", "-": "uninitialized", "+": "out-of-sync", U: "conflict" };

/** `git submodule status --recursive`: lines of ` <sha> <path> (<describe>)`, the first column the state. */
export function parseSubmoduleStatus(out: string): GitSubmodule[] {
  const list: GitSubmodule[] = [];
  for (const line of out.split("\n")) {
    const state = SUBMODULE_STATE[line[0]];
    const sp = line.indexOf(" ", 1);
    if (!state || sp < 0) continue;
    const sha = line.slice(1, sp);
    let path = line.slice(sp + 1);
    let describe: string | null = null;
    // Only these states print a describe; a path may hold spaces and parentheses, a describe holds neither " (" nor ")".
    const open = path.lastIndexOf(" (");
    if ((state === "clean" || state === "out-of-sync") && path.endsWith(")") && open > 0) {
      describe = path.slice(open + 2, -1);
      path = path.slice(0, open);
    }
    if (/^[0-9a-f]{40,64}$/.test(sha) && path) list.push({ path, sha, state, describe });
  }
  return list;
}

// ------------------------------------------------------------------ branches

/** For `git for-each-ref --format=<BRANCH_FORMAT> <BRANCH_REFS>`: one NUL-separated record per ref. */
export const BRANCH_FORMAT = "%(refname)%00%(objectname)%00%(upstream)%00%(upstream:track,nobracket)%00%(HEAD)%00%(worktreepath)%00%(committerdate:iso-strict)%00%(contents:subject)%1e";
export const BRANCH_REFS: readonly string[] = ["refs/heads", "refs/remotes"];

export interface GitBranch {
  /** "fix/x" for a local branch, "origin/fix/x" for a remote-tracking one. */
  name: string;
  ref: string;
  remote: boolean;
  sha: string;
  /** Short name of the upstream ("origin/fix/x"); null when none is set. */
  upstream: string | null;
  /** Against the upstream; 0 without one or when it is gone. */
  ahead: number;
  behind: number;
  /** An upstream is set but its ref no longer exists (deleted on the remote and pruned). */
  gone: boolean;
  /** Checked out in the worktree git ran in. */
  current: boolean;
  /** The worktree that has it checked out (this one included); null when none. */
  worktree: string | null;
  date: string;
  subject: string;
}

/** `git for-each-ref --format=<BRANCH_FORMAT> refs/heads refs/remotes`, without the remotes' HEAD symrefs. */
export function parseBranches(out: string): GitBranch[] {
  const list: GitBranch[] = [];
  for (const raw of out.split("\x1e")) {
    const rec = raw.replace(/^\n+/, "");
    if (!rec) continue;
    const [ref, sha, upstream, track = "", head, worktree, date = "", subject = ""] = rec.split("\0");
    if (!ref || /^refs\/remotes\/[^/]+\/HEAD$/.test(ref)) continue;
    const remote = ref.startsWith("refs/remotes/");
    if (!remote && !ref.startsWith("refs/heads/")) continue;
    list.push({
      name: ref.replace(/^refs\/(heads|remotes)\//, ""),
      ref,
      remote,
      sha,
      upstream: upstream ? upstream.replace(/^refs\/(heads|remotes)\//, "") : null,
      ahead: Number(/ahead (\d+)/.exec(track)?.[1] ?? 0),
      behind: Number(/behind (\d+)/.exec(track)?.[1] ?? 0),
      gone: track === "gone",
      current: head === "*",
      worktree: worktree || null,
      date,
      subject,
    });
  }
  return list;
}

// ------------------------------------------------------------------ log

export const LOG_FORMAT = "%H%x1f%h%x1f%s%x1f%an%x1f%aI%x1f%D%x1e";

export function parseLog(out: string): CommitRef[] {
  return out
    .split("\x1e")
    .map((rec) => rec.replace(/^\n/, ""))
    .filter((rec) => rec.trim() !== "")
    .map((rec) => {
      const [sha, short, subject, author, at, decorations] = rec.split("\x1f");
      const refs = (decorations ?? "")
        .split(", ")
        .map((r) => r.trim().replace(/^HEAD -> /, ""))
        .filter((r) => r !== "");
      return { sha, short, subject, author, at, refs };
    });
}
