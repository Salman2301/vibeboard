// Domain types shared by the daemon, the MCP server, the CLI and the web app.
// This file is the contract between modules: change it deliberately.
// Only erasable TypeScript here (no enums, no runtime code except the const lists).

import type { TaskStation } from "./station.ts";
import type { ConflictSides, FixThread, OperationProgress, PullFailure } from "./gitfix.ts";
import type { OnboardingMemo } from "./onboarding.ts";
import type { DesignChangedEvent } from "./design.ts";
import type { CloneState } from "./templates.ts";

export type Id = string;
/** ISO-8601 timestamp. */
export type ISODate = string;

/** The device platform an app runs on. */
export type Platform = "ios" | "android" | "web";
export const PLATFORMS: readonly Platform[] = ["ios", "android", "web"];

/** An app of a project (a board section), keyed by its id in vibeboard.config.json `apps`. */
export interface AppInfo {
  id: string;
  title: string;
  platform: Platform;
  runner: "maestro" | "playwright" | "custom";
  /** The capture devices of a Playwright app (apps.<id>.devices), primary first; absent when it names none. */
  devices?: string[];
}

// ---------------------------------------------------------------- projects

export interface Project {
  id: Id;
  /** URL-safe, unique across projects: `/p/<slug>/board`. */
  slug: string;
  name: string;
  /** Absolute path of the main checkout (the repo root). */
  root: string;
  /** The T3 project with workspaceRoot === root, once known. */
  t3ProjectId: string | null;
  /** Icon: a path relative to root (favicon) or null for a generated monogram. */
  icon: string | null;
  /** Monogram colour when there is no icon. */
  color: string;
  baseBranch: string;
  /** Problem reading vibeboard.config.json, shown on the project; null when fine. */
  configError: string | null;
  createdAt: ISODate;
  updatedAt: ISODate;
  archivedAt: ISODate | null;
}

export interface ProjectSummary extends Project {
  apps: AppInfo[];
  branch: string | null;
  dirty: boolean;
  screens: number;
  openComments: number;
  pendingApproval: number;
  tasksWorking: number;
  tasksReview: number;
  failingFlows: number;
  unexpectedChanges: number;
  runsActive: number;
  /** Up to 6 most recently changed screens, for the Home strip. */
  latestShots: ShotRef[];
}

// ---------------------------------------------------------------- git

export interface GitState {
  /** Absolute path of the checkout (main checkout or a worktree). */
  checkout: string;
  head: string | null;
  branch: string | null;
  /** Tree hash of the working tree as on disk (untracked included, ignored excluded). */
  tree: string;
  /** tree !== HEAD^{tree} */
  dirty: boolean;
  /** ok · partial: some untracked files were too large to hash · unknown: git failed (never treat as clean). */
  quality: "ok" | "partial" | "unknown";
  /**
   * Per app id: hash of the app's inputs (ls-tree of its input globs, the submodule commits they reach inside, env
   * file contents, and the working tree of each such submodule that has edits).
   */
  inputs: Record<string, string>;
  /** Submodules under some app's inputs with edits inside (their working trees are in `inputs`; dirty is true); absent when none. */
  dirtySubmodules?: string[];
  /** refs/vibeboard/runs/<runId> when this state was anchored for a run. */
  anchor: string | null;
  at: ISODate;
}

export type FileChangeKind = "added" | "modified" | "deleted" | "renamed" | "untracked";

export interface ChangedFile {
  path: string;
  kind: FileChangeKind;
  /** committed: on the branch since the merge base; staged / unstaged / untracked: in the working tree. */
  where: "committed" | "staged" | "unstaged" | "untracked";
}

export interface BranchInfo {
  branch: string | null;
  head: string | null;
  base: string;
  mergeBase: string | null;
  ahead: number;
  behind: number;
  dirty: boolean;
  files: ChangedFile[];
  /** Screens made stale by these files. */
  affectedScreens: string[];
}

export interface CommitRef {
  sha: string;
  short: string;
  subject: string;
  author: string;
  at: ISODate;
  refs: string[];
}

/** One entry of `git worktree list --porcelain` (owner only: paths). */
export interface GitWorktree {
  path: string;
  /** The checked-out commit; null on an unborn branch (no commit yet) or for a bare repo. */
  head: string | null;
  /** Short branch name; null when detached (or bare). */
  branch: string | null;
  detached: boolean;
  /** Why it is locked ("locked" when no reason was given); null = not locked. */
  locked: string | null;
  /** Why `git worktree prune` would remove it (its folder is gone…); null = not prunable. */
  prunable: string | null;
  bare: boolean;
}

/**
 * The checkout a page's Git panel and code editor act on. main: the main checkout (the base page, or a work page
 * whose task works in it) · worktree: the owner's own worktree (a worktree page) · task: a live task's worktree ·
 * page: vibeboard's detached page worktree · none: no checkout yet. Only main and worktree are writable.
 */
export type WorkCheckoutKind = "main" | "worktree" | "task" | "page" | "none";

/** Owner only: `path` and `task` never go to guests (the routes that answer it are owner-only). */
export interface WorkCheckout {
  /** Real path of the checkout; null for kind "none". */
  path: string | null;
  kind: WorkCheckoutKind;
  writable: boolean;
  /** Why it is read-only (or missing), as a sentence that says what to do instead; null when writable. */
  reason: string | null;
  /** The live task working in it (kind "task", and "main" for a task in the main checkout); null otherwise. */
  task: Task | null;
  /** "main checkout", "your worktree <folder>", "Thread #12's worktree", "page worktree", "no checkout". */
  label: string;
}

/** A merge, rebase, cherry-pick or revert stopped half way in a checkout (its banner in the Git panel). */
export type GitOperation = "merge" | "rebase" | "cherry-pick" | "revert";

/** One path of a checkout's working tree in the Git panel (owner only: GET /pages/:page/git/status). */
export interface WorkingFile {
  path: string;
  /** The old path of a staged rename (or copy); null otherwise. */
  origPath: string | null;
  /** HEAD → index: what is staged; null when nothing is. */
  staged: FileChangeKind | null;
  /** index → working tree: what is not staged yet; null when nothing is. */
  unstaged: FileChangeKind | null;
  untracked: boolean;
  /** An unmerged path: staged and unstaged are null, conflict says which side did what. */
  conflicted: boolean;
  /** "both modified", "added by us", "deleted by them"… (git status's words for the XY letters); null when not conflicted. */
  conflict: string | null;
  /** A submodule: its commit moved, it has tracked changes inside, it has untracked files inside; null for a normal path. */
  submodule: { commitChanged: boolean; modified: boolean; untracked: boolean } | null;
  /** Screens a change to this path makes stale; computed for the first 300 files only ([] past them). */
  screens: string[];
}

/** GET /pages/:page/git/status: the checkout's working tree, branch and position (owner only). */
export interface WorkingStatus {
  /** The checkout acted on (WorkCheckout without its task): writable, or why not. */
  checkout: { kind: WorkCheckoutKind; label: string; writable: boolean; reason: string | null; path: string | null };
  /** null when HEAD is detached. */
  branch: string | null;
  /** null before the first commit. */
  head: string | null;
  /** The branch's upstream ("origin/fix/x"); null when it has none. */
  upstream: string | null;
  /** Commits to push and to pull against the upstream; null without an upstream (or when it is gone). */
  ahead: number | null;
  behind: number | null;
  /** The project's base branch and HEAD's position against it (local branch, else origin's; 0 when neither exists). */
  base: string;
  aheadBase: number;
  behindBase: number;
  operation: GitOperation | null;
  /** While an operation is stopped: its step, conflicts left and the two branches. */
  operationProgress?: OperationProgress | null;
  /** What git's ours and theirs mean for the conflicted files (swapped in a rebase); null without conflicts. */
  conflictSides?: ConflictSides | null;
  /** The live thread Fix with AI started in this checkout. */
  fixThread?: FixThread | null;
  /** Conflicted first, then by path; at most 5,000 (omittedFiles counts the rest). */
  files: WorkingFile[];
  omittedFiles: number;
  /** Entries of `git stash list` (refs/stash is shared by every worktree of the repo). */
  stashes: number;
  /** Screens made stale by every changed path together. */
  affectedScreens: string[];
  /** Push shows in the Git panel: settings git.boardPush on and git.pushPolicy not "never". */
  boardPush: boolean;
  /** settings git.pushPolicy: "ask" confirms before a push. */
  pushPolicy: Settings["git"]["pushPolicy"];
}

/**
 * GET /api/p/:project/git/status?checkout=: a checkout of the project named by its path (`vibeboard git status`), its
 * WorkingStatus plus how sure the board is of its state (owner only: paths).
 */
export interface CheckoutStatus extends WorkingStatus {
  /** The board's git state of the checkout: ok · partial (untracked files too large to hash) · unknown (git failed). */
  quality: GitState["quality"];
  /** Submodules under some app's inputs with edits inside (their screens are stale); [] when none. */
  dirtySubmodules: string[];
}

/** Which diff of a working-tree path: staged (HEAD → index), unstaged (index → files), untracked (the new file), conflicted (combined, read-only). */
export type DiffSide = "staged" | "unstaged" | "untracked" | "conflicted";

/** One hunk of a working diff, named by its content (sha-1 of the header line and the body). */
export interface DiffHunk {
  id: string;
  /** "@@ -12,7 +12,9 @@ function name" (a conflicted file's combined diff: "@@@ … @@@"). */
  header: string;
  oldStart: number;
  oldLines: number;
  newStart: number;
  newLines: number;
  /** Body lines with their prefix (" ", "+", "-", "\ No newline at end of file"). */
  lines: string[];
}

/** GET /pages/:page/git/diff?path&side: one path's diff, cut at 1.5 MB, with its hunks. */
export interface WorkingDiff {
  path: string;
  side: DiffSide;
  /** Unified diff text ("" for binary files). */
  diff: string;
  binary: boolean;
  truncated: boolean;
  hunks: DiffHunk[];
  /** Hunks may be staged, unstaged and discarded one by one: false for binary, cut, untracked, conflicted, renamed and submodule diffs. */
  hunkable: boolean;
}

/**
 * What a discard throws away: unstaged (back to the index) · staged / all (back to HEAD, index and file) · untracked
 * (the files deleted).
 */
export type DiscardSide = "unstaged" | "staged" | "untracked" | "all";

/** What a discard set aside: POST /pages/:page/git/undo-discard with it puts the files back (14 days, the newest 20). */
export interface DiscardUndo {
  ref: string;
  paths: string[];
}

/**
 * What a Git panel action answers: git's own refusals (a failing hook, a signing failure) are `ok: false` with git's
 * exit code and output (hooks' stdout and stderr, capped at 64 KB), never an HTTP error. `status` is the fresh status.
 */
export interface GitActionResult {
  ok: boolean;
  exitCode: number;
  output: string;
  status: WorkingStatus;
  /** discard: how to undo it. */
  undo?: DiscardUndo;
  /** commit: the new HEAD. */
  sha?: string;
  /** undo-discard: paths left alone, because they changed since the discard or are a symlink or submodule. */
  skipped?: string[];
  /** worktree remove: git refused because the worktree has changes; removing it anyway needs force (confirmed). */
  needsForce?: boolean;
  /** pull: why it failed (decided from the repository's state). */
  pull?: PullFailure;
  /** pull with mode stash: the pull failed and the stashed edits were put back. */
  restored?: boolean;
  /** pull with mode stash: the pull worked but putting the edits back conflicted; the stash is kept. */
  stashKept?: boolean;
}

/** GET /pages/:page/git/commit-message: a suggestion from what is staged, or (amend) HEAD's message. */
export interface CommitMessage {
  subject: string;
  body: string;
}

/**
 * One entry of the real `git stash` (refs/stash is shared by every worktree of the repo), addressed by its sha: GET
 * /pages/:page/git/stashes, newest first (owner only: paths).
 */
export interface StashEntry {
  sha: string;
  /** n of `stash@{n}` when listed (0 = newest); it shifts as entries are pushed and dropped, the sha does not. */
  index: number;
  /** git's reflog subject: "On main: <message>" or "WIP on main: 1a2b3c4 <subject>". */
  message: string;
  /** The branch it was made on; null on a detached HEAD. */
  branch: string | null;
  createdAt: ISODate;
  /** This checkout's own: made on the branch it has checked out (on a detached HEAD: made detached at its very commit). */
  mine: boolean;
  /** What it holds against the commit it was made on, then (made with -u) its untracked files; at most 500 (omittedFiles counts the rest). */
  files: { path: string; kind: FileChangeKind }[];
  omittedFiles: number;
  /** Screens its files make stale. */
  screens: string[];
}

/** A local or remote-tracking branch (for-each-ref), newest commit first. */
export interface BranchEntry {
  /** "fix/x" for a local branch, "origin/fix/x" for a remote-tracking one. */
  name: string;
  ref: string;
  remote: boolean;
  sha: string;
  /** The upstream's short name ("origin/fix/x"); null without one. */
  upstream: string | null;
  /** Against the upstream; 0 without one or when it is gone. */
  ahead: number;
  behind: number;
  /** An upstream is set but no longer exists. */
  gone: boolean;
  /** Checked out in this checkout. */
  current: boolean;
  /** The worktree that has it checked out (this one included); null when none. */
  worktree: string | null;
  date: ISODate;
  subject: string;
}

/** GET /pages/:page/git/branches: the branches of the page's checkout, newest first, at most 300 local and 300 remote. */
export interface BranchList {
  /** The checked-out branch; null when HEAD is detached. */
  current: string | null;
  head: string | null;
  detached: boolean;
  /** The project's base branch and HEAD's position against it (local branch, else origin's). */
  base: string;
  aheadBase: number;
  behindBase: number;
  local: BranchEntry[];
  remote: BranchEntry[];
}

/**
 * Whose a worktree of the project is. main: the main checkout · page: vibeboard's detached page worktree · vibeboard:
 * another checkout vibeboard keeps for itself (a warm checkout captures run in, a temporary verify worktree) · task: a
 * vibeboard task's (branch vibeboard/…) · t3-bound: a T3 thread bound to a task (a branch vibeboard did not name) ·
 * t3: a T3 thread's, no task · user: the owner's own (its board, once opened, is a worktree page: pageId).
 */
export type WorktreeKind = "main" | "page" | "vibeboard" | "task" | "t3-bound" | "t3" | "user";

/** GET /api/p/:project/git/worktrees: every worktree of the project, labelled (owner only: paths). */
export interface WorktreeEntry {
  path: string;
  branch: string | null;
  head: string | null;
  detached: boolean;
  /** Why it is locked ("locked" without a reason); null = not locked. */
  locked: string | null;
  /** Why `git worktree prune` would drop it (its folder is gone…); null = not prunable. */
  prunable: string | null;
  kind: WorktreeKind;
  /** "main checkout", "vibeboard page staging", "vibeboard warm checkout", "Task #12", "Task #12 (T3 thread)", "T3 thread", "your worktree". */
  label: string;
  taskId: Id | null;
  taskNumber: number | null;
  /**
   * The board that shows it: main → the base page, page → its page, user (and t3) → its worktree page once opened,
   * task → its worktree page, else the task's work page; null when none.
   */
  pageId: Id | null;
  pageSlug: string | null;
  /** Uncommitted changes (untracked files count); null when its folder is missing. */
  dirty: boolean | null;
  /** Against its branch's upstream; null without one (or detached, or missing). */
  ahead: number | null;
  behind: number | null;
  /** Why Remove is refused, as a sentence that says what to do instead; null when it may be removed. */
  removeRefusal: string | null;
}

/** POST /api/p/:project/git/worktrees: git's answer, the new worktree (when added) and its board (openBoard). */
export interface WorktreeAdded {
  result: GitActionResult;
  worktree: WorktreeEntry | null;
  page: Page | null;
}

/** `git submodule status` of a submodule: uninitialized (not checked out), out-of-sync (its HEAD is not the recorded commit), conflict. */
export type SubmoduleState = "clean" | "uninitialized" | "out-of-sync" | "conflict";

/** GET /pages/:page/git/submodules: the checkout's submodules (nested ones too), from .gitmodules and git (owner only). */
export interface SubmoduleEntry {
  path: string;
  /** From .gitmodules; null for a nested submodule (its own superproject's .gitmodules lists it). */
  url: string | null;
  branch: string | null;
  /** The commit the superproject records (the index's gitlink, else HEAD's); null when unknown. */
  recorded: string | null;
  /** The submodule's own HEAD; null when uninitialized. */
  checkedOut: string | null;
  state: SubmoduleState;
  /** Edits inside it (tracked changes, untracked files); null when uninitialized. */
  dirty: { modified: boolean; untracked: boolean } | null;
  /** Apps whose inputs reach inside it (its commit is in their inputs key). */
  apps: string[];
}

// ---------------------------------------------------------------- flows, screens, versions

export interface FlowHealth {
  lastRunId: Id | null;
  lastStatus: RunStatus | null;
  lastRunAt: ISODate | null;
  /** Over the last 10 finished runs, 0..1; null before any run. */
  passRate: number | null;
  /** Passed only on retry, or failed and then passed on unchanged code. */
  flaky: boolean;
  /** The last failure: step, Maestro's failure screenshot, since which commit. */
  failure: { step: string; stepIndex: number; stepCount: number | null; imageUrl: string | null; since: string | null; message: string } | null;
  consecutiveFailures: number;
  /**
   * Set when the flow was not run because a role it signs in as has no saved email or password
   * (Capture → Sign-in accounts). Not a failure: cleared the next time the flow runs.
   */
  needsSignIn: { roles: string[]; message: string; at: ISODate } | null;
}

export interface Flow {
  /** Stable key: the flow file path relative to the repo root. */
  id: string;
  projectId: Id;
  app: string;
  /** Repo-relative path of the flow file. */
  path: string;
  /** Lane title: from the flow's `name`, a `# vibeboard: title` header comment, config, or the file name. */
  name: string;
  /** Extra input globs from a `# vibeboard-watch:` header (per-flow staleness). */
  watch: string[];
  /** Proposed by a task (explore / new-flow) and not applied yet: drawn dashed. */
  proposedBy: Id | null;
  order: number;
  quarantined: boolean;
  health: FlowHealth;
  /** Screen ids in the order the flow takes them. */
  screenIds: string[];
  /** Sign-in roles the flow uses (it reads <ROLE>_EMAIL / <ROLE>_PASSWORD), lower-case; empty = public. */
  roles: string[];
  /**
   * The screen this flow is for: the screen of its last screenshot (null when it takes none). A flow per screen
   * (docs/plans/screen-flows-and-store.md) targets one screen; a journey flow targets its last one.
   */
  targetScreen: string | null;
  /** Another flow targets the same screen and was registered first: the id of that flow (this one owns nothing). */
  duplicateOf: string | null;
  /** The flow's steps read from its file, in order, screenshots included: the way to each screen it takes. */
  steps: FlowStep[];
  /** Repo-relative paths of the other files the flow runs (subflows, imported helpers): editing one makes its screens stale. */
  deps: string[];
  /**
   * The roles proposed for its screens' variants, from a `vibeboard-roles: member, admin` header comment (empty: none
   * proposed). A screen's own ticks (Screen.roles) win once the owner edits them.
   */
  variantRoles: string[];
  addedAt: ISODate;
  /** Set when the file no longer exists; the lane is kept (greyed) while comments point at it. */
  removedAt: ISODate | null;
}

/** What a flow step does, for its icon and wording on the board. */
export type FlowStepKind = "launch" | "sign-in" | "goto" | "tap" | "input" | "assert" | "scroll" | "wait" | "subflow" | "shot" | "other";

/**
 * One step of a flow, read from the flow file at discovery (Maestro commands, Playwright calls). The board shows a
 * screen's way in as the steps of its flow up to the screen's screenshot.
 */
export interface FlowStep {
  kind: FlowStepKind;
  /** Readable text: `Sign in as admin`, `Tap "Settings"`, `Go to /settings`, `Screenshot settings`. At most 120 characters. */
  label: string;
  /** shot: the screen id it takes (after the config's screens.map). */
  screenId?: string;
  /** goto: the URL or path it opens (a path links to the screen with that route). */
  url?: string;
  /** sign-in: the role id (lower-case, as Flow.roles). */
  role?: string;
  /** 1-based line in the flow file (or in the subflow file `file`), when known. */
  line?: number;
  /** The step comes from another file the flow runs (a subflow or helper): its repo-relative path. */
  file?: string;
  /**
   * Playwright spec with several tests: the 1-based number of the test(...) the step runs in (its beforeEach hooks'
   * steps are repeated in each). Each test starts on a fresh page, so only its own steps lead to its screenshots.
   */
  test?: number;
}

/** A role flows sign in as, and what is saved for it (owner API only; the password never leaves the daemon). */
export interface Account {
  /** Role id, e.g. "member"; flows read <ID>_EMAIL and <ID>_PASSWORD. */
  id: string;
  title: string;
  description: string;
  /** Apps it signs in to; empty = all. */
  apps: string[];
  /** config: described in vibeboard.config.json · local: added on the board. */
  source: "config" | "local";
  email: string | null;
  hasPassword: boolean;
  /** Both email and password are saved, so its flows can run. */
  ready: boolean;
  env: { email: string; password: string };
  updatedAt: ISODate | null;
  /** Flows of the main checkout that sign in as this role (the board's list; absent elsewhere). */
  flowIds?: string[];
}

/** One thing learned about a project, given to every agent vibeboard starts on it (owner API and MCP). */
export interface MemoryNote {
  id: Id;
  text: string;
  /** owner: written on the board or with the CLI · agent: saved by an agent with remember. */
  source: "owner" | "agent";
  /** Who saved it (the agent's or person's name) and on which task, when an agent did. */
  by: string;
  taskId: Id | null;
  createdAt: ISODate;
  updatedAt: ISODate;
}

export interface Screen {
  /** Stable screen key: the screenshot name (after the config's screens.map). Unique per project. */
  id: string;
  projectId: Id;
  title: string;
  app: string;
  /** Earlier ids of this screen (renames), so old comments and versions still resolve. */
  aliases: string[];
  /**
   * The flow that owns it, and the lane it is drawn in: the flow that targets it (its last screenshot; the first
   * registered when several do), else the first flow that takes it on the way. Only the owner's shots become versions.
   */
  flowId: string;
  order: number;
  route: string | null;
  /**
   * The roles the owner ticked for this screen's variants (decision 10); null = never edited, follow the owner
   * flow's `variantRoles`. Includes the base role when it is ticked.
   */
  roles: string[] | null;
  /** The role shown by default and opened (decision 9); null = the flow's own (base) role. */
  primaryRole: string | null;
  /** Manual position on the board (board px); null = auto layout. */
  position: { x: number; y: number } | null;
  firstSeenAt: ISODate;
  removedAt: ISODate | null;
}

export interface Edge {
  id: Id;
  projectId: Id;
  from: string;
  to: string;
  /** The step that led from `from` to `to` (tapOn text, goto url...). */
  label: string | null;
  flowId: string;
  crossLane: boolean;
}

export type ShotKind = "baseline" | "iteration";
export type ShotState = "current" | "candidate" | "applied" | "discarded" | "superseded";

export interface ShotRef {
  id: Id;
  screenId: string;
  /** Baseline version number (v1, v2…); null for try shots that are not applied and for tainted shots. */
  version: number | null;
  /** `/api/p/<project>/images/<hash>.png` */
  url: string;
  width: number;
  height: number;
  /** The shot's element map (web shots): `GET /api/p/<project>/maps/<hash>`; null when there is none. */
  mapHash: string | null;
  /**
   * The capture device (desktop, tablet, mobile or a custom one); "" = the app's primary device, which keeps
   * every shot from before devices. Each device of a screen has its own version history.
   */
  device: string;
  /** How it was captured (web shots with an element map); null when not known. */
  capture: ShotCapture | null;
  /**
   * "none": a role variant that could not reach the screen (a 403, a redirect, the target never showed); the
   * picture is what that role sees instead. Absent or null = the screen itself.
   */
  access?: "none" | null;
}

/** The capture geometry of a web shot, in CSS px (from its element map). */
export interface ShotCapture {
  /** The device's viewport. */
  viewport: { w: number; h: number };
  /** Image px per CSS px. */
  dpr: number;
  /** Height of the first screen of a full-page shot; null for viewport shots and older maps. */
  fold: number | null;
  /** The page's full height when the shot was cut at the full-page cap; null when it shows the whole page. */
  cut: number | null;
  /** How many elements were hidden for the capture (dev overlays, capture.hide); null when not known. */
  hidden: number | null;
}

export interface Shot extends ShotRef {
  projectId: Id;
  runId: Id;
  /** Captured on this explore page's worktree (not the main checkout); null = the main checkout or a task. */
  pageId: Id | null;
  /**
   * Web: the path of the app URL the screenshot was taken at, without query or hash (column shots.url;
   * `url` is the image). null for mobile shots and shots taken before element maps.
   */
  urlPath: string | null;
  imageHash: string;
  kind: ShotKind;
  state: ShotState;
  git: {
    checkout: string;
    head: string | null;
    branch: string | null;
    tree: string;
    dirty: boolean;
    /** The app's inputs key at capture time. */
    inputsKey: string | null;
    /** A commit on the branch with the same inputs, once one exists (flips "uncommitted" to the commit). */
    committedAs: string | null;
  };
  app: string;
  /** Files or the dev server changed during the run: kept for viewing, never a version or a try. */
  tainted: boolean;
  /** Pixels changed but the app's inputs did not. */
  flaky: boolean;
  taskId: Id | null;
  /** The task's try number ("Try 2"). Named iteration in code; the UI always says Try. */
  iteration: number | null;
  label: string | null;
  /** % of pixels that differ from the previous version (0..100), null for the first. */
  diffFromPrev: number | null;
  /** Changed on a commit recapture with no task asking for it. */
  unexpected: boolean;
  /** Owner's call on an unexpected change: true = intended, false = regression sent to T3. */
  intended: boolean | null;
  createdAt: ISODate;
  /** Last time a run produced the identical image (confirms it at a newer git state). */
  confirmedAt: ISODate;
}

export type ScreenBadge =
  | "uncommitted"
  | "stale"
  | "new"
  | "try-ready"
  | "unexpected"
  | "from-base"
  | "failing"
  | "flaky"
  | "proposed";

/**
 * A screen on one board. `current`, `versions` and `candidates` are the app's primary device's (key ""); the other
 * devices (and role variants) a screen was captured on are in `devices`. The badges and `staleBecause` speak for
 * what its card shows first: key "", or with role variants the primary role on the primary device ("@member").
 */
export interface BoardScreen extends Screen {
  /** The shot shown for the current lens, null if never captured. */
  current: Shot | null;
  versions: number;
  badges: ScreenBadge[];
  /** Files that made it stale (first 12). */
  staleBecause: string[];
  /** Whether key "" is stale, when the badges speak for another key (a primary role other than the flow's own). */
  primaryStale?: boolean;
  openComments: number;
  /** Try shots from tasks awaiting review, newest first. */
  candidates: (ShotRef & { taskId: Id; taskNumber: number; iteration: number })[];
  /** Work pages: the base explore page's pick for the screen ("before"; `current` is "after"). */
  before?: Shot | null;
  /** The screen on each other device it has captures on, by device id (never "": that is the fields above). */
  devices: Record<string, ScreenDevice>;
  /** Its role variants (absent: the owner flow signs in as no single role, so it has none). */
  variants?: ScreenRoles;
}

/**
 * The role variants of a screen (decisions 8-10). Variant shots live in `devices` under keys `@<role>` (primary
 * device) and `<device>@<role>` (src/shared/variants.ts).
 */
export interface ScreenRoles {
  /** The role the owner flow is written with (it reads <BASE>_EMAIL); its shots have plain device keys. */
  base: string;
  /** The role shown by default and opened; the other devices run as this one. */
  primary: string;
  /** The roles captured, primary first: the owner's ticks, else the flow's `vibeboard-roles` header, else the base. */
  ticked: string[];
  /** The owner edited the ticks (Screen.roles is set). */
  edited: boolean;
  /**
   * The owner's primary role while it has no sign-in saved (no email or password): the runs capture as the base
   * until it has (runner/roles.ts), so `primary` is the base meanwhile, and the card says why.
   */
  primaryNoSignIn?: string;
}

/**
 * How a flow's role variants run (decision 9): the flow as `primary` on every capture device, then as each of
 * `others` on the primary device only. Each run passes that role's credentials under the flow's own
 * <BASE>_EMAIL / <BASE>_PASSWORD names and VIBEBOARD_ROLE=<role>.
 */
export interface FlowRolePlan {
  flowId: string;
  base: string;
  primary: string;
  others: string[];
}

/** Screens that differ only by a role prefix, offered as one screen with role variants (decision 12). */
export interface RoleMerge {
  /** The merged screen's id (the shared part: "dashboard" for owner-dashboard and member-dashboard). */
  into: string;
  /** Each screen and the role it shows; the first is the base (its history keeps plain device keys). */
  members: { screenId: string; role: string }[];
  /** Why they look like one screen: "same route /dashboard" or "same name". */
  reason: string;
}

/** A screen on one device other than the primary one: the same meaning as BoardScreen's fields. */
export interface ScreenDevice {
  current: Shot | null;
  versions: number;
  candidates: BoardScreen["candidates"];
  stale: boolean;
  /** Work pages: the base explore page's pick on this device ("before"; `current` is "after"). */
  before?: Shot | null;
}

/**
 * GET /api/p/:project/screens/:screen?page=: the screen with its version history (oldest first) instead of
 * the count, and with ?page= the shots captured on that explore page (oldest first; empty otherwise). Both
 * are the primary device's; `devices` has the same per other device.
 */
export type ScreenDetail = Omit<BoardScreen, "versions" | "devices"> & {
  versions: Shot[];
  pageShots: Shot[];
  devices: Record<string, Omit<ScreenDevice, "versions"> & { versions: Shot[]; pageShots: Shot[] }>;
};

export interface BoardLane {
  flow: Flow;
  screenIds: string[];
}

export interface BoardSection {
  app: AppInfo;
  lanes: BoardLane[];
}

export interface Board {
  project: Project;
  /**
   * What the board is showing: the working tree of the main checkout, a ref (time travel), or an explore
   * page's captures (its branch, and the branch's tip: shots taken at another commit are stale; null
   * while the branch is unknown here).
   */
  lens: { kind: "working" } | { kind: "ref"; ref: string; sha: string } | { kind: "page"; pageId: Id; branch: string | null; sha: string | null };
  git: GitState | null;
  sections: BoardSection[];
  screens: BoardScreen[];
  edges: Edge[];
  notes: Comment[];
  /** The page this board is (page boards only). */
  page?: Page | null;
  /** Explore pages: what is known but not captured yet (page boards only). */
  frontier?: FrontierItem[];
  /** The role bands, in order: the setup's roles, else derived from the flows (page boards only). */
  roles?: SetupRole[];
}

// ---------------------------------------------------------------- runs

export type RunStatus = "queued" | "leasing" | "preparing" | "running" | "passed" | "failed" | "cancelled";
export const ACTIVE_RUN_STATUSES: readonly RunStatus[] = ["queued", "leasing", "preparing", "running"];

/**
 * explore: "Capture all" (every flow; the stored name stays) · page: a capture on an explore page's worktree ·
 * open: an open session (§9): replay a flow up to one screen and hold the app for the owner to test by hand · edit: the
 * screens a file saved in the code editor touches (settings git.recaptureOnSave; manual priority, never "unexpected") ·
 * warm: a warm-up's device held at a warm screen (headless, never queued, ends at once for any run that needs the
 * table; not "work going on": no shots, no health, no notices).
 */
export type RunTrigger = "explore" | "commit" | "manual" | "uncommitted" | "task" | "turn-end" | "verify" | "confirm" | "new-flow" | "fix-flow" | "mcp" | "regression" | "page" | "open" | "edit" | "warm";

/** Higher runs first: task captures > manual > automatic. */
export type RunPriority = "task" | "manual" | "auto";

export interface RunProgress {
  flowId: string | null;
  flowIndex: number;
  flowCount: number;
  step: string | null;
  stepIndex: number;
  stepCount: number | null;
}

export interface Run {
  id: Id;
  projectId: Id;
  app: string;
  platform: Platform;
  priority: RunPriority;
  flowIds: string[];
  tableId: Id | null;
  checkout: string;
  /** Git state at start. */
  git: GitState | null;
  /** Tree at the end; differs from git.tree when files changed mid-run (shots then marked tainted). */
  treeAfter: string | null;
  tainted: boolean;
  trigger: RunTrigger;
  taskId: Id | null;
  /** The explore page whose worktree it ran on (its shots are that page's); null = not a page run. */
  pageId: Id | null;
  /** Open sessions: the app is at the screen and held for the owner (status stays "running" until done). */
  interactive: boolean;
  /** A warm-up's screen and role (trigger "warm"): its title reads "Warm-up · Dashboard as Admin" after the table is let go. */
  warm?: { screenTitle: string; roleTitle: string | null };
  threadId: string | null;
  requestedBy: Author;
  status: RunStatus;
  progress: RunProgress;
  attempt: number;
  retryReasons: string[];
  error: string | null;
  failure: { flowId: string; step: string; stepIndex: number; imageUrl: string | null } | null;
  /** Last ~40 log lines; owner only. */
  logTail: string[];
  shotIds: Id[];
  newVersions: number;
  queuedAt: ISODate;
  startedAt: ISODate | null;
  finishedAt: ISODate | null;
}

// ---------------------------------------------------------------- tables (devices) and dev servers

export type DeviceState = "booted" | "booting" | "shutdown" | "missing" | "unknown";

export interface LeaseHolder {
  kind: "run" | "task" | "manual";
  projectId: Id;
  runId: Id | null;
  taskId: Id | null;
  threadId: string | null;
  /** The T3 run that was active when the lease was taken; the lease ends with it. */
  t3RunId: string | null;
  label: string;
}

export interface Lease {
  id: Id;
  tableId: Id;
  holder: LeaseHolder;
  checkout: string;
  /** run: freed when the run ends · turn: when holder.t3RunId ends (or 10 idle min) · manual: by hand. */
  scope: "run" | "turn" | "manual";
  acquiredAt: ISODate;
  heartbeatAt: ISODate;
}

export interface Table {
  id: Id;
  platform: Platform;
  name: string;
  device: {
    name: string;
    udid: string | null;
    runtime: string | null;
    state: DeviceState;
  };
  /** Pinned to one project, or shared. */
  projectId: Id | null;
  health: "ok" | "setup" | "unhealthy" | "missing";
  healthReason: string | null;
  /** Per project: the dev build installed and its fingerprint. */
  installed: Record<Id, { fingerprint: string | null; at: ISODate }>;
  lease: Lease | null;
  /** Where the device is pointed (a dev server URL), if known. */
  pointedAt: string | null;
  thumbnailAt: ISODate | null;
  /** Held by a warm-up at a warm screen (shown "warm · Login", not busy): any run that needs the table takes it at once. */
  warm?: { runId: Id; screenId: string; screenTitle: string; role: string | null; roleTitle: string | null } | null;
}

export interface TableQueueEntry {
  runId: Id;
  projectId: Id;
  platform: Platform;
  priority: RunPriority;
  label: string;
  queuedAt: ISODate;
}

export interface DevServer {
  id: Id;
  projectId: Id;
  checkout: string;
  /** "metro", or a service name from the config. */
  name: string;
  port: number;
  pid: number | null;
  state: "starting" | "up" | "down" | "failed";
  url: string;
  error: string | null;
  memoryMb: number | null;
  startedAt: ISODate | null;
  lastUsedAt: ISODate | null;
}

export interface TablesView {
  tables: Table[];
  queue: TableQueueEntry[];
  devServers: DevServer[];
}

// ---------------------------------------------------------------- comments

export type Approval = "approved" | "pending" | "rejected";

export interface Author {
  kind: "owner" | "guest" | "agent" | "system";
  name: string;
  guestId?: Id;
  threadId?: string;
}

export interface Annotation {
  id: Id;
  kind: "box" | "ellipse" | "arrow" | "line" | "pen";
  /** Points in percent of the screenshot (0..100): box and ellipse = two corners, arrow and line = [from, to], pen = path. */
  points: [number, number][];
  color: string;
  /** Stroke size: 1 thin, 2 medium (the default when missing), 3 thick. */
  stroke?: 1 | 2 | 3;
}

export interface Attachment {
  id: Id;
  name: string;
  mime: string;
  hash: string;
  width: number | null;
  height: number | null;
  url: string;
}

export interface Reply {
  id: Id;
  commentId: Id;
  author: Author;
  text: string;
  /** Guest replies are pending until the owner approves; only approved text reaches T3. */
  approval: Approval;
  createdAt: ISODate;
  /** Sent on to the comment's task thread. */
  forwardedAt: ISODate | null;
}

export type CommentStatus = "open" | "resolved";

export interface Comment {
  id: Id;
  projectId: Id;
  /** Stable, per project, never reused: #12. */
  number: number;
  screenId: string | null;
  /** The version it was pinned on. */
  shotId: Id | null;
  /** Pins: the device of the shot it was pinned on ("" = the app's primary device, also with no shot). Notes: null. */
  device: string | null;
  /** Pins: percent of the whole screenshot (never of a board card's crop of it). Notes: board px. */
  x: number;
  y: number;
  /** The element the pin was put on, from the shot's element map (x/y stay the source of truth). */
  target: ElementTarget | null;
  text: string;
  author: Author;
  approval: Approval;
  status: CommentStatus;
  annotations: Annotation[];
  attachments: Attachment[];
  replies: Reply[];
  /** Task ids, oldest first. */
  taskIds: Id[];
  createdAt: ISODate;
  updatedAt: ISODate;
  resolvedAt: ISODate | null;
  resolvedBy: Author | null;
}

// ---------------------------------------------------------------- T3 and tasks

export interface ModelOptionValue {
  id: string;
  value: string | boolean;
}

export interface ModelSelection {
  instanceId: string;
  model: string;
  options?: ModelOptionValue[];
}

export interface ModelOptionDescriptor {
  id: string;
  label: string;
  type: "select" | "boolean";
  options?: { id: string; label: string; description?: string; isDefault?: boolean }[];
  currentValue?: string | boolean;
}

export interface ModelCatalog {
  providers: {
    instanceId: string;
    displayName: string;
    driver: string;
    enabled: boolean;
    available: boolean;
    models: { slug: string; name: string; isDefault: boolean; options: ModelOptionDescriptor[] }[];
  }[];
  fetchedAt: ISODate;
}

/** working: a run is going · needs: waiting on the person · error · stopped · done · idle: never ran */
export type ThreadState = "working" | "needs" | "error" | "stopped" | "done" | "idle";

export interface ThreadInfo {
  threadId: string;
  title: string | null;
  state: ThreadState;
  settled: boolean;
  archived: boolean;
  model: ModelSelection | null;
  /** "Claude Opus 5.5 · High" */
  modelLabel: string | null;
  runtimeMode: string | null;
  branch: string | null;
  worktreePath: string | null;
  activeRunId: string | null;
  lastError: string | null;
  latestMessage: { role: string; text: string; updatedAt: ISODate; id?: string } | null;
  /** What the agent does right now: the title of the last tool item ("editing src/x.tsx"); null when unknown. */
  activity?: string | null;
  /** The agent waits on the person: an approval or a question (answer from the task drawer). */
  pendingRequest: { id: string; kind: string; createdAt: ISODate; summary: string | null } | null;
  hasProposedPlan: boolean;
  interactionMode: "default" | "plan" | null;
  pullRequestUrl: string | null;
  /** t3code://threads/<environmentId>/<threadId> */
  link: string | null;
  startedAt: ISODate | null;
  doneAt: ISODate | null;
}

export interface T3Status {
  connected: boolean;
  /** vibeboard holds a T3 session (credentials.json). False = never paired (or the pairing was removed). */
  paired: boolean;
  baseUrl: string;
  /** From T3's public environment endpoint: set once T3 answered, even before pairing. */
  environmentId: string | null;
  environmentLabel: string | null;
  serverVersion: string | null;
  tokenExpiresAt: ISODate | null;
  error: string | null;
}

/**
 * ask: a free-form task started from the board's task bar, with attached context · init: project setup,
 * read-only: the agent reads the repo and proposes roles, environments and routes (submit_setup) · seed: Auto-seed
 * with AI (Setup → Sign-ins): a seed script creates one test account per signed-in role, handed in with submit_accounts.
 */
export type TaskKind =
  | "comment"
  | "ask"
  | "explore"
  | "new-flow"
  | "split-flow" // rewrite a journey flow as one flow per screen it takes
  | "merge-roles" // rewrite role-named flows of one screen as one flow with role variants (RoleMerge in tasks.plan)
  | "fix-flow"
  | "regression"
  | "init"
  | "seed"
  | "question" // a read-only question from the bottom bar: runs in the root, captures nothing, ends "answered"
  | "design" // the design canvas's AI designer: draws frames over MCP (src/design), runs in the root, captures nothing, ends "answered"
  | "build"; // Build on the design canvas: implements frames in the real code (screens, API, database) and captures them, like ask

/** Something on the board attached to a task as context: a section (app), flow, screen, task or comment. */
export type TaskContextRef =
  | { kind: "section"; id: string }
  | { kind: "flow"; id: string }
  | { kind: "screen"; id: string }
  | { kind: "task"; id: Id }
  | { kind: "comment"; id: Id };

/** Self-heal: vibeboard sends the `heal` prompt (or relaunches) when a task fails, up to `max` times on its own. */
export interface TaskHeal {
  /** Heals sent so far (automatic and by hand). */
  attempts: number;
  /** Automatic heals allowed (settings t3.maxHealAttempts). */
  max: number;
  /** Automatic healing is on for this task (off after Stop or when the setting is off). */
  auto: boolean;
  /** A heal is scheduled for this time (a short back-off after the failure). */
  nextAt: ISODate | null;
  lastAt: ISODate | null;
  /** The failure the last heal answered. */
  reason: string | null;
}

export type TaskState =
  | "waiting-t3" // T3 is down: queued in the outbox, sent when it is back
  | "sending" // launching the T3 thread
  | "preparing" // T3 is creating the worktree / vibeboard runs worktree setup
  | "working" // the thread is running
  | "needs-you" // the thread waits on the person (approval, question, plan)
  | "capturing" // the turn ended with changes: vibeboard is capturing the try
  | "review" // a try is waiting for the user
  | "no-changes" // the turn ended without changes to the worktree
  | "applying"
  | "push-failed" // landed locally, push rejected: retry or open a PR
  | "pr-open" // applied as a pull request, waiting for merge
  | "applied"
  | "discarded"
  | "failed"
  | "answered"; // a question thread's turn ended (it never captures)

/** Something wrong with a screen in a try: on one device (stored: absent or "" = the app's primary), or all of them. */
export interface ScreenProblem {
  screenId: string;
  device?: string;
  reason: string;
}

/** A try ("Try n"): the worktree snapshot at the end of a turn plus the shots captured from it. */
export interface Iteration {
  n: number;
  taskId: Id;
  /** refs/vibeboard/tasks/<task>/<n> — parent is the worktree HEAD, so ancestry is kept. */
  ref: string;
  sha: string;
  tree: string;
  label: string;
  summary: string;
  /** Who made it: the agent's submit_iteration, or vibeboard at the end of a turn. */
  source: "agent" | "turn-end";
  shotIds: Id[];
  runIds: Id[];
  /** Screens whose shots got worse vs the fork (flows that failed or changed unexpectedly). */
  regressions: ScreenProblem[];
  /** Screens of the task's comments that this try did not capture, with why. */
  missing: ScreenProblem[];
  model: ModelSelection | null;
  /** How many commits the target branch has gained since the fork, at creation. */
  behindBy: number;
  createdAt: ISODate;
  seenAt: ISODate | null;
}

export interface ApplyFile {
  path: string;
  kind: FileChangeKind;
  additions: number | null;
  deletions: number | null;
  /** untracked: was untracked when snapshotted · outside-inputs: not under the app's inputs · large: over the size cap · user-wip: from the user's own uncommitted state at fork time */
  flags: ("untracked" | "outside-inputs" | "large" | "user-wip")[];
  /** Ticked by default (false for user-wip, large). */
  selected: boolean;
}

/** What Apply would do, computed in memory (nothing touched): shown in the Apply dialog. */
export interface ApplyPlan {
  taskId: Id;
  iteration: number;
  target: string;
  targetSha: string;
  /** The merge base used: the fork, or git's merge base when the agent merged newer target commits. */
  base: string;
  baseKind: "fork" | "merge-base";
  conflicts: string[];
  /** The conflicts on files that were the owner's uncommitted changes when the thread forked (for example a
   *  vibeboard.config.json that Add project wrote and nobody committed): committing them in the checkout clears these. */
  wipConflicts: string[];
  files: ApplyFile[];
  /** The merged tree differs from the try's tree: affected flows must be verified first. */
  needsVerify: boolean;
  /** Commits on origin/<target>..C other than C itself (the user's unpushed work). */
  unpushed: CommitRef[];
  /** The repo has a remote named origin (a cloned template keeps its source as `upstream`): pushing is possible. */
  hasOrigin: boolean;
  /** The worktree that has the target checked out, if any (landing fast-forwards there). */
  landingCheckout: string | null;
  regressions: ScreenProblem[];
}

export type ApplyStep = "planned" | "verified" | "landed" | "pushed" | "settled" | "resolved" | "cleaned" | "failed";

export interface ApplyJournal {
  id: Id;
  taskId: Id;
  iteration: number;
  mode: "merge" | "pr";
  target: string;
  targetOld: string;
  commit: string | null;
  files: string[];
  push: boolean;
  step: ApplyStep;
  error: string | null;
  createdAt: ISODate;
  updatedAt: ISODate;
}

export interface PullRequestInfo {
  url: string;
  number: number;
  state: "open" | "closed" | "merged";
  checks: string | null;
}

export interface Task {
  id: Id;
  projectId: Id;
  kind: TaskKind;
  number: number;
  /** The comments this task answers (1..N; empty for explore / new-flow). */
  commentIds: Id[];
  flowId: string | null;
  title: string;
  threadId: string | null;
  thread: ThreadInfo | null;
  mode: "worktree" | "root";
  /** refs/vibeboard/tasks/<task>/fork: commit-tree of the commented shot's tree on its head. */
  forkRef: string | null;
  forkSha: string | null;
  /** The branch the commented shot came from; Apply lands here. */
  targetBranch: string;
  /** The task's own branch in its worktree (vibeboard/<screen>-<n>). */
  branch: string | null;
  worktreePath: string | null;
  /** Worktree setup (install, copied env files) done for this worktree. */
  setupAt: ISODate | null;
  state: TaskState;
  error: string | null;
  model: ModelSelection | null;
  /** The runtime mode the task launched with (or was switched to); null = T3's default. */
  runtimeMode: RuntimeMode | null;
  iterations: Iteration[];
  appliedIteration: number | null;
  appliedCommit: string | null;
  apply: ApplyJournal | null;
  pr: PullRequestInfo | null;
  /** What the task was started with from the task bar (empty for the other kinds). */
  context: TaskContextRef[];
  /** The page it was launched for (explore: the base page; work: its work page); null = none. */
  pageId: Id | null;
  /** Explore: new screens it may capture (screens with no current shot on the page at launch); null = no budget. */
  budget: number | null;
  /** Explore: new screens its proposed lanes capture so far. */
  budgetUsed: number;
  heal: TaskHeal | null;
  tableId: Id | null;
  /** The thread's one live line (queued, preparing, capturing, working...); computed, absent for guests. */
  station?: TaskStation | null;
  createdAt: ISODate;
  updatedAt: ISODate;
}

export interface ThreadMessage {
  id: string;
  role: "user" | "assistant" | "system";
  text: string;
  createdAt: ISODate;
  streaming: boolean;
}

// ---------------------------------------------------------------- pages (the boards in the project nav)

/** explore: one board per environment branch (the base page is the project's base branch) · work: one per issue, PR or task. */
export type PageKind = "explore" | "work";

/**
 * Addresses a page: its id, or its kind and slug (what the web URL has). In API paths (`/pages/:page`)
 * the second form is written `<kind>:<slug>`, e.g. `explore:main`, `work:pr-2035`.
 */
export type PageRef = Id | { kind: PageKind; slug: string };

/** What a work page shows: these screens plus the screens of these flows (the explore board narrowed). */
export interface PageScope {
  screens: string[];
  flows: string[];
  reason: string | null;
  /** Who set it last; null = never set. */
  by: "owner" | "agent" | "auto" | null;
}

/** PUT /pages/:page/scope and the set_board_scope tool: replace, add to or remove from the scope. */
export interface PageScopeInput {
  screens?: string[];
  flows?: string[];
  reason?: string | null;
  mode: "set" | "add" | "remove";
}

export interface IssueRef {
  number: number;
  url: string;
  title: string;
  state: "open" | "closed";
}

/** Derived from the page's task, PR and issue: active, or done (the nav's "Done" group). settled: the owner marked it done. */
export type PageStatus = "active" | "applied" | "merged" | "discarded" | "closed" | "settled";

export interface Page {
  id: Id;
  projectId: Id;
  kind: PageKind;
  /** URL segment, unique per project and kind: explore → environment id ("main", "staging"); work → "pr-2035", "issue-1902", "task-7"… */
  slug: string;
  title: string;
  /** explore: the branch shown · work: the change's branch (task branch or PR head), null until known. Guests: null. */
  branch: string | null;
  /** explore: the project's base-branch page (the main checkout's working board). */
  base: boolean;
  /** explore: a production environment: flows only sign in and look. */
  production: boolean;
  /** explore: deployed URL (informational link). */
  url: string | null;
  /** explore: new screens one Explore may capture (default 20). */
  budget: number;
  /** work: the explore page "before" comes from; null = the base page. */
  basePageId: Id | null;
  issue: IssueRef | null;
  pr: PullRequestInfo | null;
  /** work: T3 tasks attached, oldest first. Guests: empty. */
  taskIds: Id[];
  scope: PageScope;
  /** explore: apps (board sections) hidden on this page, e.g. an app moved to its own work page. */
  hiddenApps: string[];
  status: PageStatus;
  /** Owner only (null for guests): the vibeboard worktree this page captures from (a worktree page: the owner's own). */
  checkout: string | null;
  /**
   * explore: bound to the owner's own worktree at `checkout`, captured as it is (uncommitted edits included); never
   * moved or deleted by vibeboard, its branch follows the worktree's. Guests: false.
   */
  worktree: boolean;
  stats: { screens: number; captured: number; frontier: number; openComments: number };
  order: number;
  createdAt: ISODate;
  updatedAt: ISODate;
  archivedAt: ISODate | null;
  /** work: the owner marked the page settled (done) by hand, whatever its task, PR or issue say; null = not settled. */
  settledAt: ISODate | null;
}

export interface PageInput {
  kind: PageKind;
  title?: string;
  slug?: string;
  branch?: string | null;
  production?: boolean;
  url?: string | null;
  budget?: number;
  /** work: create from a PR / issue (number or URL) or an existing task. */
  pr?: string | number | null;
  issue?: string | number | null;
  taskId?: Id | null;
  /** work + kind "new": launch an `ask` task with this text bound to the page. */
  ask?: string | null;
  /** work: turn an app (board section, e.g. "issue-1902") into a work page: its flows become the scope and it is hidden on explore pages. */
  fromApp?: string | null;
  scope?: Partial<Pick<PageScope, "screens" | "flows" | "reason">>;
  /**
   * explore, owner only: the absolute path of one of the owner's own worktrees of the project; its worktree page is
   * found (brought back from the archive) or created. `branch` does not apply.
   */
  worktree?: string | null;
}

/** PATCH /pages/:page: what the owner may change on a page. */
export type PagePatch = Partial<Pick<Page, "title" | "branch" | "production" | "url" | "budget" | "order" | "archivedAt" | "settledAt" | "hiddenApps">>;

export type FrontierSource = "init" | "agent" | "link" | "owner";
/** captured is derived on read: the item's screen (or a screen with its route) has a pick on the page. */
export type FrontierState = "open" | "queued" | "captured" | "dismissed";

/** A page or route of an explore page that is known but not captured yet ("Not explored yet"). */
export interface FrontierItem {
  id: Id;
  projectId: Id;
  pageId: Id;
  app: string;
  /** Role id, "public" when signed out. */
  role: string;
  /** Normalized path ("/settings/:id"). */
  route: string;
  title: string;
  reason: string | null;
  /** Higher first (0..100). */
  priority: number;
  source: FrontierSource;
  fromScreen: string | null;
  /** The screen it is expected to become, when known. */
  screenId: string | null;
  state: FrontierState;
  /** The explore task that took it (queued). */
  taskId: Id | null;
  createdAt: ISODate;
  updatedAt: ISODate;
}

export interface FrontierInput {
  app?: string;
  role?: string;
  route: string;
  title?: string;
  reason?: string;
  priority?: number;
  fromScreen?: string;
  /** The screen id it would be captured as, when the reporter knows it. */
  screen?: string;
}

// ---------------------------------------------------------------- project setup

export interface SetupRole {
  /** ACCOUNT_ID, or "public" for signed-out. */
  id: string;
  title: string;
  description: string;
  public: boolean;
  apps: string[];
  /** Where this role lands after sign-in ("/dashboard"). */
  home: string | null;
  /** How to sign in (never credentials): "email + password at /auth/login", "magic link — not automatable". Guests: null. */
  signIn: string | null;
  /** Where test accounts come from: "prisma/seed.ts creates admin1-acme@example.com". Guests: null. */
  accountHint: string | null;
}

export interface SetupEnvironment {
  /** Page slug: lower-case id ("main", "staging", "production"). */
  id: string;
  title: string;
  branch: string;
  production: boolean;
  url: string | null;
}

export interface SetupRoute {
  app: string;
  role: string;
  route: string;
  title: string;
  priority: number;
}

export interface SetupProposal {
  summary: string;
  roles: SetupRole[];
  environments: SetupEnvironment[];
  routes: SetupRoute[];
  /** Things every agent should know (→ project memory on confirm). */
  notes: string[];
  /** The app runs against production data: flows may only sign in and look. */
  productionData: boolean;
  taskId: Id | null;
  submittedAt: ISODate;
}

/** What the init task's agent submits (submit_setup, or POST /setup/proposal from the CLI). */
export type SetupProposalInput = Omit<SetupProposal, "taskId" | "submittedAt">;

export type SetupState = "new" | "initializing" | "proposed" | "ready";

/** `<home>/projects/<id>/setup.json` (never in the repo). Projects without one get a synthesized "ready" setup. */
export interface ProjectSetup {
  projectId: Id;
  state: SetupState;
  initTaskId: Id | null;
  proposal: SetupProposal | null;
  roles: SetupRole[];
  environments: SetupEnvironment[];
  budget: number;
  /**
   * The app's data is production data: every prompt says "only sign in and look", element maps keep less
   * text, and the first explore is not started by default.
   */
  productionData: boolean;
  /**
   * CSS selectors hidden in this machine's captures ("Hide in captures" on the board): added to the config's
   * capture.hide, never written into the repo's vibeboard.config.json.
   */
  captureHide?: string[];
  /** Fresh test accounts for sign-up and onboarding flows (Setup → Sign-ins); missing: off. */
  signUp?: SignUpSetting;
  /** Get started checklist memory (skipped steps, whether the strip applies). */
  onboarding?: OnboardingMemo;
  confirmedAt: ISODate | null;
  updatedAt: ISODate;
}

/** Each run gets its own plus-address (`<localPart>+r7k2@<domain>`) when enabled. */
export interface SignUpSetting {
  enabled: boolean;
  domain: string;
  localPart: string;
  /** after-run: delete the run's accounts with localEnv.cleanup; manual: only "Clean up now". */
  cleanup: "after-run" | "manual";
}

/** PATCH /setup: what the owner may change by hand. */
export type SetupPatch = Partial<Pick<ProjectSetup, "roles" | "environments" | "budget" | "productionData" | "signUp">>;

export interface SetupConfirm {
  roles: SetupRole[];
  environments: SetupEnvironment[];
  budget: number;
  productionData?: boolean;
  /** Proposal routes to seed the base page's frontier with (default: all). */
  routes?: SetupRoute[];
  notes?: string[];
  /** Launch the first explore on the base page (default true; false with production data). */
  explore?: boolean;
}

// ---------------------------------------------------------------- element maps (web shots)

/** One element of a shot's element map (document CSS px). */
export interface MapElement {
  i: number;
  tag: string;
  role: string | null;
  name: string | null;
  text: string | null;
  testId: string | null;
  selector: string;
  /** [x, y, w, h] in document CSS px. */
  box: [number, number, number, number];
  parent: number | null;
  /** React component chain, innermost first (legacy: maps with a component table have the whole chain there). */
  component: string[];
  /** Where it was written ("src/app/page.tsx:12"); inside a library component, where the app used that component. */
  source: string | null;
  /** Index into ElementMap.styles. */
  style: number | null;
  /** Index into ElementMap.components: the innermost component instance that rendered it (its JSX is there). */
  c?: number | null;
  /** Index into ElementMap.components: the nearest component instance it is inside (a child passed to a Card is inside it). */
  p?: number | null;
}

/** One React component instance of an element map; `owner` and `parent` are indices before its own. */
export interface MapComponent {
  /** displayName || name, through forwardRef, memo and lazy. */
  name: string;
  /** The instance that rendered it (React's owner). */
  owner: number | null;
  /** The nearest instance it is inside (fiber.return). */
  parent: number | null;
  /** Where it renders its JSX ("src/x.tsx:12:5", its own file). */
  at: string | null;
  /** Where its owner renders `<Name …/>` (the owner's file). */
  usedAt: string | null;
  /** Its code is under node_modules (or Vite's pre-bundled dependencies). */
  lib?: boolean;
  /** "Server" for a React Server Component (an owner with no fiber of its own). */
  env?: string | null;
  /** `at`/`usedAt` are generated-code positions the dev server's source maps did not map back. */
  approx?: boolean;
  /** Union of its host elements' boxes, [x, y, w, h] in document CSS px; null when none shows. */
  box?: [number, number, number, number] | null;
}

/** A scroll container of a shot that holds more than the shot shows (a drawer, a wide table). */
export interface MapScroller {
  /** Its visible part, [x, y, w, h] in the screenshot's CSS px. */
  box: [number, number, number, number];
  /** CSS selector. */
  selector: string;
  /** CSS px it scrolls further down / to the right than shown. */
  down: number;
  right: number;
}

/**
 * `<home>/projects/<id>/maps/<hash>.json`, stored next to a web screenshot. Guests get it without source, component, styles and
 * aria, and without the component table (guestMap is an allow-list). v2 (the shot runtime's capture()) adds scrollers, hidden,
 * cut and fold; v1 maps have none of them. Newer v2 maps of React dev builds add `components`, `react` and per element `c`/`p`.
 */
export interface ElementMap {
  v: 1 | 2;
  /** Path only (no query or hash). */
  url: string;
  title: string;
  /** The browser's viewport in CSS px: the project's, also when the page's main scroller was unrolled for the shot. */
  viewport: { w: number; h: number };
  /** The screenshot's size in CSS px (its pixels / dpr): the document's, cut at the full-page cap. */
  page: { w: number; h: number };
  dpr: number;
  elements: MapElement[];
  styles: Record<string, string>[];
  /** Same-origin link paths found on the page. */
  links: string[];
  /** Playwright's aria snapshot, when the version has it. */
  aria: string | null;
  /** Scroll containers that hold more than shown (the page's main scroller is unrolled into the shot instead). */
  scrollers?: MapScroller[];
  /** Elements hidden in the capture (dev overlays, capture.hide): how many, and the selectors that matched. null: not known. */
  hidden?: { count: number; selectors: string[] } | null;
  /** The page's full height in CSS px when the shot was cut at the full-page cap; null when it shows the whole page. */
  cut?: number | null;
  /** Height of the first screen in CSS px (as a user saw it, fixed elements included; below it they are left out); null for viewport shots. */
  fold?: number | null;
  /** The React it saw: a dev build (owners and sources) or production (no component table), 18 or 19; null: no React. */
  react?: { dev: boolean; version: 18 | 19 | null } | null;
  /** The component instances on the screen (React dev builds; at most 3,000). */
  components?: MapComponent[];
}

/** What a comment is pinned to, built by the server from the stored map. Box in % of the shot. */
export interface ElementTarget {
  selector: string;
  tag: string;
  role: string | null;
  name: string | null;
  text: string | null;
  testId: string | null;
  component: string[];
  source: string | null;
  box: { x: number; y: number; w: number; h: number };
  styles: Record<string, string>;
  /** Owner only (never sent to guests): the comment is about this React component, picked from the element's chain. */
  about?: ComponentTarget | null;
}
/** What a comment draft names (CommentInput.target): an element of a stored map, optionally one of its components. */
export interface TargetRef {
  mapHash: string;
  element: number;
  /** An instance of the map's component table on the element's owner or enclosing chain. */
  component?: number | null;
  /** Maps without a table: the index into the element's `component` names (0 = innermost). */
  depth?: number | null;
  scope?: ComponentScope | null;
}
/** How a comment pins a component: one instance on the shot, or the component as a whole (every instance of its type). */
export type ComponentScope = "instance" | "type";
/** The React component a comment is about, built by the daemon from the stored element map (owner only). */
export interface ComponentTarget {
  name: string;
  /** "src/x/Card.tsx:42": where it renders its JSX (its own file), approximate; null when the map has no source. */
  source: string | null;
  /** It and its owners, innermost first (it first), each with its source when known. */
  chain: { name: string; source: string | null }[];
  /** Elements of the shot it renders (capped at 20), box in % of the shot. */
  instances: { element: number; selector: string; box: { x: number; y: number; w: number; h: number } }[];
  /** All of them, also past the cap. */
  instanceCount: number;
  scope: ComponentScope;
}

// ---------------------------------------------------------------- design system and board items (Part C)

/** How a file takes part in the design system. */
export type DesignFileKind = "tokens" | "tailwind" | "css" | "components" | "storybook";
export type DesignTokenGroup = "color" | "type" | "spacing" | "radius" | "shadow" | "other";

export interface DesignFile {
  path: string;
  kind: DesignFileKind;
}

/** A design token read from a source file (never evaluated). */
export interface DesignToken {
  name: string;
  value: string;
  group: DesignTokenGroup;
  file: string;
  line: number;
  /** Screens whose current shots show it (colours, font sizes and families); null when usage is not matched for its group. */
  screens: string[] | null;
}

/** A shared component file of the design system. */
export interface DesignComponent {
  name: string;
  file: string;
  /** A `*.stories.*` file names it. */
  story: boolean;
  /** Screens whose current element maps use it. */
  screens: string[];
}

/** Design-system files changed since the screens' current shots, and the screens they reach. */
export interface DesignChanges {
  files: { path: string; kind: DesignFileKind; precision: "component" | "app"; screens: string[] }[];
  /** Every screen reached, in board order. */
  screens: string[];
}

/** GET /api/p/:project/design-system (owner only). */
export interface DesignSystem {
  /** detected: heuristics · config: vibeboard.config.json designSystem (any key) · none: nothing found. */
  source: "detected" | "config" | "none";
  files: DesignFile[];
  tokens: DesignToken[];
  components: DesignComponent[];
  storybook: { dir: string; stories: number } | null;
  changes: DesignChanges;
  /** A cap was hit (files listed, tokens read or components): the lists are partial. */
  truncated: boolean;
}

/** "drawing" (a pen stroke) and "shape" (ellipse, rectangle, arrow, line) are annotations: drawn on the board, no text. */
export type BoardItemKind = "image" | "text" | "sticky" | "label" | "drawing" | "shape";
export const BOARD_ITEM_KINDS: readonly BoardItemKind[] = ["image", "text", "sticky", "label", "drawing", "shape"];
export const ANNOTATION_KINDS: readonly BoardItemKind[] = ["drawing", "shape"];
export type BoardItemColor = "yellow" | "pink" | "green" | "blue" | "purple" | "gray" | "red" | "orange" | "ink";
/** The palette of text blocks, stickies and labels. */
export const BOARD_ITEM_COLORS: readonly BoardItemColor[] = ["yellow", "pink", "green", "blue", "purple", "gray"];
/** The ink of annotations ("ink" is the theme's text colour). */
export const BOARD_INK_COLORS: readonly BoardItemColor[] = ["red", "orange", "yellow", "green", "blue", "pink", "ink"];
export type BoardShape = "ellipse" | "rect" | "arrow" | "line";
export const BOARD_SHAPES: readonly BoardShape[] = ["ellipse", "rect", "arrow", "line"];

/** What an annotation draws in its item's box. */
export interface BoardItemData {
  /** Stroke width in board px. */
  stroke: number;
  /** Shape items: what is drawn. */
  shape?: BoardShape;
  /**
   * Each [x, y] in 0..1 of the item's box. Drawings: the pen's stroke (2 or more points); shapes: two points, [from, to]
   * of an arrow or line, opposite corners of an ellipse's or rectangle's bounds.
   */
  points: [number, number][];
}

/** Something the owner put on the whiteboard: an image, a text block, a sticky, a label or an annotation. Board px. */
export interface BoardItem {
  id: Id;
  kind: BoardItemKind;
  x: number;
  y: number;
  w: number;
  h: number;
  text: string;
  color: BoardItemColor;
  /** Image items: the uploaded image (a comment attachment of the project). */
  attachment: Attachment | null;
  /** Drawing and shape items: what they draw (the daemon sends null for the other kinds). */
  data?: BoardItemData | null;
  createdAt: ISODate;
  updatedAt: ISODate;
}

// ---------------------------------------------------------------- work pages: PR, issue, git, files

export type PrAction = "merge" | "ready" | "update-branch" | "close";

export interface PrDetail {
  number: number;
  url: string;
  title: string;
  state: "open" | "closed" | "merged";
  draft: boolean;
  headBranch: string | null;
  baseBranch: string | null;
  checks: { state: "passing" | "failing" | "pending" | null; items: { name: string; status: string; url: string | null }[] };
  reviewDecision: string | null;
  mergeable: string | null;
  additions: number | null;
  deletions: number | null;
  changedFiles: number | null;
  /** Where it came from: T3's PR service or the gh CLI. */
  source: "t3" | "gh";
  /** "Merge PR on GitHub" is possible (T3 with source-control:write, or gh). */
  canMerge: boolean;
}

export interface IssueInfo extends IssueRef {
  body: string;
  labels: string[];
  assignees: string[];
  author: string | null;
  updatedAt: ISODate | null;
}

/**
 * A page's git actions. fetch: fetch the page's branch · update: the page worktree to the new tip (task
 * pages: the rebase prompt) · stash / unstash: a vibeboard stash of the task worktree (refs/vibeboard/pages/<page>/stash/<n>,
 * never `git stash`) · ff-base: fast-forward the local base branch after a merge on GitHub.
 */
export type PageGitAction = "fetch" | "update" | "stash" | "unstash" | "ff-base";

export interface PageGitInfo {
  /** The checkout the page's git actions run in (task worktree or page worktree); null = none yet. */
  checkout: string | null;
  owner: "task" | "page" | null;
  branch: string | null;
  head: string | null;
  base: string;
  ahead: number;
  behind: number;
  /** Commits origin/<base> has that the local base branch does not (after "Merge PR on GitHub"). */
  baseBehindRemote: number;
  dirty: ChangedFile[];
  /** vibeboard stashes of this page only (refs/vibeboard/pages/<page>/stash/*), newest first. */
  stashes: { ref: string; message: string; createdAt: ISODate | null }[];
  threadWorking: boolean;
  canStash: boolean;
}

/** GET /pages/:page/git/graph: the page's commit graph, lazygit-style: the working tree on top, then commits newest first. */
export interface GitGraph {
  /** Where it was read: the page's checkout (task or page worktree; the main checkout for the base page); null = read from a ref. */
  checkout: string | null;
  branch: string | null;
  head: string | null;
  /** The branch's upstream ("origin/fix/x"); null when it has none. */
  upstream: string | null;
  /** Commits on HEAD not on the upstream (to push), and on the upstream not on HEAD (to pull). 0 without an upstream. */
  ahead: number;
  behind: number;
  /** The base branch the page compares with. */
  base: string;
  /** Uncommitted work (staged, unstaged, untracked); null when there is no checkout. */
  working: ChangedFile[] | null;
  rows: GitGraphRow[];
  /** More commits exist beyond the limit. */
  hasMore: boolean;
}

export type GitRefKind = "head" | "branch" | "remote" | "tag" | "base";

/** One commit row of the graph. Lanes are columns, 0 = leftmost; the server lays them out. */
export interface GitGraphRow {
  sha: string;
  parents: string[];
  subject: string;
  author: string;
  date: ISODate;
  /** Decorations: HEAD, local branches, origin/* branches, tags; the page's base branch has kind "base". */
  refs: { name: string; kind: GitRefKind }[];
  /** local: on no remote yet (not pushed) · pushed: on a remote-tracking branch. */
  state: "local" | "pushed";
  /** The column of this commit's dot. */
  lane: number;
  /** Columns with a line coming into this row from the row above. */
  up: number[];
  /** Lines leaving this row toward the row below: from a column here to a column on the next row. */
  down: { from: number; to: number }[];
}

/** GET /pages/:page/git/commit?sha=: one commit of the page's graph and the files it changed (where: "committed"). */
export interface GitCommitDetail {
  sha: string;
  parents: string[];
  subject: string;
  body: string;
  author: string;
  date: ISODate;
  state: "local" | "pushed";
  files: ChangedFile[];
}

/** GET /pages/:page/files: what the change touches, base...head. */
export interface PageFiles {
  base: string;
  head: string;
  files: ChangedFile[];
}

export interface FileDiff {
  path: string;
  /** Unified diff text ("" for binary files). */
  diff: string;
  binary: boolean;
}

/** GET /pages/:page/tree?path=: one directory of the page's head (git ls-tree). */
export interface PageTree {
  ref: string;
  entries: { path: string; type: "file" | "dir"; size: number | null }[];
}

/** GET /pages/:page/file?path=: a file at the page's head, capped at 512 KB. */
export interface FileContent {
  path: string;
  content: string;
  binary: boolean;
  truncated: boolean;
}

/** A language hint for the code viewer, from the file's extension; "plain" when there is none. */
export type CodeLanguage =
  | "typescript"
  | "tsx"
  | "javascript"
  | "jsx"
  | "css"
  | "scss"
  | "less"
  | "json"
  | "html"
  | "xml"
  | "vue"
  | "svelte"
  | "markdown"
  | "mdx"
  | "yaml"
  | "toml"
  | "shell"
  | "python"
  | "ruby"
  | "go"
  | "rust"
  | "swift"
  | "kotlin"
  | "java"
  | "sql"
  | "graphql"
  | "plain";

/**
 * GET /pages/:page/code?path=: a file of the page's checkout as it is on disk, uncommitted edits included (a page
 * without a checkout: at its head). Owner only: code and paths.
 */
export interface CodeFile {
  path: string;
  /** UTF-8 text, "" for a binary file; cut at 512 KB (truncated). */
  content: string;
  /** sha-256 (hex) of the bytes read: a save names it as its `base`. */
  hash: string;
  /** Bytes on disk (the whole file, also when truncated). */
  size: number;
  binary: boolean;
  truncated: boolean;
  exists: true;
  /** It may be saved here: a writable checkout, a text file of at most 512 KB, no symlink on its path. */
  writable: boolean;
  /** Why it may not be, as a sentence that says what to do instead; null when writable. */
  reason: string | null;
  language: CodeLanguage;
  checkout: { kind: WorkCheckoutKind; label: string };
}

/** Which screens a saved file touches: element-map sources, route, flow, every screen of the app, or none found. */
export type CodePrecision = "component" | "route" | "flow" | "app" | "none";

/** PUT /pages/:page/code: the file saved, the screens it touches and the captures queued for them. */
export interface CodeSaved {
  path: string;
  /** sha-256 of the bytes written: the `base` of the next save. */
  hash: string;
  size: number;
  /** base null made the file. */
  created: boolean;
  /** board.scopeFor of the file (canonical screen ids); [] with precision "none". */
  screens: string[];
  precision: CodePrecision;
  /** Captures queued by settings git.recaptureOnSave (or a queued one that takes this save too); [] otherwise. */
  runIds: Id[];
  /** Why nothing was queued although recaptureOnSave is on (no runnable flow takes the screens, the runner refused); null otherwise. */
  recaptureError: string | null;
  /** A capture is under way on this checkout: it will be marked tainted. */
  tainting: boolean;
}

/** `details` of a save's 409 file_changed: the file's hash on disk now, null when it is gone. */
export interface CodeConflict {
  hash: string | null;
}

/** GET /pages/:page/code/find?name=: a definition of a component in the page's checkout (git grep). */
export interface CodeHit {
  path: string;
  line: number;
  /** The line, trimmed (at most 240 characters). */
  text: string;
  /** export: `export default Name` or `export { Name }`, a re-export rather than the definition. */
  kind: "function" | "class" | "const" | "export";
}

/** GET /pages/:page/code/locate: an element map's site refined for opening. */
export interface CodeLocation {
  path: string;
  line: number;
  /** The line was found in the file (the definition, the JSX tag) or the site was exact already; false: the given line, unconfirmed. */
  exact: boolean;
}

/** A branch for the setup's branch picker (T3 vcs.listRefs, else local git). */
export interface GitRefInfo {
  name: string;
  current: boolean;
  isRemote: boolean;
}

// ---------------------------------------------------------------- prompts

export type PromptName = "comment" | "reply" | "ask" | "explore" | "new-flow" | "split-flow" | "merge-roles" | "fix-flow" | "regression" | "rebase" | "capture-failed" | "heal" | "init" | "seed" | "question" | "design" | "build";
export const PROMPT_NAMES: readonly PromptName[] = ["comment", "reply", "ask", "explore", "new-flow", "split-flow", "merge-roles", "fix-flow", "regression", "rebase", "capture-failed", "heal", "init", "seed", "question", "design", "build"];
/** Prompts whose threads always run approval-required in the main checkout (a question, a design thread): they take no runtime mode. */
export const APPROVAL_ONLY_PROMPTS: readonly PromptName[] = ["question", "design"];
/** True when a thread of this kind always runs approval-required, whatever runtime mode was asked for. */
export const isApprovalOnly = (name: string): boolean => (APPROVAL_ONLY_PROMPTS as readonly string[]).includes(name);

export interface PromptVariable {
  name: string;
  description: string;
  example: string;
}

export interface PromptTemplate {
  name: PromptName;
  title: string;
  description: string;
  body: string;
  /** default: built in · machine: ~/.vibeboard settings · project: <repo>/.vibeboard/prompts/<name>.md */
  source: "default" | "machine" | "project";
  variables: PromptVariable[];
  /** Model (with variant options) to launch with; null = T3's default. */
  model: ModelSelection | null;
  /** Runtime mode to launch with; null = T3's default. */
  runtimeMode: RuntimeMode | null;
  updatedAt: ISODate | null;
}

// ---------------------------------------------------------------- sharing

export interface GuestLink {
  id: Id;
  name: string;
  projectIds: Id[];
  role: "comment" | "view";
  /** Only shown once at creation; afterwards the first 6 chars. */
  tokenPreview: string;
  url: string | null;
  createdAt: ISODate;
  expiresAt: ISODate | null;
  revokedAt: ISODate | null;
  lastSeenAt: ISODate | null;
}

export interface ShareStatus {
  tunnel: TunnelProvider;
  state: "off" | "starting" | "up" | "failed";
  publicUrl: string | null;
  error: string | null;
  available: TunnelProvider[];
}

export type TunnelProvider = "zrok" | "cloudflared" | "tailscale" | "none";

// ---------------------------------------------------------------- settings, viewer, notifications

export type RuntimeMode = "approval-required" | "auto-accept-edits" | "auto" | "full-access";

export interface Settings {
  t3: {
    baseUrl: string;
    /** null = T3's own default model. */
    defaultModel: ModelSelection | null;
    /** null = T3's own default runtime mode. */
    runtimeMode: RuntimeMode | null;
    /** worktree: each task in its own worktree (default) · root: in the main checkout. */
    taskMode: "worktree" | "root";
    /** Capture tries automatically when a task thread's turn ends with changes. */
    captureOnTurnEnd: boolean;
    /** Failed tasks heal on their own: vibeboard sends the `heal` prompt with the error (or relaunches). */
    autoHeal: boolean;
    /** Automatic heals per task before vibeboard stops and asks the owner. */
    maxHealAttempts: number;
    /** Turn-end captures: screen = only the asked screens, stopping after the last one (default) · app = every flow of a changed app. */
    captureScope: "screen" | "app";
  };
  git: {
    applyMode: "merge" | "pr" | "ask";
    pushPolicy: "ask" | "always" | "never";
    /** Hours after apply/discard before the task worktree is removed. */
    cleanupGraceHours: number;
    /** Days to keep refs/vibeboard/tasks/* of finished tasks. */
    keepTryRefsDays: number;
    autoRecaptureOnCommit: boolean;
    autoCaptureUncommitted: boolean;
    /** Show Push in the board's Git panel (never when pushPolicy is "never"; "ask" confirms first). */
    boardPush: boolean;
    /** After saving a file in the board's code editor, recapture the screens it affects. */
    recaptureOnSave: boolean;
  };
  tables: { idleMin: number; maxPerPlatform: Partial<Record<Platform, number>> };
  devServers: { idleMin: number; maxWarm: number };
  diff: { threshold: number; minChangedPercent: number };
  notifications: { browser: boolean; macos: boolean };
  share: { tunnel: TunnelProvider; zrokShareName: string | null; autoSendApproved: boolean };
  ui: { theme: "light" | "dark" | "system" };
  /** Open sessions (§9): minutes without activity before a held session ends on its own. */
  open: { idleMinutes: number };
  /**
   * Stations (src/shared/stations.ts): threads work in a project's warm checkouts instead of in a fresh worktree each.
   * `max`: how many a project may have (made as threads need them; vibeboard.config.json `worktree.stations`
   * overrides it). `autoPark`: when every station is taken, a thread that waits for the owner gives its station to
   * the next one (its work is kept). `keepStackWarm`: the project's local stack is started when a station needs it.
   */
  stations: { enabled: boolean; max: number; autoPark: boolean; keepStackWarm: boolean };
}

export interface Viewer {
  role: "owner" | "guest";
  name: string;
  guestId: Id | null;
  /** Projects this viewer may see. */
  projectIds: Id[] | "all";
  canComment: boolean;
}

export type NotificationKind =
  | "iteration"
  | "run-failed"
  | "guest-comment"
  | "needs-you"
  | "unexpected-change"
  | "applied"
  | "pr"
  | "task-failed";

export interface AppNotification {
  id: Id;
  projectId: Id | null;
  kind: NotificationKind;
  title: string;
  body: string;
  /** App route to open: /p/<slug>/board?screen=x&v=3 */
  link: string;
  createdAt: ISODate;
  readAt: ISODate | null;
}

// ---------------------------------------------------------------- live events (SSE /api/events)

export type VibeBoardEvent =
  | { type: "hello"; viewer: Viewer; seq: number; resumed?: boolean }
  | { type: "projects.changed" }
  | { type: "board.changed"; projectId: Id; reason: string }
  | { type: "comment.updated"; projectId: Id; comment: Comment }
  | { type: "comment.removed"; projectId: Id; commentId: Id }
  | { type: "task.updated"; projectId: Id; task: Task }
  | { type: "task.removed"; projectId: Id; taskId: Id }
  | { type: "task.message"; projectId: Id; taskId: Id; message: ThreadMessage }
  | { type: "run.updated"; projectId: Id; run: Run }
  | { type: "tables.updated"; view: TablesView }
  | { type: "git.changed"; projectId: Id; git: GitState }
  | { type: "t3.status"; status: T3Status }
  | { type: "t3.catalog"; catalog: ModelCatalog }
  | { type: "notification"; notification: AppNotification }
  | { type: "share.status"; status: ShareStatus }
  | { type: "settings.changed"; settings: Settings }
  /** A page of the project was added, changed or removed (refetch the list; page boards follow board.changed). */
  | { type: "pages.changed"; projectId: Id }
  | { type: "frontier.changed"; projectId: Id; pageId: Id }
  /** The project's board items were added, moved, edited or removed (refetch the list: the event carries no content). */
  | { type: "board.items.changed"; projectId: Id }
  /** Owner only. */
  | { type: "setup.changed"; projectId: Id; setup: ProjectSetup }
  /** The project's local stack changed (up, down, adopt) or its poll saw a change; refetch the stack. */
  | { type: "localenv.changed"; projectId: Id }
  /** Owner only: a station of the project changed (a thread moved in or out, it is being made ready); refetch the stations. */
  | { type: "stations.changed"; projectId: Id }
  /** Owner only: a repository being cloned for Add project got further. */
  | { type: "clone.progress"; clone: CloneState }
  /** Design canvas frames were written or deleted (src/shared/design.ts): refetch the frames whose version moved. */
  | DesignChangedEvent;

/** Error body of every failed API call. */
export interface ApiError {
  error: string;
  code?: string;
}
