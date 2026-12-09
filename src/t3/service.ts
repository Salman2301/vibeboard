// T3Service: the session with the local T3 Code server. One RPC socket carries the shell and server-config
// streams and every command; the HTTP endpoints serve snapshots, transcripts and uploads.
import { realpathSync } from "node:fs";
import { readFile } from "node:fs/promises";
import { basename, isAbsolute, resolve } from "node:path";
import { HttpError, type Ctx, type T3Service } from "../core/context.ts";
import { uuid } from "../core/util.ts";
import type { Id, ModelCatalog, ModelSelection, PrAction, PrDetail, RuntimeMode, T3Status, ThreadInfo, ThreadMessage } from "../shared/types.ts";
import { catalogFromProviders, modelLabel, pickDefaultModel, toWireSelection } from "./catalog.ts";
import {
  activePlan,
  derivedId,
  editorLaunch,
  failedPreparationRun,
  IMAGE_MIME_TYPES,
  MAX_FILE_BYTES,
  MAX_IMAGE_BYTES,
  lastToolActivity,
  messagesFromTranscript,
  pendingSummary,
  prDetailFromWire,
  pullRequestFromGitEvents,
  questionAnswers,
  repositoryName,
  workspaceStrategy,
  type LaunchWorkspace,
} from "./commands.ts";
import { readT3Credentials, saveT3Credentials } from "./credentials.ts";
import { isT3Error, messageOf, T3Error } from "./errors.ts";
import {
  createWebSocketTicket,
  DEFAULT_T3_BASE_URL,
  exchangePairingToken,
  getAuthSession,
  getEnvironment,
  getRecentProjection,
  getShellSnapshot,
  getTranscript,
  normalizeBaseUrl,
  ORCHESTRATION_PROTOCOL,
  uploadAttachment,
  wsUrl,
} from "./http.ts";
import { RpcClient, type StreamHandle } from "./rpc.ts";
import { PLAN_REQUEST_ID, ShellState, type RunEnd } from "./shell.ts";
import type {
  WireChatAttachment,
  WireEnvironmentDescriptor,
  WireLaunchEditorInput,
  WireLaunchResult,
  WireProjectShell,
  WirePullRequestActionInput,
  WirePullRequestChecks,
  WirePullRequestRef,
  WirePullRequestSummary,
  WireResolvePullRequestResult,
  WireServerConfig,
  WireServerConfigEvent,
  WireShellStreamItem,
  WireThreadProjection,
  WireUploadUrl,
  WireVcsListRefsInput,
  WireVcsListRefsResult,
} from "./wire.ts";

export const REQUIRED_SCOPES = ["orchestration:read", "orchestration:operate"] as const;
const SOURCE_CONTROL_SCOPE = "source-control:write";
const PAIR_HINT = "t3 pair --scope orchestration:read --scope orchestration:operate --scope source-control:write --label vibeboard";
const NOT_PAIRED = `vibeboard is not paired with T3 yet: run \`${PAIR_HINT}\` and paste the token in Settings → Overview (T3 connection).`;
const BUSY_STATUSES = ["preparing", "queued", "starting", "running", "waiting"];

interface Session {
  baseUrl: string;
  token: string;
  /** null until T3 reported them. */
  scopes: string[] | null;
  expiresAt: string | null;
}

type Attachment = { path: string; name: string; mime: string };

export class T3ServiceImpl implements T3Service {
  private readonly ctx: Ctx;
  private session: Session | null = null;
  private rpc: RpcClient | null = null;
  private env: WireEnvironmentDescriptor | null = null;
  private config: WireServerConfig | null = null;
  private catalogValue: ModelCatalog | null = null;
  private shell: ShellState;
  private shellStream: StreamHandle | null = null;
  private configStream: StreamHandle | null = null;
  /** Why there is no session (bad credentials file), shown in the status. */
  private setupError: string | null = null;
  private lastStatusJson = "";
  private streamFailures = 0;
  private lastStreamFailureAt = 0;
  private readonly threadListeners = new Set<(thread: ThreadInfo, previous: ThreadInfo | null) => void>();
  private readonly runListeners = new Set<(threadId: string, runId: string, status: string) => void>();
  private readonly statusListeners = new Set<(status: T3Status) => void>();
  /** `${threadId}:${requestId}` → one-line summary of what the agent waits on (null: nothing to say). */
  private readonly summaries = new Map<string, string | null>();
  /** What each working thread does now (lastToolActivity of its projection), refreshed at most every 3 s while it works. */
  private readonly activities = new Map<string, { text: string | null; at: number }>();
  private readonly projectCreates = new Map<string, Promise<string>>();

  constructor(ctx: Ctx) {
    this.ctx = ctx;
    this.shell = this.newShell();
  }

  // ------------------------------------------------------------------ lifecycle

  /** Connect with stored credentials, if any. Never throws: problems show up in status(). */
  start(): void {
    try {
      const creds = readT3Credentials(this.ctx.home);
      if (creds.t3Token) {
        this.session = {
          baseUrl: normalizeBaseUrl(creds.t3BaseUrl ?? this.preferredBaseUrl()),
          token: creds.t3Token,
          scopes: creds.t3Scopes ?? null,
          expiresAt: creds.t3TokenExpiresAt ?? null,
        };
      }
    } catch (error) {
      this.setupError = messageOf(error);
      this.ctx.log.warn("t3: cannot read the stored T3 session", { error: this.setupError });
    }
    if (this.session) this.startClient();
    else void this.loadEnvironment(this.preferredBaseUrl());
    this.emitStatus();
  }

  stop(): void {
    this.closeStreams();
    this.rpc?.stop();
    this.rpc = null;
  }

  async connect(input: { pairingToken?: string; token?: string; baseUrl?: string }): Promise<T3Status> {
    const baseUrl = normalizeBaseUrl(input.baseUrl?.trim() || this.session?.baseUrl || this.preferredBaseUrl());
    let token = input.token?.trim() || null;
    if (input.pairingToken?.trim()) {
      const exchanged = await exchangePairingToken(baseUrl, pairingCredential(input.pairingToken));
      if (exchanged.token_type !== "Bearer") throw new T3Error("t3_rejected", `T3 issued a ${exchanged.token_type} token; vibeboard needs a Bearer token (pair against the local T3, not through T3 Connect).`);
      token = exchanged.access_token;
    }
    if (!token) {
      if (!this.session) throw new HttpError(400, "Paste a pairing token from `t3 pair`, or a bearer token.", "t3_no_token");
      token = this.session.token;
    }
    const auth = await getAuthSession(baseUrl, token);
    if (!auth.authenticated) throw new T3Error("t3_auth", "T3 did not accept the token (expired, revoked or for another T3).");
    const scopes = auth.scopes ?? auth.permissions ?? [];
    const missing = REQUIRED_SCOPES.filter((s) => !scopes.includes(s));
    if (missing.length > 0) throw new T3Error("t3_scope", `The token lacks ${missing.join(" and ")}. Pair again with: ${PAIR_HINT}`);
    this.session = { baseUrl, token, scopes, expiresAt: auth.expiresAt ?? null };
    this.setupError = null;
    saveT3Credentials(this.ctx.home, { t3Token: token, t3BaseUrl: baseUrl, t3TokenExpiresAt: auth.expiresAt ?? null, t3Scopes: scopes });
    this.startClient();
    this.emitStatus();
    await this.rpc?.waitReady(15_000);
    return this.status();
  }

  // ------------------------------------------------------------------ state

  status(): T3Status {
    const connected = this.rpc?.connected === true;
    return {
      connected,
      paired: this.session !== null,
      baseUrl: this.session?.baseUrl ?? this.preferredBaseUrl(),
      environmentId: this.env?.environmentId ?? null,
      environmentLabel: this.env?.label ?? null,
      serverVersion: this.env?.serverVersion ?? null,
      tokenExpiresAt: this.session?.expiresAt ?? null,
      error: connected ? null : this.problem(),
    };
  }

  catalog(): ModelCatalog | null {
    return this.catalogValue;
  }

  modelLabel(sel: ModelSelection | null): string | null {
    return modelLabel(this.catalogValue, sel);
  }

  defaultModel(): ModelSelection | null {
    return this.defaultModelFor(null);
  }

  projects(): { id: string; title: string; workspaceRoot: string }[] {
    return [...this.shell.projects.values()].map((p) => ({ id: p.id, title: p.title, workspaceRoot: p.workspaceRoot }));
  }

  threads(projectId?: Id): ThreadInfo[] {
    if (!projectId) return this.shell.allThreads();
    const t3ProjectId = this.t3ProjectIdOf(projectId);
    return t3ProjectId ? this.shell.threadsOfProject(t3ProjectId) : [];
  }

  thread(threadId: string): ThreadInfo | null {
    return this.shell.thread(threadId);
  }

  link(threadId: string): string | null {
    return this.env ? `t3code://threads/${encodeURIComponent(this.env.environmentId)}/${encodeURIComponent(threadId)}` : null;
  }

  onThread(listener: (thread: ThreadInfo, previous: ThreadInfo | null) => void): () => void {
    this.threadListeners.add(listener);
    return () => this.threadListeners.delete(listener);
  }

  onRunEnded(listener: (threadId: string, runId: string, status: string) => void): () => void {
    this.runListeners.add(listener);
    return () => this.runListeners.delete(listener);
  }

  onStatus(listener: (status: T3Status) => void): () => void {
    this.statusListeners.add(listener);
    return () => this.statusListeners.delete(listener);
  }

  // ------------------------------------------------------------------ projects and threads

  async ensureProject(root: string, title: string): Promise<string> {
    await this.whenSynced();
    const existing = this.findProject(root);
    if (existing) return existing.id;
    const key = canonicalPath(root);
    const inFlight = this.projectCreates.get(key);
    if (inFlight) return inFlight;
    const create = this.createProject(root, title).finally(() => this.projectCreates.delete(key));
    this.projectCreates.set(key, create);
    return create;
  }

  async launchThread(input: Parameters<T3Service["launchThread"]>[0]): Promise<{ threadId: string }> {
    const projectId = await this.ensureProject(input.projectRoot, basename(resolve(input.projectRoot)));
    const model = input.model ?? this.defaultModelFor(projectId);
    if (!model) throw new T3Error("t3_rejected", "T3 has no enabled model provider to launch a thread with.");
    const attachments = await this.upload(input.attachments ?? []);
    const title = input.title.trim() || "vibeboard task";
    const threadId = derivedId("thread", input.idempotencyKey);
    // The idempotency key is the command id: a retry replays T3's receipt for it (same thread, same message)
    // instead of creating a second thread. reuseExistingThread is not used: T3 only accepts it for a thread
    // that already exists and is empty.
    const result = await this.client().request<WireLaunchResult>(
      "orchestration.launchThread",
      {
        commandId: input.idempotencyKey,
        creationSource: "server",
        threadId,
        projectId,
        title: title.slice(0, 200),
        modelSelection: toWireSelection(model),
        runtimeMode: this.runtimeModeFor(projectId, input.runtimeMode),
        interactionMode: "default",
        workspaceStrategy: workspaceStrategy(input.workspace as LaunchWorkspace),
        initialMessage: { messageId: derivedId("message", input.idempotencyKey), text: input.prompt, attachments },
      },
      { timeoutMs: 120_000 },
    );
    return { threadId: result?.threadId ?? threadId };
  }

  async sendMessage(threadId: string, text: string, opts: { idempotencyKey?: string; attachments?: Attachment[] } = {}): Promise<void> {
    const attachments = await this.upload(opts.attachments ?? []);
    const commandId = opts.idempotencyKey ?? uuid();
    await this.dispatchMessage(threadId, text, { commandId, attachments });
  }

  settle(threadId: string): Promise<void> {
    return this.dispatch({ type: "thread.settle", threadId });
  }

  unsettle(threadId: string): Promise<void> {
    return this.dispatch({ type: "thread.unsettle", threadId, reason: "user" });
  }

  archive(threadId: string): Promise<void> {
    return this.dispatch({ type: "thread.archive", threadId });
  }

  async interrupt(threadId: string, opts: { holdQueue?: boolean } = {}): Promise<void> {
    const runId = this.shell.shell(threadId)?.activeRunId;
    if (!runId) return;
    await this.dispatch({ type: "run.interrupt", threadId, runId, ...(opts.holdQueue ? { holdQueue: true } : {}) });
  }

  waitIdle(threadId: string, timeoutMs: number): Promise<void> {
    if (this.shell.loaded && this.isIdle(threadId)) return Promise.resolve();
    return new Promise((resolvePromise, reject) => {
      const check = () => {
        if (!this.shell.loaded || !this.isIdle(threadId)) return;
        cleanup();
        resolvePromise();
      };
      const offThread = this.onThread((thread) => {
        if (thread.threadId === threadId) check();
      });
      const offStatus = this.onStatus(check);
      const timer = setTimeout(() => {
        cleanup();
        reject(new T3Error("t3_timeout", `The T3 thread was still busy after ${Math.round(timeoutMs / 1000)}s`));
      }, timeoutMs);
      const cleanup = () => {
        clearTimeout(timer);
        offThread();
        offStatus();
      };
    });
  }

  setModel(threadId: string, model: ModelSelection): Promise<void> {
    return this.dispatch({ type: "thread.model-selection.set", threadId, modelSelection: toWireSelection(model) });
  }

  setRuntimeMode(threadId: string, mode: RuntimeMode): Promise<void> {
    return this.dispatch({ type: "thread.runtime-mode.set", threadId, runtimeMode: mode });
  }

  setAutoSettle(threadId: string, enabled: boolean): Promise<void> {
    return this.dispatch({ type: "thread.auto-settle.set", threadId, enabled });
  }

  async respond(threadId: string, requestId: string, response: { decision?: "approve" | "deny"; text?: string }): Promise<void> {
    const text = response.text?.trim() || null;
    if (!response.decision && !text) throw new HttpError(400, "Answer with approve / deny or some text.", "t3_empty_answer");
    const projection = await this.projection(threadId);
    if (requestId === PLAN_REQUEST_ID) return this.respondToPlan(threadId, projection, response.decision ?? null, text);

    const isQuestion = questionAnswers(projection, requestId, "") !== null;
    if (isQuestion) {
      if (text) {
        await this.dispatch({ type: "runtime-request.respond", threadId, requestId, answers: questionAnswers(projection, requestId, text) });
      } else if (response.decision === "deny") {
        await this.dispatch({ type: "thread.user-input.dismiss", threadId, requestId });
      } else {
        throw new HttpError(400, "The agent asked a question: answer it with text.", "t3_needs_text");
      }
      return;
    }
    // An approval: approve / deny, and any text goes to the agent as a follow-up message.
    const decision = response.decision ?? "deny";
    await this.dispatch({ type: "runtime-request.respond", threadId, requestId, decision: decision === "approve" ? "accept" : "decline" });
    if (text) await this.dispatchMessage(threadId, text, { commandId: uuid(), attachments: [] });
  }

  async retryPreparation(threadId: string): Promise<void> {
    const runId = failedPreparationRun(await this.projection(threadId));
    if (!runId) throw new T3Error("t3_rejected", "This thread has no failed worktree preparation to retry.");
    await this.dispatch({ type: "prepared-run.retry", threadId, runId });
  }

  async removeWorktree(threadId: string, worktreePath: string): Promise<void> {
    this.requireScope(SOURCE_CONTROL_SCOPE, "Removing a worktree through T3");
    const cwd = this.projectRootOfThread(threadId);
    if (!cwd) throw new T3Error("t3_not_found", "T3 does not know this thread's project, so it cannot remove its worktree.");
    await this.client().request("vcs.removeWorktree", { cwd, path: worktreePath }, { timeoutMs: 120_000 });
  }

  async transcript(threadId: string): Promise<ThreadMessage[]> {
    const session = this.requireSession();
    return messagesFromTranscript(await getTranscript(session.baseUrl, session.token, threadId));
  }

  async deviceOpen(threadId: string, udid: string, platform: "ios" | "android"): Promise<void> {
    await this.client().request("device.open", { threadId, deviceId: udid, platform, boot: false });
  }

  async deviceClose(threadId: string, udid: string): Promise<void> {
    await this.client().request("device.close", { threadId, deviceId: udid });
  }

  async commitPushPr(input: { threadId: string; cwd: string; title: string; body: string }): Promise<{ url: string | null; number: number | null }> {
    this.requireScope(SOURCE_CONTROL_SCOPE, "Opening a pull request through T3");
    const message = (input.body.trim() ? `${input.title.trim()}\n\n${input.body.trim()}` : input.title.trim()).slice(0, 10_000);
    const t3ProjectId = this.shell.shell(input.threadId)?.projectId;
    const events = await this.client().collect(
      "git.runStackedAction",
      {
        actionId: uuid(),
        cwd: input.cwd,
        action: "commit_push_pr",
        ...(message ? { commitMessage: message } : {}),
        threadId: input.threadId,
        ...(t3ProjectId ? { projectId: t3ProjectId } : {}),
      },
      { timeoutMs: 10 * 60_000 },
    );
    return pullRequestFromGitEvents(events);
  }

  // ------------------------------------------------------------------ editors, refs and pull requests

  editors(): string[] {
    return (this.config?.availableEditors ?? []).filter((e): e is string => typeof e === "string");
  }

  async openInEditor(path: string, opts: { editor?: string; line?: number; reveal?: boolean } = {}): Promise<void> {
    if (!isAbsolute(path)) throw new HttpError(400, "openInEditor needs an absolute path", "invalid_path");
    const input: WireLaunchEditorInput = editorLaunch(path, opts, this.config);
    await this.client().request("shell.openInEditor", input, { timeoutMs: 30_000 });
  }

  async listRefs(cwd: string, query?: string): Promise<{ name: string; current: boolean; isRemote: boolean; worktreePath: string | null }[]> {
    const q = query?.trim().slice(0, 256);
    const input: WireVcsListRefsInput = { cwd, refKind: "all", limit: 200, ...(q ? { query: q } : {}) };
    const result = await this.client().request<WireVcsListRefsResult>("vcs.listRefs", input, { timeoutMs: 30_000 });
    return (result?.refs ?? []).map((r) => ({ name: r.name, current: r.current === true, isRemote: r.isRemote === true, worktreePath: r.worktreePath ?? null }));
  }

  async prDetail(input: { t3ProjectId: string; repository: string; number: number }): Promise<PrDetail | null> {
    const ref: WirePullRequestRef = { projectId: input.t3ProjectId, repository: input.repository, number: input.number };
    try {
      // Checks are optional: a host that cannot list them still has a summary.
      const [summary, checks] = await Promise.all([
        this.client().request<WirePullRequestSummary>("pullRequests.summary", ref, { timeoutMs: 30_000 }),
        this.client()
          .request<WirePullRequestChecks | null>("pullRequests.checks", ref, { timeoutMs: 30_000 })
          .catch((error) => {
            this.ctx.log.debug("t3: pullRequests.checks failed", { number: input.number, error: messageOf(error) });
            return null;
          }),
      ]);
      return prDetailFromWire(summary, checks, this.hasScope(SOURCE_CONTROL_SCOPE));
    } catch (error) {
      if (isT3Error(error) && error.code === "t3_not_found") return null;
      throw error;
    }
  }

  async prAction(input: { t3ProjectId: string; repository: string; number: number; action: PrAction; mergeMethod?: "merge" | "squash" | "rebase" }): Promise<void> {
    this.requireScope(SOURCE_CONTROL_SCOPE, "Changing a pull request through T3");
    const payload: WirePullRequestActionInput = {
      projectId: input.t3ProjectId,
      repository: input.repository,
      number: input.number,
      action: input.action,
      ...(input.action === "merge" && input.mergeMethod ? { mergeMethod: input.mergeMethod } : {}),
    };
    await this.client().request("pullRequests.runAction", payload, { timeoutMs: 120_000 });
  }

  async resolvePullRequest(cwd: string, reference: string): Promise<{ number: number; url: string; title: string | null; state: "open" | "closed" | "merged"; headBranch: string | null; baseBranch: string | null } | null> {
    try {
      const result = await this.client().request<WireResolvePullRequestResult>("git.resolvePullRequest", { cwd, reference: reference.trim() }, { timeoutMs: 60_000 });
      const pr = result?.pullRequest;
      if (!pr) return null;
      return { number: pr.number, url: pr.url, title: pr.title || null, state: pr.state ?? "open", headBranch: pr.headBranch || null, baseBranch: pr.baseBranch || null };
    } catch (error) {
      if (isT3Error(error) && error.code === "t3_not_found") return null;
      throw error;
    }
  }

  repository(t3ProjectId: string): string | null {
    return repositoryName(this.shell.projects.get(t3ProjectId)?.repositoryIdentity);
  }

  // ------------------------------------------------------------------ connection

  private startClient(): void {
    this.closeStreams();
    this.rpc?.stop();
    const session = this.session;
    if (!session) return;
    const rpc: RpcClient = new RpcClient({
      log: this.ctx.log,
      url: async () => {
        if (session.expiresAt && Date.parse(session.expiresAt) <= Date.now()) {
          throw new T3Error("t3_auth", `The T3 session expired on ${session.expiresAt.slice(0, 10)}. Pair again: ${PAIR_HINT}`);
        }
        return wsUrl(session.baseUrl, await createWebSocketTicket(session.baseUrl, session.token));
      },
      onOpen: () => this.sync(rpc, session),
      onState: () => this.emitStatus(),
    });
    this.rpc = rpc;
    rpc.start();
  }

  /** After every (re)connect: who we are, which server, the model catalog, then the shell from its snapshot. */
  private async sync(rpc: RpcClient, session: Session): Promise<void> {
    this.closeStreams();
    // A newer client (re-pairing) supersedes this one: stop before touching shared state.
    const stillCurrent = () => {
      if (rpc !== this.rpc) throw new T3Error("t3_offline", "Superseded by a newer T3 connection");
    };
    const auth = await getAuthSession(session.baseUrl, session.token);
    stillCurrent();
    if (!auth.authenticated) throw new T3Error("t3_auth", `T3 no longer accepts vibeboard's session. Pair again: ${PAIR_HINT}`);
    this.rememberAuth(session, auth.scopes ?? auth.permissions ?? null, auth.expiresAt ?? null);

    const env = await getEnvironment(session.baseUrl);
    stillCurrent();
    if (env.orchestrationProtocolVersion !== undefined && env.orchestrationProtocolVersion !== ORCHESTRATION_PROTOCOL) {
      throw new T3Error("t3_protocol", `T3 speaks orchestration protocol ${env.orchestrationProtocolVersion}; vibeboard speaks ${ORCHESTRATION_PROTOCOL}. Update ${env.orchestrationProtocolVersion > ORCHESTRATION_PROTOCOL ? "vibeboard" : "T3 Code"}.`);
    }
    if (this.env && this.env.environmentId !== env.environmentId) this.shell = this.newShell();
    this.env = env;

    const config = await rpc.request<WireServerConfig>("server.getConfig", {});
    stillCurrent();
    this.applyConfig(config);
    const configStream: StreamHandle = rpc.stream("subscribeServerConfig", {}, {
      onValues: (values) => {
        for (const value of values) this.applyConfigEvent(value as WireServerConfigEvent);
      },
      onEnd: (error) => this.streamEnded(rpc, "subscribeServerConfig", error, () => this.configStream === configStream),
    });
    this.configStream = configStream;

    const snapshot = await getShellSnapshot(session.baseUrl, session.token);
    stillCurrent();
    this.shell.applySnapshot(snapshot);
    const shellStream: StreamHandle = rpc.stream("orchestration.subscribeShell", { afterSequence: snapshot.snapshotSequence }, {
      onValues: (values) => {
        for (const value of values) this.shell.applyItem(value as WireShellStreamItem);
      },
      onEnd: (error) => this.streamEnded(rpc, "subscribeShell", error, () => this.shellStream === shellStream),
    });
    this.shellStream = shellStream;
    this.ctx.log.info(`t3: connected to ${env.label} (T3 ${env.serverVersion}) at ${session.baseUrl}`);
  }

  /**
   * A stream the server ended while the socket stayed up (restart, decode failure): drop the socket so the
   * reconnect resyncs from a fresh snapshot. Repeated failures back off, so a stream that keeps failing
   * cannot spin. A dropped socket needs nothing here: the reconnect resyncs anyway.
   */
  private streamEnded(rpc: RpcClient, name: string, error: T3Error | null, isCurrent: () => boolean): void {
    if (error?.code === "t3_offline" || rpc !== this.rpc) return;
    const now = Date.now();
    this.streamFailures = now - this.lastStreamFailureAt > 5 * 60_000 ? 1 : this.streamFailures + 1;
    this.lastStreamFailureAt = now;
    const delay = Math.min(30_000, 500 * 2 ** (this.streamFailures - 1));
    this.ctx.log.warn(`t3: ${name} ended${error ? `: ${error.message}` : ""}; resyncing in ${Math.round(delay / 1000)}s`);
    const timer = setTimeout(() => {
      void rpc.waitReady(30_000).then((ready) => {
        if (ready && rpc === this.rpc && isCurrent()) rpc.reconnectNow();
      });
    }, delay);
    timer.unref?.();
  }

  private closeStreams(): void {
    this.shellStream?.close();
    this.configStream?.close();
    this.shellStream = null;
    this.configStream = null;
  }

  private rememberAuth(session: Session, scopes: string[] | null, expiresAt: string | null): void {
    const changed = JSON.stringify(scopes) !== JSON.stringify(session.scopes) || expiresAt !== session.expiresAt;
    session.scopes = scopes;
    session.expiresAt = expiresAt;
    if (!changed || session !== this.session) return;
    try {
      saveT3Credentials(this.ctx.home, { t3TokenExpiresAt: expiresAt, t3Scopes: scopes });
    } catch (error) {
      this.ctx.log.warn("t3: could not update the stored session", { error: messageOf(error) });
    }
    this.emitStatus();
  }

  private async loadEnvironment(baseUrl: string): Promise<void> {
    try {
      this.env = await getEnvironment(baseUrl);
      this.emitStatus();
    } catch {
      // T3 not running: status already says so.
    }
  }

  private applyConfig(config: WireServerConfig): void {
    this.config = config;
    this.setCatalog(config.providers ?? []);
  }

  private applyConfigEvent(event: WireServerConfigEvent): void {
    if (!event || typeof event !== "object") return;
    if (event.type === "snapshot" && "config" in event) return this.applyConfig(event.config);
    if (!this.config) return;
    if (event.type === "providerStatuses") {
      const providers = (event.payload as { providers?: WireServerConfig["providers"] } | undefined)?.providers;
      if (providers) {
        this.config = { ...this.config, providers };
        this.setCatalog(providers);
      }
    } else if (event.type === "settingsUpdated") {
      const settings = (event.payload as { settings?: WireServerConfig["settings"] } | undefined)?.settings;
      if (settings) this.config = { ...this.config, settings };
    }
  }

  private setCatalog(providers: WireServerConfig["providers"]): void {
    const catalog = catalogFromProviders(providers, new Date().toISOString());
    const sameModels = this.catalogValue && JSON.stringify(this.catalogValue.providers) === JSON.stringify(catalog.providers);
    if (sameModels) return;
    this.catalogValue = catalog;
    this.ctx.bus.emit({ type: "t3.catalog", catalog });
    // Labels depend on the catalog.
    this.shell.refresh();
  }

  private problem(): string {
    if (!this.session) return this.setupError ?? NOT_PAIRED;
    if (this.session.expiresAt && Date.parse(this.session.expiresAt) <= Date.now()) {
      return `The T3 session expired on ${this.session.expiresAt.slice(0, 10)}. Pair again: ${PAIR_HINT}`;
    }
    return this.rpc?.error ?? "Connecting to T3…";
  }

  private emitStatus(): void {
    const status = this.status();
    const json = JSON.stringify(status);
    if (json === this.lastStatusJson) return;
    this.lastStatusJson = json;
    this.ctx.bus.emit({ type: "t3.status", status });
    for (const listener of [...this.statusListeners]) {
      try {
        listener(status);
      } catch (error) {
        this.ctx.log.error("t3: status listener failed", { error: messageOf(error) });
      }
    }
  }

  // ------------------------------------------------------------------ shell events

  private newShell(): ShellState {
    return new ShellState(
      {
        label: (sel) => modelLabel(this.catalogValue, sel),
        link: (threadId) => this.link(threadId),
        pendingSummary: (threadId, requestId) => this.summaries.get(`${threadId}:${requestId}`) ?? null,
        activity: (threadId) => this.activities.get(threadId)?.text ?? null,
      },
      {
        thread: (info, previous) => this.threadChanged(info, previous),
        runEnded: (end) => void this.runEnded(end),
      },
    );
  }

  private threadChanged(info: ThreadInfo, previous: ThreadInfo | null): void {
    if (info.pendingRequest) this.fetchPendingSummary(info.threadId, info.pendingRequest.id);
    if (info.state === "working") this.fetchActivity(info.threadId);
    else this.activities.delete(info.threadId);
    for (const listener of [...this.threadListeners]) {
      try {
        listener(info, previous);
      } catch (error) {
        this.ctx.log.error("t3: thread listener failed", { error: messageOf(error) });
      }
    }
  }

  private fetchActivity(threadId: string): void {
    const seen = this.activities.get(threadId);
    if (seen && Date.now() - seen.at < 3_000) return;
    this.activities.set(threadId, { text: seen?.text ?? null, at: Date.now() });
    this.projection(threadId)
      .then((projection) => {
        const text = lastToolActivity(projection.turnItems);
        if (text === (this.activities.get(threadId)?.text ?? null)) return;
        this.activities.set(threadId, { text, at: Date.now() });
        this.shell.refresh(threadId);
      })
      .catch((error) => this.ctx.log.debug("t3: could not read the thread's activity", { threadId, error: messageOf(error) }));
  }

  private fetchPendingSummary(threadId: string, requestId: string): void {
    const key = `${threadId}:${requestId}`;
    if (this.summaries.has(key)) return;
    this.summaries.set(key, null);
    if (this.summaries.size > 2_000) this.summaries.delete(this.summaries.keys().next().value as string);
    this.projection(threadId)
      .then((projection) => {
        const summary = pendingSummary(projection, requestId, requestId === PLAN_REQUEST_ID);
        if (!summary) return;
        this.summaries.set(key, summary);
        this.shell.refresh(threadId);
      })
      .catch((error) => {
        this.summaries.delete(key);
        this.ctx.log.debug("t3: could not read the pending request", { threadId, error: messageOf(error) });
      });
  }

  private async runEnded(end: RunEnd): Promise<void> {
    const status = end.status ?? (await this.lookupRunStatus(end.threadId, end.runId));
    try {
      this.ctx.services.runner?.threadTurnEnded(end.threadId);
    } catch (error) {
      this.ctx.log.error("t3: runner.threadTurnEnded failed", { error: messageOf(error) });
    }
    for (const listener of [...this.runListeners]) {
      try {
        listener(end.threadId, end.runId, status);
      } catch (error) {
        this.ctx.log.error("t3: run-ended listener failed", { error: messageOf(error) });
      }
    }
  }

  private async lookupRunStatus(threadId: string, runId: string): Promise<string> {
    try {
      const run = (await this.projection(threadId)).runs.find((r) => r.id === runId);
      return run?.status ?? "unknown";
    } catch {
      return "unknown";
    }
  }

  // ------------------------------------------------------------------ helpers

  private client(): RpcClient {
    if (!this.rpc) throw new T3Error("t3_offline", this.problem());
    return this.rpc;
  }

  private requireSession(): Session {
    if (!this.session) throw new T3Error("t3_offline", this.problem());
    return this.session;
  }

  private requireScope(scope: string, what: string): void {
    if (!this.hasScope(scope)) {
      throw new T3Error("t3_scope", `${what} needs the T3 scope ${scope}, which vibeboard's token lacks. Pair again with: ${PAIR_HINT}`);
    }
  }

  /** Unknown scopes (T3 did not report them) count as granted: T3 refuses for itself then. */
  private hasScope(scope: string): boolean {
    const scopes = this.requireSession().scopes;
    return !scopes || scopes.includes(scope);
  }

  /** Resolves once the shell is loaded; rejects (t3_offline) when T3 does not come up in time. */
  private async whenSynced(timeoutMs = 15_000): Promise<void> {
    const rpc = this.client();
    if (rpc.connected && this.shell.loaded) return;
    // A known failure (T3 down, connection dropped): fail fast so callers can queue instead of hanging.
    if (!rpc.connected && rpc.error) throw new T3Error("t3_offline", this.problem());
    if (!(await rpc.waitReady(timeoutMs)) || !this.shell.loaded) throw new T3Error("t3_offline", this.problem());
  }

  private dispatch(command: Record<string, unknown> & { type: string }, commandId: string = uuid()): Promise<void> {
    return this.client()
      .request("orchestration.dispatchCommand", { ...command, commandId }, { timeoutMs: 30_000 })
      .then(() => undefined);
  }

  /** message.dispatch: queued behind a busy run (never steers it), else started right away. */
  private dispatchMessage(threadId: string, text: string, opts: { commandId: string; attachments: WireChatAttachment[]; sourcePlanRef?: { threadId: string; planId: string } }): Promise<void> {
    const busy = !!this.shell.shell(threadId)?.activeRunId;
    return this.dispatch(
      {
        type: "message.dispatch",
        createdBy: "user",
        creationSource: "server",
        threadId,
        messageId: derivedId("message", opts.commandId),
        text,
        attachments: opts.attachments,
        ...(opts.sourcePlanRef ? { sourcePlanRef: opts.sourcePlanRef } : {}),
        dispatchMode: { type: busy ? "queue_after_active" : "start_immediately" },
      },
      opts.commandId,
    );
  }

  private async respondToPlan(threadId: string, projection: WireThreadProjection, decision: "approve" | "deny" | null, text: string | null): Promise<void> {
    if (decision === "approve") {
      const plan = activePlan(projection);
      if (!plan) throw new T3Error("t3_rejected", "The thread has no plan waiting to be implemented.");
      if (this.shell.shell(threadId)?.interactionMode === "plan") await this.dispatch({ type: "thread.interaction-mode.set", threadId, interactionMode: "default" });
      await this.dispatchMessage(threadId, text ?? "Implement the plan.", { commandId: uuid(), attachments: [], sourcePlanRef: { threadId, planId: plan.id } });
      return;
    }
    if (!text) throw new HttpError(400, "Say what to change in the plan.", "t3_needs_text");
    await this.dispatchMessage(threadId, text, { commandId: uuid(), attachments: [] });
  }

  private projection(threadId: string): Promise<WireThreadProjection> {
    const session = this.requireSession();
    return getRecentProjection(session.baseUrl, session.token, threadId);
  }

  /** Upload files for a message (images ≤ 10 MiB as images, the rest as files). */
  private async upload(files: Attachment[]): Promise<WireChatAttachment[]> {
    const out: WireChatAttachment[] = [];
    for (const file of files) {
      const bytes = await readFile(file.path).catch(() => {
        throw new HttpError(400, `Cannot read the attachment ${file.name}`, "t3_attachment");
      });
      if (bytes.length === 0) throw new HttpError(400, `The attachment ${file.name} is empty`, "t3_attachment");
      const asImage = IMAGE_MIME_TYPES.includes(file.mime) && bytes.length <= MAX_IMAGE_BYTES;
      if (!asImage && bytes.length > MAX_FILE_BYTES) throw new HttpError(400, `The attachment ${file.name} is over 50 MB`, "t3_attachment");
      const type = asImage ? "image" : "file";
      const name = (file.name.trim() || basename(file.path)).slice(0, 255);
      const mimeType = file.mime || "application/octet-stream";
      const target = await this.client().request<WireUploadUrl>("attachments.createUploadUrl", { type, name, mimeType, sizeBytes: bytes.length });
      await uploadAttachment(this.requireSession().baseUrl, target.relativeUrl, bytes, mimeType);
      out.push({ type, id: target.attachmentId, name, mimeType, sizeBytes: bytes.length });
    }
    return out;
  }

  private async createProject(root: string, title: string): Promise<string> {
    const projectId = uuid();
    const workspaceRoot = resolve(root);
    const created = await this.client().request<{ id?: string } | null>("projects.mutate", {
      type: "project.create",
      commandId: uuid(),
      projectId,
      title: title.trim() || basename(workspaceRoot),
      workspaceRoot,
    });
    const id = created?.id ?? projectId;
    // The shell stream reports it shortly; record it now so an immediate launch finds it.
    if (!this.shell.projects.has(id)) {
      const at = new Date().toISOString();
      const project: WireProjectShell = { id, title: title.trim() || basename(workspaceRoot), workspaceRoot, defaultModelSelection: null, scripts: [], createdAt: at, updatedAt: at };
      this.shell.projects.set(id, project);
    }
    this.ctx.log.info(`t3: created T3 project for ${workspaceRoot}`);
    return id;
  }

  private findProject(root: string): WireProjectShell | null {
    const wanted = canonicalPath(root);
    for (const project of this.shell.projects.values()) {
      if (project.deletedAt) continue;
      if (canonicalPath(project.workspaceRoot) === wanted) return project;
    }
    return null;
  }

  private t3ProjectIdOf(projectId: Id): string | null {
    const project = this.ctx.services.projects.get(projectId);
    return project.t3ProjectId ?? this.findProject(project.root)?.id ?? null;
  }

  private projectRootOfThread(threadId: string): string | null {
    const projectId = this.shell.shell(threadId)?.projectId;
    return projectId ? (this.shell.projects.get(projectId)?.workspaceRoot ?? null) : null;
  }

  private isIdle(threadId: string): boolean {
    const shell = this.shell.shell(threadId);
    return !shell || (!shell.activeRunId && !BUSY_STATUSES.includes(shell.status));
  }

  private preferredBaseUrl(): string {
    try {
      return normalizeBaseUrl(this.ctx.services.settings?.get().t3.baseUrl || DEFAULT_T3_BASE_URL);
    } catch {
      return DEFAULT_T3_BASE_URL;
    }
  }

  /** vibeboard's setting, then the T3 project's default, then T3's own defaults, then the first usable provider. */
  private defaultModelFor(t3ProjectId: string | null): ModelSelection | null {
    return pickDefaultModel({
      override: this.ctx.services.settings?.get().t3.defaultModel ?? null,
      catalog: this.catalogValue,
      settings: this.config?.settings ?? null,
      projectDefault: t3ProjectId ? this.shell.projects.get(t3ProjectId)?.defaultModelSelection : null,
      t3ProjectId,
    });
  }

  /** The caller's mode, then vibeboard's setting, then T3's per-project and global defaults (T3's own default is full-access). */
  private runtimeModeFor(t3ProjectId: string, requested: RuntimeMode | null): RuntimeMode {
    const settings = this.config?.settings;
    return (
      requested ??
      this.ctx.services.settings?.get().t3.runtimeMode ??
      settings?.projectSettingsOverrides?.[t3ProjectId]?.defaultRuntimeMode ??
      settings?.defaultRuntimeMode ??
      "full-access"
    );
  }
}

/** The token itself, or the token inside a pasted pairing link (`<base>/pair#token=…`). */
function pairingCredential(input: string): string {
  const trimmed = input.trim();
  const match = /[#?&]token=([^&\s]+)/.exec(trimmed);
  return match ? decodeURIComponent(match[1]) : trimmed;
}

/** Absolute, symlinks resolved when the path exists (macOS /tmp is /private/tmp), no trailing slash. */
function canonicalPath(path: string): string {
  const absolute = resolve(path);
  try {
    return realpathSync.native(absolute);
  } catch {
    return absolute;
  }
}
