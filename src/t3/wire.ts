// The subset of T3 Code's wire shapes (orchestration protocol 2) that vibeboard reads and sends.
// Verified against the T3 server bundle (packages/contracts/src/*) and a live read-only session;
// sanitized samples live in test/fake-t3/fixtures/. Optional keys may be absent on older servers.

export type WireRunStatus =
  | "preparing"
  | "queued"
  | "starting"
  | "running"
  | "waiting"
  | "completed"
  | "interrupted"
  | "failed"
  | "cancelled"
  | "rolled_back";

export const TERMINAL_RUN_STATUSES: readonly string[] = ["completed", "interrupted", "failed", "cancelled", "rolled_back"];

export type WireRuntimeMode = "approval-required" | "auto-accept-edits" | "auto" | "full-access";

export interface WireOptionSelection {
  id: string;
  value: string | boolean;
}

/** Canonical form; old data may carry `provider` instead of `instanceId` or an options object. */
export interface WireModelSelection {
  instanceId: string;
  model: string;
  options?: WireOptionSelection[];
}

export interface WirePullRequestLink {
  host: string;
  repository: string;
  number: number;
  url: string;
  source: "manual" | "created" | "agent" | "stack" | "stack-dismissed";
  linkedAt: string;
  snapshot: { state: "open" | "closed" | "merged"; title?: string; headBranch?: string; baseBranch?: string; mergedAt?: string | null } | null;
  stack?: unknown;
}

export interface WireLinkedPullRequest {
  projectId: string;
  repository: string;
  number: number;
  url: string;
}

export interface WireThreadShell {
  createdBy: "user" | "agent" | "system";
  creationSource: "web" | "mobile" | "mcp" | "provider" | "server";
  id: string;
  projectId: string;
  title: string;
  providerInstanceId: string;
  modelSelection: WireModelSelection;
  runtimeMode: WireRuntimeMode;
  interactionMode: "default" | "plan";
  branch: string | null;
  worktreePath: string | null;
  linkedPullRequest?: WireLinkedPullRequest | null;
  pullRequests?: WirePullRequestLink[];
  branchPullRequest?: WireLinkedPullRequest | null;
  latestRunId: string | null;
  latestRunRequestedAt?: string | null;
  latestRunStartedAt?: string | null;
  latestRunCompletedAt?: string | null;
  /** Non-null while a run is in flight. */
  activeRunId: string | null;
  activityRunStartedAt?: string | null;
  activityRunStatus?: "preparing" | "starting" | "running" | "waiting" | null;
  status: "idle" | WireRunStatus;
  lastError?: string | null;
  lastErrorClass?: string | null;
  pendingRuntimeRequest: { id: string; kind: string; createdAt: string } | null;
  latestVisibleMessage: { id: string; role: "user" | "assistant" | "system"; text: string; updatedAt: string } | null;
  latestUserMessageAt: string | null;
  hasActionableProposedPlan: boolean;
  itemCount: number;
  visibleItemCount: number;
  createdAt: string;
  updatedAt: string;
  archivedAt: string | null;
  settledOverride: "settled" | "active" | null;
  settledAt: string | null;
  unsettledAt?: string | null;
  autoSettleDisabledAt?: string | null;
  deletedAt: string | null;
  [key: string]: unknown;
}

/** The git remote T3 resolved for a project (absent until T3 resolved it; older servers send only key and locator). */
export interface WireRepositoryIdentity {
  /** "github.com/owner/name" */
  canonicalKey: string;
  locator: { source: "git-remote"; remoteName: string; remoteUrl: string };
  webUrl?: string;
  rootPath?: string;
  /** "owner/name": what PullRequestRef.repository takes. */
  displayName?: string;
  provider?: string;
  owner?: string;
  name?: string;
}

export interface WireProjectShell {
  id: string;
  title: string;
  workspaceRoot: string;
  repositoryIdentity?: WireRepositoryIdentity | null;
  defaultModelSelection: WireModelSelection | null;
  scripts: unknown[];
  createdAt: string;
  updatedAt: string;
  [key: string]: unknown;
}

export interface WireShellSnapshot {
  schemaVersion: number;
  snapshotSequence: number;
  projects: WireProjectShell[];
  threads: WireThreadShell[];
  archivedThreads: WireThreadShell[];
}

export type WireShellStreamItem =
  | { kind: "synchronized" }
  /** Without resolvedRepositoryIdentityRoots: authoritative. With it: a projects-only enrichment frame. */
  | { kind: "snapshot"; snapshot: WireShellSnapshot; resolvedRepositoryIdentityRoots?: string[] }
  | { kind: "project.updated"; sequence: number; project: WireProjectShell }
  | { kind: "project.removed"; sequence: number; projectId: string }
  | { kind: "thread.updated"; sequence: number; location: "active" | "archive"; thread: WireThreadShell }
  | { kind: "thread.removed"; sequence: number; location: "active" | "archive"; threadId: string };

export interface WireOptionDescriptor {
  id: string;
  label: string;
  description?: string;
  type: "select" | "boolean";
  options?: { id: string; label: string; description?: string; isDefault?: boolean }[];
  currentValue?: string | boolean;
  promptInjectedValues?: string[];
}

export interface WireProviderModel {
  slug: string;
  name: string;
  shortName?: string;
  aliases?: string[];
  isCustom: boolean;
  isDefault?: boolean;
  capabilities: { optionDescriptors?: WireOptionDescriptor[] } | null;
}

export interface WireServerProvider {
  instanceId: string;
  driver: string;
  displayName?: string;
  enabled: boolean;
  installed: boolean;
  version: string | null;
  status: "ready" | "warning" | "error" | "disabled";
  auth: { status: string; [key: string]: unknown };
  checkedAt: string;
  availability?: "available" | "unavailable";
  unavailableReason?: string;
  supportedRuntimeModes?: WireRuntimeMode[];
  models: WireProviderModel[];
  [key: string]: unknown;
}

export interface WireEnvironmentDescriptor {
  environmentId: string;
  label: string;
  platform: { os: string; arch: string; machine?: string };
  serverVersion: string;
  orchestrationProtocolVersion?: number;
  capabilities: Record<string, unknown>;
}

export interface WireServerSettings {
  defaultModelSelection?: WireModelSelection | null;
  defaultRuntimeMode?: WireRuntimeMode;
  projectSettingsOverrides?: Record<string, { defaultModelSelection?: WireModelSelection | null; defaultRuntimeMode?: WireRuntimeMode }>;
  [key: string]: unknown;
}

/** `server.getConfig` result (the fields vibeboard reads). */
export interface WireServerConfig {
  environment: WireEnvironmentDescriptor;
  providers: WireServerProvider[];
  settings: WireServerSettings;
  /** Editor ids shell.openInEditor accepts ("cursor", "vscode", "zed", …, "file-manager"); a late snapshot may fill it. */
  availableEditors?: string[];
  /** shell.openInEditor honors `reveal` for the file-manager editor. */
  shellRevealInFileManager?: boolean;
  shellRevealInFileManagerKind?: "finder" | "file-explorer" | "files";
  [key: string]: unknown;
}

export type WireServerConfigEvent =
  | { version: 1; type: "snapshot"; config: WireServerConfig }
  | { version: 1; type: "providerStatuses"; payload: { providers: WireServerProvider[] } }
  | { version: 1; type: "settingsUpdated"; payload: { settings: WireServerSettings } }
  | { version: 1; type: string; payload?: unknown };

export interface WireAuthSessionState {
  authenticated: boolean;
  scopes?: string[];
  permissions?: string[];
  sessionMethod?: string;
  expiresAt?: string;
}

export interface WireAccessTokenResult {
  access_token: string;
  issued_token_type: string;
  token_type: "Bearer" | "DPoP";
  /** Seconds. */
  expires_in: number;
  scope: string;
}

export interface WireChatAttachment {
  type: "image" | "file";
  id: string;
  name: string;
  mimeType: string;
  sizeBytes: number;
}

export interface WireUploadUrl {
  attachmentId: string;
  relativeUrl: string;
  expiresAt: number;
}

export type WireWorkspaceStrategy =
  | { type: "root"; branch?: string }
  | { type: "existing_worktree"; worktreePath: string; branch?: string }
  | { type: "worktree"; baseRef: string; branch?: string; startFromOrigin?: boolean };

export interface WireLaunchResult {
  threadId: string;
  projection: unknown;
  resumed: boolean;
}

export interface WireQuestion {
  id: string;
  header: string;
  question: string;
  options: { label: string; description: string; value?: string }[];
  multiSelect?: boolean;
}

/** A turn item, as carried by the transcript and thread projections (only the fields vibeboard reads). */
export interface WireTurnItem {
  id: string;
  type: string;
  status?: string;
  runId: string | null;
  startedAt: string | null;
  completedAt: string | null;
  updatedAt: string;
  messageId?: string;
  text?: string;
  streaming?: boolean;
  markdown?: string;
  message?: string;
  requestId?: string;
  requestKind?: string;
  prompt?: string;
  questions?: WireQuestion[];
  planId?: string;
  failure?: { message?: string; [key: string]: unknown };
  [key: string]: unknown;
}

export interface WireTranscript {
  threadId: string;
  title: string;
  updatedAt: string;
  items: { position: number; visibility: string; sourceThreadId: string; sourceItemId: string; item: WireTurnItem }[];
}

export interface WireThreadProjection {
  thread: Record<string, unknown>;
  runs: { id: string; status: string; [key: string]: unknown }[];
  runtimeRequests: { id: string; kind: string; status: string; [key: string]: unknown }[];
  plans: { id: string; kind: string; status: string; markdown?: string; [key: string]: unknown }[];
  turnItems: WireTurnItem[];
  [key: string]: unknown;
}

export interface WireGitActionResult {
  action: string;
  branch: { status: string; name?: string };
  commit: { status: string; commitSha?: string; subject?: string };
  push: { status: string; branch?: string; upstreamBranch?: string };
  pr: { status: string; url?: string; number?: number; baseBranch?: string; headBranch?: string; title?: string };
  toast: { title: string; description?: string; cta: unknown };
}

export type WireGitActionEvent =
  | { kind: "action_started"; actionId: string; cwd: string; action: string; phases: string[] }
  | { kind: "phase_started"; actionId: string; cwd: string; action: string; phase: string; label: string }
  | { kind: "hook_started" | "hook_output" | "hook_finished"; actionId: string; cwd: string; action: string; [key: string]: unknown }
  | { kind: "action_finished"; actionId: string; cwd: string; action: string; result: WireGitActionResult }
  | { kind: "action_failed"; actionId: string; cwd: string; action: string; phase: string | null; message: string };

/** `shell.openInEditor`: `cwd` is the path, with `:line` for editors that take one. */
export interface WireLaunchEditorInput {
  cwd: string;
  editor: string;
  reveal?: boolean;
}

/** `vcs.listRefs` (limit ≤ 200). */
export interface WireVcsListRefsInput {
  cwd: string;
  query?: string;
  refKind?: "all" | "local" | "remote";
  limit?: number;
}

export interface WireVcsRef {
  name: string;
  isRemote?: boolean;
  remoteName?: string;
  current: boolean;
  isDefault: boolean;
  worktreePath: string | null;
}

export interface WireVcsListRefsResult {
  refs: WireVcsRef[];
  isRepo: boolean;
  hasPrimaryRemote: boolean;
  nextCursor: number | null;
  totalCount: number;
}

export type WirePullRequestState = "open" | "closed" | "merged";

/** `git.resolvePullRequest {cwd, reference: "123" | "#123" | url}`. */
export interface WireResolvePullRequestResult {
  pullRequest: { number: number; title: string; url: string; baseBranch: string; headBranch: string; state: WirePullRequestState };
}

/** Addresses one pull request for the `pullRequests.*` methods (projectId is T3's project id). */
export interface WirePullRequestRef {
  projectId: string;
  /** "owner/name" */
  repository: string;
  number: number;
  host?: string;
}

/** `pullRequests.summary` (the fields vibeboard reads). */
export interface WirePullRequestSummary {
  provider: string;
  projectId: string;
  repository: string;
  number: number;
  title: string;
  url: string;
  state: WirePullRequestState;
  isDraft?: boolean;
  headBranch: string;
  baseBranch: string;
  mergedAt?: string | null;
  additions?: number;
  deletions?: number;
  changedFiles?: number;
  reviewDecision?: "approved" | "changes-requested" | "review-required" | null;
  checksState?: "passing" | "failing" | "pending" | null;
  mergeability?: "mergeable" | "conflicting" | "unknown";
  [key: string]: unknown;
}

export type WirePullRequestCheckStatus = "pending" | "action-required" | "success" | "failure" | "skipped" | "neutral" | "cancelled";

export interface WirePullRequestCheck {
  name: string;
  status: WirePullRequestCheckStatus;
  description: string | null;
  url: string | null;
  required?: boolean;
}

/** `pullRequests.checks` (null when the host has none); `state` is the PR's state, not the checks'. */
export interface WirePullRequestChecks {
  state: WirePullRequestState;
  checks: WirePullRequestCheck[];
}

/** `pullRequests.runAction` (Void; needs source-control:write). */
export interface WirePullRequestActionInput extends WirePullRequestRef {
  action: "merge" | "ready" | "draft" | "close" | "reopen" | "delete-branch" | "update-branch" | "enable-auto-merge" | "disable-auto-merge" | "revert" | "approve-workflows";
  mergeMethod?: "merge" | "squash" | "rebase";
  updateMethod?: "merge" | "rebase";
}

/** Effect RPC JSON framing. */
export type RpcClientMessage =
  | { _tag: "Request"; id: string; tag: string; payload: unknown; headers: [] }
  | { _tag: "Ack"; requestId: string }
  | { _tag: "Interrupt"; requestId: string }
  | { _tag: "Ping" }
  | { _tag: "Pong" }
  | { _tag: "Eof" };

export type RpcExit = { _tag: "Success"; value?: unknown } | { _tag: "Failure"; cause: unknown };

export type RpcServerMessage =
  | { _tag: "Exit"; requestId: string; exit: RpcExit }
  | { _tag: "Chunk"; requestId: string; values: unknown[] }
  | { _tag: "Defect"; defect: unknown }
  | { _tag: "Ping" }
  | { _tag: "Pong" };
