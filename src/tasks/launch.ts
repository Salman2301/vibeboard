// Starting tasks: a comment sent to T3 (new thread, an existing task, or an existing thread),
// and ask (task bar) / explore / new-flow / split-flow / merge-roles / fix-flow / regression / init jobs, plus the design
// canvas's design (the AI designer) and build threads. The task row (with its launch key) is written before any
// network call; T3 being down parks the task in the outbox. Explore forks from the base branch and lands there; a
// task with a baseRef (a PR head) forks from that ref; init, question and design read the main checkout (root mode).
import { existsSync } from "node:fs";
import { HttpError } from "../core/context.ts";
import type { LaunchArgs, SendTarget } from "../core/context.ts";
import { newId, now, uuid } from "../core/util.ts";
import type { Author, Comment, Flow, GitState, Id, ModelSelection, Page, Project, PromptName, Reply, RoleMerge, RuntimeMode, Shot, Task, TaskContextRef, TaskKind } from "../shared/types.ts";
import { isApprovalOnly } from "../shared/types.ts";
import type { LaunchWorkspace } from "../t3/commands.ts";
import { checkContext, describeContext, type DescribedContext } from "./context.ts";
import type { Attachment3, TaskCore } from "./core.ts";
import { CONVERSING_STATES, errorText, isDefiniteT3Error, isFinal, realpathOr } from "./core.ts";
import { git, revParse } from "./exec.ts";
import { exploreLaunch, queueFrontier, rememberKnown } from "./explore.ts";
import { deviceSuffix, firstLine, forkRef, isBranchName, short, taskBranch } from "./naming.ts";
import type { Seat } from "./stationing.ts";
import type { TaskPlan, TaskRow } from "./store.ts";
import type { ExploreInput } from "./vars.ts";
import { accountsFile, listAccounts } from "../runner/accounts.ts";
import { localEnvOf } from "../setup/seed.ts";
import { seedBlocked } from "../shared/seed.ts";
import { splitCount, splitPlan } from "../shared/flowsteps.ts";
import { parseVariant } from "../shared/variants.ts";
import { DESIGN_PLATFORMS, designDevice, defaultDevice, type DesignFrame, type DesignPlatform } from "../shared/design.ts";
import { designApp, MAX_BUILD_FRAMES, type StoredDesign } from "./vars.ts";

type JobKind = Exclude<TaskKind, "comment">;

/** What #validateJob makes of a job: its title, branch slug, flow and kind-specific plan (tasks.plan). */
interface Job {
  title: string;
  slug: string;
  flowId: string | null;
  plan?: TaskPlan;
  /** design and build: the frames and settings it was started with, as kept with the launch args. */
  design?: StoredDesign;
}

/** The launch args as kept in kv `task-args:<id>` (core.pageArgs reads the page and budget fields for Task). */
interface StoredArgs {
  text: string;
  flowId: string | null;
  shotId: Id | null;
  context?: TaskContextRef[];
  attachmentIds?: Id[];
  author?: string;
  pageId?: Id | null;
  budget?: number | null;
  budgetUsed?: number;
  roles?: string[];
  frontierIds?: Id[];
  baseRef?: string | null;
  /** The checkout the thread runs in (LaunchArgs.checkoutPath), kept to launch it there. */
  checkoutPath?: string | null;
  /** design and build threads: the frames, platform, device, scope and notes (see StoredDesign). */
  design?: StoredDesign;
}

const argsKey = (taskId: Id): string => `task-args:${taskId}`;

/** Where a job forks from and lands: a commit to pin (else the main checkout's state), the mode, the target. */
interface ForkPlan {
  mode: "worktree" | "root";
  pin: string | null;
  targetBranch: string;
}

export class Launcher {
  readonly #core: TaskCore;
  readonly #delivering = new Set<Id>();

  constructor(core: TaskCore) {
    this.#core = core;
  }

  // ------------------------------------------------------------ comments

  async sendComment(commentId: Id, target: SendTarget, by: Author): Promise<Task> {
    const { comments } = this.#core.services;
    const comment = comments.get(commentId);
    if (comment.approval !== "approved") throw new HttpError(409, "Approve this comment before sending it to T3.", "not_approved");
    if (comment.status !== "open") throw new HttpError(409, "Reopen this comment before sending it to T3.", "resolved");
    const live = this.#core.store.tasks(comment.projectId, { commentId }).find((t) => !isFinal(t.state));
    if (live) {
      if (target.kind === "task" && target.taskId !== live.id) throw new HttpError(409, `This comment is already on task #${live.number}.`, "already_sent");
      return this.#core.toTask(live);
    }
    if (target.kind === "task") return this.addToTask(target.taskId, comment, by);
    if (target.kind === "thread") return this.bindThread(target.threadId, comment, by);
    return this.#newCommentTask(comment, target, by);
  }

  async #newCommentTask(comment: Comment, target: Extract<SendTarget, { kind: "new" }>, by: Author): Promise<Task> {
    const core = this.#core;
    const project = core.services.projects.get(comment.projectId);
    const shot = await this.#forkShot(project, core.vars.shot(comment.shotId));
    const settings = core.services.settings.get();
    const template = core.prompts.get("comment", project.id);
    const mode = settings.t3.taskMode;
    const number = core.store.nextNumber(project.id);
    const row = this.#newRow(project, {
      kind: "comment",
      number,
      title: this.#commentTitle(comment),
      mode,
      targetBranch: core.landingBranch(project.id, shot?.git.branch ?? project.baseBranch),
      branch: mode === "worktree" ? await this.#freeBranch(project.root, taskBranch(comment.screenId ?? "note", number)) : null,
      model: target.model ?? template.model ?? settings.t3.defaultModel ?? null,
      runtimeMode: target.runtimeMode ?? template.runtimeMode ?? settings.t3.runtimeMode ?? null,
    });
    core.store.transaction(() => {
      core.store.insertTask(row);
      core.store.addComment(row.id, comment.id);
    });
    core.emit(row.id);
    core.ctx.log.info("tasks: comment sent to T3", { taskId: row.id, commentId: comment.id, by: by.name });
    if (!(await this.#fork(row, project, shot))) return core.task(row.id);
    this.#prewarm(project, core.row(row.id), core.vars.shot(comment.shotId)?.app);
    await this.deliver(row.id);
    return core.task(row.id);
  }

  /** Add a comment to a live task; forwarded to its thread with the reply template. */
  async addToTask(taskId: Id, comment: Comment, by: Author): Promise<Task> {
    const core = this.#core;
    const row = core.row(taskId);
    if (row.projectId !== comment.projectId) throw new HttpError(400, "That task belongs to another project.", "wrong_project");
    if (isFinal(row.state) || !CONVERSING_STATES.concat(["waiting-t3", "sending"]).includes(row.state)) {
      throw new HttpError(409, `Task #${row.number} is ${row.state}: it takes no more comments.`, "task_closed");
    }
    core.store.addComment(row.id, comment.id);
    core.emit(row.id);
    // Not launched yet: the launch prompt lists every comment of the task.
    if (row.threadId) {
      const project = core.project(row);
      const vars = await core.vars.replyVars(project, row, comment, { author: comment.author, text: comment.text }, { newComment: true });
      const text = core.prompts.render("reply", vars, project.id);
      const attachments = await this.#commentAttachments(comment);
      await core.sendToThread(row, text, { key: `comment-${comment.id}-${row.id}`, attachments: attachments.files });
    }
    core.noteOnComment(comment.id, `Added to task #${row.number} by ${by.name}.`);
    return core.task(row.id);
  }

  /** Bind a comment to an existing T3 thread of the project (a picker, never a pasted id). */
  async bindThread(threadId: string, comment: Comment, by: Author): Promise<Task> {
    const core = this.#core;
    const thread = core.thread(threadId);
    if (!thread) throw new HttpError(404, "Unknown T3 thread (is T3 connected?)", "unknown_thread");
    const existing = core.store.tasksByThread(threadId).find((t) => !isFinal(t.state));
    if (existing) return this.addToTask(existing.id, comment, by);
    const project = core.services.projects.get(comment.projectId);
    const shot = await this.#forkShot(project, core.vars.shot(comment.shotId));
    // A thread without a worktree works in the main checkout: root mode.
    const mode = thread.worktreePath ? "worktree" : "root";
    const row = this.#newRow(project, {
      kind: "comment",
      number: core.store.nextNumber(project.id),
      title: this.#commentTitle(comment),
      mode,
      targetBranch: core.landingBranch(project.id, shot?.git.branch ?? project.baseBranch),
      branch: thread.branch,
      model: thread.model,
      runtimeMode: (thread.runtimeMode as RuntimeMode | null) ?? null,
    });
    row.threadId = threadId;
    row.worktreePath = thread.worktreePath ? realpathOr(thread.worktreePath) : project.root;
    // The comment goes to the thread right away, which starts (or queues) a run.
    row.state = thread.state === "needs" ? "needs-you" : "working";
    core.store.transaction(() => {
      core.store.insertTask(row);
      core.store.addComment(row.id, comment.id);
    });
    core.emit(row.id);
    // The fork is where the thread stands now (worktree), or the commented state (root mode).
    const forked = mode === "worktree" ? await this.#forkFromCheckout(row, project, row.worktreePath as string) : await this.#fork(row, project, shot);
    if (!forked) return core.task(row.id);
    core.services.t3.setAutoSettle(threadId, false).catch((error) => core.ctx.log.warn("tasks: could not turn off auto-settle", { threadId, error: errorText(error) }));
    const fresh = core.row(row.id);
    const { text, attachments } = await this.#launchMessage(fresh);
    try {
      await core.sendToThread(fresh, text, { key: `bind-${fresh.id}`, attachments });
      core.noteOnComments(fresh, `Sent to T3 thread "${thread.title ?? threadId}" · ${core.modelLabel(fresh)} — task #${fresh.number}.`);
    } catch (error) {
      core.update(fresh.id, { state: "failed", error: `T3 refused the message: ${errorText(error)}` });
      core.noteOnComments(fresh, `Could not send to T3: ${errorText(error)}`);
    }
    return core.task(row.id);
  }

  // ------------------------------------------------------------ jobs

  async launch(projectId: Id, kind: JobKind, args: LaunchArgs, by: Author): Promise<Task> {
    const core = this.#core;
    const project = core.services.projects.get(projectId);
    const job = await this.#validateJob(project, kind, args);
    if (args.context?.length) checkContext(core.ctx, project, args.context);
    for (const id of args.attachmentIds ?? []) {
      if (!existsSync(core.services.comments.attachmentPath(project.id, id))) throw new HttpError(404, `Unknown attachment "${id}"`, "unknown_attachment");
    }
    const explore = kind === "explore" ? await exploreLaunch(core.ctx, project, args) : null;
    const page = explore ? explore.page : this.#workPage(project, args.pageId);
    const settings = core.services.settings.get();
    const template = core.prompts.get(kind, project.id);
    const state = await core.services.git.state(project.id);
    if (state.quality === "unknown") throw new HttpError(409, `Could not read the git state of ${project.name}.`, "git_unknown");
    if (!state.head) throw new HttpError(409, "The repository has no commits yet: commit something first.", "no_commits");
    // Fix with AI runs in a checkout that exists (no new worktree); a question reads the main checkout.
    const own = args.checkoutPath ? await this.#ownCheckout(project, args.checkoutPath) : null;
    const plan: ForkPlan = own ? { mode: own.root ? "root" : "worktree", pin: null, targetBranch: own.branch ?? project.baseBranch } : await this.#plan(project, kind, args, state, settings.t3.taskMode);
    const number = core.store.nextNumber(project.id);
    const row = this.#newRow(project, {
      kind,
      number,
      title: job.title,
      mode: plan.mode,
      targetBranch: plan.targetBranch,
      branch: plan.mode === "worktree" ? (own ? own.branch : await this.#freeBranch(project.root, taskBranch(job.slug, number))) : null,
      model: args.model ?? template.model ?? settings.t3.defaultModel ?? null,
      // A question only reads and a design thread only draws on the canvas, both in the main checkout: the agent asks
      // before it touches anything there (git safety). vibeboard's own MCP tools are allowed, so drawing never waits.
      runtimeMode: isApprovalOnly(kind) ? "approval-required" : (args.runtimeMode ?? template.runtimeMode ?? settings.t3.runtimeMode ?? null),
    });
    row.flowId = job.flowId;
    if (job.plan) row.plan = job.plan;
    if (own && !own.root) row.worktreePath = own.path;
    const stored: StoredArgs = {
      text: args.text ?? "",
      flowId: args.flowId ?? null,
      shotId: args.shotId ?? null,
      context: args.context ?? [],
      attachmentIds: args.attachmentIds ?? [],
      author: by.name,
      pageId: page?.id ?? null,
      budget: explore?.budget ?? null,
      roles: explore?.roles ?? [],
      frontierIds: explore?.frontier.map((item) => item.id) ?? [],
      // Explore always forks from the base branch: a baseRef means nothing to it.
      baseRef: kind === "explore" || kind === "design" ? null : (args.baseRef ?? null),
      checkoutPath: own && !own.root ? own.path : null,
      ...(job.design ? { design: job.design } : {}),
    };
    core.store.transaction(() => {
      core.store.insertTask(row);
      core.store.kvSet(argsKey(row.id), stored);
      if (explore) rememberKnown(core, row.id, explore.known);
    });
    core.emit(row.id);
    core.ctx.log.info("tasks: job launched", { taskId: row.id, kind, mode: plan.mode, target: plan.targetBranch, by: by.name });
    if (kind === "build" && job.design) this.#markBuilt(project, row, job.design);
    if (explore) queueFrontier(core, project.id, explore.frontier, row.id);
    if (page && !explore) this.#attach(project, page, row.id);
    const forked = own ? await this.#forkFromCheckout(row, project, own.path) : plan.pin ? await this.#setFork(row, project, () => this.#pin(project.root, forkRef(row.id), plan.pin as string)) : await this.#forkFromState(row, project, state);
    if (!forked) return core.task(row.id);
    if (kind === "ask") this.#prewarm(project, core.row(row.id));
    // A build warms the apps its frames build into (each once).
    if (kind === "build") for (const app of job.design?.apps?.length ? job.design.apps : [undefined]) this.#prewarm(project, core.row(row.id), app);
    await this.deliver(row.id);
    return core.task(row.id);
  }

  /**
   * Init reads the main checkout (root mode, no branch). Explore forks from the base branch and lands
   * there, whatever the main checkout is on (root mode keeps the checkout's own state). A baseRef task (a
   * PR head) gets a worktree from that commit and lands on `targetBranch`. Others fork from the main
   * checkout as it is (in a worktree whatever the task mode when args.worktree).
   */
  async #plan(project: Project, kind: JobKind, args: LaunchArgs, state: GitState, taskMode: "worktree" | "root"): Promise<ForkPlan> {
    if (args.targetBranch !== undefined && !isBranchName(args.targetBranch)) throw new HttpError(400, `"${args.targetBranch}" is not a branch name.`, "invalid_target");
    if (kind === "init") {
      if (args.baseRef) throw new HttpError(409, "Project setup reads the main checkout as it is: it cannot fork from a ref.", "root_mode");
      return { mode: "root", pin: null, targetBranch: project.baseBranch };
    }
    // A question reads the project as it is and changes nothing; a design thread writes to the canvas only: no worktree.
    if (kind === "question" || kind === "design") return { mode: "root", pin: null, targetBranch: state.branch ?? project.baseBranch };
    if (kind === "explore") {
      if (taskMode === "root") return { mode: "root", pin: null, targetBranch: project.baseBranch };
      const base = await revParse(project.root, `refs/heads/${project.baseBranch}`);
      if (!base) throw new HttpError(409, `The base branch ${project.baseBranch} does not exist here: explore forks from it.`, "no_base_branch");
      return { mode: "worktree", pin: base, targetBranch: project.baseBranch };
    }
    if (args.baseRef) {
      if (kind !== "ask") throw new HttpError(400, "Only ask and explore tasks take a baseRef.", "invalid_base_ref");
      const sha = await revParse(project.root, args.baseRef);
      if (!sha) throw new HttpError(409, `${args.baseRef} is not a commit here: fetch it first.`, "unknown_ref");
      // Its own worktree, whatever the task mode: the main checkout is on other code.
      return { mode: "worktree", pin: sha, targetBranch: args.targetBranch ?? project.baseBranch };
    }
    // An ask that names an existing local branch ("committed on `fix/2064-…`") works on that branch:
    // forking from the base would make the agent redo work that is already there.
    if (kind === "ask") {
      for (const name of branchMentions(args.text ?? "")) {
        if (name === project.baseBranch) continue;
        const sha = await revParse(project.root, `refs/heads/${name}`);
        if (sha) return { mode: "worktree", pin: sha, targetBranch: args.targetBranch ?? name };
      }
    }
    return { mode: args.worktree ? "worktree" : taskMode, pin: null, targetBranch: args.targetBranch ?? state.branch ?? project.baseBranch };
  }

  /** LaunchArgs.checkoutPath: the project's main checkout or one of its worktrees; anything else is refused. */
  async #ownCheckout(project: Project, path: string): Promise<{ path: string; root: boolean; branch: string | null }> {
    const core = this.#core;
    const located = existsSync(path) ? await core.services.git.locate(path).catch(() => null) : null;
    if (!located || realpathOr(located.mainRoot) !== realpathOr(project.root)) throw new HttpError(400, `${path} is not a checkout of ${project.name}.`, "invalid_checkout");
    const checkout = realpathOr(located.checkout);
    const state = await core.services.git.state(project.id, checkout);
    return { path: checkout, root: checkout === realpathOr(project.root), branch: state.branch ?? null };
  }

  /** Record on the frames that this thread builds them (the canvas shows "Building · thread #n"). Never throws. */
  #markBuilt(project: Project, row: TaskRow, design: StoredDesign): void {
    try {
      this.#core.services.design?.markBuilt(project.id, design.frameIds, { taskId: row.id, taskNumber: row.number, scope: design.scope ?? "ui", at: row.createdAt });
    } catch (error) {
      this.#core.ctx.log.warn("tasks: could not mark the frames built", { taskId: row.id, error: errorText(error) });
    }
  }

  /** Warm a slot for the fork while T3 works, so the capture at the turn's end finds it ready. Never awaited. */
  #prewarm(project: Project, row: TaskRow, app?: string): void {
    if (!row.forkSha) return;
    // With stations the thread's own station is made ready (deliver): no second checkout to warm.
    if (row.mode === "worktree" && this.#core.stationing.api(project.id)) return;
    try {
      void this.#core.services.runner.prewarm({ projectId: project.id, sha: row.forkSha, ...(app ? { app } : {}) }).catch((error) => this.#core.ctx.log.warn("tasks: prewarm failed", { taskId: row.id, error: errorText(error) }));
    } catch (error) {
      this.#core.ctx.log.warn("tasks: could not start a prewarm", { taskId: row.id, error: errorText(error) });
    }
  }

  /** The work page a task is launched from (it is attached there); an explore page takes no other tasks. */
  #workPage(project: Project, pageId: Id | undefined): Page | null {
    const pages = this.#core.services.pages;
    if (!pageId || !pages) return null;
    let page: Page;
    try {
      page = pages.get(project.id, pageId);
    } catch (error) {
      if (error instanceof HttpError && error.code === "not_built") return null;
      throw error;
    }
    return page.kind === "work" ? page : null;
  }

  #attach(project: Project, page: Page, taskId: Id): void {
    try {
      this.#core.services.pages?.attachTask(project.id, page.id, taskId);
    } catch (error) {
      this.#core.ctx.log.warn("tasks: could not attach the task to its page", { taskId, pageId: page.id, error: errorText(error) });
    }
  }

  async #validateJob(project: Project, kind: JobKind, args: LaunchArgs): Promise<Job> {
    const core = this.#core;
    const text = (args.text ?? "").trim();
    switch (kind) {
      case "ask":
        if (!text) throw new HttpError(400, "Say what the task should do.", "text_required");
        return { title: firstLine(text, 72), slug: text.split(/\s+/).slice(0, 5).join(" "), flowId: null };
      case "question":
        if (!text) throw new HttpError(400, "Ask something.", "text_required");
        return { title: firstLine(text, 72), slug: "question", flowId: null };
      case "explore":
        return { title: text ? `Explore: ${firstLine(text, 60)}` : `Explore ${project.name}`, slug: "explore", flowId: null };
      case "init": {
        const live = core.store.tasks(project.id).find((t) => t.kind === "init" && !isFinal(t.state));
        if (live) throw new HttpError(409, `The setup of ${project.name} is running already: task #${live.number}.`, "init_running");
        return { title: `Set up ${project.name}`, slug: "init", flowId: null };
      }
      case "seed": {
        // Auto-seed with AI (Setup → Sign-ins, ../setup/seed.ts): one at a time, never against production data.
        const live = core.store.tasks(project.id).find((t) => t.kind === "seed" && !isFinal(t.state));
        if (live) throw new HttpError(409, `Auto-seed of ${project.name} is running already: task #${live.number}.`, "seed_running");
        const blocked = seedBlocked(core.services.setup?.get(project.id) ?? null, localEnvOf(core.ctx, project.id));
        if (blocked) throw new HttpError(409, blocked, "seed_blocked");
        return { title: `Seed sign-ins for ${project.name}`, slug: "seed-sign-ins", flowId: null };
      }
      case "new-flow":
        if (!text) throw new HttpError(400, "Describe the screen or the journey for the new flow.", "text_required");
        return { title: `New flow: ${firstLine(text, 60)}`, slug: `flow-${text}`, flowId: null };
      case "split-flow": {
        // A journey flow becomes one flow per screen it takes (docs/plans/screen-flows-and-store.md): a flow that
        // would end up with one new flow (one screen, or one no other flow targets already) is one already, and a
        // removed flow has no file left to rewrite. The lane menu offers Split by the same rule.
        if (!args.flowId) throw new HttpError(400, "Say which flow to split (flowId).", "flow_required");
        const flows = core.services.board.flows(project.id);
        const flow = flows.find((f) => f.id === args.flowId && !f.removedAt);
        if (!flow) throw new HttpError(400, `Unknown flow "${args.flowId}"`, "unknown_flow");
        const plan = splitPlan(flow, flows);
        if (splitCount(plan) < 2) {
          const why = plan.length < 2 ? `takes ${plan.length ? "one screen" : "no screens"}` : "takes one screen no other flow targets already";
          throw new HttpError(400, `${flow.name} ${why}: there is nothing to split.`, "single_screen");
        }
        return { title: `Split flow: ${flow.name}`, slug: `split-${flow.name}`, flowId: flow.id };
      }
      case "merge-roles": {
        const merge = await this.#checkMerge(project, args.merge);
        return { title: `Merge roles: ${merge.into}`, slug: `merge-${merge.into}`, flowId: null, plan: merge };
      }
      case "fix-flow": {
        const flow = core.services.board.flows(project.id).find((f) => f.id === args.flowId);
        if (!flow) throw new HttpError(404, `Unknown flow "${args.flowId ?? ""}"`, "unknown_flow");
        // An agent cannot fix a missing sign-in, and could not capture its fix either.
        if (flow.health.needsSignIn) throw new HttpError(409, `${flow.name} is not failing: it waits for a sign-in (${flow.health.needsSignIn.message}).`, "needs_sign_in");
        return { title: `Fix flow: ${flow.name}`, slug: `fix-${flow.name}`, flowId: flow.id };
      }
      case "regression": {
        const shot = args.shotId ? core.vars.shot(args.shotId) : null;
        if (!shot || shot.projectId !== project.id) throw new HttpError(404, `Unknown shot "${args.shotId ?? ""}"`, "unknown_shot");
        const variant = parseVariant(shot.device);
        return { title: `Regression on ${shot.screenId}${variant.device ? ` (${variant.device})` : ""}${variant.role ? ` as ${variant.role}` : ""}`, slug: `regression-${shot.screenId}`, flowId: null };
      }
      case "design": {
        const frames = this.#designFrames(project, args.design?.frameIds, MAX_BUILD_FRAMES);
        if (!text && !frames.length) throw new HttpError(400, "Say what to design.", "text_required");
        const { platform, device } = this.#designTarget(args.design, frames);
        const title = text ? `Design: ${firstLine(text, 60)}` : `Design: ${frameNames(frames)}`;
        return { title, slug: "design", flowId: null, design: { frameIds: frames.map((f) => f.id), platform, device } };
      }
      case "build": {
        const ids = args.design?.frameIds;
        if (!Array.isArray(ids) || !ids.length) throw new HttpError(400, "Pick the frames to build.", "frames_required");
        const frames = this.#designFrames(project, ids, MAX_BUILD_FRAMES);
        const other = frames.find((f) => f.kind !== "screen");
        if (other) throw new HttpError(400, `${other.name} is a ${other.kind} frame: only screens are built.`, "not_a_screen");
        const scope = args.design?.scope ?? "ui";
        if (scope !== "ui" && scope !== "full") throw new HttpError(400, "scope must be ui or full.", "invalid_scope");
        const config = core.vars.config(project.id);
        const apps = [...new Set(frames.map((f) => designApp(config, f)).filter((a): a is string => a !== null))];
        const notes = (args.design?.notes ?? args.text ?? "").trim();
        return {
          title: `Build: ${frameNames(frames)}`,
          slug: `build-${frames[0]?.screenId ?? "screens"}`,
          flowId: null,
          design: { frameIds: frames.map((f) => f.id), scope, notes, screenIds: [...new Set(frames.map((f) => f.screenId))], apps },
        };
      }
      default:
        throw new HttpError(400, `Unknown task kind "${String(kind)}"`, "invalid_kind");
    }
  }

  /**
   * The canvas frames a design or build thread is started with, in the order given (each once). Refused: more than
   * `max`, an id the canvas does not have, or no design canvas at all.
   */
  #designFrames(project: Project, ids: readonly string[] | undefined, max: number): DesignFrame[] {
    if (ids === undefined || ids === null) return [];
    if (!Array.isArray(ids) || ids.some((id) => typeof id !== "string" || !id)) throw new HttpError(400, "design.frameIds must be a list of frame ids.", "invalid_frames");
    const unique = [...new Set(ids)];
    if (!unique.length) return [];
    if (unique.length > max) throw new HttpError(400, `At most ${max} frames at a time (${unique.length} picked).`, "too_many_frames");
    const design = this.#core.services.design;
    if (!design) throw new HttpError(409, "The design canvas is not available in this vibeboard.", "no_design");
    return unique.map((id) => {
      try {
        return design.get(project.id, id);
      } catch (error) {
        if (error instanceof HttpError && error.status === 404) throw new HttpError(404, `No frame "${id}" on the design canvas of ${project.name}.`, "unknown_frame");
        throw error;
      }
    });
  }

  /**
   * The platform and device new frames of a design thread get: as asked, else the frames' (to rework), else the
   * device's platform, else web. A device of another platform is refused; an unknown device id is a custom size (null).
   */
  #designTarget(input: LaunchArgs["design"], frames: DesignFrame[]): { platform: DesignPlatform; device: string | null } {
    const asked = input?.platform;
    if (asked !== undefined && asked !== null && !DESIGN_PLATFORMS.includes(asked)) throw new HttpError(400, `platform must be one of ${DESIGN_PLATFORMS.join(", ")}.`, "invalid_platform");
    const preset = typeof input?.device === "string" ? designDevice(input.device) : null;
    const platform: DesignPlatform = asked ?? preset?.platform ?? frames[0]?.platform ?? "web";
    if (preset && preset.platform !== platform) throw new HttpError(400, `${preset.label} is not a ${platform} device.`, "invalid_device");
    if (input?.device === null) return { platform, device: null };
    return { platform, device: preset?.id ?? (asked || !frames[0] ? defaultDevice(platform).id : (frames[0].device ?? null)) };
  }

  /**
   * A merge-roles plan as asked (decision 12): two screens or more that exist on the board (not removed, not an old
   * id of another), each shown as a distinct role the project has an account for; the first is the base. `into` is
   * a screen id (it may be one of them, a live screen of their app the board has already, or a new name).
   */
  async #checkMerge(project: Project, merge: RoleMerge | undefined): Promise<RoleMerge> {
    const bad = (message: string) => new HttpError(400, message, "invalid_merge");
    if (!merge || typeof merge !== "object") throw new HttpError(400, "Say which screens to merge (merge: {into, members: [{screenId, role}]}).", "merge_required");
    const into = typeof merge.into === "string" ? merge.into.trim() : "";
    if (!SCREEN_ID.test(into)) throw bad("merge.into must be a screen id (letters, digits, \"-\", \"_\" or \".\").");
    if (!Array.isArray(merge.members) || merge.members.length < 2) throw bad("Merging takes two screens or more (merge.members).");
    const members = merge.members.map((m) => ({ screenId: typeof m?.screenId === "string" ? m.screenId.trim() : "", role: typeof m?.role === "string" ? m.role.trim().toLowerCase() : "" }));
    if (members.some((m) => !m.screenId || !m.role)) throw bad("Each merge member needs a screenId and a role.");
    if (new Set(members.map((m) => m.screenId)).size < members.length) throw bad("Each screen can be merged once.");
    if (new Set(members.map((m) => m.role)).size < members.length) throw bad("Each screen must show another role: the roles are its variants.");
    const core = this.#core;
    const accounts = new Set(listAccounts(core.vars.config(project.id), accountsFile(core.ctx.home, project.id)).map((a) => a.id));
    const unknown = members.filter((m) => !accounts.has(m.role)).map((m) => m.role);
    if (unknown.length) throw bad(`Unknown role${unknown.length > 1 ? "s" : ""} ${unknown.map((r) => `"${r}"`).join(", ")}: the roles are the project's sign-in accounts (${[...accounts].join(", ") || "none yet"}).`);
    let app: string | null = null;
    for (const m of members) {
      const screen = await core.services.board.screen(project.id, m.screenId).catch(() => null);
      // An old id resolves to the screen it became: merging it would move that screen instead.
      if (!screen || screen.id !== m.screenId || screen.removedAt) throw new HttpError(400, `No screen "${m.screenId}" on the board of ${project.name}.`, "unknown_screen");
      app ??= screen.app;
    }
    // `into` may name one of them, a live screen of their app, or nothing yet: a removed screen's (or another app's)
    // history would be folded into the merged screen.
    const holder = await core.services.board.screen(project.id, into).catch(() => null);
    if (holder && !members.some((m) => m.screenId === holder.id) && (holder.removedAt || holder.app !== app)) {
      throw bad(`"${into}" is ${holder.removedAt ? "a removed screen's id" : `a screen of another app (${holder.app})`}${holder.id !== into ? ` (an old id of ${holder.id})` : ""}: merge into another name.`);
    }
    const reason = typeof merge.reason === "string" && merge.reason.trim() ? merge.reason.trim().slice(0, 200) : "same screen, one per role";
    return { into, members, reason };
  }

  jobArgs(taskId: Id): StoredArgs {
    return this.#core.store.kvGet<StoredArgs>(argsKey(taskId), { text: "", flowId: null, shotId: null });
  }

  // ------------------------------------------------------------ delivery

  /** Launch the task's thread (or park it in the outbox). Safe to call again: the launch key is reused. */
  async deliver(taskId: Id): Promise<void> {
    if (this.#delivering.has(taskId)) return;
    this.#delivering.add(taskId);
    const core = this.#core;
    try {
      const row = core.store.task(taskId);
      if (!row || row.threadId || (row.state !== "sending" && row.state !== "waiting-t3")) return;
      if (!row.forkSha) return;
      if (!core.t3Connected()) {
        core.update(row.id, { state: "waiting-t3", error: null });
        core.noteOnComments(row, `Waiting for T3 — task #${row.number} goes out when T3 is back.`);
        return;
      }
      if (row.state !== "sending") core.update(row.id, { state: "sending" });
      const project = core.project(row);
      // A thread that would get a fresh worktree works in one of the project's stations instead: a warm checkout
      // switched to its branch, with the dependencies installed. None free: it stays "sending" until one is.
      let workspace = this.#workspace(row, row.forkSha);
      let seat: Seat = null;
      if (workspace.type === "worktree") {
        try {
          seat = await core.stationing.claim(core.row(row.id), this.#commentedApp(row));
        } catch (error) {
          // The station could not be switched: the thread gets a worktree of its own, as before stations.
          core.ctx.log.warn("tasks: no station for the thread, it gets its own worktree", { taskId: row.id, error: errorText(error) });
        }
        if (seat === "wait") return;
        if (seat) workspace = { type: "existing_worktree", worktreePath: seat.path, branch: seat.branch };
      }
      // Discarded (or failed) while it waited for the station or its install.
      const current = core.store.task(row.id);
      if (!current || current.threadId || current.state !== "sending") {
        if (seat && current && isFinal(current.state)) await core.stationing.release(current);
        return;
      }
      const { text, attachments } = await this.#launchMessage(row);
      try {
        const { threadId } = await core.services.t3.launchThread({
          idempotencyKey: row.launchKey,
          projectRoot: project.root,
          title: row.title,
          prompt: text,
          model: row.model,
          runtimeMode: row.runtimeMode,
          workspace,
          attachments,
        });
        const thread = core.thread(threadId);
        core.update(row.id, {
          threadId,
          state: "preparing",
          error: null,
          ...(seat ? { worktreePath: realpathOr(seat.path) } : thread?.worktreePath && row.mode === "worktree" ? { worktreePath: realpathOr(thread.worktreePath) } : {}),
          ...(thread?.branch && row.mode === "worktree" ? { branch: thread.branch } : {}),
        });
        core.services.t3.setAutoSettle(threadId, false).catch((error) => core.ctx.log.warn("tasks: could not turn off auto-settle", { threadId, error: errorText(error) }));
        core.noteOnComments(row, `Sent to T3 · ${core.modelLabel(core.row(row.id))} — task #${row.number}.`);
      } catch (error) {
        if (isDefiniteT3Error(error)) {
          const reason = errorText(error);
          const failed = core.update(row.id, { state: "failed", error: `T3 refused the task: ${reason}` });
          core.noteOnComments(row, `Could not send to T3: ${reason}`);
          core.notify(row, "task-failed", `Task #${failed.number} could not start`, reason);
        } else {
          core.update(row.id, { state: "waiting-t3", error: `T3 did not answer (${errorText(error)}); sending again when it is back.` });
        }
      }
    } finally {
      this.#delivering.delete(taskId);
    }
  }

  /** The app of the screen the thread's first comment is on (a build: its first frame's app): its dev servers are the ones the station starts. */
  #commentedApp(row: TaskRow): string | undefined {
    if (row.kind === "build") return this.jobArgs(row.id).design?.apps?.[0];
    try {
      const comment = this.#core.comments(row)[0];
      return (comment?.shotId ? this.#core.vars.shot(comment.shotId)?.app : undefined) ?? undefined;
    } catch {
      return undefined;
    }
  }

  /** Where T3 runs the thread: a new worktree from the fork, the checkout it was started in, or the main checkout. */
  #workspace(row: TaskRow, forkSha: string): LaunchWorkspace {
    if (row.mode !== "worktree") return { type: "root" };
    const own = this.jobArgs(row.id).checkoutPath;
    if (own) return { type: "existing_worktree", worktreePath: own, ...(row.branch ? { branch: row.branch } : {}) };
    return { type: "worktree", baseRef: forkSha, branch: row.branch ?? taskBranch(row.kind, row.number) };
  }

  /** Retry a task whose launch T3 definitely refused: a new launch key, same task. */
  async relaunch(taskId: Id): Promise<Task> {
    const core = this.#core;
    const row = core.row(taskId);
    if (row.state !== "failed" || row.threadId) throw new HttpError(409, `Task #${row.number} is not a failed launch.`, "not_retryable");
    core.update(row.id, { launchKey: uuid(), state: "sending", error: null });
    await this.deliver(row.id);
    return core.task(row.id);
  }

  /** Waiting tasks in creation order, then queued thread messages. */
  async flushOutbox(): Promise<void> {
    const core = this.#core;
    if (!core.t3Connected()) return;
    const waiting = core.store.tasks(null, { states: ["waiting-t3", "sending"] }).filter((t) => !t.threadId);
    waiting.sort((a, b) => a.createdAt.localeCompare(b.createdAt));
    for (const row of waiting) await this.deliver(row.id);
    for (const taskId of core.outboxTaskIds()) await core.flushMessages(taskId);
  }

  async forwardReply(commentId: Id, reply: Reply): Promise<void> {
    const core = this.#core;
    if (reply.approval !== "approved") return;
    const comment = core.services.comments.get(commentId);
    const row = core.store.tasks(comment.projectId, { commentId }).find((t) => !isFinal(t.state));
    // Before launch the reply is part of the launch prompt ("Thread so far").
    if (!row?.threadId || !CONVERSING_STATES.includes(row.state)) return;
    const project = core.project(row);
    const text = core.prompts.render("reply", await core.vars.replyVars(project, row, comment, reply), project.id);
    await core.sendToThread(row, text, { key: `reply-${reply.id}` });
    core.store.kvDelete(`capture-failed:${row.id}`);
  }

  // ------------------------------------------------------------ prompts and attachments

  async #launchMessage(row: TaskRow): Promise<{ text: string; attachments: Attachment3[] }> {
    const core = this.#core;
    const project = core.project(row);
    if (row.kind === "comment") {
      const [main, ...others] = core.comments(row);
      if (!main) throw new HttpError(409, `Task #${row.number} has no comment left to send.`, "no_comment");
      const { files, annotatedPath } = await this.#commentAttachments(main);
      const extra = await Promise.all(others.map((c) => this.#commentAttachments(c)));
      const vars = await core.vars.commentVars(project, row, main, { others, annotatedPath });
      return { text: core.prompts.render("comment", vars, project.id), attachments: [...files, ...extra.flatMap((e) => e.files)] };
    }
    const args = this.jobArgs(row.id);
    const name: PromptName = row.kind;
    const context = await describeContext(core.ctx, project, args.context ?? []);
    const uploads = this.#uploads(project.id, args.attachmentIds ?? []);
    const extra = [...context.images, ...uploads];
    // The other job templates have no context block: what was attached goes with the request.
    const request = withContext(args.text, context, uploads);
    switch (row.kind) {
      case "ask": {
        const vars = core.vars.askVars(project, row, { request: args.text, author: args.author ?? "Owner", context: { ...context, images: extra } });
        return { text: core.prompts.render(name, vars, project.id), attachments: extra };
      }
      case "question": {
        const vars = core.vars.askVars(project, row, { request: args.text, author: args.author ?? "Owner", context: { ...context, images: extra } });
        return { text: core.prompts.render(name, vars, project.id), attachments: extra };
      }
      case "design": {
        const vars = core.vars.designVars(project, row, { request: args.text, author: args.author ?? "Owner", design: args.design ?? { frameIds: [] }, context: { ...context, images: extra } });
        return { text: core.prompts.render(name, vars, project.id), attachments: extra };
      }
      case "build": {
        const design = args.design;
        if (!design?.frameIds.length) throw new HttpError(409, `Task #${row.number} has no frames to build.`, "frames_required");
        const vars = core.vars.buildVars(project, row, { author: args.author ?? "Owner", design, context: { ...context, images: extra } });
        return { text: core.prompts.render(name, vars, project.id), attachments: extra };
      }
      case "explore":
        return { text: core.prompts.render(name, core.vars.exploreVars(project, row, request, this.#exploreInput(project, args)), project.id), attachments: extra };
      case "new-flow":
        return { text: core.prompts.render(name, core.vars.newFlowVars(project, row, request, null), project.id), attachments: extra };
      case "split-flow": {
        const flow = this.#jobFlow(project, row, args);
        return { text: core.prompts.render(name, core.vars.splitFlowVars(project, row, flow, request), project.id), attachments: extra };
      }
      case "merge-roles": {
        if (!row.plan) throw new HttpError(409, `Task #${row.number} has no screens to merge.`, "merge_required");
        return { text: core.prompts.render(name, await core.vars.mergeRolesVars(project, row, row.plan, request), project.id), attachments: extra };
      }
      case "fix-flow": {
        const flow = this.#jobFlow(project, row, args);
        const vars = core.vars.fixFlowVars(project, row, flow, request);
        const image = core.vars.imagePathFromUrl(project.id, flow.health.failure?.imageUrl);
        return { text: core.prompts.render(name, vars, project.id), attachments: [...(image && existsSync(image) ? [{ path: image, name: "failure.png", mime: "image/png" }] : []), ...extra] };
      }
      case "regression": {
        const after = core.vars.shot(args.shotId);
        if (!after) throw new HttpError(404, "The changed shot is gone.", "unknown_shot");
        const before = await core.vars.previousVersion(project.id, after);
        const vars = await core.vars.regressionVars(project, row, after, request);
        return { text: core.prompts.render(name, vars, project.id), attachments: [...(before ? [this.#shotFile(project.id, before, "before")] : []), this.#shotFile(project.id, after, "after"), ...extra] };
      }
      case "init":
        return { text: core.prompts.render(name, core.vars.initVars(project, row), project.id), attachments: extra };
      case "seed":
        return { text: core.prompts.render(name, core.vars.seedVars(project, row, args.text), project.id), attachments: extra };
    }
  }

  /** The flow a fix-flow or split-flow task works on, read again at launch (it may have gone since). */
  #jobFlow(project: Project, row: TaskRow, args: StoredArgs): Flow {
    const flow = this.#core.services.board.flows(project.id).find((f) => f.id === (row.flowId ?? args.flowId));
    if (!flow) throw new HttpError(404, `The flow "${row.flowId ?? ""}" is gone.`, "unknown_flow");
    return flow;
  }

  /** An explore's budget, roles, page and frontier items as its prompt shows them (items that went away are left out). */
  #exploreInput(project: Project, args: StoredArgs): ExploreInput {
    const pages = this.#core.services.pages;
    const input: ExploreInput = { budget: args.budget ?? null, roles: args.roles ?? [], frontier: [], page: null };
    if (!pages || !args.pageId) return input;
    try {
      input.page = pages.get(project.id, args.pageId);
      const ids = new Set(args.frontierIds ?? []);
      if (ids.size) input.frontier = pages.frontier(project.id, args.pageId).filter((item) => ids.has(item.id));
    } catch (error) {
      this.#core.ctx.log.warn("tasks: could not read the explore page", { pageId: args.pageId, error: errorText(error) });
    }
    return input;
  }

  /** Files uploaded from the task bar; ones that went away are skipped. */
  #uploads(projectId: Id, ids: Id[]): Attachment3[] {
    const files: Attachment3[] = [];
    for (const id of ids) {
      try {
        const path = this.#core.services.comments.attachmentPath(projectId, id);
        const ext = /\.([a-z0-9]+)$/i.exec(path)?.[1]?.toLowerCase() ?? "png";
        const mime = ext === "jpg" || ext === "jpeg" ? "image/jpeg" : ext === "gif" || ext === "webp" || ext === "png" ? `image/${ext}` : "application/octet-stream";
        if (existsSync(path)) files.push({ path, name: `attachment-${files.length + 1}.${ext}`, mime });
      } catch (error) {
        this.#core.ctx.log.warn("tasks: task bar attachment missing", { attachmentId: id, error: errorText(error) });
      }
    }
    return files;
  }

  #shotFile(projectId: Id, shot: Shot, label: string): Attachment3 {
    return { path: this.#core.vars.imagePath(projectId, shot.imageHash), name: `${shot.screenId}${deviceSuffix(shot.device)}-${label}.png`, mime: "image/png" };
  }

  /** The commented screenshot with the pin and marks drawn (or the plain shot), plus reference images. */
  async #commentAttachments(comment: Comment): Promise<{ files: Attachment3[]; annotatedPath: string | null }> {
    const { comments } = this.#core.services;
    const files: Attachment3[] = [];
    let annotatedPath: string | null = null;
    if (comment.shotId) {
      try {
        annotatedPath = await comments.renderAnnotated(comment.id);
      } catch (error) {
        this.#core.ctx.log.warn("tasks: could not render the annotated screenshot", { commentId: comment.id, error: errorText(error) });
      }
      const shot = this.#core.vars.shot(comment.shotId);
      const path = annotatedPath ?? (shot ? this.#core.vars.imagePath(comment.projectId, shot.imageHash) : null);
      if (path && existsSync(path)) files.push({ path, name: `comment-${comment.number}${comment.screenId ? `-${comment.screenId}${deviceSuffix(comment.device)}` : ""}.png`, mime: "image/png" });
    }
    for (const a of comment.attachments) {
      try {
        const path = comments.attachmentPath(comment.projectId, a.id);
        if (existsSync(path)) files.push({ path, name: a.name, mime: a.mime });
      } catch (error) {
        this.#core.ctx.log.warn("tasks: attachment missing", { attachmentId: a.id, error: errorText(error) });
      }
    }
    return { files, annotatedPath: annotatedPath && existsSync(annotatedPath) ? annotatedPath : null };
  }

  // ------------------------------------------------------------ rows, forks, branches

  #newRow(
    project: Project,
    input: { kind: TaskKind; number: number; title: string; mode: "worktree" | "root"; targetBranch: string; branch: string | null; model: ModelSelection | null; runtimeMode: RuntimeMode | null },
  ): TaskRow {
    const at = now();
    return {
      id: newId("tsk"),
      projectId: project.id,
      number: input.number,
      kind: input.kind,
      flowId: null,
      title: input.title,
      threadId: null,
      mode: input.mode,
      forkRef: null,
      forkSha: null,
      targetBranch: input.targetBranch,
      branch: input.mode === "worktree" ? input.branch : null,
      worktreePath: input.mode === "root" ? project.root : null,
      setupAt: null,
      runtimeMode: input.runtimeMode,
      state: "sending",
      error: null,
      model: input.model,
      appliedIteration: null,
      appliedCommit: null,
      pr: null,
      launchKey: uuid(),
      createdAt: at,
      updatedAt: at,
    };
  }

  /**
   * The shot a comment task forks from: the commented one, or for a shot of another environment's page (its
   * own worktree, never a branch of the owner's) the base page's pick of that screen on the same device. The
   * commented shot still goes to the agent as the comment's image.
   */
  async #forkShot(project: Project, shot: Shot | null): Promise<Shot | null> {
    if (!shot?.pageId) return shot;
    try {
      const screen = await this.#core.services.board.screen(project.id, shot.screenId);
      return shot.device ? (screen.devices[shot.device]?.current ?? null) : screen.current;
    } catch {
      return null;
    }
  }

  #commentTitle(comment: Comment): string {
    const text = firstLine(comment.text, 64);
    return comment.screenId ? `${comment.screenId}: ${text}` : `Note #${comment.number}: ${text}`;
  }

  /** Fork from the commented shot's exact state; without a shot, from the main checkout as it is. */
  async #fork(row: TaskRow, project: Project, shot: Shot | null): Promise<boolean> {
    if (shot?.git.head && shot.git.tree) {
      return this.#setFork(row, project, async () => {
        if (!shot.git.dirty) return this.#pin(project.root, forkRef(row.id), shot.git.head as string);
        const snap = await this.#core.services.git.snapshot(project.root, forkRef(row.id), `vibeboard fork of task #${row.number} (shot ${shot.id})`, { tree: shot.git.tree, parent: shot.git.head });
        return snap.sha;
      });
    }
    const state = await this.#core.services.git.state(project.id);
    return this.#forkFromState(row, project, state);
  }

  async #forkFromState(row: TaskRow, project: Project, state: GitState): Promise<boolean> {
    return this.#setFork(row, project, async () => {
      if (state.quality === "unknown" || !state.head) throw new Error(`could not read the git state of ${project.root}`);
      if (!state.dirty) return this.#pin(project.root, forkRef(row.id), state.head);
      const snap = await this.#core.services.git.snapshot(project.root, forkRef(row.id), `vibeboard fork of task #${row.number}`, { tree: state.tree, parent: state.head });
      return snap.sha;
    });
  }

  async #forkFromCheckout(row: TaskRow, project: Project, checkout: string): Promise<boolean> {
    return this.#setFork(row, project, async () => (await this.#core.services.git.snapshot(checkout, forkRef(row.id), `vibeboard fork of task #${row.number}`)).sha);
  }

  async #setFork(row: TaskRow, project: Project, make: () => Promise<string>): Promise<boolean> {
    const core = this.#core;
    try {
      const sha = await make();
      core.update(row.id, { forkRef: forkRef(row.id), forkSha: sha });
      return true;
    } catch (error) {
      const reason = `Could not record the commented state in git: ${errorText(error)}`;
      core.update(row.id, { state: "failed", error: reason });
      core.noteOnComments(row, reason);
      core.ctx.log.warn("tasks: fork failed", { taskId: row.id, project: project.slug, error: errorText(error) });
      return false;
    }
  }

  /** Point a new vibeboard ref at an existing commit (create-only compare-and-swap; same value is fine). */
  async #pin(cwd: string, ref: string, sha: string): Promise<string> {
    const existing = await revParse(cwd, ref);
    if (existing === sha) return sha;
    const r = await git(cwd, ["update-ref", "-m", "vibeboard fork", ref, sha, existing ?? ""]);
    if (r.code !== 0) throw new Error(r.stderr.trim() || `update-ref ${ref} failed`);
    return sha;
  }

  /** `base`, or `base-2`, `base-3`… when a branch of that name exists already. */
  async #freeBranch(cwd: string, base: string): Promise<string> {
    for (let i = 1; i < 50; i++) {
      const name = i === 1 ? base : `${base}-${i}`;
      if (!(await revParse(cwd, `refs/heads/${name}`))) return name;
    }
    return `${base}-${short(uuid().replace(/-/g, ""))}`;
  }
}

/** A screen id as merge-roles accepts it for `into`: what screenshot names look like on the board. */
const SCREEN_ID = /^[A-Za-z0-9][\w.-]{0,199}$/;

/** "Home", "Home, Habit", "Home, Habit +2": the frames a design or build thread is about, for its title. */
function frameNames(frames: DesignFrame[]): string {
  const names = frames.map((f) => firstLine(f.name, 40) || f.screenId);
  return names.length > 2 ? `${names.slice(0, 2).join(", ")} +${names.length - 2}` : names.join(", ");
}

/** The request plus the attached context, for templates without a context block of their own. */
function withContext(text: string, context: DescribedContext, uploads: Attachment3[]): string {
  if (!context.blocks.length && !uploads.length) return text;
  const parts = [text.trim(), ...(context.blocks.length ? ["Attached from the board:", ...context.blocks.map((b) => b.text)] : [])];
  const images = [...context.images, ...uploads].map((i) => i.name);
  if (images.length) parts.push(`Images attached: ${images.join(", ")}.`);
  return parts.filter(Boolean).join("\n\n");
}

/** Branch-like names in a task's text: `backticked` ones first, then bare `a/b` names. */
export function branchMentions(text: string): string[] {
  const out: string[] = [];
  for (const m of text.matchAll(/`([^`\s]+)`/g)) if (isBranchName(m[1])) out.push(m[1]);
  for (const m of text.matchAll(/(?:^|[\s(])([A-Za-z0-9._-]+\/[A-Za-z0-9._/-]+[A-Za-z0-9_-])/g)) if (isBranchName(m[1]) && !/^https?:/.test(m[1])) out.push(m[1]);
  return [...new Set(out)];
}
