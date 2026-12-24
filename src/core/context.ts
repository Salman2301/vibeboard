// The seams between vibeboard's modules. Every module (platform, projects+git+board,
// comments, runner, t3+tasks+prompts) implements one of the service interfaces below
// and reaches the others only through `ctx.services`. Routes and MCP tools are
// registered by each module in its `init`.
import type { IncomingMessage, ServerResponse } from "node:http";
import type { DatabaseSync } from "node:sqlite";
import type { VibeBoardConfig } from "../shared/config.ts";
import type { LocalEnvApi } from "../shared/localenv.ts";
import type { WarmStatus } from "../shared/station.ts";
import type { StationsApi } from "../shared/stations.ts";
import type { DesignBuildInfo, DesignBuildScope, DesignFrame, DesignFrameExport, DesignPlatform } from "../shared/design.ts";
import type {
  AppNotification,
  Approval,
  Attachment,
  Author,
  Board,
  BoardScreen,
  BranchInfo,
  Comment,
  CommitRef,
  DesignSystem,
  DevServer,
  Flow,
  FlowStep,
  FlowRolePlan,
  RoleMerge,
  Screen,
  FrontierInput,
  FrontierItem,
  FrontierSource,
  FrontierState,
  GitState,
  GitWorktree,
  GuestLink,
  Id,
  Iteration,
  ModelCatalog,
  ModelSelection,
  Page,
  PageInput,
  PagePatch,
  PageRef,
  PageScopeInput,
  PrAction,
  PrDetail,
  Project,
  ProjectSetup,
  ProjectSummary,
  PromptName,
  PromptTemplate,
  Reply,
  Run,
  RunTrigger,
  Settings,
  SetupConfirm,
  SetupPatch,
  SetupProposalInput,
  ShareStatus,
  Shot,
  ShotCapture,
  ApplyPlan,
  Platform,
  RunPriority,
  RuntimeMode,
  ScreenDetail,
  TablesView,
  Task,
  TaskContextRef,
  TaskKind,
  T3Status,
  VibeBoardEvent,
  ThreadInfo,
  ThreadMessage,
  Viewer,
  Annotation,
  TargetRef,
} from "../shared/types.ts";

// ------------------------------------------------------------------ core

export interface Logger {
  debug(msg: string, data?: unknown): void;
  info(msg: string, data?: unknown): void;
  warn(msg: string, data?: unknown): void;
  error(msg: string, data?: unknown): void;
}

export interface EventBus {
  emit(event: VibeBoardEvent): void;
  /** Returns an unsubscribe function. */
  subscribe(listener: (event: VibeBoardEvent, seq: number) => void): () => void;
}

export interface Ctx {
  db: DatabaseSync;
  /** ~/.vibeboard, or $VIBEBOARD_HOME (tests use a temp dir). */
  home: string;
  /** The daemon's HTTP port (default 4747). */
  port: number;
  /** The daemon's own origin, http://127.0.0.1:<port>. */
  origin: string;
  /** True when started with --dev (web served by Vite instead of web/dist). */
  dev: boolean;
  bus: EventBus;
  log: Logger;
  services: Services;
}

export interface Services {
  settings: SettingsService;
  projects: ProjectsService;
  git: GitService;
  board: BoardService;
  comments: CommentsService;
  runner: RunnerService;
  t3: T3Service;
  tasks: TasksService;
  prompts: PromptsService;
  notify: NotifyService;
  share: ShareService;
  /** Optional: tests and module subsets run without it, so reach it as `ctx.services.pages?.…`. */
  pages?: PagesService;
  /** Optional, like pages. */
  setup?: SetupService;
  /** Optional, like pages (src/localenv: the Docker local environment). */
  localEnv?: LocalEnvApi;
  /** Optional, like pages (src/design: the design canvas's frames). */
  design?: DesignService;
}

/** A module plugs its service, routes and MCP surface into the daemon. */
export interface Module {
  name: string;
  /** Create the service and register it on ctx.services; register routes and MCP items. */
  init(ctx: Ctx, router: Router, mcp: McpRegistry): void | Promise<void>;
  /** Called after every module's init: start watchers, subscriptions, timers. */
  start?(): void | Promise<void>;
  stop?(): void | Promise<void>;
}

// ------------------------------------------------------------------ HTTP

export type Access =
  /** Only the owner (loopback, or an unlocked owner session). Default. */
  | "owner"
  /** Owner or any guest whose link grants the route's :project. */
  | "viewer"
  /** Owner or a guest with role "comment" on the route's :project. */
  | "commenter"
  /** No auth (health, guest link landing, static). */
  | "public";

export interface RequestCtx {
  req: IncomingMessage;
  res: ServerResponse;
  url: URL;
  params: Record<string, string>;
  query: URLSearchParams;
  viewer: Viewer;
  /** Parsed JSON body (cached). Throws HttpError(400) on bad JSON. */
  body<T = unknown>(): Promise<T>;
  /** Raw body bytes (uploads). Max 50 MB. */
  raw(): Promise<Buffer>;
  /** Resolves params.project (id or slug) and checks the viewer may see it. */
  project(): Project;
}

/**
 * A handler returns a JSON-serialisable value (sent as 200) or undefined after writing
 * `res` itself (images, streams). Throw HttpError for 4xx/5xx.
 */
export type Handler = (rc: RequestCtx) => unknown | Promise<unknown>;

export interface RouteOptions {
  access?: Access;
}

/** Paths like "/api/p/:project/comments/:id". All JSON API paths start with /api/. */
export interface Router {
  get(path: string, handler: Handler, opts?: RouteOptions): void;
  post(path: string, handler: Handler, opts?: RouteOptions): void;
  put(path: string, handler: Handler, opts?: RouteOptions): void;
  patch(path: string, handler: Handler, opts?: RouteOptions): void;
  delete(path: string, handler: Handler, opts?: RouteOptions): void;
}

export class HttpError extends Error {
  status: number;
  code: string | undefined;
  /** Data the client acts on (the daemon sends it as `details`), e.g. a save's 409 file_changed carries the file's hash now. */
  details: Record<string, unknown> | undefined;
  constructor(status: number, message: string, code?: string, details?: Record<string, unknown>) {
    super(message);
    this.status = status;
    this.code = code;
    this.details = details;
  }
}

// ------------------------------------------------------------------ MCP

export type McpContent =
  | { type: "text"; text: string }
  | { type: "image"; data: string; mimeType: string }
  | { type: "resource_link"; uri: string; name: string; mimeType?: string; description?: string };

export interface McpToolResult {
  content: McpContent[];
  structuredContent?: Record<string, unknown>;
  isError?: boolean;
}

export interface McpCallCtx {
  /** The client's working directory (stdio clients send it; null over HTTP unless given). */
  cwd: string | null;
  clientName: string | null;
  /** The project from args.project, else from cwd. Throws a clear error when neither resolves. */
  project(arg?: unknown): Project;
  /** The task whose worktree contains cwd, or args.task_id; null if none. */
  task(arg?: unknown): Task | null;
  /** notifications/progress, when the caller sent a progressToken. */
  progress(progress: number, total?: number, message?: string): void;
  log(level: "debug" | "info" | "warning" | "error", message: string): void;
  signal: AbortSignal;
  /** Who is calling, for comment authorship: the agent of a task's thread, or "MCP". */
  author: Author;
}

export interface McpToolDef {
  name: string;
  title?: string;
  description: string;
  inputSchema: Record<string, unknown>;
  outputSchema?: Record<string, unknown>;
  annotations?: { readOnlyHint?: boolean; destructiveHint?: boolean; idempotentHint?: boolean; openWorldHint?: boolean };
  handler(args: Record<string, unknown>, mc: McpCallCtx): Promise<McpToolResult>;
}

export interface McpResourceContents {
  uri: string;
  mimeType: string;
  text?: string;
  /** base64 */
  blob?: string;
}

export interface McpResourceDef {
  /** A fixed uri ("vibeboard://projects") or an RFC 6570 template ("vibeboard://p/{project}/screens/{screen}"). */
  uri: string;
  name: string;
  title?: string;
  description: string;
  mimeType: string;
  /** For templates: concrete resources to list in resources/list (optional). */
  list?(): Promise<{ uri: string; name: string; mimeType: string; description?: string }[]>;
  read(uri: string, params: Record<string, string>): Promise<McpResourceContents[]>;
}

export interface McpPromptDef {
  name: string;
  title?: string;
  description: string;
  arguments: { name: string; description: string; required?: boolean }[];
  get(args: Record<string, string>): Promise<{ description: string; messages: { role: "user" | "assistant"; content: McpContent }[] }>;
}

export interface McpRegistry {
  tool(def: McpToolDef): void;
  resource(def: McpResourceDef): void;
  prompt(def: McpPromptDef): void;
  /** Tell subscribed clients a resource changed (notifications/resources/updated). */
  resourceUpdated(uri: string): void;
  /** notifications/tools/list_changed etc. */
  listChanged(kind: "tools" | "resources" | "prompts"): void;
}

// ------------------------------------------------------------------ services

export interface SettingsService {
  get(): Settings;
  update(patch: DeepPartial<Settings>): Settings;
}

export interface ProjectsService {
  list(opts?: { includeArchived?: boolean }): Project[];
  /** By id or slug; throws HttpError(404). */
  get(idOrSlug: string): Project;
  /** The project whose main checkout or one of its worktrees contains `path`. */
  byPath(path: string): Project | null;
  /** Register a repo. Creates/links the T3 project; writes vibeboard.config.json if missing (from detection). */
  add(input: { root: string; name?: string; config?: VibeBoardConfig }): Promise<Project>;
  update(id: Id, patch: Partial<Pick<Project, "name" | "icon" | "color" | "baseBranch" | "t3ProjectId" | "archivedAt">>): Project;
  remove(id: Id): void;
  summary(id: Id): Promise<ProjectSummary>;
  /** The parsed, validated config (cached; reloaded when the file changes). Throws when invalid. */
  config(id: Id): VibeBoardConfig;
  /** Inspect a repo and propose a config (Expo/RN, web frameworks, .maestro, playwright). */
  detect(root: string): Promise<{ root: string; config: VibeBoardConfig; notes: string[] }>;
  writeConfig(id: Id, config: VibeBoardConfig): Promise<void>;
}

export interface GitService {
  /** Low-level: run git in `cwd`, resolve stdout. Rejects (GitError with stderr and exit code) on failure. */
  exec(cwd: string, args: string[], opts?: { env?: Record<string, string>; input?: string; okCodes?: number[] }): Promise<string>;
  /**
   * The working-tree state of a checkout (main or a worktree), with per-app inputs keys.
   * Never touches the user's index: fast path via `status --porcelain=v2`, else a persistent
   * vibeboard index at `--git-path vibeboard-index`. quality "unknown" on any git failure.
   */
  state(projectId: Id, checkout?: string): Promise<GitState>;
  /** Commit `state.tree` on `state.head` at refs/vibeboard/runs/<runId> so gc keeps it; returns the ref. */
  anchor(checkout: string, state: GitState, runId: Id): Promise<string>;
  /** Delete refs/vibeboard/runs/<runId> (when the run's shots are pruned). */
  unanchor(checkout: string, runId: Id): Promise<void>;
  branchInfo(projectId: Id, checkout?: string): Promise<BranchInfo>;
  /** Files that differ between two trees (or commits). */
  changedBetween(cwd: string, a: string, b: string): Promise<string[]>;
  /** The commit on `branch` (or any local branch) whose tree is `tree`, if one exists. */
  commitForTree(cwd: string, tree: string): Promise<string | null>;
  /**
   * Snapshot as a commit stored at `ref` (compare-and-swap). Default: the working tree of `checkout` with
   * parent HEAD. `tree`/`parent` override (e.g. the fork: the commented shot's tree on its head). `expected` is
   * the value the ref must hold ("" = must not exist; default: the value read just before writing).
   * Never touches the index, the working tree or any branch.
   */
  snapshot(checkout: string, ref: string, message: string, opts?: { tree?: string; parent?: string | null; expected?: string }): Promise<{ sha: string; tree: string }>;
  /** `git worktree list --porcelain` for the repo of `cwd`, the main checkout first. */
  worktrees(cwd: string): Promise<GitWorktree[]>;
  log(projectId: Id, opts?: { ref?: string; limit?: number; path?: string[] }): Promise<CommitRef[]>;
  resolveRef(projectId: Id, ref: string): Promise<string | null>;
  /** Main repo root and checkout root for a path inside a repo or worktree; null if not in git. */
  locate(path: string): Promise<{ mainRoot: string; checkout: string } | null>;
}

export interface DiscoveredFlow {
  path: string;
  app: string;
  name: string;
  /** From a `# vibeboard-watch:` header. */
  watch: string[];
  /** Sign-in roles the flow reads (<ROLE>_EMAIL / <ROLE>_PASSWORD), lower-case, in order of first use; empty = public. */
  roles: string[];
  /** Screens in order, with the step that led to each. */
  screens: { name: string; screenId: string; via: string | null }[];
  /** The flow's steps, screenshots included (absent: none known, e.g. an imported lane or a custom runner). */
  steps?: FlowStep[];
  /** Repo-relative paths of the other files it runs: subflows, imported helpers (absent: none known). */
  deps?: string[];
  /** Roles from a `vibeboard-roles:` header comment (absent: none). */
  variantRoles?: string[];
}

export interface IngestInput {
  projectId: Id;
  runId: Id;
  app: string;
  flowId: string;
  git: GitState;
  trigger: RunTrigger;
  taskId: Id | null;
  tainted: boolean;
  /** Captured on this explore page's worktree: the shots are that page's (no version number). */
  pageId?: Id | null;
  /** The branch to record when the checkout is a detached page worktree (git.branch is null there). */
  branchAs?: string | null;
  /**
   * Screenshot name (before screens.map), absolute PNG path, the element map's JSON path (web), and the capture
   * key (runner/capture-key.ts; null or absent = the legacy shot() helper): pixels that changed under another
   * key are a new version, not flaky. `device`: the capture device ("" or absent = the app's primary device;
   * each device of a screen has its own versions). `capture`: its geometry, when the runner knows it (else it
   * comes from the element map).
   */
  files: { name: string; path: string; mapPath?: string; captureKey?: string | null; device?: string; capture?: ShotCapture | null; access?: "none" | null }[];
  /**
   * The role this run signed in as when it is a role variant of the flow (another role's credentials under the
   * flow's own <BASE>_EMAIL / <BASE>_PASSWORD names): the shots go under `<device>@<role>` keys. Absent or the
   * flow's own role = plain device keys.
   */
  role?: string | null;
}

export interface IngestResult {
  shots: Shot[];
  /** Shots that became new baseline versions. */
  newVersions: number;
  /** Screens whose pixels changed while the app's inputs did not. */
  flaky: string[];
  /** Screens the flow shot on its way that another flow owns: not recorded (the target wins). */
  passedThrough?: string[];
}

export interface BoardService {
  /**
   * Role variants (decisions 8-10). The run plan of each flow that signs in as exactly one role and owns a screen
   * with more than that role ticked (flows without variants are absent).
   */
  rolePlan(projectId: Id, flowIds: string[]): Map<string, FlowRolePlan>;
  /** The owner's ticks and primary role for a screen (roles null = follow the flow's header). Roles must be account ids. */
  setScreenRoles(projectId: Id, screenId: string, patch: { roles: string[] | null; primaryRole: string | null }): Screen;
  /** Screens that differ only by a role prefix and look like one screen (decision 12). */
  roleMerges(projectId: Id): RoleMerge[];
  /**
   * Fold the member screens into `merge.into` as role variants: shots and comments of a member with role R move
   * to `<device>@R` keys of the merged screen, the merged screen takes the base member's history, the old ids become
   * aliases. Run when a merge-roles task is applied. Idempotent.
   */
  mergeRoleScreens(projectId: Id, merge: RoleMerge): { into: string; moved: { screenId: string; shots: number; comments: number }[] };
  /**
   * The working board, a ref (time travel), or an explore page's captures (pageId; the base page is the working board).
   * `guest`: a guest's read, which may reuse a worktree page's git state a few seconds old.
   */
  board(projectId: Id, lens?: { ref?: string; pageId?: Id; guest?: boolean }): Promise<Board>;
  /**
   * Persist flows, screens and edges found in the repo (marks missing ones removed). `proposed`: flows a task is
   * adding, stored as proposed by it in the same pass, so they never take a screen from an applied flow, not even
   * for one sync.
   */
  syncFlows(projectId: Id, flows: DiscoveredFlow[], proposed?: { taskId: Id; flowIds: string[] }): Promise<Flow[]>;
  flows(projectId: Id): Flow[];
  updateFlow(projectId: Id, flowId: string, patch: Partial<Pick<Flow, "quarantined" | "health">>): Flow;
  /**
   * Store a run's screenshots. Baseline runs (main checkout): a shot becomes a new version only when the
   * perceptual diff vs the current version exceeds the threshold; otherwise it confirms it. Task runs
   * (taskId set): try shots with no version. Tainted runs: stored, never versions.
   */
  ingest(input: IngestInput): Promise<IngestResult>;
  /** Mark a run's flow as failed at a step (lane shows it; last good shots stay). */
  recordFailure(projectId: Id, flowId: string, failure: NonNullable<Flow["health"]["failure"]>): void;
  /**
   * The screen with its version history (`versions`: the baseline shots, oldest first). With a pageId,
   * `current` is that page's pick and `pageShots` the shots captured on it (oldest first).
   */
  screen(projectId: Id, screenId: string, opts?: { pageId?: Id; ref?: string }): Promise<ScreenDetail>;
  shot(shotId: Id): Shot;
  /** device: only shots of that stored device ("" = the app's primary). */
  shots(projectId: Id, filter: { taskId?: Id; runId?: Id; screenId?: string; device?: string; iteration?: number }): Shot[];
  setShotState(shotIds: Id[], state: Shot["state"]): void;
  /** Link try shots to a task iteration. */
  assignIteration(shotIds: Id[], taskId: Id, iteration: number, label: string): void;
  /** Take shots out of their try (a recapture of the same tree replaced them). */
  unassignIteration(shotIds: Id[]): void;
  /** Flows proposed by a task (explore / new-flow) are drawn dashed until applied. */
  setProposed(projectId: Id, flowIds: string[], taskId: Id | null): void;
  /**
   * Clear the *unexpected* badge: intended = new baseline. With intended = false the caller launches
   * the regression task itself (tasks.launch(…, "regression", { shotId })) before calling this, so a
   * failed launch leaves the badge up.
   */
  markIntended(shotId: Id, intended: boolean): Shot;
  /** Pixel diff of two shots: % changed and a diff image URL. */
  compare(a: Id, b: Id): Promise<{ percent: number; url: string; width: number; height: number }>;
  imagePath(projectId: Id, hash: string): string;
  /** Store bytes content-addressed; returns hash and size. */
  storeImage(projectId: Id, png: Buffer): Promise<{ hash: string; width: number; height: number }>;
  savePositions(projectId: Id, positions: Record<string, { x: number; y: number } | null>): void;
  /** Screens whose app inputs, flow file or flow watch globs cover any of `files` (repo-relative). */
  affectedScreens(projectId: Id, files: string[]): string[];
  /** affectedScreens of each file alone, in order, reading the config, flows and screens once. */
  affectedScreensEach?(projectId: Id, files: string[]): string[][];
  /**
   * The screens a change to `files` touches, as precisely as the data allows: element-map sources, then
   * route files, then flow files and watch globs. Never app-wide (that is only ever a suggestion).
   */
  scopeFor(projectId: Id, files: string[]): { screens: string[]; precision: "component" | "route" | "flow" | "app" };
  /** Drop the cached git state of the project's main checkout (a file was just written there): the next read recomputes it. */
  invalidateState?(projectId: Id): void;
  /** Absolute path of a stored element map (`<home>/projects/<id>/maps/<hash>.json`). */
  mapPath(projectId: Id, hash: string): string;
  /** The design system of the project's main checkout (tokens and components, as GET /design-system has it): the design canvas's guide reads it. */
  designSystem?(projectId: Id): Promise<DesignSystem>;
}

export interface CommentInput {
  screenId?: string | null;
  shotId?: Id | null;
  x: number;
  y: number;
  text: string;
  annotations?: Annotation[];
  attachmentIds?: Id[];
  /**
   * The element picked on the shot's element map; the service builds the comment's ElementTarget from the stored
   * map. `component` (an instance of the map's component table) or `depth` (an index into the element's `component`
   * names, maps without a table) makes the comment about that component too (owner only).
   */
  target?: TargetRef | null;
}

export interface CommentsService {
  list(projectId: Id, filter?: { status?: "open" | "resolved" | "all"; approval?: Approval | "all"; screenId?: string | null }): Comment[];
  get(id: Id): Comment;
  create(projectId: Id, input: CommentInput, author: Author): Comment;
  update(id: Id, patch: { text?: string; annotations?: Annotation[]; x?: number; y?: number }): Comment;
  delete(id: Id): void;
  /** A reply. Owner replies on a comment with a live task are forwarded to its thread. */
  reply(commentId: Id, text: string, author: Author): Reply;
  approveReply(commentId: Id, replyId: Id, approval: Approval): Comment;
  resolve(commentId: Id, resolved: boolean, by: Author, note?: string): Comment;
  approve(commentId: Id, approval: Approval): Comment;
  addAttachment(projectId: Id, file: { name: string; mime: string; bytes: Buffer }): Promise<Attachment>;
  attachmentPath(projectId: Id, attachmentId: Id): string;
  /** PNG of the pinned shot with the annotations and the pin drawn on it (for T3 attachments). */
  renderAnnotated(commentId: Id): Promise<string | null>;
  /**
   * The comment as `viewer` may see it: owners get it unchanged; guests get approved text plus their own
   * pending items, with thread ids and other guests' ids stripped. null when the viewer may not see it.
   * Used by the SSE stream and Board.notes.
   */
  forViewer(comment: Comment, viewer: Viewer): Comment | null;
}

export interface CaptureRequest {
  projectId: Id;
  /** Checkout to run from (main checkout, a task worktree, or a temp verify worktree). Default: the main checkout. */
  checkout?: string;
  app?: string;
  /** Flow ids, or screens (each mapped to the flows that take it). Neither = every flow of the surface(s). */
  flowIds?: string[];
  screenIds?: string[];
  /** Only these capture devices (ids of apps.<id>.devices; "desktop" for a Playwright app without devices). Apps with none of them are left out. Default: every device. */
  devices?: string[];
  trigger: RunTrigger;
  priority?: RunPriority;
  taskId?: Id | null;
  threadId?: string | null;
  /** The T3 run active when the agent asked (lease is held until it ends). */
  t3RunId?: string | null;
  requestedBy: Author;
  /** Run from this explore page's worktree (ensured first) and tag the shots; the base page's id is ignored. */
  pageId?: Id | null;
  /** Page runs: flow files from the main checkout ("base", the default) or from the page's own checkout. */
  flowsFrom?: "checkout" | "base";
  /**
   * Scoped capture (t3.captureScope "screen"): each flow stops right after its last screenshot of one of these
   * screens (Playwright: the open-session hold; Maestro: a copy of the flow cut after it). Flows that take none
   * of them run in full.
   */
  stopAtScreens?: Id[];
}

export interface RunnerService {
  discoverFlows(projectId: Id): Promise<DiscoveredFlow[]>;
  /** Queue runs (one per surface). Resolves once queued. */
  capture(req: CaptureRequest): Promise<Run[]>;
  /** Resolves when the run finishes; onProgress for every update. */
  wait(runId: Id, onProgress?: (run: Run) => void, signal?: AbortSignal): Promise<Run>;
  cancel(runId: Id): Run;
  run(runId: Id): Run;
  runs(projectId: Id | null, filter?: { active?: boolean; taskId?: Id; flowId?: string; limit?: number }): Run[];
  logPath(runId: Id): string;
  explore(projectId: Id, requestedBy: Author): Promise<Run[]>;
  tables(): TablesView;
  /** Owner action, or the agent's release_table. */
  freeTable(tableId: Id, reason: string): void;
  /** Free every lease held for this task / thread (task applied, discarded, turn ended). */
  releaseFor(holder: { taskId?: Id; threadId?: string }, reason: string): void;
  /** Called by the T3 module when a thread's run ends: frees its turn-scoped leases. */
  threadTurnEnded(threadId: string): void;
  devServers(projectId?: Id): DevServer[];
  stopDevServers(checkout: string): Promise<void>;
  /** PNG thumbnail of a table's device screen (cached a few seconds). */
  tableThumbnail(tableId: Id): Promise<Buffer | null>;
  /** Re-scan flows and sync them to the board. */
  refreshFlows(projectId: Id): Promise<Flow[]>;
  /**
   * Ensure the explore page's detached worktree (`<home>/projects/<id>/pages/<pageId>`) is on its branch's
   * tip, fetching first with `fetch`; returns its path. 409 page_busy while a run uses it.
   */
  pageCheckout(projectId: Id, pageId: Id, opts?: { fetch?: boolean }): Promise<string>;
  /** A capture run on this checkout is queued or under way (actions that would taint it wait: 409 checkout_busy). */
  busyCheckout?(projectId: Id, path: string): boolean;
  /**
   * Warm up in the background: sync a warm slot to `sha` (a thread's fork) or, without one, to the latest commit of
   * the base branch (fetched into vibeboard's own ref), install when the fingerprint changed, start `app`'s dev
   * server and the local stack when captures use it and it is down; then hold a device at each warm screen (runs
   * with trigger "warm", on tables free now, ended at once for any run that needs the table). Resolves once the
   * devices are started; never throws.
   */
  prewarm(input: { projectId: Id; sha?: string; app?: string }): Promise<void>;
  /** Each warm slot's commit, install fingerprint, dev servers and readiness. */
  warmStatus(projectId: Id): WarmStatus;
  /** The stations threads work in (src/shared/stations.ts). Optional: tests and module subsets run without them. */
  stations?: StationsApi;
}

export type SendTarget =
  | { kind: "new"; model?: ModelSelection | null; runtimeMode?: RuntimeMode | null }
  /** Add the comment to a live task: forwarded to its thread. */
  | { kind: "task"; taskId: Id }
  /** An existing T3 thread of the project (picked, not pasted). */
  | { kind: "thread"; threadId: string };

export interface LaunchArgs {
  text?: string;
  flowId?: string;
  shotId?: Id;
  model?: ModelSelection | null;
  runtimeMode?: RuntimeMode | null;
  /** Board things attached from the task bar: described in the prompt, screenshots attached. */
  context?: TaskContextRef[];
  /** Uploaded files (POST /attachments) to attach to the launch message. */
  attachmentIds?: Id[];
  /** The page it is launched for: the task is attached to it (explore: the base page only). */
  pageId?: Id;
  /** Explore: new screens it may capture (default: the page's budget). */
  budget?: number;
  /** Explore: only these sign-in roles ("public" for signed out). */
  roles?: string[];
  /** Explore: frontier items to capture first (they turn queued). */
  frontierIds?: Id[];
  /** merge-roles: the screens to fold into one with role variants (a GET role-merges suggestion; kept in tasks.plan). */
  merge?: RoleMerge;
  /** ask / explore: fork from this ref's commit instead of the main checkout's state (forces worktree mode). */
  baseRef?: string;
  /** The branch Apply lands on (default: the main checkout's branch). */
  targetBranch?: string;
  /** Its own worktree whatever the task mode (Setup → Local environment's "Set up with AI"); not taken from HTTP. */
  worktree?: boolean;
  /**
   * Internal, never read from HTTP: run the thread in this existing checkout (a page's worktree or the main
   * checkout), with no new worktree (Fix with AI). Must be the project's root or one of its worktrees.
   */
  checkoutPath?: string;
  /**
   * design and build threads (src/design, docs/plans/design-canvas.md). design: the frames to rework (none: new
   * frames) and the platform and device new frames get. build: the frames to build (required), the scope and the
   * owner's notes for the builder.
   */
  design?: { frameIds?: string[]; platform?: DesignPlatform; device?: string | null; scope?: DesignBuildScope; notes?: string };
}

export interface TasksService {
  /** Comment → T3 thread (forked from the commented shot). Idempotent per comment while a live task exists. */
  sendComment(commentId: Id, target: SendTarget, by: Author): Promise<Task>;
  /** Ask, explore, new-flow, fix-flow, regression and init tasks. */
  launch(projectId: Id, kind: Exclude<TaskKind, "comment">, args: LaunchArgs, by: Author): Promise<Task>;
  /** Settle a task without a try (setup confirmed, init dropped): archive its thread and clean up. */
  finish(taskId: Id, outcome: "applied" | "discarded", note: string, by: Author): Promise<Task>;
  /** Projects a task for `viewer` (returns null when a guest may not see it). */
  forViewer?(task: Task, viewer: Viewer): Task | null;
  /** Self-heal by hand: the `heal` prompt to a failed task's thread, or a relaunch of a refused launch. */
  heal(taskId: Id, input: { text?: string | null }, by: Author): Promise<Task>;
  /** Forward an owner (or approved guest) reply to the comment's live task thread. */
  forwardReply(commentId: Id, reply: Reply): Promise<void>;
  /** Agent-labelled try from the current worktree state (uses the latest untainted capture of that tree). */
  submitIteration(input: { taskId: Id; label: string; summary: string }): Promise<Iteration>;
  /** Called when a task thread's turn ends: capture and create a try if the worktree changed. */
  turnEnded(taskId: Id): Promise<void>;
  /** In-memory merge plan for the Apply dialog; touches nothing. */
  planApply(taskId: Id, iteration: number): Promise<ApplyPlan>;
  /** Apply try n (journaled, resumable): verify → commit → land (ff-only / CAS) → push → settle → resolve → free. */
  apply(input: { taskId: Id; iteration: number; mode: "merge" | "pr"; push: boolean; files?: string[]; overrideRegressions?: boolean; /** Commit without a signature although git is set to sign (the owner's choice, after signing failed). */ unsigned?: boolean }, by: Author): Promise<Task>;
  /** Answer the thread's pending request (approval / question / plan). */
  respond(taskId: Id, response: { requestId: string; decision?: "approve" | "deny"; text?: string }): Promise<void>;
  /** Send queued (waiting-t3) tasks once T3 is back. */
  flushOutbox(): Promise<void>;
  discard(taskId: Id, by: Author): Promise<Task>;
  /** Resume a stopped apply (push failed, verify blocked, crash) from its journal. */
  retryApply(taskId: Id, by: Author, opts?: { unsigned?: boolean; overrideRegressions?: boolean }): Promise<Task>;
  /** A local branch holding try n as one commit on its target, to check out or push by hand. Never moves a branch. */
  tryBranch(taskId: Id, iteration: number): Promise<{ branch: string; sha: string }>;
  /** Send the `rebase` template to the task's thread for try n (Apply conflict / behind target). */
  askRebase(taskId: Id, iteration: number): Promise<void>;
  setRuntimeMode(taskId: Id, mode: RuntimeMode): Promise<Task>;
  /** T3's prepared-run.retry (worktree preparation failed). */
  retryPreparation(taskId: Id): Promise<void>;
  /** The owner looked at try n (clears "New try"). */
  markSeen(taskId: Id, iteration: number): void;
  list(projectId: Id | null, filter?: { state?: Task["state"][]; commentId?: Id }): Task[];
  get(taskId: Id): Task;
  /** The live task whose worktree (or, in root mode, thread) owns this path. */
  byCheckout(path: string): Task | null;
  byThread(threadId: string): Task | null;
  messages(taskId: Id): Promise<ThreadMessage[]>;
  /** Send a free-form message to the task's thread (from the task drawer). */
  say(taskId: Id, text: string, by: Author): Promise<void>;
  setModel(taskId: Id, model: ModelSelection): Promise<Task>;
  interrupt(taskId: Id): Promise<void>;
}

export interface T3Service {
  status(): T3Status;
  /** Store credentials (pairing token exchanged at /oauth/token, or a bearer) and connect. */
  connect(input: { pairingToken?: string; token?: string; baseUrl?: string }): Promise<T3Status>;
  catalog(): ModelCatalog | null;
  /** "Claude Opus 5.5 · High" */
  modelLabel(sel: ModelSelection | null): string | null;
  defaultModel(): ModelSelection | null;
  /** T3's projects (from the shell snapshot); empty while T3 is not connected. */
  projects(): { id: string; title: string; workspaceRoot: string }[];
  threads(projectId?: Id): ThreadInfo[];
  thread(threadId: string): ThreadInfo | null;
  /** Ensure a T3 project exists for this root; returns its id. */
  ensureProject(root: string, title: string): Promise<string>;
  launchThread(input: {
    /** Stable: retries with the same key never create a second thread. */
    idempotencyKey: string;
    projectRoot: string;
    title: string;
    prompt: string;
    model: ModelSelection | null;
    runtimeMode: RuntimeMode | null;
    workspace: { type: "root" } | { type: "worktree"; baseRef: string; branch: string } | { type: "existing_worktree"; worktreePath: string; branch?: string };
    attachments?: { path: string; name: string; mime: string }[];
  }): Promise<{ threadId: string }>;
  sendMessage(threadId: string, text: string, opts?: { idempotencyKey?: string; attachments?: { path: string; name: string; mime: string }[] }): Promise<void>;
  settle(threadId: string): Promise<void>;
  unsettle(threadId: string): Promise<void>;
  archive(threadId: string): Promise<void>;
  /** run.interrupt on the active run (holdQueue keeps queued messages from starting). */
  interrupt(threadId: string, opts?: { holdQueue?: boolean }): Promise<void>;
  /** Resolves when the thread has no active run (or rejects after timeoutMs). */
  waitIdle(threadId: string, timeoutMs: number): Promise<void>;
  setModel(threadId: string, model: ModelSelection): Promise<void>;
  setRuntimeMode(threadId: string, mode: RuntimeMode): Promise<void>;
  setAutoSettle(threadId: string, enabled: boolean): Promise<void>;
  respond(threadId: string, requestId: string, response: { decision?: "approve" | "deny"; text?: string }): Promise<void>;
  retryPreparation(threadId: string): Promise<void>;
  removeWorktree(threadId: string, worktreePath: string): Promise<void>;
  transcript(threadId: string): Promise<ThreadMessage[]>;
  deviceOpen(threadId: string, udid: string, platform: "ios" | "android"): Promise<void>;
  deviceClose(threadId: string, udid: string): Promise<void>;
  /** T3's commit/push/PR for a worktree, linked to the thread. */
  commitPushPr(input: { threadId: string; cwd: string; title: string; body: string }): Promise<{ url: string | null; number: number | null }>;
  /** Editors T3 can open files in (server config availableEditors); empty while T3 is not connected. */
  editors(): string[];
  /** Open a file (or reveal it in the file manager) on the machine through T3; `editor` defaults to the first available one. */
  openInEditor(path: string, opts?: { editor?: string; line?: number; reveal?: boolean }): Promise<void>;
  /** Branches of the repo at `cwd` (vcs.listRefs). */
  listRefs(cwd: string, query?: string): Promise<{ name: string; current: boolean; isRemote: boolean; worktreePath: string | null }[]>;
  /** A pull request's status, checks and review (pullRequests.summary + checks); null when T3 does not know it. */
  prDetail(input: { t3ProjectId: string; repository: string; number: number }): Promise<PrDetail | null>;
  /** Merge / mark ready / update branch / close (pullRequests.runAction; needs source-control:write). */
  prAction(input: { t3ProjectId: string; repository: string; number: number; action: PrAction; mergeMethod?: "merge" | "squash" | "rebase" }): Promise<void>;
  /** A PR by number or URL (git.resolvePullRequest); null when there is none. */
  resolvePullRequest(cwd: string, reference: string): Promise<{ number: number; url: string; title: string | null; state: "open" | "closed" | "merged"; headBranch: string | null; baseBranch: string | null } | null>;
  /** "owner/name" of a T3 project's repository (its repositoryIdentity), null when unknown. */
  repository(t3ProjectId: string): string | null;
  /** Subscribe to thread changes (from subscribeShell). */
  onThread(listener: (thread: ThreadInfo, previous: ThreadInfo | null) => void): () => void;
  /** A thread's T3 run reached a terminal state (completed, failed, interrupted, cancelled). */
  onRunEnded(listener: (threadId: string, runId: string, status: string) => void): () => void;
  /** Fires on connect / disconnect. */
  onStatus(listener: (status: T3Status) => void): () => void;
  /** t3code://threads/<env>/<thread> */
  link(threadId: string): string | null;
}

/**
 * The design canvas (src/design, docs/plans/design-canvas.md): frames per project, kept as JSON files under
 * <home>/projects/<id>/design/ (no database table). Writes go through its routes and MCP tools; the tasks module
 * reads frames for Build and records which thread built them.
 */
export interface DesignService {
  /** The project's frames, in canvas order (creation order). */
  list(projectId: Id): DesignFrame[];
  /** Throws HttpError(404) for an unknown frame. */
  get(projectId: Id, frameId: string): DesignFrame;
  /** Frames as Build and the MCP tools describe them to an agent (exported HTML, links, specs). Unknown ids: 404. */
  exportFrames(projectId: Id, frameIds: readonly string[]): DesignFrameExport[];
  /** Record that a build thread took these frames (DesignFrame.build); emits design.changed. Unknown ids are skipped. */
  markBuilt(projectId: Id, frameIds: readonly string[], build: DesignBuildInfo): void;
  /** The PNG the canvas last rendered of the frame, when it is of the frame's current version; else null. */
  snapshot(projectId: Id, frameId: string): Promise<Buffer | null>;
}

export interface PagesService {
  /** The project's pages (the base page is created on demand); guests get explore pages and the work pages they may see. */
  list(projectId: Id, viewer?: Viewer, opts?: { archived?: boolean }): Page[];
  /** By id, or by kind and slug; throws HttpError(404). */
  get(projectId: Id, ref: PageRef): Page;
  /** The base explore page (created on demand from project.baseBranch). */
  basePage(projectId: Id): Page;
  create(projectId: Id, input: PageInput, by: Author): Promise<Page>;
  update(projectId: Id, pageId: Id, patch: PagePatch & Partial<Pick<Page, "issue" | "pr" | "checkout">>): Page;
  /** Delete a page; an explore page's worktree and dev servers go with it. */
  remove(projectId: Id, pageId: Id): Promise<void>;
  attachTask(projectId: Id, pageId: Id, taskId: Id): Page;
  /** The work page a task is attached to (null if none). */
  forTask(taskId: Id): Page | null;
  /**
   * The worktree page of one of the owner's own worktrees, found or created (a capture from that worktree keeps its
   * shots there). Null when `path` is not one: the main checkout, a task's worktree, a vibeboard checkout.
   */
  worktreePageFor?(projectId: Id, path: string): Promise<Page | null>;
  setScope(projectId: Id, pageId: Id, input: PageScopeInput, by: "owner" | "agent" | "auto"): Page;
  frontier(projectId: Id, pageId: Id, opts?: { state?: FrontierState[] }): FrontierItem[];
  reportFrontier(projectId: Id, pageId: Id, items: FrontierInput[], source: FrontierSource, taskId?: Id | null): FrontierItem[];
  updateFrontier(projectId: Id, itemId: Id, patch: { state?: FrontierState; priority?: number; taskId?: Id | null }): FrontierItem;
  /** The page's board: explore = the page lens; work = the base page narrowed to the scope, with before/after. */
  board(projectId: Id, page: PageRef, opts?: { ref?: string; viewer?: Viewer }): Promise<Board>;
  /**
   * Links found on a captured screen's element map (ingest): same-origin routes not on the board yet become
   * `link` frontier items of the page (pageId null = the base page), with the screen's roles.
   */
  noteLinks(projectId: Id, input: { pageId: Id | null; app: string; screenId: string; route: string | null; links: string[]; roles: string[] }): void;
}

export interface SetupService {
  /** The project's setup; a project without setup.json gets a synthesized "ready" one. */
  get(projectId: Id): ProjectSetup;
  save(projectId: Id, patch: SetupPatch & Partial<Pick<ProjectSetup, "state" | "initTaskId">>): ProjectSetup;
  /** From the init task's agent (submit_setup): validates, stores, state → proposed. Fixable problems throw HttpError(400). */
  submitProposal(taskId: Id, proposal: SetupProposalInput): ProjectSetup;
  /** Owner confirms: pages, accounts (no credentials here), frontier seed, memory, first explore. */
  confirm(projectId: Id, input: SetupConfirm, by: Author): Promise<ProjectSetup>;
  /** Launch the init task (read-only, root mode). */
  initialize(projectId: Id, input: { model?: ModelSelection | null }, by: Author): Promise<Task>;
  /** "Hide in captures": add a CSS selector to this machine's hide list of the project (hide false: take it off). */
  setCaptureHide(projectId: Id, selector: unknown, hide: boolean): ProjectSetup;
}

export interface PromptVars {
  [key: string]: string | number | boolean | null | undefined | PromptVars | PromptVars[];
}

export interface PromptsService {
  list(projectId?: Id): PromptTemplate[];
  get(name: PromptName, projectId?: Id): PromptTemplate;
  set(name: PromptName, body: string, scope: "machine" | "project", projectId?: Id, opts?: { model?: ModelSelection | null; runtimeMode?: RuntimeMode | null }): PromptTemplate;
  reset(name: PromptName, scope: "machine" | "project", projectId?: Id): PromptTemplate;
  /** Fill {{var}} / {{#if var}}…{{/if}} / {{#each list}}…{{/each}}. */
  render(name: PromptName, vars: PromptVars, projectId?: Id): string;
  /** Render with real data for the editor's live preview. */
  preview(name: PromptName, projectId: Id, opts?: { commentId?: Id; body?: string }): Promise<string>;
}

export interface NotifyService {
  notify(n: Omit<AppNotification, "id" | "createdAt" | "readAt">): AppNotification;
  list(opts?: { unreadOnly?: boolean; limit?: number }): AppNotification[];
  markRead(ids: Id[] | "all"): void;
}

export interface ShareService {
  status(): ShareStatus;
  start(): Promise<ShareStatus>;
  stop(): Promise<ShareStatus>;
  guests(): GuestLink[];
  /** Returns the link with the full token in `url` (shown once). */
  createGuest(input: { name: string; projectIds: Id[]; role: "comment" | "view"; expiresInDays?: number | null }): GuestLink;
  revokeGuest(id: Id): void;
  /** Resolve a guest token (from the URL or cookie) to a viewer; null if unknown/revoked/expired. */
  viewerForToken(token: string): Viewer | null;
}

export type DeepPartial<T> = { [K in keyof T]?: T[K] extends object ? DeepPartial<T[K]> : T[K] };
