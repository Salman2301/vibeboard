// The Git panel's stash, branches and submodules of a page's checkout (docs/plans/git-and-code.md, step A3; decision
// 8 and "Smaller decisions"). Like gitwork.ts, every function takes the page's checkout (checkout.ts workTree), reads
// run vibeboard's runGit, and writes need a writable checkout, run one at a time per checkout (inCheckout) as the
// owner's own git (userGit) and answer a GitActionResult with git's output and the fresh status (git's refusals are
// `ok: false`, never an HTTP error).
//
// Stash is the real `git stash`: refs/stash is shared by every worktree of the repo, so entries carry the branch they
// were made on, and apply / pop / drop name an entry by its sha, re-resolved to `stash@{n}` right before acting (409
// stash_moved when the list shifted in between). vibeboard's own task-worktree stashes (refs/vibeboard/pages/*,
// gitpanel.ts) are another thing and are never touched here. A switch, a stash, an apply or pop and a submodule
// update change the checkout's files, so they are refused while a capture runs on it (checkout_busy).
import { existsSync } from "node:fs";
import { join } from "node:path";
import { HttpError, type Ctx } from "../core/context.ts";
import { realpathOr, runGit, userGit, USER_GIT_TIMEOUT_MS } from "../board/git.ts";
import { BRANCH_FORMAT, parseBranches, parseNameStatus, parsePorcelainV2, parseStashList, parseSubmoduleStatus, STASH_FORMAT, type GitStash } from "../board/git-parse.ts";
import { coversPath } from "../board/globs.ts";
import type { BranchEntry, BranchList, FileChangeKind, GitActionResult, Project, StashEntry, SubmoduleEntry, WorkCheckout } from "../shared/types.ts";
import { inCheckout, requireWritable } from "./checkout.ts";
import { safePath } from "./gitpanel.ts";
import { basePosition, confirmed, lastLine, porcelain, readablePath, refuseBusy, result, revParse } from "./gitwork.ts";

/** Stash entries listed (newest first), and files per entry. */
const MAX_STASHES = 50;
const MAX_STASH_FILES = 500;
/** Local and remote-tracking branches listed, each (newest commit first). */
const MAX_BRANCHES = 300;
const MAX_STASH_MESSAGE = 500;
/** `git submodule status --recursive` reads every submodule: a minute at most. */
const SUBMODULE_STATUS_TIMEOUT_MS = 60_000;
/** Every pathspec a request names is a literal path, never a glob or magic. */
const LITERAL = { GIT_LITERAL_PATHSPECS: "1" };
const SHA = /^[0-9a-f]{40,64}$/;

export type StashAction = "apply" | "pop" | "drop";
const STASH_ACTIONS: readonly StashAction[] = ["apply", "pop", "drop"];

// ------------------------------------------------------------------ stash

/**
 * The repo's stash entries, newest first (at most 50), each with its files (untracked part included), screens and
 * whether it is this checkout's own (stashOwner).
 */
export async function listStashes(ctx: Ctx, project: Project, wc: WorkCheckout): Promise<StashEntry[]> {
  const root = readablePath(wc);
  const [entries, own] = await Promise.all([stashList(root), stashOwner(root)]);
  const capped = entries.slice(0, MAX_STASHES);
  const fileLists = await mapLimit(capped, 8, (stash) => stashFiles(root, stash));
  const screensByStash = screensEachOf(ctx, project, fileLists.map((list) => list.map((f) => f.path)));
  return capped.map((stash, i) => {
    const all = fileLists[i];
    const files = all.slice(0, MAX_STASH_FILES);
    return {
      sha: stash.sha,
      index: stash.index,
      message: stash.message,
      branch: stash.branch,
      createdAt: stash.createdAt,
      mine: own.mine(stash),
      files,
      omittedFiles: all.length - files.length,
      screens: screensByStash[i],
    };
  });
}

async function mapLimit<T, R>(items: readonly T[], limit: number, fn: (item: T) => Promise<R>): Promise<R[]> {
  const out = new Array<R>(items.length);
  let next = 0;
  const worker = async () => {
    while (next < items.length) {
      const i = next++;
      out[i] = await fn(items[i]);
    }
  };
  await Promise.all(Array.from({ length: Math.min(limit, items.length) }, worker));
  return out;
}

/** Screens touched by each path list, using one batched affectedScreensEach call when available. */
function screensEachOf(ctx: Ctx, project: Project, groups: string[][]): string[][] {
  if (!ctx.services.board || !groups.length) return groups.map(() => []);
  const board = ctx.services.board;
  if (!board.affectedScreensEach) return groups.map((paths) => screensOf(ctx, project, paths));
  try {
    const unique = [...new Set(groups.flat())];
    if (!unique.length) return groups.map(() => []);
    const each = board.affectedScreensEach(project.id, unique);
    const byPath = new Map<string, string[]>();
    for (let i = 0; i < unique.length; i++) byPath.set(unique[i], each[i] ?? []);
    return groups.map((paths) => {
      const hit = new Set<string>();
      for (const p of paths) for (const s of byPath.get(p) ?? []) hit.add(s);
      return [...hit];
    });
  } catch (error) {
    ctx.log.debug("gitrefs: could not tell which screens stashes touch", { error: (error as Error).message });
    return groups.map(() => []);
  }
}

/**
 * The checkout's branch and HEAD, and whether a stash entry is its own: made on that branch, or, on a detached HEAD,
 * made detached at the very commit it is on (refs/stash is shared by every worktree: anything else may be another's).
 * The Git panel's "this branch" mark and the MCP git_stash tool's pop / drop refusal both use it.
 */
export async function stashOwner(root: string): Promise<{ branch: string | null; head: string | null; mine: (s: Pick<GitStash, "branch" | "parents">) => boolean }> {
  const [branch, head] = await Promise.all([currentBranch(root), revParse(root, "HEAD")]);
  return { branch, head, mine: (s) => (branch !== null ? s.branch === branch : s.branch === null && head !== null && s.parents[0] === head) };
}

/** Every entry of refs/stash, newest first (uncapped, without files). */
export async function stashList(root: string): Promise<GitStash[]> {
  const r = await runGit(root, ["stash", "list", `--format=${STASH_FORMAT}`]);
  if (r.code !== 0) throw new HttpError(409, `git stash list failed: ${lastLine(r.stderr) || `exit ${r.code}`}`, "git_failed");
  return parseStashList(r.stdout);
}

/** What a stash holds against the commit it was made on, then (made with -u or -a) the files of its untracked-files commit. */
async function stashFiles(root: string, stash: GitStash): Promise<{ path: string; kind: FileChangeKind }[]> {
  const tracked = await runGit(root, ["diff-tree", "-r", "--no-renames", "--name-status", "-z", `${stash.sha}^1`, stash.sha]);
  const files = tracked.code === 0 ? parseNameStatus(tracked.stdout) : [];
  const untrackedCommit = stash.parents[2];
  if (untrackedCommit) {
    const r = await runGit(root, ["ls-tree", "-r", "--name-only", "-z", untrackedCommit]);
    if (r.code === 0) for (const path of r.stdout.split("\0").filter(Boolean)) files.push({ path, kind: "untracked" });
  }
  return files;
}

/** Screens the paths make stale (the board's affectedScreens); [] without a board. */
function screensOf(ctx: Ctx, project: Project, paths: string[]): string[] {
  if (!paths.length || !ctx.services.board) return [];
  try {
    return ctx.services.board.affectedScreens(project.id, [...new Set(paths)]);
  } catch (error) {
    ctx.log.debug("gitrefs: could not tell which screens a stash touches", { error: (error as Error).message });
    return [];
  }
}

/**
 * `git stash push [--include-untracked] [-m <message>]`. Nothing to stash is `ok: false` with git's "No local changes
 * to save" (git exits 0 then; told by refs/stash not moving, whatever the owner's locale). 409 checkout_busy while a
 * capture runs on the checkout.
 */
export async function stashPush(ctx: Ctx, project: Project, wc: WorkCheckout, input: { message?: string | null; untracked?: boolean }): Promise<GitActionResult> {
  const message = stashMessage(input.message);
  const root = requireWritable(wc);
  return inCheckout(root, async () => {
    refuseBusy(ctx, project, root, "stash");
    const before = await revParse(root, "refs/stash");
    const r = await userGit(root, ["stash", "push", ...(input.untracked === true ? ["--include-untracked"] : []), ...(message ? ["-m", message] : [])]);
    const answer = await result(ctx, project, wc, r);
    return r.code === 0 && (await revParse(root, "refs/stash")) === before ? { ...answer, ok: false } : answer;
  });
}

function stashMessage(value: unknown): string {
  if (value === undefined || value === null) return "";
  if (typeof value !== "string") throw new HttpError(400, "message must be a string.", "invalid_body");
  const message = value.replace(/\s+/g, " ").trim();
  if (message.length > MAX_STASH_MESSAGE) throw new HttpError(400, `A stash message is at most ${MAX_STASH_MESSAGE} characters.`, "invalid_body");
  return message;
}

/**
 * apply, pop or drop (confirm) the stash entry with this sha: found in a fresh list (404 not_found), `stash@{n}`
 * re-resolved right before acting (409 stash_moved when it no longer names the sha). A conflicting apply or pop is
 * `ok: false` with git's output (a failed pop keeps the entry). apply and pop: 409 checkout_busy while a capture runs.
 */
export async function stashAction(ctx: Ctx, project: Project, wc: WorkCheckout, input: { sha: string; action: StashAction; confirm?: boolean }): Promise<GitActionResult> {
  const action = input.action;
  if (!STASH_ACTIONS.includes(action)) throw new HttpError(400, "action must be apply, pop or drop.", "invalid_action");
  if (typeof input.sha !== "string" || !SHA.test(input.sha)) throw new HttpError(400, "Name the stash entry by its sha (from the stash list).", "invalid_sha");
  if (action === "drop") confirmed(input.confirm, "Dropping a stash loses it: send confirm: true (the board asks first).");
  const root = requireWritable(wc);
  return inCheckout(root, async () => {
    const entry = (await stashList(root)).find((s) => s.sha === input.sha);
    if (!entry) throw new HttpError(404, "That stash entry is gone (dropped or popped): refresh the stash list.", "not_found");
    if (action !== "drop") refuseBusy(ctx, project, root, `${action} the stash`);
    const selector = `stash@{${entry.index}}`;
    // The list may have shifted since it was read (a stash pushed or dropped in a terminal): act only on the same entry.
    const now = await runGit(root, ["rev-parse", "--verify", "-q", selector]);
    if (now.code !== 0 || now.stdout.trim() !== entry.sha) throw new HttpError(409, "The stash list changed: refresh it.", "stash_moved");
    return result(ctx, project, wc, await userGit(root, ["stash", action, selector]));
  });
}

// ------------------------------------------------------------------ branches

/** Local and remote-tracking branches (newest first, 300 each), upstream ahead / behind, where each is checked out, HEAD's position against the base. */
export async function listBranches(_ctx: Ctx, project: Project, wc: WorkCheckout): Promise<BranchList> {
  const root = readablePath(wc);
  const [local, remote, branch, head] = await Promise.all([branchRefs(root, "refs/heads"), branchRefs(root, "refs/remotes"), currentBranch(root), revParse(root, "HEAD")]);
  const position = await basePosition(root, head, project.baseBranch);
  return { current: branch, head, detached: branch === null && head !== null, base: project.baseBranch, aheadBase: position.ahead, behindBase: position.behind, local, remote };
}

async function branchRefs(root: string, prefix: string): Promise<BranchEntry[]> {
  const r = await runGit(root, ["for-each-ref", `--format=${BRANCH_FORMAT}`, "--sort=-committerdate", `--count=${MAX_BRANCHES}`, prefix]);
  if (r.code !== 0) throw new HttpError(409, `git for-each-ref failed: ${lastLine(r.stderr) || `exit ${r.code}`}`, "git_failed");
  return parseBranches(r.stdout);
}

/** The checked-out branch (an unborn one too); null when HEAD is detached. */
export async function currentBranch(root: string): Promise<string | null> {
  // Not --short: with a tag of the same name it answers "heads/<name>".
  const r = await runGit(root, ["symbolic-ref", "-q", "HEAD"]);
  const ref = r.code === 0 ? r.stdout.trim() : "";
  return ref.startsWith("refs/heads/") ? ref.slice("refs/heads/".length) || null : null;
}

/**
 * Switch the checkout to `branch`, carrying its edits (never --force, --discard-changes or --merge): a local branch
 * with `git switch`, a remote-tracking one (`origin/x`, or `x` on exactly one remote) with `git switch --track`. 409
 * branch_in_worktree when another worktree has it checked out (naming where), checkout_busy while a capture runs;
 * 404 unknown_branch. git's refusal (it would overwrite edits) is `ok: false` with its output.
 */
export async function switchBranch(ctx: Ctx, project: Project, wc: WorkCheckout, input: { branch: string }): Promise<GitActionResult> {
  const name = refArg(input.branch, "branch");
  const root = requireWritable(wc);
  return inCheckout(root, async () => {
    refuseBusy(ctx, project, root, "switch branches");
    if (await revParse(root, `refs/heads/${name}`)) {
      const where = await checkedOutIn(root, `refs/heads/${name}`);
      if (where && realpathOr(where) !== realpathOr(root)) throw new HttpError(409, `${name} is checked out in ${where}: open that worktree's board, or switch it to another branch first.`, "branch_in_worktree");
      return result(ctx, project, wc, await userGit(root, ["switch", "--no-guess", name]));
    }
    const remote = await remoteBranch(root, name);
    if (!remote) throw new HttpError(404, `There is no branch ${name} here or on a remote: fetch, or create it.`, "unknown_branch");
    const local = remote.slice(remote.indexOf("/") + 1);
    if (local !== name && (await revParse(root, `refs/heads/${local}`))) {
      throw new HttpError(409, `A local branch ${local} exists already: switch to ${local}, or create a branch with another name from ${remote}.`, "branch_exists");
    }
    return result(ctx, project, wc, await userGit(root, ["switch", "--track", remote]));
  });
}

/** The worktree that has `ref` checked out; null when none. */
async function checkedOutIn(root: string, ref: string): Promise<string | null> {
  const r = await runGit(root, ["for-each-ref", "--format=%(refname)%00%(worktreepath)", ref]);
  if (r.code !== 0) return null;
  const line = r.stdout.split("\n").find((l) => l.split("\0")[0] === ref);
  return line?.split("\0")[1] || null;
}

/** `name` as a remote-tracking branch: itself (`origin/x`), else `<remote>/<name>` when exactly one remote has it; null when none. */
async function remoteBranch(root: string, name: string): Promise<string | null> {
  if (name.includes("/") && (await revParse(root, `refs/remotes/${name}`))) return name;
  const r = await runGit(root, ["for-each-ref", "--format=%(refname)", "refs/remotes"]);
  if (r.code !== 0) return null;
  const found = r.stdout
    .split("\n")
    .map((ref) => /^refs\/remotes\/([^/]+)\/(.+)$/.exec(ref))
    .filter((m): m is RegExpExecArray => m !== null && m[2] === name && m[2] !== "HEAD")
    .map((m) => `${m[1]}/${m[2]}`);
  if (found.length > 1) throw new HttpError(409, `${name} is on several remotes (${found.join(", ")}): pick one.`, "ambiguous_branch");
  return found[0] ?? null;
}

/**
 * Create branch `name` at `from` (a commit, branch or tag; default HEAD): `git branch`, or with `switch` `git switch
 * -c` (409 checkout_busy while a capture runs). 400 bad_branch for a name git refuses (check-ref-format --branch) or
 * one that starts with "-"; 400 bad_ref when `from` is not a commit. A name that exists is git's refusal (`ok: false`).
 */
export async function createBranch(ctx: Ctx, project: Project, wc: WorkCheckout, input: { name: string; from?: string | null; switch?: boolean }): Promise<GitActionResult> {
  const root = requireWritable(wc);
  const name = await branchName(root, input.name);
  const from = input.from === undefined || input.from === null || input.from === "" ? "HEAD" : refArg(input.from, "from");
  return inCheckout(root, async () => {
    if (!(await revParse(root, from))) throw new HttpError(400, `${from} is not a commit here: name a branch, tag or commit.`, "bad_ref");
    if (input.switch !== true) return result(ctx, project, wc, await userGit(root, ["branch", name, from]));
    refuseBusy(ctx, project, root, "switch branches");
    return result(ctx, project, wc, await userGit(root, ["switch", "-c", name, from]));
  });
}

/** A branch name git accepts as typed (check-ref-format --branch, which also expands `@{-1}`: the expansion is refused). */
export async function branchName(root: string, value: unknown): Promise<string> {
  if (typeof value !== "string" || !value.trim()) throw new HttpError(400, "Name the branch.", "bad_branch");
  const name = value.trim();
  const bad = new HttpError(400, `"${name}" is not a branch name git accepts.`, "bad_branch");
  if (name.startsWith("-") || name.includes("@{") || /[\0-\x1f\x7f]/.test(name) || name === "HEAD") throw bad;
  const r = await runGit(root, ["check-ref-format", "--branch", name]);
  if (r.code !== 0 || r.stdout.trim() !== name) throw bad;
  return name;
}

/** A ref the request names: a string git cannot read as an option or a second argument. */
function refArg(value: unknown, field: string): string {
  if (typeof value !== "string" || !value.trim()) throw new HttpError(400, `${field} is required.`, "invalid_body");
  const ref = value.trim();
  if (ref.startsWith("-") || /[\0-\x1f\x7f\s]/.test(ref) || (ref === "HEAD" && field === "branch")) throw new HttpError(400, `"${ref}" is not a ${field === "from" ? "commit" : "branch"} name.`, field === "from" ? "bad_ref" : "bad_branch");
  return ref;
}

// ------------------------------------------------------------------ submodules

/**
 * The checkout's submodules: path, url and branch from .gitmodules, state and checked-out commit from `git submodule
 * status --recursive` (nested ones too), the recorded commit (index, else HEAD), edits inside (porcelain v2's
 * submodule field) and the apps whose inputs reach inside each. [] without .gitmodules.
 */
export async function listSubmodules(ctx: Ctx, project: Project, wc: WorkCheckout): Promise<SubmoduleEntry[]> {
  const root = readablePath(wc);
  if (!existsSync(join(root, ".gitmodules"))) return [];
  const declared = await gitmodules(root);
  // Only the declared gitlinks the index has: without paths git fails on any gitlink .gitmodules does not map (an
  // embedded repo), and a path the index lacks fails as a pathspec.
  const indexed = await indexedGitlinks(root, declared.map((d) => d.path));
  let states: ReturnType<typeof parseSubmoduleStatus> = [];
  if (indexed.length) {
    const status = await runGit(root, ["-c", "core.quotePath=false", "submodule", "status", "--recursive", "--", ...indexed], { timeoutMs: SUBMODULE_STATUS_TIMEOUT_MS, env: LITERAL });
    if (status.code !== 0) throw new HttpError(409, `git submodule status failed: ${lastLine(status.stderr) || `exit ${status.code}`}`, "git_failed");
    states = parseSubmoduleStatus(status.stdout);
  }
  const top = new Map(declared.map((d) => [d.path, d]));
  const recorded = await gitlinks(root, [...top.keys()]);
  const flags = new Map((await porcelain(root)).entries.filter((e) => e.sub.startsWith("S")).map((e) => [e.path, e.sub]));
  const apps = appInputs(ctx, project);
  const out: SubmoduleEntry[] = [];
  for (const s of states) {
    const own = top.get(s.path);
    const parent = own ? null : states.filter((o) => s.path.startsWith(`${o.path}/`)).sort((a, b) => b.path.length - a.path.length)[0];
    if (!own && !parent) continue;
    const initialized = s.state !== "uninitialized";
    const at = parent ? (await gitlinks(join(root, parent.path), [s.path.slice(parent.path.length + 1)])).get(s.path.slice(parent.path.length + 1)) : recorded.get(s.path);
    const checkedOut = !initialized ? null : s.state === "conflict" ? await revParse(join(root, s.path), "HEAD") : s.sha;
    let dirty: SubmoduleEntry["dirty"] = null;
    if (initialized) {
      const sub = parent ? await nestedFlags(join(root, s.path)) : (flags.get(s.path) ?? "S...");
      dirty = { modified: sub[2] === "M", untracked: sub[3] === "U" };
    }
    out.push({
      path: s.path,
      url: own?.url ?? null,
      branch: own?.branch ?? null,
      recorded: at ?? (s.state === "uninitialized" ? s.sha : null),
      checkedOut,
      state: s.state,
      dirty,
      apps: apps.filter((a) => coversPath(s.path, a.inputs)).map((a) => a.id),
    });
  }
  return out;
}

/** `.gitmodules` of the working tree: one entry per submodule with a path. */
export async function gitmodules(root: string): Promise<{ path: string; url: string | null; branch: string | null }[]> {
  const r = await runGit(root, ["config", "-f", ".gitmodules", "-z", "--get-regexp", "^submodule\\..*\\.(path|url|branch)$"]);
  // Exit 1: nothing matched.
  if (r.code !== 0) return [];
  const byName = new Map<string, { path?: string; url?: string; branch?: string }>();
  for (const rec of r.stdout.split("\0").filter(Boolean)) {
    const nl = rec.indexOf("\n");
    const m = /^submodule\.(.+)\.(path|url|branch)$/.exec(nl < 0 ? rec : rec.slice(0, nl));
    if (!m) continue;
    const entry = byName.get(m[1]) ?? {};
    entry[m[2] as "path" | "url" | "branch"] = nl < 0 ? "" : rec.slice(nl + 1);
    byName.set(m[1], entry);
  }
  return [...byName.values()].filter((e): e is { path: string; url?: string; branch?: string } => Boolean(e.path)).map((e) => ({ path: e.path, url: e.url ?? null, branch: e.branch ?? null }));
}

/** The commit each path's gitlink records: the index's (stage 0), else HEAD's; absent when neither has one (or in a conflict). */
async function gitlinks(cwd: string, paths: string[]): Promise<Map<string, string>> {
  const out = new Map<string, string>();
  if (!paths.length || !existsSync(cwd)) return out;
  const index = await runGit(cwd, ["ls-files", "-s", "-z", "--", ...paths], { env: LITERAL });
  const conflicted = new Set<string>();
  for (const rec of index.code === 0 ? index.stdout.split("\0").filter(Boolean) : []) {
    // <mode> <sha> <stage>\t<path>
    const m = /^(\d+) ([0-9a-f]+) (\d)\t(.*)$/s.exec(rec);
    if (!m || m[1] !== "160000") continue;
    if (m[3] === "0") out.set(m[4], m[2]);
    else conflicted.add(m[4]);
  }
  const missing = paths.filter((p) => !out.has(p) && !conflicted.has(p));
  if (missing.length) {
    const head = await runGit(cwd, ["ls-tree", "-z", "HEAD", "--", ...missing], { env: LITERAL });
    for (const rec of head.code === 0 ? head.stdout.split("\0").filter(Boolean) : []) {
      const m = /^160000 commit ([0-9a-f]+)\t(.*)$/s.exec(rec);
      if (m) out.set(m[2], m[1]);
    }
  }
  return out;
}

/** Those of `paths` the index has as a gitlink (any stage). */
async function indexedGitlinks(cwd: string, paths: string[]): Promise<string[]> {
  if (!paths.length) return [];
  const r = await runGit(cwd, ["ls-files", "-s", "-z", "--", ...paths], { env: LITERAL });
  if (r.code !== 0) return [];
  const found = new Set(r.stdout.split("\0").flatMap((rec) => /^160000 [0-9a-f]+ \d\t(.*)$/s.exec(rec)?.[1] ?? []));
  return paths.filter((p) => found.has(p));
}

/** A nested submodule's edits, as porcelain v2's submodule field would say them ("S.MU"). */
async function nestedFlags(dir: string): Promise<string> {
  if (!existsSync(join(dir, ".git"))) return "S...";
  const r = await runGit(dir, ["status", "--porcelain=v2", "-z", "--untracked-files=normal"]);
  if (r.code !== 0) return "S...";
  const entries = parsePorcelainV2(r.stdout).entries;
  return `S.${entries.some((e) => e.type !== "untracked") ? "M" : "."}${entries.some((e) => e.type === "untracked") ? "U" : "."}`;
}

/** The project's apps and their input globs; [] when the config cannot be read. */
function appInputs(ctx: Ctx, project: Project): { id: string; inputs: string[] }[] {
  try {
    return Object.entries(ctx.services.projects.config(project.id).apps ?? {}).map(([id, app]) => ({ id, inputs: app.inputs ?? [] }));
  } catch {
    return [];
  }
}

/**
 * `git submodule update [--init] [--recursive] -- <paths>` (or every submodule of .gitmodules with `all`), 10 minutes
 * at most. A submodule whose HEAD is not the recorded commit (out-of-sync; with recursive, a nested one under a target
 * too) is only moved with confirm (409 confirm_required: its commits stay in its reflog). 400 unknown_submodule for a
 * path .gitmodules does not list (a nested one: update its parent with recursive); 409 checkout_busy while a capture
 * runs.
 */
export async function updateSubmodules(
  ctx: Ctx,
  project: Project,
  wc: WorkCheckout,
  input: { paths?: string[]; all?: boolean; init?: boolean; recursive?: boolean; confirm?: boolean },
): Promise<GitActionResult> {
  const named = input.all === true ? null : submodulePaths(input.paths);
  const root = requireWritable(wc);
  return inCheckout(root, async () => {
    refuseBusy(ctx, project, root, "update submodules");
    const every = await listSubmodules(ctx, project, wc);
    const list = every.filter((s) => s.url !== null);
    const targets = named
      ? named.map((path) => {
          const found = list.find((s) => s.path === path);
          if (!found) throw new HttpError(400, `${path} is not a submodule in .gitmodules (a nested one: update its parent with recursive).`, "unknown_submodule");
          return found;
        })
      : list;
    if (!targets.length) throw new HttpError(409, "There are no submodules to update.", "no_submodules");
    const nested = (s: SubmoduleEntry) => input.recursive === true && targets.some((t) => s.path.startsWith(`${t.path}/`));
    const moved = every.filter((s) => s.state === "out-of-sync" && (targets.includes(s) || nested(s))).map((s) => s.path);
    if (moved.length && input.confirm !== true) {
      throw new HttpError(409, `${moved.join(", ")} ${moved.length === 1 ? "is" : "are"} not on the recorded commit: updating checks out the recorded one (its commits stay in its reflog). Send confirm: true.`, "confirm_required");
    }
    const args = ["submodule", "update", ...(input.init === true ? ["--init"] : []), ...(input.recursive === true ? ["--recursive"] : []), "--", ...targets.map((s) => s.path)];
    return result(ctx, project, wc, await userGit(root, args, { timeoutMs: USER_GIT_TIMEOUT_MS, env: LITERAL }));
  });
}

function submodulePaths(paths: unknown): string[] {
  if (!Array.isArray(paths) || paths.length === 0) throw new HttpError(400, "paths must name at least one submodule (or send all: true).", "invalid_body");
  return [...new Set(paths.map((p) => safePath(typeof p === "string" ? p : null)))];
}
