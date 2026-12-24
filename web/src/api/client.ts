// The HTTP API, typed. This file is the contract between the daemon's routes and the
// web app: every route a module registers must match a function here (path, method,
// body, result). Paths are relative to the daemon origin.
import type { VibeBoardConfig } from "../../../src/shared/config";
import type { SeedStatus } from "../../../src/shared/seed";
import type { LocalEnvStatus } from "../../../src/shared/localenv";
import type { AppTemplate, CloneResult, CloneState } from "../../../src/shared/templates";
import type { DesignBatchBody, DesignBatchResult, DesignBuildBody, DesignDoc, DesignFrame, DesignFrameInput, DesignGenerateBody, DesignImportBody, DesignPutBody } from "../../../src/shared/design";
import type {
  Account,
  MemoryNote,
  Annotation,
  AppNotification,
  Approval,
  Attachment,
  Board,
  BoardItem,
  BoardItemColor,
  BoardItemData,
  BoardItemKind,
  BranchList,
  CheckoutStatus,
  CodeFile,
  CodeHit,
  CodeLocation,
  CodeSaved,
  DesignSystem,
  GitCommitDetail,
  GitGraph,
  BranchInfo,
  Comment,
  CommitMessage,
  CommitRef,
  DiffSide,
  DiscardSide,
  DiscardUndo,
  ElementMap,
  FileContent,
  FileDiff,
  Flow,
  FrontierInput,
  FrontierItem,
  FrontierState,
  GitActionResult,
  GitRefInfo,
  GitState,
  GuestLink,
  Id,
  IssueInfo,
  ModelCatalog,
  ModelSelection,
  Page,
  PageFiles,
  PageGitAction,
  PageGitInfo,
  PageInput,
  PagePatch,
  PageRef,
  PageScopeInput,
  PageTree,
  PrAction,
  PrDetail,
  Project,
  ProjectSetup,
  ProjectSummary,
  PromptName,
  PromptTemplate,
  Reply,
  Run,
  Settings,
  SetupConfirm,
  SetupPatch,
  SetupProposalInput,
  ShareStatus,
  Shot,
  StashEntry,
  SubmoduleEntry,
  WorktreeAdded,
  WorktreeEntry,
  ApplyPlan,
  Platform,
  RuntimeMode,
  ScreenDetail,
  TablesView,
  Task,
  TaskContextRef,
  TaskKind,
  T3Status,
  ThreadInfo,
  ThreadMessage,
  Viewer,
  WorkingDiff,
  WorkingStatus,
  TargetRef,
  RoleMerge,
} from "../../../src/shared/types";

export class ApiError extends Error {
  status: number;
  code: string | undefined;
  /** What the daemon sent beside the message (e.g. a save's 409 file_changed: CodeConflict). */
  details: Record<string, unknown> | undefined;
  constructor(status: number, message: string, code?: string, details?: Record<string, unknown>) {
    super(message);
    this.status = status;
    this.code = code;
    this.details = details;
  }
}

export async function request<T>(method: string, path: string, body?: unknown, init?: RequestInit): Promise<T> {
  const headers: Record<string, string> = {};
  let payload: BodyInit | undefined;
  if (body instanceof Blob || body instanceof ArrayBuffer) payload = body as BodyInit;
  else if (body !== undefined) {
    headers["content-type"] = "application/json";
    payload = JSON.stringify(body);
  }
  const res = await fetch(path, { method, headers: { ...headers, ...(init?.headers as Record<string, string>) }, body: payload, credentials: "same-origin", signal: init?.signal });
  const text = await res.text();
  const data = text ? safeJson(text) : null;
  if (!res.ok) {
    const err = data as { error?: string; code?: string; details?: Record<string, unknown> } | null;
    throw new ApiError(res.status, err?.error ?? `${method} ${path} failed (${res.status})`, err?.code, err?.details ?? extraFields(err));
  }
  return data as T;
}

/** An error body's fields beside error and code (e.g. a design 409's `current`), or undefined when there are none. */
function extraFields(err: Record<string, unknown> | null): Record<string, unknown> | undefined {
  if (!err || typeof err !== "object" || Array.isArray(err)) return undefined;
  const { error: _e, code: _c, ...rest } = err;
  return Object.keys(rest).length ? rest : undefined;
}

function safeJson(text: string): unknown {
  try {
    return JSON.parse(text);
  } catch {
    return text;
  }
}

export const enc = encodeURIComponent;
export const qs = (params: Record<string, string | number | boolean | null | undefined>): string => {
  const q = new URLSearchParams();
  for (const [k, v] of Object.entries(params)) if (v !== undefined && v !== null && v !== "") q.set(k, String(v));
  const s = q.toString();
  return s ? `?${s}` : "";
};
const p = (project: string): string => `/api/p/${enc(project)}`;

/** A page as written in API paths and ?page=: its id, or `<kind>:<slug>` (src/pages/ref.ts reads it). */
export const pageParam = (page: PageRef): string => (typeof page === "string" ? page : `${page.kind}:${page.slug}`);
const pg = (project: string, page: PageRef): string => `${p(project)}/pages/${enc(pageParam(page))}`;

export type SendTarget =
  | { kind: "new"; model?: ModelSelection | null; runtimeMode?: RuntimeMode | null }
  | { kind: "task"; taskId: Id }
  | { kind: "thread"; threadId: string };

export interface CommentDraft {
  screenId?: string | null;
  shotId?: Id | null;
  x: number;
  y: number;
  text: string;
  annotations?: Annotation[];
  attachmentIds?: Id[];
  /** The element picked on the shot's element map (and optionally one of its components, owner only); the server builds the comment's ElementTarget from it. */
  target?: TargetRef | null;
}

/** Launch args of a task from the board (kind is never "comment": comments go through sendComment). */
export interface LaunchTaskInput {
  kind: Exclude<TaskKind, "comment">;
  text?: string;
  flowId?: string;
  shotId?: Id;
  model?: ModelSelection | null;
  runtimeMode?: RuntimeMode | null;
  context?: TaskContextRef[];
  attachmentIds?: Id[];
  /** The page it is launched for (explore: the base page). */
  pageId?: Id;
  /** Explore: new screens it may capture. */
  budget?: number;
  /** Explore: only these sign-in roles. */
  roles?: string[];
  /** Explore: frontier items to capture first. */
  frontierIds?: Id[];
  /** merge-roles: the screens to fold into one with role variants (one of GET role-merges). */
  merge?: RoleMerge;
}

/** Which copy of a screen to open (§9): the page it is shown on, the side of a work page, or a given flow. */
export interface OpenScreenInput {
  page?: PageRef;
  side?: "before" | "after";
  flowId?: string;
  /** A Playwright app's capture device (default: its primary). */
  device?: string;
  /** The role to open it as (default: the screen's primary role). */
  role?: string;
}

export const api = {
  // ---------------------------------------------------------------- platform
  health: () => request<{ ok: true; version: string }>("GET", "/api/health"),
  me: () => request<Viewer>("GET", "/api/me"),
  unlockOwner: (passcode: string) => request<{ ok: true }>("POST", "/api/owner/unlock", { passcode }),
  lockOwner: () => request<{ ok: true }>("DELETE", "/api/owner/session"),
  setPasscode: (passcode: string) => request<{ ok: true }>("POST", "/api/owner/passcode", { passcode }),
  settings: () => request<Settings>("GET", "/api/settings"),
  updateSettings: (patch: unknown) => request<Settings>("PATCH", "/api/settings", patch),
  notifications: (unreadOnly = false) => request<AppNotification[]>("GET", `/api/notifications${qs({ unread: unreadOnly ? 1 : undefined })}`),
  markNotificationsRead: (ids: Id[] | "all") => request<{ ok: true }>("POST", "/api/notifications/read", { ids }),
  share: () => request<ShareStatus>("GET", "/api/share"),
  startShare: () => request<ShareStatus>("POST", "/api/share/start"),
  stopShare: () => request<ShareStatus>("POST", "/api/share/stop"),
  guests: () => request<GuestLink[]>("GET", "/api/guests"),
  createGuest: (input: { name: string; projectIds: Id[]; role: "comment" | "view"; expiresInDays?: number | null }) => request<GuestLink>("POST", "/api/guests", input),
  revokeGuest: (id: Id) => request<{ ok: true }>("DELETE", `/api/guests/${enc(id)}`),
  mcpInfo: () => request<{ stdioCommand: string; httpUrl: string; token: string | null; installed: { client: string; path: string; present: boolean }[] }>("GET", "/api/mcp/info"),
  installMcp: (client: "claude-code" | "codex" | "claude-desktop", projectId?: Id) => request<{ ok: true; path: string }>("POST", "/api/mcp/install", { client, projectId }),

  // ---------------------------------------------------------------- projects, board, git
  projects: () => request<ProjectSummary[]>("GET", "/api/projects"),
  addProject: (input: { root: string; name?: string; config?: VibeBoardConfig; commitConfig?: boolean }) => request<Project>("POST", "/api/projects", input),
  /** What Add project starts with: the templates, the folder clones go into by default, the clones under way. */
  templates: () => request<{ templates: AppTemplate[]; cloneParent: string; cloning: CloneState[] }>("GET", "/api/templates"),
  /** Answers when the clone is whole; asking for one that is under way waits for it. */
  cloneRepo: (repo: string, parent?: string) => request<CloneResult>("POST", "/api/projects/clone", { repo, parent }),
  cancelClone: (repo: string, parent?: string) => request<{ cancelled: boolean }>("POST", "/api/projects/clone/cancel", { repo, parent }),
  detectProject: (root: string) => request<{ root: string; config: VibeBoardConfig; notes: string[] }>("POST", "/api/projects/detect", { root }),
  /** The bundled demo app as a project (made on first use; the same project after). */
  createDemo: () => request<Project>("POST", "/api/demo"),
  projectCandidates: () => request<{ t3ProjectId: string; title: string; root: string; icon: string | null }[]>("GET", "/api/projects/candidates"),
  project: (project: string) => request<ProjectSummary>("GET", p(project)),
  updateProject: (project: string, patch: Partial<Pick<Project, "name" | "icon" | "color" | "baseBranch">>) => request<Project>("PATCH", p(project), patch),
  removeProject: (project: string) => request<{ ok: true }>("DELETE", p(project)),
  config: (project: string) => request<{ config: VibeBoardConfig | null; path: string; error: string | null }>("GET", `${p(project)}/config`),
  saveConfig: (project: string, config: VibeBoardConfig) => request<{ ok: true }>("PUT", `${p(project)}/config`, config),
  /** Sign-in roles of the project (owner only): what is saved, never the password itself. */
  accounts: (project: string) => request<Account[]>("GET", `${p(project)}/accounts`),
  /** Add or update a role. `password` omitted keeps the saved one; "" removes it. */
  saveAccount: (project: string, role: string, patch: { title?: string; description?: string; apps?: string[]; email?: string; password?: string }) =>
    request<Account>("PUT", `${p(project)}/accounts/${enc(role)}`, patch),
  removeAccount: (project: string, role: string) => request<{ ok: true }>("DELETE", `${p(project)}/accounts/${enc(role)}`),
  /** Project memory (owner only): the notes every agent vibeboard starts on the project reads. */
  memory: (project: string) => request<MemoryNote[]>("GET", `${p(project)}/memory`),
  /** Same text as a saved note: that note comes back with duplicate true. */
  addMemory: (project: string, text: string) => request<{ note: MemoryNote; duplicate: boolean }>("POST", `${p(project)}/memory`, { text }),
  updateMemory: (project: string, id: string, text: string) => request<MemoryNote>("PATCH", `${p(project)}/memory/${enc(id)}`, { text }),
  removeMemory: (project: string, id: string) => request<{ ok: true }>("DELETE", `${p(project)}/memory/${enc(id)}`),
  board: (project: string, ref?: string) => request<Board>("GET", `${p(project)}/board${qs({ ref })}`),
  /** The screen with its version history: `versions` is the baseline shots, oldest first; with a page, that page's pick and `pageShots`. */
  screen: (project: string, screen: string, opts: { page?: PageRef | null; ref?: string } = {}) =>
    request<ScreenDetail>("GET", `${p(project)}/screens/${enc(screen)}${qs({ page: opts.page ? pageParam(opts.page) : undefined, ref: opts.ref })}`),
  /** One shot by id (old tries, versions): guests get it without git paths. */
  shot: (project: string, shot: Id) => request<Shot>("GET", `${p(project)}/shots/${enc(shot)}`),
  imageUrl: (project: string, hash: string) => `${p(project)}/images/${hash}.png`,
  /** The project's logo file; only meaningful when the project has an `icon`. */
  iconUrl: (project: string) => `${p(project)}/icon`,
  compare: (project: string, a: Id, b: Id) => request<{ percent: number; url: string; width: number; height: number }>("GET", `${p(project)}/compare${qs({ a, b })}`),
  savePositions: (project: string, positions: Record<string, { x: number; y: number } | null>) => request<{ ok: true }>("POST", `${p(project)}/positions`, { positions }),
  /** The app's design system: tokens, shared components, the screens using each, and what changed (owner). */
  designSystem: (project: string) => request<DesignSystem>("GET", `${p(project)}/design-system`),
  /** Images, text, stickies and labels on the whiteboard (every viewer reads; the owner writes). */
  boardItems: (project: string) => request<BoardItem[]>("GET", `${p(project)}/board-items`),
  createBoardItem: (project: string, input: { kind: BoardItemKind; x: number; y: number; w?: number; h?: number; text?: string; color?: BoardItemColor; attachmentId?: Id | null; data?: BoardItemData | null }) =>
    request<BoardItem>("POST", `${p(project)}/board-items`, input),
  updateBoardItem: (project: string, id: Id, patch: Partial<Pick<BoardItem, "x" | "y" | "w" | "h" | "text" | "color" | "data">>) => request<BoardItem>("PATCH", `${p(project)}/board-items/${enc(id)}`, patch),
  deleteBoardItem: (project: string, id: Id) => request<{ ok: true }>("DELETE", `${p(project)}/board-items/${enc(id)}`),
  /** Every drawing and shape of the board (owner; the board asks first). */
  clearBoardAnnotations: (project: string) => request<{ ok: true; removed: number }>("POST", `${p(project)}/board-items/clear-annotations`, { confirm: true }),
  markIntended: (project: string, shot: Id, intended: boolean) => request<{ shot: Shot; task: Task | null }>("POST", `${p(project)}/shots/${enc(shot)}/intended`, { intended }),
  git: (project: string) => request<{ state: GitState; branch: BranchInfo }>("GET", `${p(project)}/git`),
  gitLog: (project: string, opts: { ref?: string; limit?: number } = {}) => request<CommitRef[]>("GET", `${p(project)}/git/log${qs(opts)}`),
  /** Branches for the setup's branch picker (owner only). */
  gitRefs: (project: string, query?: string) => request<GitRefInfo[]>("GET", `${p(project)}/git/refs${qs({ q: query })}`),
  /** A shot's element map (guests: without sources, components, styles and aria). */
  shotMap: (project: string, hash: string) => request<ElementMap>("GET", `${p(project)}/maps/${enc(hash)}`),
  /** Open a file of the page's (or task's, or main) checkout in the editor through T3, or reveal it in the file manager. */
  openInEditor: (project: string, input: { page?: PageRef | null; path: string; line?: number; reveal?: boolean; editor?: string }) =>
    request<{ ok: true }>("POST", `${p(project)}/open-in-editor`, { ...input, page: input.page ? pageParam(input.page) : undefined }),
  flows: (project: string) => request<Flow[]>("GET", `${p(project)}/flows`),
  refreshFlows: (project: string) => request<Flow[]>("POST", `${p(project)}/flows/refresh`),
  updateFlow: (project: string, flow: string, patch: { quarantined?: boolean }) => request<Flow>("PATCH", `${p(project)}/flows/${enc(flow)}`, patch),

  // ---------------------------------------------------------------- pages (explore and work boards)
  /** Guests: explore pages and the work pages they may see, without checkouts. */
  pages: (project: string) => request<Page[]>("GET", `${p(project)}/pages`),
  createPage: (project: string, input: PageInput) => request<Page>("POST", `${p(project)}/pages`, input),
  updatePage: (project: string, page: PageRef, patch: PagePatch) => request<Page>("PATCH", pg(project, page), patch),
  removePage: (project: string, page: PageRef) => request<{ ok: true }>("DELETE", pg(project, page)),
  /** Explore pages: the page lens · work pages: the scope, with `before` per screen (guests: read). */
  pageBoard: (project: string, page: PageRef, ref?: string) => request<Board>("GET", `${pg(project, page)}/board${qs({ ref })}`),
  setPageScope: (project: string, page: PageRef, input: PageScopeInput) => request<Page>("PUT", `${pg(project, page)}/scope`, input),
  /** Capture from the page's worktree (`fetch`: fetch the branch first). */
  capturePage: (project: string, page: PageRef, input: { flowIds?: string[]; screenIds?: string[]; fetch?: boolean } = {}) => request<Run[]>("POST", `${pg(project, page)}/capture`, input),
  frontier: (project: string, page: PageRef) => request<FrontierItem[]>("GET", `${pg(project, page)}/frontier`),
  addFrontier: (project: string, page: PageRef, items: FrontierInput[]) => request<FrontierItem[]>("POST", `${pg(project, page)}/frontier`, { items }),
  updateFrontier: (project: string, id: Id, patch: { state?: FrontierState; priority?: number }) => request<FrontierItem>("PATCH", `${p(project)}/frontier/${enc(id)}`, patch),
  /** Explore with T3 / Continue exploring: a budgeted explore task (or Try n+1 of the live one). */
  exploreMore: (project: string, page: PageRef, input: { budget?: number; roles?: string[]; frontierIds?: Id[]; text?: string; model?: ModelSelection | null } = {}) =>
    request<Task>("POST", `${pg(project, page)}/explore`, input),
  pageGit: (project: string, page: PageRef) => request<PageGitInfo>("GET", `${pg(project, page)}/git`),
  pageGitAction: (project: string, page: PageRef, action: PageGitAction) => request<PageGitInfo>("POST", `${pg(project, page)}/git/${action}`),
  pageGitGraph: (project: string, page: PageRef, limit?: number) => request<GitGraph>("GET", `${pg(project, page)}/git/graph${qs({ limit })}`),
  pageCommit: (project: string, page: PageRef, sha: string) => request<GitCommitDetail>("GET", `${pg(project, page)}/git/commit${qs({ sha })}`),
  pageCommitDiff: (project: string, page: PageRef, sha: string, path: string) => request<FileDiff>("GET", `${pg(project, page)}/git/commit/diff${qs({ sha, path })}`),
  /** The working tree of the page's checkout (owner only): files, conflicts, screens, branch, position. */
  pageGitStatus: (project: string, page: PageRef) => request<WorkingStatus>("GET", `${pg(project, page)}/git/status`),
  /** One working-tree path's diff on one side, with hunk ids. */
  pageGitDiff: (project: string, page: PageRef, path: string, side: DiffSide) => request<WorkingDiff>("GET", `${pg(project, page)}/git/diff${qs({ path, side })}`),
  pageGitStage: (project: string, page: PageRef, input: { paths: string[] } | { all: true }) => request<GitActionResult>("POST", `${pg(project, page)}/git/stage`, input),
  pageGitUnstage: (project: string, page: PageRef, input: { paths: string[] } | { all: true }) => request<GitActionResult>("POST", `${pg(project, page)}/git/unstage`, input),
  /** Destructive: the board confirms first; the answer's `undo` puts the files back. */
  pageGitDiscard: (project: string, page: PageRef, input: { paths: string[]; side: DiscardSide; confirm: true }) => request<GitActionResult>("POST", `${pg(project, page)}/git/discard`, input),
  pageGitUndoDiscard: (project: string, page: PageRef, undo: DiscardUndo) => request<GitActionResult>("POST", `${pg(project, page)}/git/undo-discard`, undo),
  /** Stage / unstage / discard (confirm) one hunk by its id; 409 diff_changed when the file moved on. */
  pageGitHunk: (project: string, page: PageRef, input: { path: string; side: DiffSide; hunk: string; action: "stage" | "unstage" | "discard"; confirm?: boolean }) =>
    request<GitActionResult>("POST", `${pg(project, page)}/git/hunk`, input),
  pageGitIgnore: (project: string, page: PageRef, input: { path: string; pattern: "file" | "folder" | "extension"; local?: boolean }) => request<GitActionResult>("POST", `${pg(project, page)}/git/ignore`, input),
  /** A message for what is staged, or (amend) HEAD's message. */
  pageGitCommitMessage: (project: string, page: PageRef, amend = false) => request<CommitMessage>("GET", `${pg(project, page)}/git/commit-message${qs({ amend: amend ? 1 : undefined })}`),
  pageGitCommit: (project: string, page: PageRef, input: { message?: string; amend?: boolean; confirm?: boolean }) => request<GitActionResult>("POST", `${pg(project, page)}/git/commit`, input),
  /** Only with settings git.boardPush on (and pushPolicy not never); "ask" needs confirm. */
  pageGitPush: (project: string, page: PageRef, input: { confirm?: boolean } = {}) => request<GitActionResult>("POST", `${pg(project, page)}/git/push`, input),
  /** `git pull --ff-only` from the upstream: fast-forward only, never a merge or a rebase. */
  pageGitPull: (project: string, page: PageRef) => request<GitActionResult>("POST", `${pg(project, page)}/git/pull`, {}),
  /** The repo's real `git stash` entries (shared by every worktree), newest first, with files and screens. */
  pageGitStashes: (project: string, page: PageRef) => request<StashEntry[]>("GET", `${pg(project, page)}/git/stashes`),
  pageGitStash: (project: string, page: PageRef, input: { message?: string; untracked?: boolean } = {}) => request<GitActionResult>("POST", `${pg(project, page)}/git/stashes`, input),
  /** By sha; 409 stash_moved when the list shifted. drop is destructive: the board confirms first. */
  pageGitStashAction: (project: string, page: PageRef, sha: string, action: "apply" | "pop" | "drop", input: { confirm?: boolean } = {}) =>
    request<GitActionResult>("POST", `${pg(project, page)}/git/stashes/${enc(sha)}/${action}`, input),
  pageGitBranches: (project: string, page: PageRef) => request<BranchList>("GET", `${pg(project, page)}/git/branches`),
  /** Carries edits (git refuses when it would overwrite them: ok false); 409 branch_in_worktree names where it is checked out. */
  pageGitSwitch: (project: string, page: PageRef, branch: string) => request<GitActionResult>("POST", `${pg(project, page)}/git/switch`, { branch }),
  pageGitCreateBranch: (project: string, page: PageRef, input: { name: string; from?: string; switch?: boolean }) => request<GitActionResult>("POST", `${pg(project, page)}/git/branches`, input),
  pageGitSubmodules: (project: string, page: PageRef) => request<SubmoduleEntry[]>("GET", `${pg(project, page)}/git/submodules`),
  /** An out-of-sync submodule is moved to its recorded commit only with confirm. */
  pageGitUpdateSubmodules: (project: string, page: PageRef, input: ({ paths: string[] } | { all: true }) & { init?: boolean; recursive?: boolean; confirm?: boolean }) =>
    request<GitActionResult>("POST", `${pg(project, page)}/git/submodules/update`, input),
  /** Every worktree of the project, labelled (main checkout, Task #12, T3 thread, vibeboard page, your worktree). */
  worktrees: (project: string) => request<WorktreeEntry[]>("GET", `${p(project)}/git/worktrees`),
  addWorktree: (project: string, input: { branch: string; create?: boolean; from?: string; path?: string; openBoard?: boolean }) => request<WorktreeAdded>("POST", `${p(project)}/git/worktrees`, input),
  /** The worktree page of one of your worktrees (created or found). */
  worktreeBoard: (project: string, path: string) => request<Page>("POST", `${p(project)}/git/worktrees/board`, { path }),
  /** Destructive: the board confirms first; a dirty worktree answers ok false with needsForce. */
  removeWorktree: (project: string, input: { path: string; force?: boolean; confirm: true }) => request<GitActionResult>("POST", `${p(project)}/git/worktrees/remove`, input),
  /** A checkout of the project by its path (default the main checkout): its status and how sure the board is of it (`vibeboard git status`). */
  checkoutGitStatus: (project: string, checkout?: string) => request<CheckoutStatus>("GET", `${p(project)}/git/status${qs({ checkout })}`),
  /** The submodules of a checkout of the project by its path (default the main checkout). */
  checkoutSubmodules: (project: string, checkout?: string) => request<SubmoduleEntry[]>("GET", `${p(project)}/git/submodules${qs({ checkout })}`),
  pageFiles: (project: string, page: PageRef) => request<PageFiles>("GET", `${pg(project, page)}/files`),
  pageFileDiff: (project: string, page: PageRef, path: string) => request<FileDiff>("GET", `${pg(project, page)}/files/diff${qs({ path })}`),
  pageTree: (project: string, page: PageRef, path?: string) => request<PageTree>("GET", `${pg(project, page)}/tree${qs({ path })}`),
  pageFile: (project: string, page: PageRef, path: string) => request<FileContent>("GET", `${pg(project, page)}/file${qs({ path })}`),
  /** A file of the page's checkout as it is on disk (owner only), with the hash a save names as its base. */
  pageCode: (project: string, page: PageRef, path: string) => request<CodeFile>("GET", `${pg(project, page)}/code${qs({ path })}`),
  /** Compare-and-swap: 409 file_changed (details: CodeConflict, the hash now) when the file moved on disk; base null creates the file; force overwrites. */
  savePageCode: (project: string, page: PageRef, input: { path: string; content: string; base: string | null; force?: boolean }) => request<CodeSaved>("PUT", `${pg(project, page)}/code`, input),
  /** Definitions of a component in the page's checkout (git grep), best first, at most 20. */
  findPageCode: (project: string, page: PageRef, name: string) => request<CodeHit[]>("GET", `${pg(project, page)}/code/find${qs({ name })}`),
  /** An element map's site refined for opening: the file in the checkout, the definition of `name` or (approx) its nearest `<name`. */
  locatePageCode: (project: string, page: PageRef, input: { path: string; line?: number; name?: string; approx?: boolean }) =>
    request<CodeLocation>("GET", `${pg(project, page)}/code/locate${qs({ path: input.path, line: input.line, name: input.name, approx: input.approx ? 1 : undefined })}`),
  pagePr: (project: string, page: PageRef) => request<PrDetail | null>("GET", `${pg(project, page)}/pr`),
  pagePrAction: (project: string, page: PageRef, action: PrAction, mergeMethod?: "merge" | "squash" | "rebase") => request<PrDetail | null>("POST", `${pg(project, page)}/pr/${action}`, { mergeMethod }),
  pageIssue: (project: string, page: PageRef) => request<IssueInfo | null>("GET", `${pg(project, page)}/issue`),
  /** Work on this in T3: an ask task bound to the page (PR pages fork from the PR head). */
  pageWork: (project: string, page: PageRef, input: { text?: string; model?: ModelSelection | null } = {}) => request<Task>("POST", `${pg(project, page)}/work`, input),

  // ---------------------------------------------------------------- project setup (owner only)
  setup: (project: string) => request<ProjectSetup>("GET", `${p(project)}/setup`),
  saveSetup: (project: string, patch: SetupPatch) => request<ProjectSetup>("PATCH", `${p(project)}/setup`, patch),
  /** Initialize with T3: launch the read-only init task. */
  initializeProject: (project: string, input: { model?: ModelSelection | null } = {}) => request<Task>("POST", `${p(project)}/setup/initialize`, input),
  /** The init task's proposal, for agents without MCP (`vibeboard setup submit`). */
  submitSetupProposal: (project: string, taskId: Id, proposal: SetupProposalInput) => request<ProjectSetup>("POST", `${p(project)}/setup/proposal`, { taskId, proposal }),
  /** Confirm & start exploring: pages, roles, frontier seed, memory, first explore. */
  confirmSetup: (project: string, input: SetupConfirm) => request<ProjectSetup>("POST", `${p(project)}/setup/confirm`, input),
  /** "Hide in captures": a CSS selector on this machine's hide list of the project (hide false: off it again). */
  setCaptureHide: (project: string, selector: string, hide = true) => request<ProjectSetup>("POST", `${p(project)}/setup/capture-hide`, { selector, hide }),
  // ---------------------------------------------------------------- local environment (owner only)
  localEnv: (project: string, fresh = false) => request<LocalEnvStatus>("GET", `${p(project)}/local-env${qs({ fresh: fresh ? 1 : undefined })}`),
  /** up starts at once; down and seed need confirm (the card asks first). The action runs in the background. */
  localEnvAction: (project: string, action: "up" | "down" | "seed", confirm = false) => request<LocalEnvStatus>("POST", `${p(project)}/local-env/${action}`, { confirm }),
  localEnvLogs: (project: string, lines = 200) => request<{ output: string; truncated: boolean }>("GET", `${p(project)}/local-env/logs${qs({ lines })}`),
  setLocalEnvUse: (project: string, use: boolean | null) => request<LocalEnvStatus>("PUT", `${p(project)}/local-env/use`, { use }),
  localEnvSetupTask: (project: string, input: { model?: ModelSelection | null } = {}) => request<Task>("POST", `${p(project)}/local-env/setup-task`, input),
  /** Auto-seed with AI (Sign-ins): what the button needs, and launching the seed task (confirm: the dialog asked). */
  seedStatus: (project: string) => request<SeedStatus>("GET", `${p(project)}/setup/seed`),
  startSeed: (project: string, input: { model?: ModelSelection | null } = {}) => request<Task>("POST", `${p(project)}/setup/seed`, { ...input, confirm: true }),

  // ---------------------------------------------------------------- comments
  comments: (project: string, filter: { status?: "open" | "resolved" | "all"; approval?: Approval | "all"; screen?: string } = {}) =>
    request<Comment[]>("GET", `${p(project)}/comments${qs(filter)}`),
  createComment: (project: string, draft: CommentDraft) => request<Comment>("POST", `${p(project)}/comments`, draft),
  updateComment: (project: string, id: Id, patch: { text?: string; annotations?: Annotation[]; x?: number; y?: number }) => request<Comment>("PATCH", `${p(project)}/comments/${enc(id)}`, patch),
  deleteComment: (project: string, id: Id) => request<{ ok: true }>("DELETE", `${p(project)}/comments/${enc(id)}`),
  reply: (project: string, id: Id, text: string) => request<Reply>("POST", `${p(project)}/comments/${enc(id)}/replies`, { text }),
  resolveComment: (project: string, id: Id, resolved: boolean, note?: string) => request<Comment>("POST", `${p(project)}/comments/${enc(id)}/resolve`, { resolved, note }),
  approveComment: (project: string, id: Id, approval: Approval) => request<Comment>("POST", `${p(project)}/comments/${enc(id)}/approval`, { approval }),
  approveReply: (project: string, id: Id, reply: Id, approval: Approval) => request<Comment>("POST", `${p(project)}/comments/${enc(id)}/replies/${enc(reply)}/approval`, { approval }),
  uploadAttachment: (project: string, file: File) =>
    request<Attachment>("POST", `${p(project)}/attachments`, file, { headers: { "content-type": file.type || "application/octet-stream", "x-filename": enc(file.name) } }),

  // ---------------------------------------------------------------- design canvas (docs/plans/design-canvas.md)
  designDoc: (project: string) => request<DesignDoc>("GET", `${p(project)}/design`),
  designFrame: (project: string, id: string) => request<DesignFrame>("GET", `${p(project)}/design/frames/${enc(id)}`),
  createDesignFrame: (project: string, input: DesignFrameInput) => request<DesignFrame>("POST", `${p(project)}/design/frames`, input),
  /** Upsert: baseVersion null creates a missing frame; a stale baseVersion answers 409 design_conflict (details or body: DesignConflict). */
  putDesignFrame: (project: string, id: string, body: DesignPutBody) => request<DesignFrame>("PUT", `${p(project)}/design/frames/${enc(id)}`, body),
  deleteDesignFrame: (project: string, id: string) => request<{ ok: true }>("DELETE", `${p(project)}/design/frames/${enc(id)}`),
  designBatch: (project: string, body: DesignBatchBody) => request<DesignBatchResult>("POST", `${p(project)}/design/batch`, body),
  importDesign: (project: string, body: DesignImportBody) => request<DesignFrame>("POST", `${p(project)}/design/import`, body),
  /** The frame as a standalone HTML document (ids: data-id on every element). */
  designFrameHtmlUrl: (project: string, id: string, opts: { ids?: boolean } = {}) => `${p(project)}/design/frames/${enc(id)}/html${qs({ ids: opts.ids ? 1 : undefined })}`,
  /** Store the canvas render (PNG) of a frame at a version. */
  putDesignSnapshot: (project: string, id: string, version: number, png: Blob) =>
    request<{ ok: true }>("PUT", `${p(project)}/design/frames/${enc(id)}/snapshot${qs({ version })}`, png, { headers: { "content-type": "image/png" } }),
  designSnapshotUrl: (project: string, id: string, version?: number) => `${p(project)}/design/frames/${enc(id)}/snapshot${qs({ v: version })}`,
  /** Start the AI designer (a `design` thread). */
  generateDesign: (project: string, body: DesignGenerateBody) => request<Task>("POST", `${p(project)}/design/generate`, body),
  /** Start a `build` thread for frames. */
  buildDesign: (project: string, body: DesignBuildBody) => request<Task>("POST", `${p(project)}/design/build`, body),

  // ---------------------------------------------------------------- runs, tables
  runs: (project: string, filter: { active?: boolean; limit?: number; flow?: string; task?: Id } = {}) => request<Run[]>("GET", `${p(project)}/runs${qs(filter)}`),
  allRuns: (filter: { active?: boolean; limit?: number } = {}) => request<Run[]>("GET", `/api/runs${qs(filter)}`),
  capture: (project: string, input: { app?: string; flowIds?: string[]; screenIds?: string[]; uncommitted?: boolean } = {}) => request<Run[]>("POST", `${p(project)}/runs`, input),
  /** Capture all: run every flow from the main checkout. */
  captureAll: (project: string) => request<Run[]>("POST", `${p(project)}/capture-all`),
  /** The old name of captureAll (same runs; "Explore" now means the budgeted T3 task). */
  explore: (project: string) => request<Run[]>("POST", `${p(project)}/explore`),
  run: (id: Id) => request<Run>("GET", `/api/runs/${enc(id)}`),
  runLogUrl: (id: Id) => `/api/runs/${enc(id)}/log`,
  cancelRun: (id: Id) => request<Run>("POST", `/api/runs/${enc(id)}/cancel`),
  /** Open a screen to test it (§9): replays a flow up to the screen and holds the app (a run with trigger "open"). */
  openScreen: (project: string, screen: Id, input: OpenScreenInput = {}) => request<Run>("POST", `${p(project)}/screens/${enc(screen)}/open`, { ...input, page: input.page ? pageParam(input.page) : undefined }),
  /** Ends an open session: releases its table (the browser or simulator stays as the owner left it). */
  doneTesting: (runId: Id) => request<Run>("POST", `/api/runs/${enc(runId)}/done`),
  tables: () => request<TablesView>("GET", "/api/tables"),
  createTables: (input: { platform: Platform; count: number; deviceType?: string; projectId?: Id | null }) => request<TablesView>("POST", "/api/tables", input),
  updateTable: (id: Id, patch: { projectId?: Id | null; name?: string }) => request<TablesView>("PATCH", `/api/tables/${enc(id)}`, patch),
  removeTable: (id: Id) => request<TablesView>("DELETE", `/api/tables/${enc(id)}`),
  freeTable: (id: Id) => request<TablesView>("POST", `/api/tables/${enc(id)}/free`),
  tableThumbnailUrl: (id: Id, bust: number) => `/api/tables/${enc(id)}/thumbnail.png?t=${bust}`,
  stopDevServers: (checkout: string) => request<TablesView>("POST", "/api/devservers/stop", { checkout }),

  // ---------------------------------------------------------------- T3, tasks, prompts
  t3Status: () => request<T3Status>("GET", "/api/t3/status"),
  t3Catalog: () => request<ModelCatalog | null>("GET", "/api/t3/catalog"),
  t3Connect: (input: { pairingToken?: string; token?: string; baseUrl?: string }) => request<T3Status>("POST", "/api/t3/connect", input),
  t3Threads: (project?: string) => request<ThreadInfo[]>("GET", `/api/t3/threads${qs({ project })}`),
  sendComment: (project: string, comment: Id, target: SendTarget) => request<Task>("POST", `${p(project)}/comments/${enc(comment)}/send`, { target }),
  launchTask: (project: string, input: LaunchTaskInput) => request<Task>("POST", `${p(project)}/tasks`, input),
  /** A screen's role ticks and primary role (roles null = follow the flow's vibeboard-roles header). */
  setScreenRoles: (project: string, screen: Id, input: { roles: string[] | null; primaryRole: string | null }) => request<Screen>("PUT", `${p(project)}/screens/${enc(screen)}/roles`, input),
  /** Screens that differ only by a role prefix, offered for "Merge as role variants". */
  roleMerges: (project: string) => request<RoleMerge[]>("GET", `${p(project)}/role-merges`),
  /** Editors T3 can open files in. */
  editors: () => request<{ editors: string[] }>("GET", "/api/t3/editors"),
  /** Self-heal by hand: the `heal` prompt to a failed task's thread (or a relaunch), with an optional note. */
  healTask: (id: Id, text?: string) => request<Task>("POST", `/api/tasks/${enc(id)}/heal`, { text }),
  tasks: (project: string, state?: Task["state"][]) => request<Task[]>("GET", `${p(project)}/tasks${qs({ state: state?.join(",") })}`),
  allTasks: (state?: Task["state"][]) => request<Task[]>("GET", `/api/tasks${qs({ state: state?.join(",") })}`),
  task: (id: Id) => request<Task>("GET", `/api/tasks/${enc(id)}`),
  taskMessages: (id: Id) => request<ThreadMessage[]>("GET", `/api/tasks/${enc(id)}/messages`),
  planApply: (id: Id, iteration: number) => request<ApplyPlan>("GET", `/api/tasks/${enc(id)}/apply-plan${qs({ iteration })}`),
  applyTask: (id: Id, input: { iteration: number; mode: "merge" | "pr"; push: boolean; files?: string[]; overrideRegressions?: boolean }) => request<Task>("POST", `/api/tasks/${enc(id)}/apply`, input),
  retryApply: (id: Id, input: { unsigned?: boolean; overrideRegressions?: boolean } = {}) => request<Task>("POST", `/api/tasks/${enc(id)}/apply/retry`, input),
  /** Makes (or finds) the local branch that holds try n. */
  tryBranch: (id: Id, iteration: number) => request<{ branch: string; sha: string }>("POST", `/api/tasks/${enc(id)}/branch`, { iteration }),
  /** Send the `rebase` template to the task's thread (Apply conflict, or the try is behind its target). */
  askRebase: (id: Id, iteration: number) => request<{ ok: true }>("POST", `/api/tasks/${enc(id)}/rebase`, { iteration }),
  respondToTask: (id: Id, input: { requestId: string; decision?: "approve" | "deny"; text?: string }) => request<{ ok: true }>("POST", `/api/tasks/${enc(id)}/respond`, input),
  retryTaskPreparation: (id: Id) => request<{ ok: true }>("POST", `/api/tasks/${enc(id)}/retry-preparation`),
  setTaskRuntimeMode: (id: Id, runtimeMode: RuntimeMode) => request<Task>("POST", `/api/tasks/${enc(id)}/runtime-mode`, { runtimeMode }),
  tryDiff: (id: Id, a: number, b: number | "fork") => request<{ diff: string; files: { path: string; additions: number; deletions: number }[] }>("GET", `/api/tasks/${enc(id)}/diff${qs({ a, b })}`),
  discardTask: (id: Id) => request<Task>("POST", `/api/tasks/${enc(id)}/discard`),
  sayToTask: (id: Id, text: string) => request<{ ok: true }>("POST", `/api/tasks/${enc(id)}/say`, { text }),
  setTaskModel: (id: Id, model: ModelSelection) => request<Task>("POST", `/api/tasks/${enc(id)}/model`, { model }),
  interruptTask: (id: Id) => request<{ ok: true }>("POST", `/api/tasks/${enc(id)}/interrupt`),
  markIterationSeen: (id: Id, n: number) => request<{ ok: true }>("POST", `/api/tasks/${enc(id)}/iterations/${n}/seen`),
  importFlowBoard: (project: string, dir: string) => request<{ screens: number; comments: number; versions: number }>("POST", `${p(project)}/import/flow-board`, { dir }),
  prompts: (project?: string) => request<PromptTemplate[]>("GET", `/api/prompts${qs({ project })}`),
  prompt: (name: PromptName, project?: string) => request<PromptTemplate>("GET", `/api/prompts/${name}${qs({ project })}`),
  savePrompt: (name: PromptName, input: { body: string; scope: "machine" | "project"; project?: string; model?: ModelSelection | null; runtimeMode?: RuntimeMode | null }) => request<PromptTemplate>("PUT", `/api/prompts/${name}`, input),
  resetPrompt: (name: PromptName, scope: "machine" | "project", project?: string) => request<PromptTemplate>("DELETE", `/api/prompts/${name}${qs({ scope, project })}`),
  previewPrompt: (name: PromptName, input: { project: string; commentId?: Id; body?: string }) => request<{ text: string }>("POST", `/api/prompts/${name}/preview`, input),
};

export type Api = typeof api;

/** Live events: GET /api/events (Server-Sent Events, `data:` = VibeBoardEvent JSON, `id:` = seq). */
export const EVENTS_URL = "/api/events";
