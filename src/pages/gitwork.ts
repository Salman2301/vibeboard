// The Git panel's working tree (docs/plans/git-and-code.md, step A2): status, diffs with hunks, stage and unstage
// (paths, all, one hunk), discard with an undo snapshot, ignore, commit and amend, the commit message suggestion and
// push. Every function takes the page's checkout (checkout.ts workTree); page resolution stays in the routes, so A4's
// MCP tools reuse these. Writes need a writable checkout (requireWritable) and run one at a time per checkout
// (inCheckout) as the owner's own git (userGit: hooks, signing and every config apply, decision 5). git's own
// refusals are results, `{ ok: false, exitCode, output }` with the fresh status (decision 6); HttpError is for bad
// requests, read-only checkouts, stale hunks and unconfirmed destructive actions. Reads run vibeboard's runGit.
// Stash, branches, worktrees and submodules (step A3) are in gitrefs.ts and worktrees.ts, on the helpers exported here;
// the MCP git tools (step A4) are in gitwork-mcp.ts, and checkoutStatus answers `vibeboard git status`.
//
// A discard first sets the files aside at refs/vibeboard/discards/<n> (plumbing): the working tree before, then a
// second commit of the working tree after with the first as its parent. Undo puts back the paths whose content is
// still what the discard left (so a hunk discard that left other edits in the file undoes too), never the index.
import { createHash } from "node:crypto";
import { constants, existsSync } from "node:fs";
import { lstat, mkdir, open, readFile, rmdir, unlink } from "node:fs/promises";
import { basename, dirname, extname, join, sep } from "node:path";
import { HttpError, type Ctx } from "../core/context.ts";
import { gitOutput, MAX_UNTRACKED_BYTES, realpathOr, runGit, userGit, type GitResult } from "../board/git.ts";
import { kindOf, parsePorcelainV2, submoduleChange, type PorcelainStatus, type StatusEntry } from "../board/git-parse.ts";
import { defaultSettings } from "../platform/settings.ts";
import type { CheckoutStatus, CommitMessage, DiffHunk, DiffSide, DiscardSide, DiscardUndo, FileChangeKind, GitActionResult, GitOperation, Project, Settings, WorkCheckout, WorkingDiff, WorkingFile, WorkingStatus } from "../shared/types.ts";
import type { ConflictSides, OperationProgress, PullFailure, PullMode } from "../shared/gitfix.ts";
import { inCheckout, requireWritable } from "./checkout.ts";
import { suggestCommitMessage } from "./commit-message.ts";
import { MAX_DIFF_CHARS, readCapped, safePath } from "./gitpanel.ts";

/** Files listed by status (conflicted first); the rest are counted in omittedFiles. */
const MAX_STATUS_FILES = 5000;
/** Files that get their own screens in status (the total covers every file). */
const MAX_SCREEN_FILES = 300;
/** Paths one action may name. */
const MAX_PATHS = 10_000;
const DISCARD_PREFIX = "refs/vibeboard/discards/";
const DISCARD_REF = /^refs\/vibeboard\/discards\/\d+$/;
const KEEP_DISCARDS = 20;
const DISCARD_DAYS = 14;
const DISCARD_SUBJECT = "vibeboard discard: ";
const AFTER_SUBJECT = "vibeboard discard (after): ";
/** Every pathspec a request names is a literal path, never a glob or magic. */
const LITERAL = { GIT_LITERAL_PATHSPECS: "1" };
/** Unquoted paths, a/ and b/ prefixes and blank context lines whatever the repo's config says, so patches rebuild. */
const DIFF_CONFIG = ["-c", "core.quotePath=false", "-c", "diff.noprefix=false", "-c", "diff.mnemonicPrefix=false", "-c", "diff.suppressBlankEmpty=false"];
/** Plain text, no drivers, no renames (one path per diff), 3 lines of context, submodules as "Subproject commit". */
const DIFF_FLAGS = ["--no-color", "--no-ext-diff", "--no-textconv", "--no-renames", "-U3", "--src-prefix=a/", "--dst-prefix=b/", "--submodule=short"];
/** git status's words for an unmerged path's XY letters. */
const CONFLICTS: Record<string, string> = { DD: "both deleted", AU: "added by us", UD: "deleted by them", UA: "added by them", DU: "deleted by us", AA: "both added", UU: "both modified" };
const DIFF_SIDES: readonly DiffSide[] = ["staged", "unstaged", "untracked", "conflicted"];
const DISCARD_SIDES: readonly DiscardSide[] = ["unstaged", "staged", "untracked", "all"];

export type HunkAction = "stage" | "unstage" | "discard";
export type IgnorePattern = "file" | "folder" | "extension";
/** Every path (paths given) or the whole working tree (all). */
export type PathsOrAll = { paths: string[]; all?: false } | { all: true; paths?: undefined };

// ------------------------------------------------------------------ status

/** The checkout's working tree (files with their screens, conflicts and submodule flags), branch, position and stashes. */
export async function workingStatus(ctx: Ctx, project: Project, wc: WorkCheckout): Promise<WorkingStatus> {
  const root = readablePath(wc);
  const status = await porcelain(root);
  const all = sortFiles(status.entries.map(workingFile));
  const files = all.slice(0, MAX_STATUS_FILES);
  const screens = screensOf(ctx, project, all, files.slice(0, MAX_SCREEN_FILES));
  files.forEach((f, i) => (f.screens = screens.each[i] ?? []));
  const base = project.baseBranch;
  const position = await basePosition(root, status.head, base);
  const settings = gitSettings(ctx);
  const operation = await operationOf(root);
  return {
    checkout: { kind: wc.kind, label: wc.label, writable: wc.writable, reason: wc.reason, path: wc.path },
    branch: status.branch,
    head: status.head,
    upstream: status.branch ? status.upstream : null,
    ahead: status.branch ? status.ahead : null,
    behind: status.branch ? status.behind : null,
    base,
    aheadBase: position.ahead,
    behindBase: position.behind,
    operation,
    operationProgress: await operationProgress(root, operation, status),
    conflictSides: await conflictSides(root, operation, status),
    fixThread: fixThreadOf(ctx, root),
    files,
    omittedFiles: all.length - files.length,
    stashes: await stashCount(root),
    affectedScreens: screens.total,
    boardPush: settings.boardPush && settings.pushPolicy !== "never",
    pushPolicy: settings.pushPolicy,
  };
}

/** workingStatus plus how sure the board is of the checkout's state (git.state's quality) and its dirty input submodules. */
export async function checkoutStatus(ctx: Ctx, project: Project, wc: WorkCheckout): Promise<CheckoutStatus> {
  const root = readablePath(wc);
  const [status, state] = await Promise.all([workingStatus(ctx, project, wc), ctx.services.git.state(project.id, root).catch(() => null)]);
  return { ...status, quality: state?.quality ?? "unknown", dirtySubmodules: state?.dirtySubmodules ?? [] };
}

function workingFile(e: StatusEntry): WorkingFile {
  const sub = submoduleChange(e.sub);
  const file: WorkingFile = { path: e.path, origPath: e.origPath, staged: null, unstaged: null, untracked: false, conflicted: false, conflict: null, submodule: sub ? { commitChanged: sub.commit, modified: sub.tracked, untracked: sub.untracked } : null, screens: [] };
  if (e.type === "untracked") file.untracked = true;
  else if (e.type === "unmerged") {
    file.conflicted = true;
    file.conflict = CONFLICTS[`${e.x}${e.y}`] ?? "conflicted";
  } else {
    if (e.x !== ".") file.staged = e.type === "renamed" && e.x === "R" ? "renamed" : kindOf(e.x);
    if (e.y !== ".") file.unstaged = kindOf(e.y);
  }
  return file;
}

/** Conflicted first (never cut), the rest in git's path order. */
function sortFiles(files: WorkingFile[]): WorkingFile[] {
  return [...files.filter((f) => f.conflicted), ...files.filter((f) => !f.conflicted)];
}

/** The screens of every file together, and of each of `first` alone (renames: old and new path). */
function screensOf(ctx: Ctx, project: Project, all: WorkingFile[], first: WorkingFile[]): { total: string[]; each: string[][] } {
  const board = ctx.services.board;
  if (!board) return { total: [], each: [] };
  const pathsOf = (f: WorkingFile) => (f.origPath ? [f.path, f.origPath] : [f.path]);
  try {
    const total = board.affectedScreens(project.id, [...new Set(all.flatMap(pathsOf))]);
    const paths = [...new Set(first.flatMap(pathsOf))];
    const found = board.affectedScreensEach ? board.affectedScreensEach(project.id, paths) : paths.map((p) => board.affectedScreens(project.id, [p]));
    const byPath = new Map(paths.map((p, i) => [p, found[i] ?? []]));
    return { total, each: first.map((f) => [...new Set(pathsOf(f).flatMap((p) => byPath.get(p) ?? []))]) };
  } catch (error) {
    ctx.log.debug("gitwork: could not tell which screens the changes touch", { error: (error as Error).message });
    return { total: [], each: [] };
  }
}

/** Commits on HEAD the base branch lacks and the reverse; the base is the local branch, else origin's. */
export async function basePosition(root: string, head: string | null, base: string): Promise<{ ahead: number; behind: number }> {
  if (!head || !base || base.startsWith("-")) return { ahead: 0, behind: 0 };
  const baseRef = (await revParse(root, `refs/heads/${base}`)) ? `refs/heads/${base}` : (await revParse(root, `refs/remotes/origin/${base}`)) ? `refs/remotes/origin/${base}` : null;
  if (!baseRef) return { ahead: 0, behind: 0 };
  const counts = await runGit(root, ["rev-list", "--left-right", "--count", `${baseRef}...${head}`]);
  if (counts.code !== 0) return { ahead: 0, behind: 0 };
  const [behind, ahead] = counts.stdout.trim().split(/\s+/).map(Number);
  return { ahead: ahead || 0, behind: behind || 0 };
}

/** The merge, rebase, cherry-pick or revert stopped half way in this checkout (its own git dir), if any. `git am` is none of them. */
export async function operationOf(root: string): Promise<GitOperation | null> {
  const r = await runGit(root, ["rev-parse", "--path-format=absolute", "--git-path", "rebase-merge", "--git-path", "rebase-apply", "--git-path", "MERGE_HEAD", "--git-path", "CHERRY_PICK_HEAD", "--git-path", "REVERT_HEAD"]);
  if (r.code !== 0) return null;
  const [rebaseMerge, rebaseApply, merge, pick, revert] = r.stdout.trim().split("\n");
  if ((rebaseMerge && existsSync(rebaseMerge)) || (rebaseApply && existsSync(rebaseApply) && !existsSync(join(rebaseApply, "applying")))) return "rebase";
  if (merge && existsSync(merge)) return "merge";
  if (pick && existsSync(pick)) return "cherry-pick";
  if (revert && existsSync(revert)) return "revert";
  return null;
}

async function stashCount(root: string): Promise<number> {
  const r = await runGit(root, ["stash", "list", "--format=%H"]);
  return r.code === 0 ? r.stdout.split("\n").filter(Boolean).length : 0;
}

/** Threads Fix with AI started, by the real path of the checkout they run in (kept until the daemon restarts). */
export const fixThreads = new Map<string, { taskId: string; number: number }>();
const SETTLED = ["applied", "discarded", "failed", "answered", "no-changes", "review"];

/** The live thread fixing this checkout, if Fix with AI started one that has not ended. */
function fixThreadOf(ctx: Ctx, root: string): { taskId: string; number: number } | null {
  const key = realpathOr(root);
  const found = fixThreads.get(key);
  if (!found) return null;
  try {
    if (!SETTLED.includes(ctx.services.tasks.get(found.taskId).state)) return found;
  } catch {
    // The task is gone.
  }
  fixThreads.delete(key);
  return null;
}

async function gitFile(root: string, name: string): Promise<string | null> {
  const r = await runGit(root, ["rev-parse", "--path-format=absolute", "--git-path", name]);
  if (r.code !== 0 || !r.stdout.trim()) return null;
  return readFile(r.stdout.trim(), "utf8").then((t) => t.trim(), () => null);
}

const short = (sha: string): string => sha.slice(0, 7);

/** A branch name for a commit: the upstream when it is there, else a local or remote branch at it, else the short sha. */
async function nameOf(root: string, sha: string, upstream: string | null): Promise<string> {
  if (upstream && (await revParse(root, `refs/remotes/${upstream}`)) === sha) return upstream;
  const r = await runGit(root, ["for-each-ref", "--points-at", sha, "--format=%(refname)", "refs/heads", "refs/remotes"]);
  const names = r.stdout.split("\n").map((n) => n.trim().replace(/^refs\/(?:heads|remotes)\//, "")).filter((n) => n && !n.endsWith("/HEAD"));
  return names[0] ?? short(sha);
}

/** Where the stopped operation is: its step, the files still conflicted, and the two sides' names. */
async function operationProgress(root: string, op: GitOperation | null, status: PorcelainStatus): Promise<OperationProgress | null> {
  if (!op) return null;
  const conflicted = status.entries.filter((e) => e.type === "unmerged").length;
  const base = { step: null as number | null, total: null as number | null, conflicted, branch: status.branch, onto: null as string | null };
  if (op === "rebase") {
    const [msgnum, end, next, last, headName, onto] = await Promise.all(["rebase-merge/msgnum", "rebase-merge/end", "rebase-apply/next", "rebase-apply/last", "rebase-merge/head-name", "rebase-merge/onto"].map((n) => gitFile(root, n)));
    const step = Number(msgnum ?? next);
    const total = Number(end ?? last);
    const head = headName ?? (await gitFile(root, "rebase-apply/head-name"));
    return { ...base, step: step > 0 ? step : null, total: total > 0 ? total : null, branch: head ? head.replace(/^refs\/heads\//, "") : null, onto: onto ? await nameOf(root, onto, status.upstream) : null };
  }
  if (op === "merge") {
    const [mergeHead, message] = await Promise.all([gitFile(root, "MERGE_HEAD"), gitFile(root, "MERGE_MSG")]);
    const sha = mergeHead?.split("\n")[0];
    const named = message?.match(/^Merge (?:remote-tracking branch|branch|tag|commit) '([^']+)'/)?.[1];
    // A branch at the merged commit says it best; a pull's message names only the remote's branch and its url.
    return { ...base, onto: sha ? await nameOf(root, sha, status.upstream) : (named ?? null) };
  }
  const head = await gitFile(root, op === "cherry-pick" ? "CHERRY_PICK_HEAD" : "REVERT_HEAD");
  return { ...base, onto: head ? short(head) : null };
}

/** What git's ours and theirs are: a rebase swaps them (ours is what is rebased onto); a stash pop's theirs is the stash. */
async function conflictSides(root: string, op: GitOperation | null, status: PorcelainStatus): Promise<ConflictSides | null> {
  if (!status.entries.some((e) => e.type === "unmerged")) return null;
  const progress = await operationProgress(root, op, status);
  const branch = status.branch ?? "HEAD";
  if (op === "rebase") return { ours: progress?.onto ?? "the base", theirs: progress?.branch ?? "your commits" };
  if (op) return { ours: branch, theirs: progress?.onto ?? "the other side" };
  return { ours: branch, theirs: "the stash" };
}

// ------------------------------------------------------------------ diffs and hunks

/** One path's diff on one side, with its hunks: staged (HEAD → index), unstaged (index → file), untracked, conflicted. */
export async function workingDiff(_ctx: Ctx, _project: Project, wc: WorkCheckout, input: { path: string; side: DiffSide }): Promise<WorkingDiff> {
  const root = readablePath(wc);
  const rel = safePath(input.path);
  const side = diffSide(input.side);
  return (await readDiff(root, (await porcelain(root)).entries, rel, side)).diff;
}

interface ReadDiff {
  diff: WorkingDiff;
  /**
   * The file's header lines (diff --git, mode lines, index, ---, +++) and its hunks (same ids as diff.hunks) as raw
   * bytes, one char per byte (latin1): with one hunk, a patch git apply takes byte for byte.
   */
  header: string[];
  raw: DiffHunk[];
}

async function readDiff(root: string, entries: StatusEntry[], rel: string, side: DiffSide): Promise<ReadDiff> {
  // After `git rm --cached` a path is listed twice (a staged deletion and untracked): take the side's own entry.
  const entry = entries.find((e) => e.path === rel && (e.type === "untracked") === (side === "untracked")) ?? null;
  const empty: ReadDiff = { diff: { path: rel, side, diff: "", binary: false, truncated: false, hunks: [], hunkable: false }, header: [], raw: [] };
  let args: string[];
  if (side === "untracked") {
    // Only a path status lists as untracked: --no-index reads any path, symlinked folders included.
    if (entry?.type !== "untracked") return empty;
    args = [...DIFF_CONFIG, "diff", ...DIFF_FLAGS, "--no-index", "--", "/dev/null", rel];
  } else if (side === "conflicted") {
    if (entry?.type !== "unmerged") return empty;
    args = [...DIFF_CONFIG, "diff", ...DIFF_FLAGS, "--", rel];
  } else {
    if (!entry || entry.type === "untracked") return empty;
    args = [...DIFF_CONFIG, "diff", ...(side === "staged" ? ["--cached"] : []), ...DIFF_FLAGS, "--", rel];
  }
  const r = await readCapped(root, args, MAX_DIFF_CHARS, { ...LITERAL, LC_ALL: "C" });
  // --no-index exits 1 when the files differ.
  if (!r.truncated && r.code !== 0 && !(side === "untracked" && r.code === 1)) throw new HttpError(409, `git diff failed: ${lastLine(r.stderr) || `exit ${r.code}`}`, "git_failed");
  const text = r.bytes.toString("utf8");
  const binary = /^Binary files .*differ$/m.test(text);
  if (binary) return { diff: { ...empty.diff, binary }, header: [], raw: [] };
  const truncated = r.truncated || text.length > MAX_DIFF_CHARS;
  const diff = truncated ? text.slice(0, MAX_DIFF_CHARS) : text;
  // Hunks come from the bytes (latin1: one char per byte), so a file that is not UTF-8 (Latin-1, Shift-JIS…) stages
  // and discards exactly; only what is shown is decoded as UTF-8.
  const parsed = parseDiff(r.bytes.toString("latin1"));
  const shown = (line: string) => Buffer.from(line, "latin1").toString("utf8");
  const hunks = parsed.hunks.map((h) => ({ ...h, header: shown(h.header), lines: h.lines.map(shown) }));
  // A gitlink (mode 160000) in the header, not a "Subproject commit" line, which any text file may hold.
  const submodule = !!entry && (entry.sub.startsWith("S") || parsed.header.some((l) => /^(?:index \S+|(?:old|new|new file|deleted file) mode) 160000$/.test(l)));
  const renamed = side === "staged" && entry?.type === "renamed";
  const hunkable = !truncated && (side === "staged" || side === "unstaged") && entry?.type !== "unmerged" && !submodule && !renamed && parsed.files === 1 && parsed.hunks.length > 0;
  return { diff: { path: rel, side, diff, binary: false, truncated, hunks, hunkable }, header: parsed.header, raw: parsed.hunks };
}

const HUNK_HEADER = /^(@@+) ((?:-\d+(?:,\d+)? )+)\+(\d+)(?:,(\d+))? \1(?: |$)/;

/**
 * Hunks of a one-file unified diff (or a combined diff, @@@): ids are the sha-1 of the header line and the body, and
 * "\ No newline at end of file" stays in its hunk. A two-way hunk whose lines do not add up to its header (the last
 * one of a cut diff) is dropped. `files` counts the file sections (a type change has two).
 */
export function parseDiff(text: string): { header: string[]; hunks: DiffHunk[]; files: number } {
  const lines = text.split("\n");
  if (lines.at(-1) === "") lines.pop();
  const header: string[] = [];
  const hunks: DiffHunk[] = [];
  let files = 0;
  let current: (Omit<DiffHunk, "id"> & { ways: number }) | null = null;
  const close = () => {
    if (!current) return;
    const { ways, ...h } = current;
    current = null;
    if (ways === 2) {
      const old = h.lines.filter((l) => l[0] === " " || l[0] === "-").length;
      const now = h.lines.filter((l) => l[0] === " " || l[0] === "+").length;
      if (old !== h.oldLines || now !== h.newLines) return;
    }
    hunks.push({ id: hunkId(h.header, h.lines), ...h });
  };
  for (const line of lines) {
    if (line.startsWith("diff --git ") || line.startsWith("diff --cc ") || line.startsWith("diff --combined ")) {
      close();
      files++;
      if (files === 1) header.push(line);
      continue;
    }
    const m = HUNK_HEADER.exec(line);
    if (m) {
      close();
      const old = /^-(\d+)(?:,(\d+))?/.exec(m[2]) as RegExpExecArray;
      current = { header: line, oldStart: Number(old[1]), oldLines: old[2] === undefined ? 1 : Number(old[2]), newStart: Number(m[3]), newLines: m[4] === undefined ? 1 : Number(m[4]), lines: [], ways: m[1].length };
      continue;
    }
    if (current) {
      if (/^[ +\-\\]/.test(line)) current.lines.push(line);
      else close();
    } else if (files === 1) header.push(line);
  }
  close();
  return { header, hunks, files };
}

function hunkId(header: string, lines: string[]): string {
  return createHash("sha1").update(`${header}\n${lines.join("\n")}`).digest("hex");
}

/**
 * Stage (an unstaged hunk), unstage (a staged one) or discard (an unstaged one: confirm, set aside for undo first)
 * one hunk, found again by id in a fresh diff: 409 diff_changed when it is gone.
 */
export async function applyHunk(ctx: Ctx, project: Project, wc: WorkCheckout, input: { path: string; side: DiffSide; hunk: string; action: HunkAction; confirm?: boolean }): Promise<GitActionResult> {
  const rel = safePath(input.path);
  const side = diffSide(input.side);
  const action = input.action;
  const wanted: Record<HunkAction, DiffSide> = { stage: "unstaged", unstage: "staged", discard: "unstaged" };
  if (!Object.hasOwn(wanted, action)) throw new HttpError(400, "action must be stage, unstage or discard.", "invalid_body");
  if (wanted[action] !== side) throw new HttpError(400, `Hunks to ${action} come from the ${wanted[action]} diff.`, "invalid_side");
  if (typeof input.hunk !== "string" || !/^[0-9a-f]{40}$/.test(input.hunk)) throw new HttpError(400, "hunk must be a hunk id from the diff.", "invalid_body");
  if (action === "discard") confirmed(input.confirm, "Discarding a hunk loses it: send confirm: true (the board asks first).");
  const root = requireWritable(wc);
  return inCheckout(root, async () => {
    if (action === "discard") refuseBusy(ctx, project, root, "discard");
    const { diff, header, raw } = await readDiff(root, (await porcelain(root)).entries, rel, side);
    const hunk = raw.find((h) => h.id === input.hunk);
    if (!hunk) throw new HttpError(409, "The file changed since you looked: refresh the diff.", "diff_changed");
    if (!diff.hunkable) throw new HttpError(409, `${rel}'s diff cannot be split into hunks (binary, cut, renamed or a submodule): act on the whole file.`, "not_hunkable");
    const patch = Buffer.from(`${[...header, hunk.header, ...hunk.lines].join("\n")}\n`, "latin1");
    const args = { stage: ["apply", "--cached", "--whitespace=nowarn", "-"], unstage: ["apply", "--cached", "--reverse", "--whitespace=nowarn", "-"], discard: ["apply", "--reverse", "--whitespace=nowarn", "-"] }[action];
    if (action !== "discard") return result(ctx, project, wc, await userGit(root, args, { input: patch }));
    return discarding(ctx, project, wc, root, [rel], () => userGit(root, args, { input: patch }));
  });
}

// ------------------------------------------------------------------ stage, unstage

/**
 * `git add` the paths (deletions, submodule commits, conflicts marked resolved included) or everything (`add -A`).
 * Everything leaves conflicted paths alone (adding one marks it resolved, conflict markers and all): each is named.
 */
export async function stage(ctx: Ctx, project: Project, wc: WorkCheckout, input: PathsOrAll): Promise<GitActionResult> {
  const target = pathsOrAll(input);
  const root = requireWritable(wc);
  return inCheckout(root, async () => {
    const add = (paths: string[]) => userGit(root, ["add", "--pathspec-from-file=-", "--pathspec-file-nul"], { input: nul(paths), env: LITERAL });
    if (target !== "all") return result(ctx, project, wc, await add(target));
    const entries = (await porcelain(root)).entries;
    const unmerged = entries.filter((e) => e.type === "unmerged").length;
    if (!unmerged) return result(ctx, project, wc, await userGit(root, ["add", "-A"]));
    // A merge with conflicts: what is changed in the files or untracked, by name.
    const paths = entries.filter((e) => e.type === "untracked" || (e.type !== "unmerged" && e.y !== ".")).map((e) => e.path);
    const note = `Left ${unmerged === 1 ? "1 conflicted file" : `${unmerged} conflicted files`} as ${unmerged === 1 ? "it is" : "they are"}: mark each resolved once its conflict is fixed.`;
    if (!paths.length) return result(ctx, project, wc, { code: 0, stdout: `Nothing else to stage. ${note}`, stderr: "" });
    const r = await add(paths);
    // The note last, after any warning of git's: it is what a toast shows.
    return result(ctx, project, wc, r.code === 0 ? { ...r, stderr: [r.stderr.trim(), note].filter(Boolean).join("\n") } : r);
  });
}

/**
 * Take the paths (a staged rename: both of its paths) or everything out of the index; the files stay as they are.
 * Conflicted paths are left alone (unstaging would resolve them to HEAD): named, 409 conflicted.
 */
export async function unstage(ctx: Ctx, project: Project, wc: WorkCheckout, input: PathsOrAll): Promise<GitActionResult> {
  const target = pathsOrAll(input);
  const root = requireWritable(wc);
  return inCheckout(root, async () => {
    const status = await porcelain(root);
    // Before the first commit there is no HEAD to restore from: reset takes the paths out of the index instead.
    // (`rm --cached` refuses a file whose staged content differs from both the file and HEAD.)
    if (!status.head) {
      const r = target === "all" ? await userGit(root, ["reset", "-q"]) : await userGit(root, ["reset", "-q", "--pathspec-from-file=-", "--pathspec-file-nul"], { input: nul(withRenames(status.entries, target)), env: LITERAL });
      return result(ctx, project, wc, r);
    }
    // A conflicted path, or a folder with one in it.
    const unmerged = status.entries.filter((e) => e.type === "unmerged").map((e) => e.path);
    const conflicted = target === "all" ? undefined : unmerged.find((u) => target.some((p) => u === p || u.startsWith(`${p}/`)));
    if (conflicted) throw new HttpError(409, `${conflicted} is conflicted: unstaging it would drop the conflict. Resolve it and stage it, or abort the ${(await operationOf(root)) ?? "operation"}.`, "conflicted");
    // All: what is staged, by name, so a merge's conflicts stay.
    const paths = withRenames(status.entries, target === "all" ? status.entries.filter((e) => (e.type === "changed" || e.type === "renamed") && e.x !== ".").map((e) => e.path) : target);
    if (!paths.length) return result(ctx, project, wc, { code: 0, stdout: "Nothing is staged.", stderr: "" });
    return result(ctx, project, wc, await userGit(root, ["restore", "--staged", "--no-recurse-submodules", "--pathspec-from-file=-", "--pathspec-file-nul"], { input: nul(paths), env: LITERAL }));
  });
}

// ------------------------------------------------------------------ discard and undo

/**
 * Throw away changes, set aside first (refs/vibeboard/discards/<n>, undo for 14 days): unstaged → back to the index ·
 * staged / all → back to HEAD, index and file (before the first commit: out of the index and deleted) · untracked →
 * the files deleted (files only, inside the checkout). Each path is a file status lists on that side (never a folder or
 * a submodule, whose content the snapshot cannot keep). Needs confirm; 409 checkout_busy while a capture runs on it.
 * A staged version that differs from both HEAD and the file is not kept: undo brings back the file (the output says so).
 */
export async function discard(ctx: Ctx, project: Project, wc: WorkCheckout, input: { paths: string[]; side: DiscardSide; confirm?: boolean }): Promise<GitActionResult> {
  confirmed(input.confirm, "Discarding loses these changes: send confirm: true (the board asks first).");
  const side = input.side;
  if (!DISCARD_SIDES.includes(side)) throw new HttpError(400, `side must be ${DISCARD_SIDES.join(", ")}.`, "invalid_body");
  const paths = pathList(input.paths);
  const root = requireWritable(wc);
  return inCheckout(root, async () => {
    refuseBusy(ctx, project, root, "discard");
    const status = await porcelain(root);
    if (side === "untracked") {
      const files = await untrackedFiles(root, status.entries, paths);
      return discarding(ctx, project, wc, root, paths, async () => {
        for (const file of files) await removeFile(root, file);
        return { code: 0, stdout: `Deleted ${files.length === 1 ? paths[0] : `${files.length} files`}.`, stderr: "" };
      });
    }
    const entries = trackedChanges(status.entries, paths);
    // No recursion whatever submodule.recurse says: a discard never reaches inside a submodule.
    const restore = ["restore", "--no-recurse-submodules"];
    if (side === "unstaged") return discarding(ctx, project, wc, root, paths, () => userGit(root, [...restore, "--worktree", "--pathspec-from-file=-", "--pathspec-file-nul"], { input: nul(paths), env: LITERAL }));
    const all = withRenames(status.entries, paths);
    // The file of a staged deletion may be back untracked (`git rm --cached`): it is overwritten, so it must fit the snapshot.
    await untrackedFiles(root, status.entries, all.filter((p) => status.entries.some((e) => e.type === "untracked" && e.path === p)));
    const lost = entries.filter((e) => e.type !== "unmerged" && e.x !== "." && e.y !== ".").map((e) => e.path);
    const note = lost.length ? `Undo brings back the files only: the staged version of ${lost.join(", ")} (it differed from the file) is not kept.` : "";
    if (status.head) return discarding(ctx, project, wc, root, all, () => userGit(root, [...restore, "--source=HEAD", "--staged", "--worktree", "--pathspec-from-file=-", "--pathspec-file-nul"], { input: nul(all), env: LITERAL }), note);
    // Before the first commit: out of the index and deleted (trackedChanges let only what the index holds through).
    const files = await Promise.all(all.map((path) => insidePath(root, path)));
    return discarding(
      ctx,
      project,
      wc,
      root,
      all,
      async () => {
        const r = await userGit(root, ["reset", "-q", "--pathspec-from-file=-", "--pathspec-file-nul"], { input: nul(all), env: LITERAL });
        if (r.code !== 0) return r;
        for (const file of files) if ((await lstat(file).catch(() => null))?.isDirectory() === false) await removeFile(root, file);
        return r;
      },
      note,
    );
  });
}

/**
 * The status entries of `paths` (a staged rename's old path names its entry): 409 not_changed for a path status does
 * not list as a tracked change (a folder among them: discard its files), not_staged for an untracked one, submodule.
 */
function trackedChanges(entries: StatusEntry[], paths: string[]): StatusEntry[] {
  const byPath = new Map<string, StatusEntry>();
  for (const e of entries) {
    if (e.type === "untracked") continue;
    byPath.set(e.path, e);
    if (e.type === "renamed" && e.x === "R" && e.origPath) byPath.set(e.origPath, e);
  }
  const untracked = new Set(entries.filter((e) => e.type === "untracked").map((e) => e.path));
  return paths.map((path) => {
    const e = byPath.get(path);
    if (!e && untracked.has(path)) throw new HttpError(409, `${path} is not staged: discard it as an untracked file, or refresh the Git panel.`, "not_staged");
    if (!e) throw new HttpError(409, `${path} has no changes to discard (a folder is discarded file by file): refresh the Git panel.`, "not_changed");
    if (e.sub.startsWith("S")) throw new HttpError(409, `${path} is a submodule: a discard cannot keep what is inside it for undo. Unstage its commit, or commit or stash inside it.`, "submodule");
    return e;
  });
}

/** The untracked files among `paths` (real paths inside the checkout); 409 for a path that is not one, a symlink, or too large to keep. */
async function untrackedFiles(root: string, entries: StatusEntry[], paths: string[]): Promise<string[]> {
  const untracked = new Set(entries.filter((e) => e.type === "untracked").map((e) => e.path));
  const files: string[] = [];
  for (const path of paths) {
    if (!untracked.has(path)) throw new HttpError(409, `${path} is not an untracked file (any more): refresh the Git panel.`, "not_untracked");
    const file = await insidePath(root, path);
    const st = await lstat(file).catch(() => null);
    if (!st) throw new HttpError(409, `${path} is gone already: refresh the Git panel.`, "not_untracked");
    if (st.isDirectory()) throw new HttpError(400, `${path} is a folder: discard the files in it.`, "not_a_file");
    if (st.isSymbolicLink()) throw new HttpError(409, `${path} is a symlink: undo cannot bring it back. Delete it yourself if you mean to.`, "symlink");
    if (st.isFile() && st.size > MAX_UNTRACKED_BYTES) throw new HttpError(409, `${path} is over ${MAX_UNTRACKED_BYTES / 1024 / 1024} MB: the undo snapshot cannot keep it. Delete it yourself if you mean to.`, "too_large");
    files.push(file);
  }
  return files;
}

/**
 * Set the working tree aside, run the discard, set the result aside on top (both at refs/vibeboard/discards/<n>), drop
 * old snapshots. Without the second commit there is no undo (the first one still holds the files). A discard that
 * fails half way (a file that cannot be deleted) is a result, with the undo of what it did. `note` ends the output.
 */
async function discarding(ctx: Ctx, project: Project, wc: WorkCheckout, root: string, paths: string[], run: () => Promise<GitResult>, note = ""): Promise<GitActionResult> {
  const before = await snapshotBefore(ctx, root, paths);
  ctx.log.info("gitwork: discarding, the files from before are kept for undo", { checkout: root, ref: before.ref, paths: paths.slice(0, 20), count: paths.length });
  let r = await run().catch((error: Error): GitResult => {
    ctx.log.warn("gitwork: a discard stopped half way", { ref: before.ref, error: error.message });
    return { code: 1, stdout: "", stderr: `The discard stopped half way: ${error.message}\n` };
  });
  if (note && r.code === 0) r = { ...r, stdout: [r.stdout.trim(), note].filter(Boolean).join("\n") };
  let undo: DiscardUndo | undefined;
  try {
    await ctx.services.git.snapshot(root, before.ref, discardMessage(AFTER_SUBJECT, root, paths), { parent: before.sha, expected: before.sha });
    undo = { ref: before.ref, paths };
  } catch (error) {
    ctx.log.warn("gitwork: could not record what a discard left, so it has no undo", { ref: before.ref, error: (error as Error).message });
  }
  await pruneDiscards(root).catch((error: Error) => ctx.log.debug("gitwork: could not drop old discard snapshots", { error: error.message }));
  const out = undo ? r : { ...r, stderr: `${r.stderr}${r.stderr && !r.stderr.endsWith("\n") ? "\n" : ""}Undo is not available: the files from before are kept at ${before.ref}.\n` };
  return result(ctx, project, wc, out, undo ? { undo } : {});
}

/** The working tree now, at the next free refs/vibeboard/discards/<n> (compare-and-swap: a ref another checkout took is skipped). */
async function snapshotBefore(ctx: Ctx, root: string, paths: string[]): Promise<{ ref: string; sha: string }> {
  for (let attempt = 0; ; attempt++) {
    const n = (await discardRefs(root)).reduce((max, d) => Math.max(max, d.n), 0) + 1;
    const ref = `${DISCARD_PREFIX}${n}`;
    try {
      const { sha } = await ctx.services.git.snapshot(root, ref, discardMessage(DISCARD_SUBJECT, root, paths), { expected: "" });
      return { ref, sha };
    } catch (error) {
      if (attempt < 3 && (await revParse(root, ref))) continue;
      throw new HttpError(409, `Could not set the files aside for undo, so nothing was discarded: ${(error as Error).message}`, "snapshot_failed");
    }
  }
}

function discardMessage(subject: string, root: string, paths: string[]): string {
  const listed = paths.slice(0, 10).join(", ");
  return `${subject}${listed}${paths.length > 10 ? ` and ${paths.length - 10} more` : ""}\n\nCheckout: ${root}\n`;
}

async function discardRefs(root: string): Promise<{ ref: string; n: number; sha: string; time: number }[]> {
  const r = await runGit(root, ["for-each-ref", "--format=%(refname)%00%(objectname)%00%(committerdate:unix)", DISCARD_PREFIX]);
  if (r.code !== 0) return [];
  return r.stdout
    .split("\n")
    .filter(Boolean)
    .map((line) => {
      const [ref, sha, time] = line.split("\0");
      return { ref, n: Number(ref.slice(DISCARD_PREFIX.length)), sha, time: Number(time) || 0 };
    })
    .filter((d) => DISCARD_REF.test(d.ref));
}

/** Keep the newest 20 discard snapshots, none older than 14 days. */
async function pruneDiscards(root: string): Promise<void> {
  const cutoff = Date.now() / 1000 - DISCARD_DAYS * 86_400;
  const refs = (await discardRefs(root)).sort((a, b) => b.n - a.n);
  for (const [i, d] of refs.entries()) if (i >= KEEP_DISCARDS || d.time < cutoff) await runGit(root, ["update-ref", "-d", d.ref, d.sha]);
}

/**
 * Put back what a discard threw away: each path whose content is still what the discard left gets its content from
 * before (or is deleted when it did not exist then). Paths changed since, symlinks and submodules are skipped and
 * listed. Only the files: the index is never touched (a discarded staged change comes back unstaged). 409
 * checkout_busy while a capture runs on the checkout.
 */
export async function undoDiscard(ctx: Ctx, project: Project, wc: WorkCheckout, input: { ref: string; paths: string[] }): Promise<GitActionResult> {
  if (typeof input.ref !== "string" || !DISCARD_REF.test(input.ref)) throw new HttpError(400, "ref must be a discard's undo ref (refs/vibeboard/discards/<n>).", "invalid_ref");
  const paths = pathList(input.paths);
  const root = requireWritable(wc);
  return inCheckout(root, async () => {
    refuseBusy(ctx, project, root, "undo the discard");
    const tip = await revParse(root, input.ref);
    const gone = new HttpError(404, "This discard can no longer be undone: its snapshot is gone (kept 14 days, the newest 20).", "no_undo");
    if (!tip) throw gone;
    const message = (await runGit(root, ["log", "-1", "--format=%B", tip, "--"])).stdout;
    const before = message.startsWith(AFTER_SUBJECT) ? await revParse(root, `${tip}^`) : null;
    if (!before) throw gone;
    const made = /^Checkout: (.+)$/m.exec(message)?.[1];
    if (made && realpathOr(made) !== realpathOr(root)) throw new HttpError(409, `This discard was made in another checkout (${made}): undo it from that page.`, "other_checkout");

    const changed = await changesBetween(root, before, tip);
    const since: string[] = [];
    const special: string[] = [];
    const restore: string[] = [];
    const remove: string[] = [];
    const current = await currentBlobs(root, paths.filter((p) => changed.has(p)));
    for (const path of paths) {
      const c = changed.get(path);
      // Not changed by the discard: nothing to put back.
      if (!c) continue;
      if ([c.beforeMode, c.afterMode].some((mode) => mode === "120000" || mode === "160000")) {
        special.push(path);
        continue;
      }
      const now = current.get(path);
      const left = c.afterMode === "000000" ? null : c.afterSha;
      if (now === undefined || now !== left) {
        since.push(path);
        continue;
      }
      (c.beforeMode === "000000" ? remove : restore).push(path);
    }
    let r: GitResult = { code: 0, stdout: "", stderr: "" };
    if (restore.length) r = await userGit(root, ["restore", "--no-recurse-submodules", `--source=${before}`, "--worktree", "--pathspec-from-file=-", "--pathspec-file-nul"], { input: nul(restore), env: LITERAL });
    if (r.code === 0) for (const path of remove) await removeFile(root, await insidePath(root, path));
    const done = r.code === 0 ? restore.length + remove.length : 0;
    const note = [
      done ? `Put back ${done === 1 ? (restore[0] ?? remove[0]) : `${done} files`}.` : "",
      since.length ? `Left alone (changed since the discard): ${since.join(", ")}.` : "",
      special.length ? `Not put back (a symlink or a submodule; ${input.ref} keeps it): ${special.join(", ")}.` : "",
    ]
      .filter(Boolean)
      .join("\n");
    return result(ctx, project, wc, { ...r, stdout: [r.stdout.trim(), note].filter(Boolean).join("\n") }, { skipped: [...since, ...special] });
  });
}

/** Paths that differ between two snapshot commits, with their mode and blob on each side ("000000" = absent). */
async function changesBetween(root: string, a: string, b: string): Promise<Map<string, { beforeMode: string; beforeSha: string; afterMode: string; afterSha: string }>> {
  const r = await runGit(root, ["diff-tree", "-r", "-z", "--no-renames", "--no-commit-id", a, b]);
  if (r.code !== 0) throw new HttpError(409, `git diff-tree failed: ${lastLine(r.stderr)}`, "git_failed");
  const out = new Map<string, { beforeMode: string; beforeSha: string; afterMode: string; afterSha: string }>();
  const parts = r.stdout.split("\0");
  for (let i = 0; i + 1 < parts.length; i += 2) {
    // :<old mode> <new mode> <old sha> <new sha> <status> NUL <path>
    const [beforeMode, afterMode, beforeSha, afterSha] = parts[i].replace(/^:/, "").split(" ");
    if (parts[i + 1]) out.set(parts[i + 1], { beforeMode, beforeSha, afterMode, afterSha });
  }
  return out;
}

/** Each path's blob as git would store it now (clean filters applied); null when missing, undefined when not a plain file. */
async function currentBlobs(root: string, paths: string[]): Promise<Map<string, string | null | undefined>> {
  const out = new Map<string, string | null | undefined>();
  const files: string[] = [];
  for (const path of paths) {
    const st = await lstat(await insidePath(root, path)).catch(() => null);
    if (!st) out.set(path, null);
    else if (!st.isFile()) out.set(path, undefined);
    else files.push(path);
  }
  if (files.length) {
    const r = await runGit(root, ["hash-object", "--stdin-paths"], { input: `${files.join("\n")}\n` });
    const shas = r.stdout.split("\n");
    files.forEach((path, i) => out.set(path, r.code === 0 && shas[i] ? shas[i] : undefined));
  }
  return out;
}

// ------------------------------------------------------------------ ignore

/**
 * Ignore an untracked path: append `/<path>` (file), `/<folder>/` (its folder, or the folder given) or `*.<ext>` to
 * the checkout's .gitignore (created when missing), or with `local` to the repo's info/exclude. A symlinked file is refused.
 */
export async function ignore(ctx: Ctx, project: Project, wc: WorkCheckout, input: { path: string; pattern: IgnorePattern; local?: boolean }): Promise<GitActionResult> {
  const rel = safePath(input.path);
  if (!["file", "folder", "extension"].includes(input.pattern)) throw new HttpError(400, "pattern must be file, folder or extension.", "invalid_body");
  const root = requireWritable(wc);
  return inCheckout(root, async () => {
    const untracked = (await porcelain(root)).entries.filter((e) => e.type === "untracked").map((e) => e.path);
    const isFile = untracked.includes(rel);
    const isFolder = !isFile && untracked.some((p) => p.startsWith(`${rel}/`));
    if (!isFile && !isFolder) throw new HttpError(409, `${rel} is not untracked: only untracked files and folders are ignored here.`, "not_untracked");
    let line: string;
    if (input.pattern === "folder") {
      const folder = isFile ? dirname(rel) : rel;
      if (folder === ".") throw new HttpError(400, `${rel} is at the top of the repository: ignore the file or its extension instead.`, "no_folder");
      // Only an untracked folder: one with tracked files would hide every new file in it from then on.
      const tracked = await runGit(root, ["ls-files", "-z", "--", folder], { env: LITERAL });
      if (tracked.code !== 0 || tracked.stdout) throw new HttpError(409, `${folder} has tracked files: ignoring it would hide every new file in it. Ignore the file or its extension instead.`, "tracked_folder");
      line = ignoreLine(`/${escapeIgnore(folder)}/`);
    } else {
      if (!isFile) throw new HttpError(400, `${rel} is a folder: ignore it as a folder.`, "not_a_file");
      if (input.pattern === "file") line = ignoreLine(`/${escapeIgnore(rel)}`);
      else {
        const ext = extname(basename(rel));
        if (!ext || ext === ".") throw new HttpError(400, `${rel} has no extension to ignore.`, "no_extension");
        line = ignoreLine(`*${escapeIgnore(ext)}`);
      }
    }
    const file = input.local ? await gitPath(root, "info/exclude") : join(root, ".gitignore");
    const shown = input.local ? "info/exclude" : ".gitignore";
    const added = await appendLine(file, line, shown);
    return result(ctx, project, wc, { code: 0, stdout: added ? `Added ${line} to ${shown}.` : `${line} is in ${shown} already.`, stderr: "" });
  });
}

/** A gitignore pattern for a literal path part: `\`, `*`, `?` and `[` escaped, trailing spaces kept. */
export function escapeIgnore(text: string): string {
  return text.replace(/[\\*?[]/g, "\\$&").replace(/ +$/, (spaces) => spaces.replace(/ /g, "\\ "));
}

/** A whole pattern line: a leading `#` (comment) or `!` (negation) escaped. */
export function ignoreLine(pattern: string): string {
  return /^[#!]/.test(pattern) ? `\\${pattern}` : pattern;
}

/** Append `line` (after a newline when the file does not end with one); false when the file has that line already. */
async function appendLine(file: string, line: string, shown: string): Promise<boolean> {
  const st = await lstat(file).catch(() => null);
  if (st?.isSymbolicLink()) throw new HttpError(409, `${shown} is a symlink: vibeboard does not write through it. Add ${line} yourself.`, "symlinked_ignore_file");
  if (st && !st.isFile()) throw new HttpError(409, `${shown} is not a file.`, "not_a_file");
  const content = st ? await readFile(file, "utf8") : "";
  if (content.split(/\r?\n/).includes(line)) return false;
  if (!st) await mkdir(dirname(file), { recursive: true });
  // O_NOFOLLOW: a symlink put there since the check is refused too.
  const handle = await open(file, constants.O_WRONLY | constants.O_APPEND | constants.O_CREAT | constants.O_NOFOLLOW, 0o644).catch((error: NodeJS.ErrnoException) => {
    if (error.code === "ELOOP") throw new HttpError(409, `${shown} is a symlink: vibeboard does not write through it. Add ${line} yourself.`, "symlinked_ignore_file");
    throw error;
  });
  try {
    await handle.write(`${content && !content.endsWith("\n") ? "\n" : ""}${line}\n`);
  } finally {
    await handle.close();
  }
  return true;
}

// ------------------------------------------------------------------ commit

/**
 * `git commit -F -` (amend: `--amend`, without a message `--no-edit`) with nothing else on the command line: hooks
 * run, signing and every config apply. 409 nothing_staged when there is nothing to commit; amending a pushed HEAD
 * needs confirm. A refusal (hook, signing) is ok: false with git's output.
 */
export async function commit(ctx: Ctx, project: Project, wc: WorkCheckout, input: { message?: string; amend?: boolean; confirm?: boolean }): Promise<GitActionResult> {
  const message = typeof input.message === "string" ? input.message : "";
  const amend = input.amend === true;
  if (!amend && !message.trim()) throw new HttpError(400, "Write a commit message first.", "message_required");
  const root = requireWritable(wc);
  return inCheckout(root, async () => {
    if (amend) {
      if (!(await revParse(root, "HEAD"))) throw new HttpError(409, "There is no commit to amend yet.", "no_commit");
      if (input.confirm !== true && (await isPushed(root))) throw new HttpError(409, "HEAD is already pushed: amending rewrites published history.", "confirm_required");
    } else if ((await operationOf(root)) !== "merge") {
      // A merge may conclude with nothing staged; anything else needs a staged change.
      const staged = await runGit(root, ["diff", "--cached", "--quiet", "--ignore-submodules=none"]);
      if (staged.code === 0) throw new HttpError(409, "Nothing is staged: stage the changes to commit first.", "nothing_staged");
    }
    const args = amend && !message.trim() ? ["commit", "--amend", "--no-edit"] : ["commit", ...(amend ? ["--amend"] : []), "-F", "-"];
    const r = await userGit(root, args, { input: args.includes("-F") ? message : undefined });
    const sha = r.code === 0 ? ((await revParse(root, "HEAD")) ?? undefined) : undefined;
    return result(ctx, project, wc, r, sha ? { sha } : {});
  });
}

/** Every commit of HEAD is on a remote-tracking branch, and one of them has HEAD itself. */
async function isPushed(root: string): Promise<boolean> {
  const local = await runGit(root, ["rev-list", "-n", "1", "HEAD", "--not", "--remotes", "--"]);
  if (local.code !== 0 || local.stdout.trim()) return false;
  const on = await runGit(root, ["for-each-ref", "--count=1", "--contains", "HEAD", "--format=%(refname)", "refs/remotes"]);
  return on.code === 0 && on.stdout.trim() !== "";
}

/** A message for what is staged (commit-message.ts), or with `amend` HEAD's own message to edit. */
export async function commitMessage(ctx: Ctx, project: Project, wc: WorkCheckout, opts: { amend?: boolean } = {}): Promise<CommitMessage> {
  const root = readablePath(wc);
  if (opts.amend) {
    const r = await runGit(root, ["log", "-1", "--format=%B", "HEAD", "--"]);
    if (r.code !== 0) throw new HttpError(409, "There is no commit to amend yet.", "no_commit");
    const [subject = "", ...rest] = r.stdout.replace(/\s+$/, "").split("\n");
    return { subject, body: rest.join("\n").replace(/^\n+/, "") };
  }
  const status = await porcelain(root);
  const staged = status.entries
    .filter((e) => (e.type === "changed" || e.type === "renamed") && e.x !== ".")
    .map((e) => ({ path: e.path, origPath: e.origPath, kind: (e.type === "renamed" && e.x === "R" ? "renamed" : kindOf(e.x)) as FileChangeKind }));
  const ids = staged.length ? (ctx.services.board?.affectedScreens(project.id, [...new Set(staged.flatMap((f) => (f.origPath ? [f.path, f.origPath] : [f.path])))]) ?? []) : [];
  const recent = status.head ? await runGit(root, ["log", "-n", "30", "--no-merges", "--format=%s", "HEAD", "--"]) : null;
  return suggestCommitMessage({
    files: staged.map(({ path, kind }) => ({ path, kind })),
    screens: screenTitles(ctx, project, ids),
    recent: recent?.code === 0 ? recent.stdout.split("\n").filter(Boolean) : [],
    branch: status.branch,
  });
}

/** Screen ids as their titles (an id stays when its screen has none). */
function screenTitles(ctx: Ctx, project: Project, ids: string[]): string[] {
  if (!ids.length) return [];
  const rows = ctx.db.prepare("SELECT id, title FROM screens WHERE project_id = ? AND removed_at IS NULL").all(project.id) as { id: string; title: string }[];
  const titles = new Map(rows.map((r) => [r.id, r.title]));
  return ids.map((id) => titles.get(id)?.trim() || id);
}

// ------------------------------------------------------------------ push

/**
 * `git push` (with an upstream: push.default decides; without: `--set-upstream origin <branch>`), never forced. Only
 * with settings git.boardPush on and pushPolicy not "never" (403 push_disabled); "ask" needs confirm.
 */
export async function push(ctx: Ctx, project: Project, wc: WorkCheckout, input: { confirm?: boolean } = {}): Promise<GitActionResult> {
  const settings = gitSettings(ctx);
  if (settings.pushPolicy === "never") throw new HttpError(403, "The push policy is never (Settings → Git): vibeboard does not push.", "push_disabled");
  if (!settings.boardPush) throw new HttpError(403, "Pushing from the board is off: turn on Settings → Git → Allow pushing from the board.", "push_disabled");
  if (settings.pushPolicy === "ask") confirmed(input.confirm, "Pushing needs confirming (push policy: ask): send confirm: true.");
  const root = requireWritable(wc);
  return inCheckout(root, async () => {
    const status = await porcelain(root);
    if (!status.branch) throw new HttpError(409, "HEAD is detached: switch to a branch to push it.", "detached");
    let args = ["push"];
    if (!status.upstream) {
      if ((await runGit(root, ["remote", "get-url", "origin"])).code !== 0) throw new HttpError(409, "This repository has no origin remote to push to: add one first.", "no_remote");
      args = ["push", "--set-upstream", "origin", `refs/heads/${status.branch}:refs/heads/${status.branch}`];
    }
    return result(ctx, project, wc, await userGit(root, args));
  });
}

// ------------------------------------------------------------------ pull

const PULL_MODES: readonly PullMode[] = ["ff-only", "stash", "merge", "rebase"];
/** git's text for a failed fetch (English only: the state decides everything else). Network is tested before auth. */
const NETWORK_FAILURE = /Could not resolve host|Connection (?:refused|timed out|reset)|Network is unreachable|Operation timed out|Failed to connect|early EOF|ssh: connect to host|Temporary failure in name resolution/i;
const AUTH_FAILURE = /Authentication failed|Permission denied|could not read (?:Username|Password)|terminal prompts disabled|Repository not found|Host key verification failed|Could not read from remote repository|The requested URL returned error: 40[13]/i;

/**
 * `git pull` from the branch's upstream. ff-only (the default) only fast-forwards: it never merges, never rebases
 * (whatever pull.rebase says) and never overwrites local edits. stash puts the edits (untracked files too) aside under
 * a named stash, pulls ff-only, and pops that stash by its sha (restored: the pull failed and the edits are back;
 * stashKept: the pull worked but the edits clash with it, so the stash stays). merge and rebase need confirm
 * (confirm_required). A failure is classified from the repository (`pull` on the answer). 409 detached / no_upstream;
 * checkout_busy while a capture runs on the checkout.
 */
export async function pull(ctx: Ctx, project: Project, wc: WorkCheckout, input: { mode?: PullMode; confirm?: boolean } = {}): Promise<GitActionResult> {
  const mode = input.mode ?? "ff-only";
  if (!PULL_MODES.includes(mode)) throw new HttpError(400, `mode must be ${PULL_MODES.join(", ")}.`, "invalid_body");
  if (mode === "merge") confirmed(input.confirm, "Merging the upstream into this branch makes a merge commit: send confirm: true (the board asks first).");
  if (mode === "rebase") confirmed(input.confirm, "Rebasing rewrites this branch's commits: send confirm: true (the board asks first).");
  const root = requireWritable(wc);
  return inCheckout(root, async () => {
    refuseBusy(ctx, project, root, "pull");
    const status = await porcelain(root);
    if (!status.branch) throw new HttpError(409, "HEAD is detached: switch to a branch to pull into it.", "detached");
    if (!status.upstream) throw new HttpError(409, `${status.branch} tracks no upstream: there is nothing to pull from.`, "no_upstream");
    if (mode === "stash") return pullStashed(ctx, project, wc, root);
    const args = mode === "merge" ? ["pull", "--no-rebase", "--no-ff", "--no-edit"] : mode === "rebase" ? ["pull", "--rebase"] : ["pull", "--ff-only", "--no-rebase"];
    return pullResult(ctx, project, wc, await userGit(root, args));
  });
}

/** The answer of a pull: a failure that left no merge or rebase half way is classified. */
async function pullResult(ctx: Ctx, project: Project, wc: WorkCheckout, r: GitResult, extra: Partial<Pick<GitActionResult, "restored" | "stashKept">> = {}): Promise<GitActionResult> {
  const answer = { ...(await result(ctx, project, wc, r)), ...extra };
  if (r.code !== 0 && !answer.status.operation) answer.pull = await classifyPull(readablePath(wc), answer.output, answer.status);
  return answer;
}

async function pullStashed(ctx: Ctx, project: Project, wc: WorkCheckout, root: string): Promise<GitActionResult> {
  const before = await revParse(root, "refs/stash");
  const pushed = await userGit(root, ["stash", "push", "--include-untracked", "-m", `vibeboard: before pull ${new Date().toISOString()}`]);
  if (pushed.code !== 0) return result(ctx, project, wc, pushed);
  const after = await revParse(root, "refs/stash");
  // Nothing to stash exits 0 without moving refs/stash: then it is a plain pull.
  const sha = after && after !== before ? after : null;
  const pulled = await userGit(root, ["pull", "--ff-only", "--no-rebase"]);
  if (pulled.code !== 0) {
    const back = sha ? await popStash(root, sha) : null;
    return pullResult(ctx, project, wc, pulled, back ? (back.code === 0 ? { restored: true } : { stashKept: true }) : {});
  }
  if (!sha) return result(ctx, project, wc, pulled);
  const popped = await popStash(root, sha);
  const merged: GitResult = { code: 0, stdout: pulled.stdout, stderr: [pulled.stderr, popped.stdout, popped.stderr].map((t) => t.trim()).filter(Boolean).join("\n") };
  const answer = await result(ctx, project, wc, merged);
  return popped.code === 0 ? answer : { ...answer, stashKept: true };
}

/** `git stash pop` of the entry with this sha, found in a fresh list (never `stash@{0}` blindly); code 1 when it is gone. */
async function popStash(root: string, sha: string): Promise<GitResult> {
  const list = await runGit(root, ["stash", "list", "--format=%H"]);
  const index = list.stdout.split("\n").map((l) => l.trim()).filter(Boolean).indexOf(sha);
  if (index < 0) return { code: 1, stdout: "", stderr: "The stash is gone." };
  return userGit(root, ["stash", "pop", `stash@{${index}}`]);
}

/**
 * Why a pull failed, from the repository first: diverged (commits on both sides), then the edited files the upstream
 * also changes, then the untracked files it adds. Only a failed fetch is told from git's English text (auth, network),
 * checked first because a fetch that failed leaves ahead and behind as the last fetch had them.
 */
export async function classifyPull(root: string, output: string, status: WorkingStatus): Promise<PullFailure> {
  const ahead = status.ahead ?? 0;
  const behind = status.behind ?? 0;
  const base = { files: [] as string[], ahead, behind, upstream: status.upstream };
  if (NETWORK_FAILURE.test(output)) return { ...base, kind: "network" };
  if (AUTH_FAILURE.test(output)) return { ...base, kind: "auth" };
  if (ahead > 0 && behind > 0) return { ...base, kind: "diverged" };
  if (behind > 0 && status.upstream) {
    const incoming = async (filter?: string): Promise<Set<string>> => {
      const r = await runGit(root, ["diff", "--name-only", "-z", "--no-renames", ...(filter ? [`--diff-filter=${filter}`] : []), "HEAD...@{u}"]);
      return new Set(r.code === 0 ? r.stdout.split("\0").filter(Boolean) : []);
    };
    const edited = status.files.filter((f) => !f.untracked && !f.conflicted).flatMap((f) => (f.origPath ? [f.path, f.origPath] : [f.path]));
    const changed = await incoming();
    const clash = [...new Set(edited.filter((p) => changed.has(p)))];
    if (clash.length) return { ...base, kind: "local-changes", files: clash };
    const added = await incoming("A");
    const inWay = status.files.filter((f) => f.untracked && added.has(f.path)).map((f) => f.path);
    if (inWay.length) return { ...base, kind: "untracked-in-way", files: inWay };
  }
  return { ...base, kind: "other" };
}

// ------------------------------------------------------------------ helpers

/** The checkout's path to read; 409 no_checkout without one. Read-only checkouts are read too. */
export function readablePath(wc: WorkCheckout): string {
  if (!wc.path) throw new HttpError(409, wc.reason ?? "This page has no checkout yet.", "no_checkout");
  return wc.path;
}

/** An action's answer: git's exit code and output, and the checkout's fresh status. */
export async function result(ctx: Ctx, project: Project, wc: WorkCheckout, r: GitResult, extra: Partial<Pick<GitActionResult, "undo" | "sha" | "skipped" | "needsForce">> = {}): Promise<GitActionResult> {
  return { ok: r.code === 0, exitCode: r.code, output: gitOutput(r), status: await workingStatus(ctx, project, wc), ...extra };
}

/** `git status --porcelain=v2 --branch` of the checkout, untracked files and edits inside submodules included; 409 git_failed. */
export async function porcelain(root: string): Promise<PorcelainStatus> {
  // No --ignore-submodules=dirty: edits inside a submodule show (its sub field).
  const r = await runGit(root, ["status", "--porcelain=v2", "-z", "--branch", "--untracked-files=all"]);
  if (r.code !== 0) throw new HttpError(409, `git status failed: ${lastLine(r.stderr) || `exit ${r.code}`}`, "git_failed");
  return parsePorcelainV2(r.stdout);
}

/** settings.git with the defaults filled in (the defaults alone when settings cannot be read). */
export function gitSettings(ctx: Ctx): Settings["git"] {
  try {
    return { ...defaultSettings().git, ...ctx.services.settings?.get().git };
  } catch {
    return defaultSettings().git;
  }
}

/** 409 checkout_busy while a capture runs on the checkout: changing its files then would taint the screenshots. */
export function refuseBusy(ctx: Ctx, project: Project, root: string, what: string): void {
  if (ctx.services.runner?.busyCheckout?.(project.id, root)) throw new HttpError(409, `A capture is running on this checkout: ${what} once it ends (it would taint its screenshots).`, "checkout_busy");
}

/** 400 confirm_required unless the request says confirm: true (the board asks first). */
export function confirmed(confirm: unknown, message: string): void {
  if (confirm !== true) throw new HttpError(400, message, "confirm_required");
}

function diffSide(side: unknown): DiffSide {
  if (!DIFF_SIDES.includes(side as DiffSide)) throw new HttpError(400, `side must be ${DIFF_SIDES.join(", ")}.`, "invalid_body");
  return side as DiffSide;
}

/** Repo-relative, unique, at least one, at most 10,000 (safePath each). */
function pathList(paths: unknown): string[] {
  if (!Array.isArray(paths) || paths.length === 0) throw new HttpError(400, "paths must name at least one file.", "invalid_body");
  if (paths.length > MAX_PATHS) throw new HttpError(400, `At most ${MAX_PATHS} paths at a time.`, "invalid_body");
  return [...new Set(paths.map((p) => safePath(typeof p === "string" ? p : null)))];
}

function pathsOrAll(input: PathsOrAll): string[] | "all" {
  return input.all === true ? "all" : pathList(input.paths);
}

/** The paths plus the other path of each staged rename among them (a rename is staged and unstaged whole; a copy is not paired). */
function withRenames(entries: StatusEntry[], paths: string[]): string[] {
  const out = new Set(paths);
  for (const e of entries) {
    if (e.type !== "renamed" || e.x !== "R" || !e.origPath) continue;
    if (out.has(e.path)) out.add(e.origPath);
    else if (out.has(e.origPath)) out.add(e.path);
  }
  return [...out];
}

const nul = (paths: string[]): string => `${paths.join("\0")}\0`;

/** `<root>/<rel>` with its folder's real path: 400 when a symlinked folder takes it out of the checkout. */
async function insidePath(root: string, rel: string): Promise<string> {
  const abs = join(root, rel);
  const parent = realpathOr(dirname(abs));
  const top = realpathOr(root);
  if (parent !== top && !parent.startsWith(top.endsWith(sep) ? top : `${top}${sep}`)) throw new HttpError(400, `${rel} leads outside the checkout.`, "outside_checkout");
  return join(parent, basename(abs));
}

/** Delete one file (never a folder), then the folders it leaves empty, up to the checkout. */
async function removeFile(root: string, file: string): Promise<void> {
  await unlink(file).catch((error: NodeJS.ErrnoException) => {
    if (error.code !== "ENOENT") throw error;
  });
  const top = realpathOr(root);
  for (let dir = dirname(file); dir !== top && dir.startsWith(`${top}${sep}`); dir = dirname(dir)) {
    if (!(await rmdir(dir).then(() => true, () => false))) break;
  }
}

async function gitPath(root: string, name: string): Promise<string> {
  const r = await runGit(root, ["rev-parse", "--path-format=absolute", "--git-path", name]);
  if (r.code !== 0 || !r.stdout.trim()) throw new HttpError(409, `git could not say where ${name} is: ${lastLine(r.stderr)}`, "git_failed");
  return r.stdout.trim();
}

/** The commit `ref` names; null when it names none. */
export async function revParse(cwd: string, ref: string): Promise<string | null> {
  const r = await runGit(cwd, ["rev-parse", "--verify", "-q", `${ref}^{commit}`]);
  return r.code === 0 ? r.stdout.trim() || null : null;
}

/** The last non-empty line of git's output. */
export function lastLine(text: string): string {
  return text.trim().split("\n").filter(Boolean).slice(-1)[0]?.trim() ?? "";
}
