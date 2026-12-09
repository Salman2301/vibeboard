// The Git panel's model: the working tree's files in the groups `git status` shows (src/shared/git-status.ts
// groupFiles), what each file offers on each side given the checkout, the words and tones for checkouts, worktrees
// and submodules, and how branches, stashes, worktree paths and the screens a change makes stale read. Pure (types
// and .ts imports only), so test/unit/web/git-model.test.ts imports it; the panel itself is web/src/board/GitPanels.tsx
// and web/src/git/*.tsx.
import { groupFiles } from "../../../src/shared/git-status.ts";
import type { ConflictSides } from "../../../src/shared/gitfix.ts";
import type {
  BranchEntry,
  BranchList,
  DiffSide,
  DiscardSide,
  FileChangeKind,
  StashEntry,
  SubmoduleEntry,
  SubmoduleState,
  WorkingFile,
  WorkingStatus,
  WorktreeEntry,
  WorktreeKind,
} from "../../../src/shared/types.ts";

/** The badge tones the panel uses (a subset of the UI kit's Tone). */
export type GitTone = "neutral" | "agent" | "done" | "needs" | "error" | "try" | "pending" | "stale";

// ---------------------------------------------------------------- files

export type FileGroup = "conflicted" | "staged" | "unstaged" | "untracked";

/** The groups in the order the panel shows them, each with the diff side its files open on. */
export const FILE_GROUPS: readonly { id: FileGroup; label: string; side: DiffSide }[] = [
  { id: "conflicted", label: "Conflicted", side: "conflicted" },
  { id: "staged", label: "Staged", side: "staged" },
  { id: "unstaged", label: "Unstaged", side: "unstaged" },
  { id: "untracked", label: "Untracked", side: "untracked" },
];

export type GroupedFiles = Record<FileGroup, WorkingFile[]>;

/** The files by group (a file staged and edited again is in Staged and in Unstaged), each group in git's path order. */
export function groupWorkingFiles(files: readonly WorkingFile[]): GroupedFiles {
  return groupFiles(files);
}

/** What the file's change is on this side: its staged or unstaged kind, untracked, or null (conflicted: see `conflict`). */
export function changeOn(file: WorkingFile, group: FileGroup): FileChangeKind | null {
  if (group === "staged") return file.staged;
  if (group === "unstaged") return file.unstaged;
  if (group === "untracked") return "untracked";
  return null;
}

const LETTERS: Record<FileChangeKind, string> = { added: "A", modified: "M", deleted: "D", renamed: "R", untracked: "?" };

/** The status letter of a file in a group, as lazygit and `git status -s` show it ("U" for a conflict). */
export function fileLetter(file: WorkingFile, group: FileGroup): string {
  if (group === "conflicted") return "U";
  const kind = changeOn(file, group);
  return kind ? LETTERS[kind] : " ";
}

/** Plain words for a kind ("modified", "new file"…), for titles and screen readers. */
export function kindWords(file: WorkingFile, group: FileGroup): string {
  if (group === "conflicted") return file.conflict ?? "conflicted";
  if (file.submodule) {
    const parts = [file.submodule.commitChanged && "new commit", file.submodule.modified && "modified content", file.submodule.untracked && "untracked content"].filter(Boolean);
    return `submodule${parts.length ? `: ${parts.join(", ")}` : ""}`;
  }
  const kind = changeOn(file, group);
  return kind === "untracked" ? "new file, not in git" : kind === "added" ? "new file" : (kind ?? "unchanged");
}

/** What a conflicted file with no text diff (one side deleted it, or both did) asks for. */
/** The ways to settle a conflicted file whole (POST …/git/resolve): git's own side names are swapped in a rebase, so the labels come from the status. */
export function resolveChoices(file: Pick<WorkingFile, "conflict">, sides: ConflictSides | null | undefined): { take: "ours" | "theirs"; label: string; hint: string }[] {
  const names = sides ?? { ours: "ours", theirs: "theirs" };
  // Which side has no file: "deleted by us" (ours deleted it), "added by them" (ours never had it), and their mirrors.
  const gone = { ours: file.conflict === "deleted by us" || file.conflict === "added by them", theirs: file.conflict === "deleted by them" || file.conflict === "added by us" };
  const both = file.conflict === "both deleted";
  return (["ours", "theirs"] as const).map((take) => ({
    take,
    label: `Keep ${names[take]}`,
    hint: both || gone[take] ? "deletes the file" : take === "ours" ? "ours" : "theirs",
  }));
}

export function conflictNote(file: Pick<WorkingFile, "conflict">): string {
  const what = file.conflict ? `${file.conflict.charAt(0).toUpperCase()}${file.conflict.slice(1)}` : "Conflicted";
  if (file.conflict === "both deleted") return `${what}: git has no text diff for it. Mark it resolved to keep it deleted.`;
  return `${what}: git has no text diff for it. Keep the file or delete it, then mark it resolved (that stages what is on disk).`;
}

/** One way to ignore an untracked path (POST …/git/ignore), with the line it writes. */
export interface IgnoreOption {
  pattern: "file" | "folder" | "extension";
  local: boolean;
  label: string;
  /** The line it adds, and where. */
  hint: string;
}

/** What a file in a group offers. Read-only checkouts offer only `open` (and the diff). */
export interface FileActions {
  /** `git add`: an unstaged or untracked change. */
  stage: boolean;
  /** `git add` of a conflicted file: mark it resolved. */
  resolve: boolean;
  /** Take a staged change out of the index. */
  unstage: boolean;
  /** What a discard throws away on this side; null when there is none (read-only, conflicted, a submodule). */
  discard: DiscardSide | null;
  ignore: IgnoreOption[];
  /** Open it in the editor: it is on disk (not deleted on this side). */
  open: boolean;
  /** Hunk actions on this side's diff, once the daemon says it can be split (WorkingDiff.hunkable). */
  hunks: { stage: boolean; unstage: boolean; discard: boolean };
}

/** The actions a file offers in a group, given whether the checkout is writable. */
export function fileActions(file: WorkingFile, group: FileGroup, writable: boolean): FileActions {
  const open = onDisk(file, group);
  const none: FileActions = { stage: false, resolve: false, unstage: false, discard: null, ignore: [], open, hunks: { stage: false, unstage: false, discard: false } };
  if (!writable) return none;
  const submodule = file.submodule !== null;
  switch (group) {
    case "conflicted":
      return { ...none, resolve: true };
    case "staged":
      return { ...none, unstage: true, discard: submodule ? null : "all", hunks: { stage: false, unstage: !submodule, discard: false } };
    case "unstaged":
      return { ...none, stage: true, discard: submodule ? null : "unstaged", hunks: { stage: !submodule, unstage: false, discard: !submodule } };
    case "untracked":
      return { ...none, stage: true, discard: "untracked", ignore: ignoreOptions(file.path) };
  }
}

/** The file is in the working tree as this group shows it (an editor can open it). */
function onDisk(file: WorkingFile, group: FileGroup): boolean {
  if (group === "untracked") return true;
  if (group === "conflicted") return file.conflict !== "both deleted";
  if (file.unstaged === "deleted") return false;
  // A staged deletion whose file is gone (its file back as untracked is listed in Untracked).
  return !(file.staged === "deleted" && file.unstaged === null);
}

/** The ways to ignore an untracked file: itself, its folder, its extension (.gitignore), or itself here only (info/exclude). */
export function ignoreOptions(path: string): IgnoreOption[] {
  const file = escapeIgnore(path);
  const options: IgnoreOption[] = [{ pattern: "file", local: false, label: "Ignore this file", hint: `Adds ${ignoreLine(`/${file}`)} to .gitignore` }];
  const folder = dirOf(path);
  if (folder) options.push({ pattern: "folder", local: false, label: `Ignore the folder ${folder}/`, hint: `Adds ${ignoreLine(`/${escapeIgnore(folder)}/`)} to .gitignore` });
  const ext = extOf(path);
  if (ext) options.push({ pattern: "extension", local: false, label: `Ignore every *${ext} file`, hint: `Adds ${ignoreLine(`*${escapeIgnore(ext)}`)} to .gitignore` });
  options.push({ pattern: "file", local: true, label: "Ignore this file here only", hint: `Adds ${ignoreLine(`/${file}`)} to info/exclude (not committed)` });
  return options;
}

/** A gitignore pattern for a literal path part, as the daemon writes it: `\`, `*`, `?` and `[` escaped, trailing spaces kept. */
export function escapeIgnore(text: string): string {
  return text.replace(/[\\*?[]/g, "\\$&").replace(/ +$/, (spaces) => spaces.replace(/ /g, "\\ "));
}

function ignoreLine(pattern: string): string {
  return /^[#!]/.test(pattern) ? `\\${pattern}` : pattern;
}

/** The folder of a repo path ("" at the top). */
export function dirOf(path: string): string {
  const i = path.lastIndexOf("/");
  return i < 0 ? "" : path.slice(0, i);
}

/** A file name's extension as Node's extname reads it (".gz" of "a.tar.gz"; none for ".env" or "file."). */
export function extOf(path: string): string {
  const name = path.slice(path.lastIndexOf("/") + 1);
  const i = name.lastIndexOf(".");
  return i > 0 && i < name.length - 1 ? name.slice(i) : "";
}

/** The confirm dialog of a discard: its title, what happens, and a warning when undo cannot bring everything back. */
export function discardCopy(file: WorkingFile, side: DiscardSide): { title: string; body: string; warning: string | null; confirm: string } {
  const name = basename(file.path);
  const undo = "Undo brings it back for 14 days.";
  if (side === "untracked") return { title: `Delete ${name}?`, body: `${file.path} is not in git: it is deleted from disk. ${undo}`, warning: null, confirm: "Delete" };
  if (side === "unstaged") {
    const to = file.staged ? "its staged version" : "the last commit";
    const body = file.unstaged === "deleted" ? `${file.path} comes back as ${to} has it. ${undo}` : `The changes to ${file.path} that are not staged are thrown away: it goes back to ${to}. ${undo}`;
    return { title: `Discard the unstaged changes to ${name}?`, body, warning: null, confirm: "Discard" };
  }
  const body =
    file.staged === "added"
      ? `${file.path} is new: it is taken out of the index and deleted. ${undo}`
      : file.staged === "renamed" && file.origPath
        ? `The rename from ${file.origPath} is undone and every change to the file is thrown away: it goes back to the last commit. ${undo}`
        : `Every change to ${file.path}, staged or not, is thrown away: it goes back to the last commit. ${undo}`;
  const warning = file.staged && file.unstaged ? `${name} is staged and edited again: undo brings back the file as it is now, not the staged version in between.` : null;
  return { title: `Discard every change to ${name}?`, body, warning, confirm: "Discard" };
}

// ---------------------------------------------------------------- checkout

/** The panel header's word for the checkout: "main checkout", "your worktree", "Task #12 · read-only"… */
export function checkoutTitle(checkout: WorkingStatus["checkout"]): { title: string; tone: GitTone; readOnly: boolean } {
  const readOnly = !checkout.writable;
  switch (checkout.kind) {
    case "main":
      return { title: "main checkout", tone: "neutral", readOnly };
    case "worktree":
      return readOnly ? { title: /^T3\b/.test(checkout.label) ? "T3 thread · read-only" : "worktree · read-only", tone: "agent", readOnly } : { title: "your worktree", tone: "done", readOnly };
    case "task": {
      const n = /(?:Task|Thread) #(\d+)/.exec(checkout.label)?.[1];
      return { title: `${n ? `Thread #${n}` : "Thread"} · read-only`, tone: "agent", readOnly: true };
    }
    case "page":
      return { title: "page worktree · read-only", tone: "neutral", readOnly: true };
    default:
      return { title: "no checkout", tone: "neutral", readOnly: true };
  }
}

/** Why Commit is disabled, as a sentence; null when it may run. */
export function commitBlocked(status: WorkingStatus, draft: { message: string; amend: boolean }): string | null {
  if (!status.checkout.writable) return status.checkout.reason ?? "This checkout is read-only here.";
  const groups = groupWorkingFiles(status.files);
  if (groups.conflicted.length) return "Resolve the conflicts and mark them resolved first.";
  if (draft.amend) return status.head ? null : "There is no commit to amend yet.";
  if (!groups.staged.length && status.operation !== "merge") return "Stage the changes to commit first.";
  if (!draft.message.trim()) return "Write a commit message first.";
  return null;
}

/** Subject and body as one message ("subject", or "subject\n\nbody"). */
export function joinMessage(subject: string, body: string): string {
  return body.trim() ? `${subject}\n\n${body.trim()}` : subject;
}

/**
 * Whether a pull's output says there was nothing to pull. Only git's own "Already up to date": the status a stash pop
 * prints after a stash-and-pull says "Your branch is up to date with ..." and must not count.
 */
export function pullWasNoop(output: string): boolean {
  return /already up[ -]to[ -]date/i.test(output);
}

/** Whether Push shows, why it is disabled, and whether it confirms first (push policy "ask"). */
export function pushState(status: WorkingStatus): { show: boolean; off: string | null; confirm: boolean } {
  const show = status.boardPush && status.checkout.writable;
  let off: string | null = null;
  if (!status.branch) off = "HEAD is detached: switch to a branch to push it.";
  else if (status.upstream && status.ahead === 0) off = `Nothing to push: ${status.branch} has no commit ${status.upstream} lacks.`;
  return { show, off, confirm: status.pushPolicy === "ask" };
}

// ---------------------------------------------------------------- branches

/** Local branches, and remote ones no local branch tracks or shares a name with (never `origin/HEAD`), matching `query`. */
export function filterBranches(list: Pick<BranchList, "local" | "remote">, query: string): { local: BranchEntry[]; remote: BranchEntry[] } {
  const q = query.trim().toLowerCase();
  const hit = (b: BranchEntry) => !q || b.name.toLowerCase().includes(q);
  const tracked = new Set(list.local.map((b) => b.upstream).filter((u): u is string => !!u));
  const names = new Set(list.local.map((b) => b.name));
  const remote = list.remote.filter((b) => !b.name.endsWith("/HEAD") && !tracked.has(b.name) && !names.has(remoteShortName(b.name)));
  return { local: list.local.filter(hit), remote: remote.filter(hit) };
}

/** A branch against its upstream: "↑2 ↓1", "gone", or "" (in sync, or no upstream). */
export function branchTrack(b: Pick<BranchEntry, "ahead" | "behind" | "gone" | "upstream">): string {
  if (b.gone) return "gone";
  if (!b.upstream) return "";
  return [b.ahead > 0 && `↑${b.ahead}`, b.behind > 0 && `↓${b.behind}`].filter(Boolean).join(" ");
}

/** Where else a branch is checked out ("checked out in app-fix"); null when nowhere else. */
export function branchElsewhere(b: Pick<BranchEntry, "worktree" | "current">): string | null {
  return b.worktree && !b.current ? `checked out in ${basename(b.worktree)}` : null;
}

/**
 * The query as a new branch name to offer ("Create <name>"); null when empty, not a name, an existing local branch, or
 * a remote one by its full or short name (switching to `feature` tracks origin/feature: a new one would not).
 */
export function newBranchName(query: string, list: Pick<BranchList, "local" | "remote">): string | null {
  const name = query.trim();
  if (!name || /\s|\.\.|[~^:?*[\\]|@\{|^-|^\/|\/$|\.lock$|^\.|\/\.|\.$/.test(name)) return null;
  if (list.local.some((b) => b.name === name)) return null;
  return list.remote.some((b) => b.name === name || remoteShortName(b.name) === name) ? null : name;
}

/** A remote branch's name without its remote ("feature/x" of "origin/feature/x"). */
export function remoteShortName(name: string): string {
  return name.slice(name.indexOf("/") + 1);
}

/** The branch Enter in the switcher goes to: a local one by name, else a remote one by its full or short name; null when none. */
export function branchByName(shown: { local: readonly BranchEntry[]; remote: readonly BranchEntry[] }, query: string): BranchEntry | null {
  const name = query.trim();
  if (!name) return null;
  return shown.local.find((b) => b.name === name) ?? shown.remote.find((b) => b.name === name) ?? shown.remote.find((b) => remoteShortName(b.name) === name) ?? null;
}

// ---------------------------------------------------------------- stashes

/** A stash entry's own words: "half done" of "On main: half done", "WIP · 1a2b3c4 subject" of a message-less one. */
export function stashTitle(e: Pick<StashEntry, "message">): string {
  const m = /^(WIP on|On) ([^:]+): (.*)$/s.exec(e.message);
  if (!m) return e.message;
  return m[1] === "WIP on" ? `WIP · ${m[3]}` : m[3];
}

/** Where a stash entry was made: "on main", "on a detached HEAD". */
export function stashWhere(e: Pick<StashEntry, "branch">): string {
  return e.branch ? `on ${e.branch}` : "on a detached HEAD";
}

// ---------------------------------------------------------------- worktrees

/** The badge tone of a worktree by whose it is. */
export const WORKTREE_TONE: Record<WorktreeKind, GitTone> = { main: "neutral", user: "done", task: "agent", "t3-bound": "agent", t3: "agent", page: "neutral", vibeboard: "neutral" };

/** How a worktree's board opens: navigate to its page, create or find its worktree page, or none (vibeboard's own). */
export function worktreeBoardRoute(w: Pick<WorktreeEntry, "kind" | "pageId">): "base" | "page" | "create" | null {
  if (w.kind === "main") return "base";
  if (w.kind === "user" || w.kind === "t3") return "create";
  if ((w.kind === "task" || w.kind === "t3-bound" || w.kind === "page") && w.pageId) return "page";
  return null;
}

/** `<repo parent>/<repo folder>-<branch slug>`, the default the daemon uses for a new worktree (worktrees.ts). */
export function defaultWorktreePath(mainPath: string, branch: string): string {
  const slug =
    branch
      .toLowerCase()
      .replace(/[^a-z0-9]+/g, "-")
      .replace(/^-+|-+$/g, "") || "worktree";
  const top = mainPath.replace(/[/\\]+$/, "");
  const cut = Math.max(top.lastIndexOf("/"), top.lastIndexOf("\\"));
  return `${top.slice(0, cut + 1)}${top.slice(cut + 1)}-${slug}`;
}

// ---------------------------------------------------------------- submodules

export const SUBMODULE_STATE: Record<SubmoduleState, { label: string; tone: GitTone }> = {
  clean: { label: "recorded commit", tone: "done" },
  uninitialized: { label: "not checked out", tone: "neutral" },
  "out-of-sync": { label: "other commit", tone: "needs" },
  conflict: { label: "conflict", tone: "error" },
};

/** The update a submodule offers (a .gitmodules one in a writable checkout): init & update, or back to the recorded commit (confirmed). */
export function submoduleAction(s: Pick<SubmoduleEntry, "state" | "url">, writable: boolean): { label: string; init: boolean; confirm: boolean } | null {
  if (!writable || s.url === null) return null;
  if (s.state === "uninitialized") return { label: "Init & update", init: true, confirm: false };
  if (s.state === "out-of-sync") return { label: "Update to recorded", init: false, confirm: true };
  return null;
}

// ---------------------------------------------------------------- screens and errors

/** The screens a change makes stale, in words: "Checkout", "Checkout and Cart", "Checkout, Cart and 3 more". */
export function screensSummary(ids: readonly string[], titleOf: (id: string) => string | null | undefined, max = 2): { count: number; text: string; full: string } {
  const titles = ids.map((id) => titleOf(id)?.trim() || id);
  const full = titles.join(", ");
  if (titles.length <= max) return { count: titles.length, text: titles.length === 2 ? `${titles[0]} and ${titles[1]}` : (titles[0] ?? ""), full };
  return { count: titles.length, text: `${titles.slice(0, max).join(", ")} and ${titles.length - max} more`, full };
}

/**
 * The actions running in a checkout once `key` starts or ends (each start ends once), and the one the panel shows busy:
 * the oldest still running, so one that ends sooner (an Undo from a toast) never clears a running commit's.
 */
export function runningAfter(running: readonly string[], key: string, change: "start" | "end"): { running: string[]; busy: string | null } {
  const i = change === "end" ? running.indexOf(key) : -1;
  const next = change === "start" ? [...running, key] : i < 0 ? [...running] : [...running.slice(0, i), ...running.slice(i + 1)];
  return { running: next, busy: next[0] ?? null };
}

const ERROR_TITLES: Record<string, string> = {
  diff_changed: "The file changed since you looked",
  stash_moved: "The stash list changed",
  checkout_busy: "A capture is running on this checkout",
  read_only_checkout: "This checkout is read-only here",
  confirm_required: "This needs confirming first",
  push_disabled: "Pushing from the board is off",
  branch_in_worktree: "That branch is checked out in another worktree",
  nothing_staged: "Nothing is staged",
  no_checkout: "This page has no checkout yet",
  conflicted: "That file is conflicted",
  not_hunkable: "That diff cannot be split into hunks",
};

/** A toast title for an API error code the Git panel knows; `fallback` for any other. */
export function gitErrorTitle(code: string | null | undefined, fallback: string): string {
  return (code && ERROR_TITLES[code]) || fallback;
}

/** Codes after which the panel reloads what it shows (the state moved on under it). */
export const RELOAD_CODES: readonly string[] = ["diff_changed", "stash_moved", "not_changed", "not_staged", "not_untracked", "not_found", "conflicted", "no_undo", "read_only_checkout", "no_checkout"];

/** The last non-empty line of git's output (a toast's body). */
export function lastLine(text: string): string {
  return (
    text
      .trim()
      .split("\n")
      .filter((l) => l.trim())
      .at(-1)
      ?.trim() ?? ""
  );
}

export function basename(path: string): string {
  const top = path.replace(/[/\\]+$/, "");
  return top.slice(Math.max(top.lastIndexOf("/"), top.lastIndexOf("\\")) + 1) || top;
}
