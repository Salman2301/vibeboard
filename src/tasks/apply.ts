// Apply ⚑ (DESIGN.md): land a try on its target branch without touching the task branch, the
// task worktree or the user's index. Everything is plumbing (merge-tree, a temp index,
// commit-tree, CAS update-ref) plus a fast-forward-only merge that git refuses when it would
// overwrite local edits. Every step is journaled and checks before acting, so retry and resume
// after a crash are idempotent. A task forked from a ref (a PR head) lands on its target branch, which is
// created from that ref when it is missing. Also: PR mode, discard, finish, delayed cleanup and ref retention.
import { existsSync, mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join, resolve } from "node:path";
import { HttpError } from "../core/context.ts";
import { newId, now, uuid } from "../core/util.ts";
import type { ApplyFile, ApplyJournal, ApplyPlan, Author, CommitRef, FileChangeKind, Id, Iteration, PullRequestInfo, Run, Shot, Task } from "../shared/types.ts";
import type { TaskCore } from "./core.ts";
import { errorText, isDefiniteT3Error, isFinal, realpathOr, SYSTEM } from "./core.ts";
import { exec, git, hasGh, isAncestor, lastLine, mustGit, revParse, treeOf } from "./exec.ts";
import { appsForPath } from "./globs.ts";
import { deviceName } from "../shared/devices.ts";
import { deviceOf, parseVariant } from "../shared/variants.ts";
import { finalRef, firstLine, onDevice, prBranch, screenMention, short, taskRefPrefix, variantWhere, wipRef } from "./naming.ts";
import type { TaskRow } from "./store.ts";
import { untrackedKey } from "./turns.ts";
import { vibeboardCheckout } from "../runner/pagecheckout.ts";

/** Flows that wait for a sign-in cannot be verified: nothing ran, which is not a regression. */
const unlessNeedsSignIn = (error: unknown): Run[] => {
  if (error instanceof HttpError && error.code === "needs_sign_in") return [];
  throw error;
};

const LARGE_FILE_BYTES = 1024 * 1024;
const QUIESCE_TIMEOUT_MS = 60_000;
const PR_POLL_MS = 2 * 60_000;
const SWEEP_MS = 24 * 60 * 60_000;
const MAX_TIMER_MS = 2 ** 31 - 1;
const ZERO_SHA = "0000000000000000000000000000000000000000";
const LOG_FORMAT = "%H%x1f%h%x1f%s%x1f%an%x1f%aI%x1f%D%x1e";
const VIBEBOARD_IDENT = { GIT_AUTHOR_NAME: "vibeboard", GIT_AUTHOR_EMAIL: "vibeboard@localhost", GIT_COMMITTER_NAME: "vibeboard", GIT_COMMITTER_EMAIL: "vibeboard@localhost" };

/** Per-journal facts that have no column: chosen options, the final tree, who asked. */
interface JournalExtra {
  overrideRegressions: boolean;
  by: Author;
  finalTree: string | null;
  pushedSha: string | null;
  prBranch: string | null;
  landedIn: string | null;
  /** The owner chose to commit without a signature, after signing failed. */
  unsigned?: boolean;
}

interface MergeResult {
  base: string;
  baseKind: "fork" | "merge-base";
  tree: string;
  conflicts: string[];
}

const extraKey = (journalId: Id): string => `apply:${journalId}`;
const cleanupKey = (taskId: Id): string => `cleanup:${taskId}`;
/** A merge-roles task's board merge, done once: its result, or why it failed. */
const roleMergeKey = (taskId: Id): string => `role-merge:${taskId}`;

interface RoleMergeRecord {
  at: string;
  into: string | null;
  moved: { screenId: string; shots: number; comments: number }[];
  error: string | null;
}

class StepFailure extends Error {
  /** Landed already: keep the journal where it is (retry resumes) instead of marking it failed. */
  resumable: boolean;
  constructor(message: string, resumable = false) {
    super(message);
    this.resumable = resumable;
  }
}

export class Applier {
  readonly #core: TaskCore;
  readonly #timers = new Map<Id, NodeJS.Timeout>();
  readonly #intervals: NodeJS.Timeout[] = [];

  constructor(core: TaskCore) {
    this.#core = core;
  }

  // ------------------------------------------------------------ plan (in memory, touches nothing)

  async planApply(taskId: Id, n: number): Promise<ApplyPlan> {
    const core = this.#core;
    const row = core.row(taskId);
    const it = this.#iteration(row, n);
    const root = core.project(row).root;
    const targetSha = await this.#targetSha(root, row);
    if (!targetSha) throw new HttpError(409, `The target branch ${row.targetBranch} does not exist any more.`, "no_target");
    const merge = await this.#merge(root, row, it, targetSha);
    const files = await this.#files(root, row, it, targetSha, merge.tree);
    const landing = await this.#landingCheckout(root, row.targetBranch);
    const wip = merge.conflicts.length ? new Set(await this.#userWip(root, row, targetSha)) : new Set<string>();
    // Uncommitted edits (or an untracked file) in the landing checkout on a path the try changes: landing would refuse
    // ("overlap this change"), so it is a commit-first conflict now, not a failure after Apply.
    const dirty = landing ? (await this.#dirtyPaths(landing)).filter((f) => files.some((x) => x.path === f && x.selected)) : [];
    for (const f of dirty) wip.add(f);
    const conflicts = [...new Set([...merge.conflicts, ...dirty])];
    return {
      taskId: row.id,
      iteration: it.n,
      target: row.targetBranch,
      targetSha,
      base: merge.base,
      baseKind: merge.baseKind,
      conflicts,
      wipConflicts: conflicts.filter((f) => wip.has(f)),
      files,
      needsVerify: merge.tree !== it.tree || files.some((f) => !f.selected),
      unpushed: await this.#unpushed(root, row.targetBranch, targetSha),
      hasOrigin: (await git(root, ["remote"])).stdout.split("\n").some((r) => r.trim() === "origin"),
      landingCheckout: landing,
      regressions: it.regressions,
    };
  }

  /**
   * Where Apply lands: the target branch's tip. A task forked from a ref (a PR head) lands on top of that
   * ref when the local branch is missing or behind it (the branch is created or fast-forwarded at land).
   */
  async #targetSha(root: string, row: TaskRow): Promise<string | null> {
    const local = await revParse(root, `refs/heads/${row.targetBranch}`);
    const baseRef = this.#core.baseRef(row.id);
    if (!baseRef) return local;
    const from = await revParse(root, baseRef);
    if (!local || (from && from !== local && (await isAncestor(root, local, from)) === true)) return from ?? local;
    return local;
  }

  /** Base = the fork, unless the agent merged newer target commits (then git's merge base). */
  async #merge(root: string, row: TaskRow, it: Iteration, targetSha: string): Promise<MergeResult> {
    const mb = await git(root, ["merge-base", it.sha, targetSha]);
    const mergeBase = mb.code === 0 ? mb.stdout.trim() : null;
    let base: string;
    let baseKind: MergeResult["baseKind"] = "fork";
    if (row.forkSha && (!mergeBase || (await isAncestor(root, mergeBase, row.forkSha)) === true)) base = row.forkSha;
    else if (mergeBase) {
      base = mergeBase;
      baseKind = "merge-base";
    } else throw new HttpError(409, "The try and the target branch share no history.", "no_merge_base");
    const r = await git(root, ["merge-tree", "--write-tree", "--name-only", "--no-messages", "--merge-base", base, targetSha, it.sha]);
    if (r.code > 1 || r.code < 0) throw new HttpError(500, `git merge-tree failed: ${lastLine(r.stderr)}`, "merge_failed");
    const [tree, ...rest] = r.stdout.split("\n");
    const conflicts = r.code === 1 ? [...new Set(rest.map((l) => l.trim()).filter(Boolean))] : [];
    return { base, baseKind, tree: tree.trim(), conflicts };
  }

  async #files(root: string, row: TaskRow, it: Iteration, targetSha: string, resultTree: string): Promise<ApplyFile[]> {
    const status = parseNameStatus(await mustGit(root, ["diff-tree", "-r", "--no-renames", "--name-status", "-z", targetSha, resultTree]));
    if (!status.length) return [];
    const numstat = parseNumstat(await mustGit(root, ["diff-tree", "-r", "--no-renames", "--numstat", "-z", targetSha, resultTree]));
    const sizes = await this.#sizes(root, resultTree, status.map((s) => s.path));
    const untracked = new Set(this.#core.store.kvGet<string[]>(untrackedKey(row.id, it.n), []));
    const wip = new Set(await this.#userWip(root, row, targetSha));
    const config = this.#core.vars.config(row.projectId);
    return status.map(({ path, kind }) => {
      const flags: ApplyFile["flags"] = [];
      if (untracked.has(path)) flags.push("untracked");
      if (config && !appsForPath(config, path).length) flags.push("outside-inputs");
      if ((sizes.get(path) ?? 0) > LARGE_FILE_BYTES) flags.push("large");
      if (wip.has(path)) flags.push("user-wip");
      const stat = numstat.get(path);
      return { path, kind, additions: stat?.additions ?? null, deletions: stat?.deletions ?? null, flags, selected: !flags.includes("user-wip") && !flags.includes("large") };
    });
  }

  /**
   * Paths the user had uncommitted when the fork was taken (fork = commit of the shot's tree on its head) and that
   * the target does not have in that state yet: once the owner commits such a file, only the agent's change is left.
   */
  async #userWip(root: string, row: TaskRow, targetSha: string): Promise<string[]> {
    const parent = await this.#forkSnapshotParent(root, row);
    if (!parent || !row.forkSha) return [];
    const changed = await this.#core.services.git.changedBetween(root, parent, row.forkSha).catch(() => [] as string[]);
    if (!changed.length) return [];
    const differs = new Set<string>();
    for (let i = 0; i < changed.length; i += 400) {
      const r = await git(root, ["diff", "--name-only", "--no-renames", "-z", targetSha, row.forkSha, "--", ...changed.slice(i, i + 400)]);
      if (r.code !== 0) return changed;
      for (const f of r.stdout.split("\0").filter(Boolean)) differs.add(f);
    }
    return changed.filter((f) => differs.has(f));
  }

  /** The head under a fork that vibeboard snapshotted from a dirty state; null when the fork is a plain commit. */
  async #forkSnapshotParent(root: string, row: TaskRow): Promise<string | null> {
    if (!row.forkSha) return null;
    const subject = await git(root, ["log", "-1", "--format=%s", row.forkSha]);
    if (subject.code !== 0 || !subject.stdout.startsWith("vibeboard fork")) return null;
    return revParse(root, `${row.forkSha}^`);
  }

  async #sizes(root: string, tree: string, paths: string[]): Promise<Map<string, number>> {
    const sizes = new Map<string, number>();
    for (let i = 0; i < paths.length; i += 400) {
      const r = await git(root, ["ls-tree", "-r", "-l", "-z", tree, "--", ...paths.slice(i, i + 400)]);
      if (r.code !== 0) continue;
      for (const entry of r.stdout.split("\0").filter(Boolean)) {
        const m = /^\d+ \w+ [0-9a-f]+\s+(-|\d+)\t(.*)$/s.exec(entry);
        if (m && m[1] !== "-") sizes.set(m[2], Number(m[1]));
      }
    }
    return sizes;
  }

  async #unpushed(root: string, target: string, targetSha: string): Promise<CommitRef[]> {
    const remote = `refs/remotes/origin/${target}`;
    if (!(await revParse(root, remote))) return [];
    const r = await git(root, ["log", `--format=${LOG_FORMAT}`, `${remote}..${targetSha}`]);
    return r.code === 0 ? parseLog(r.stdout) : [];
  }

  /** Paths with uncommitted changes in a checkout, untracked files included. */
  async #dirtyPaths(checkout: string): Promise<string[]> {
    const r = await git(checkout, ["status", "--porcelain", "-uall", "-z"]);
    if (r.code !== 0) return [];
    const out: string[] = [];
    const entries = r.stdout.split("\0");
    for (let i = 0; i < entries.length; i++) {
      const e = entries[i];
      if (e.length < 4) continue;
      out.push(e.slice(3));
      if (e[0] === "R" || e[0] === "C") i++; // a rename's old path follows
    }
    return out;
  }

  async #landingCheckout(root: string, target: string): Promise<string | null> {
    const list = await this.#core.services.git.worktrees(root).catch(() => []);
    return list.find((w) => w.branch === target || w.branch === `refs/heads/${target}`)?.path ?? null;
  }

  // ------------------------------------------------------------ apply

  async apply(input: { taskId: Id; iteration: number; mode: "merge" | "pr"; push: boolean; files?: string[]; overrideRegressions?: boolean; unsigned?: boolean }, by: Author): Promise<Task> {
    const core = this.#core;
    const journal = await core.serial(input.taskId, async () => {
      const row = core.row(input.taskId);
      if (row.state === "applying") throw new HttpError(409, `Task #${row.number} is being applied already.`, "applying");
      if (row.state === "applied" || row.state === "discarded") throw new HttpError(409, `Task #${row.number} is ${row.state}.`, "task_closed");
      if (input.mode !== "merge" && input.mode !== "pr") throw new HttpError(400, "mode must be merge or pr", "invalid_mode");
      if (row.mode === "root" && input.mode === "merge") {
        throw new HttpError(409, "This task worked in your own checkout (root mode): its changes are already there. Commit them yourself, or open a PR.", "root_mode");
      }
      if (input.mode === "pr" && core.baseRef(row.id)) {
        throw new HttpError(409, `This task works on ${row.targetBranch} (a pull request's branch): Apply lands on it, and pushing updates the pull request.`, "pr_task");
      }
      const it = this.#iteration(row, input.iteration);
      const plan = await this.planApply(row.id, it.n);
      if (plan.wipConflicts.length) {
        throw new HttpError(409, wipConflictMessage(plan.wipConflicts, row.targetBranch), "conflicts");
      }
      if (plan.conflicts.length) {
        throw new HttpError(409, `Try ${it.n} conflicts with ${row.targetBranch} in ${plan.conflicts.join(", ")}. Ask the agent to rebase, or open a PR.`, "conflicts");
      }
      const known = new Set(plan.files.map((f) => f.path));
      const files = input.files ?? plan.files.filter((f) => f.selected).map((f) => f.path);
      const unknown = files.filter((f) => !known.has(f));
      if (unknown.length) throw new HttpError(400, `Not part of this try: ${unknown.slice(0, 5).join(", ")}`, "unknown_files");
      if (!files.length) throw new HttpError(400, "Choose at least one file to apply.", "no_files");
      if (plan.regressions.length && !input.overrideRegressions) {
        throw new HttpError(409, `Try ${it.n} may break ${plan.regressions.map((r) => screenMention(r.screenId, r.device)).join(", ")}: apply anyway to override.`, "regressions");
      }
      const at = now();
      const j: ApplyJournal = { id: newId("apl"), taskId: row.id, iteration: it.n, mode: input.mode, target: row.targetBranch, targetOld: plan.targetSha, commit: null, files, push: Boolean(input.push), step: "planned", error: null, createdAt: at, updatedAt: at };
      const extra: JournalExtra = { overrideRegressions: Boolean(input.overrideRegressions), by, finalTree: null, pushedSha: null, prBranch: null, landedIn: null, unsigned: Boolean(input.unsigned) };
      core.store.transaction(() => {
        core.store.insertJournal(j);
        core.store.kvSet(extraKey(j.id), extra);
        core.store.updateTask(row.id, { state: "applying", error: null });
      });
      core.emit(row.id);
      core.ctx.log.info("tasks: apply started", { taskId: row.id, n: it.n, mode: j.mode, push: j.push, files: files.length, by: by.name });
      return j;
    });
    this.#continue(journal.id);
    return core.task(input.taskId);
  }

  /** Retry: a push that failed resumes; a failed apply starts again with the same choices. */
  async retry(taskId: Id, by: Author, opts: { unsigned?: boolean; overrideRegressions?: boolean } = {}): Promise<Task> {
    const core = this.#core;
    const row = core.row(taskId);
    const j = core.store.latestJournal(taskId);
    if (!j) throw new HttpError(409, `Task #${row.number} has not been applied yet.`, "nothing_to_retry");
    if (j.step === "failed") {
      const extra = this.#extra(j);
      return this.apply({ taskId, iteration: j.iteration, mode: j.mode, push: j.push, files: j.files, overrideRegressions: extra.overrideRegressions || opts.overrideRegressions, unsigned: extra.unsigned || opts.unsigned }, by);
    }
    if (j.step === "cleaned" || (j.step === "resolved" && row.state === "applied")) throw new HttpError(409, `Task #${row.number} is applied already.`, "applied");
    core.store.updateJournal(j.id, { error: null });
    core.update(taskId, { state: "applying", error: null });
    this.#continue(j.id);
    return core.task(taskId);
  }

  /** Daemon start: threads made when a comment on another thread's screenshot landed on that thread's branch. */
  retarget(): void {
    const core = this.#core;
    for (const row of core.store.tasks(null)) {
      if (isFinal(row.state) || row.mode !== "worktree" || row.state === "applying" || row.state === "push-failed" || row.state === "pr-open") continue;
      // A thread forked from a ref (a pull request, a page's branch) was sent to that branch on purpose.
      if (core.baseRef(row.id)) continue;
      const target = core.landingBranch(row.projectId, row.targetBranch);
      if (target === row.targetBranch) continue;
      core.store.updateTask(row.id, { targetBranch: target });
      core.ctx.log.info("tasks: thread lands on its parent's target now", { taskId: row.id, from: row.targetBranch, to: target });
    }
  }

  /** Daemon start: carry every unfinished journal forward. */
  resumeAll(): void {
    const core = this.#core;
    for (const j of core.store.openJournals()) {
      const row = core.store.task(j.taskId);
      if (!row || row.state === "push-failed" || row.state === "discarded") continue;
      if (j.step === "resolved") continue;
      if (j.mode === "pr" && j.step === "pushed") continue;
      core.ctx.log.info("tasks: resuming an apply", { taskId: j.taskId, step: j.step });
      this.#continue(j.id);
    }
  }

  #continue(journalId: Id): void {
    const core = this.#core;
    const j = core.store.journal(journalId);
    if (!j) return;
    void core
      .serial(j.taskId, () => this.#steps(journalId))
      .catch((error) => {
        core.ctx.log.error("tasks: apply step crashed", { journalId, error: errorText(error) });
        this.#fail(journalId, `Apply stopped: ${errorText(error)}`, false);
      });
  }

  async #steps(journalId: Id): Promise<void> {
    const core = this.#core;
    for (let guard = 0; guard < 10; guard++) {
      const j = core.store.journal(journalId);
      if (!j) return;
      const row = core.row(j.taskId);
      try {
        switch (j.step) {
          case "planned":
            await this.#prepare(row, j);
            continue;
          case "verified":
            if (j.mode === "pr") await this.#openPr(row, j);
            else await this.#land(row, j);
            continue;
          case "landed":
            if (!(await this.#push(row, j))) return;
            continue;
          case "pushed":
            if (j.mode === "pr" && core.row(row.id).pr?.state !== "merged") return;
            await this.#settle(row, j);
            continue;
          case "settled":
            await this.#resolve(row, j);
            continue;
          default:
            return;
        }
      } catch (error) {
        const failure = error instanceof StepFailure ? error : new StepFailure(errorText(error), ["landed", "pushed", "settled"].includes(j.step));
        this.#fail(journalId, failure.message, failure.resumable);
        return;
      }
    }
  }

  #fail(journalId: Id, message: string, resumable: boolean): void {
    const core = this.#core;
    const j = core.store.journal(journalId);
    if (!j) return;
    core.store.updateJournal(j.id, resumable ? { error: message } : { step: "failed", error: message });
    const row = core.store.task(j.taskId);
    if (!row || row.state === "push-failed") return;
    core.update(j.taskId, { state: resumable ? "push-failed" : row.pr && row.state === "pr-open" ? "pr-open" : "review", error: message });
    core.ctx.log.warn("tasks: apply stopped", { taskId: j.taskId, step: j.step, error: message });
  }

  #extra(j: ApplyJournal): JournalExtra {
    return this.#core.store.kvGet<JournalExtra>(extraKey(j.id), { overrideRegressions: false, by: SYSTEM, finalTree: null, pushedSha: null, prBranch: null, landedIn: null });
  }

  #setExtra(j: ApplyJournal, patch: Partial<JournalExtra>): void {
    this.#core.store.kvSet(extraKey(j.id), { ...this.#extra(j), ...patch });
  }

  #step(j: ApplyJournal, step: ApplyJournal["step"], patch: { commit?: string } = {}): void {
    this.#core.store.updateJournal(j.id, { step, error: null, ...patch });
    this.#core.emit(j.taskId);
  }

  // ------------------------------------------------------------ steps

  /** Quiesce, build the final tree in a temp index, verify it when it is not exactly the try. */
  async #prepare(row: TaskRow, j: ApplyJournal): Promise<void> {
    const core = this.#core;
    const it = this.#iteration(row, j.iteration);
    const root = core.project(row).root;
    await this.#quiesce(row);
    const merge = await this.#merge(root, row, it, j.targetOld);
    if (merge.conflicts.length) throw new StepFailure(`Conflicts with ${j.target} in ${merge.conflicts.join(", ")}.`);
    const finalTree = await this.#finalTree(root, j, merge.tree);
    const targetTree = (await mustGit(root, ["rev-parse", `${j.targetOld}^{tree}`])).trim();
    if (finalTree === targetTree) throw new StepFailure(`Nothing to apply: the chosen files already match ${j.target}.`);
    this.#setExtra(j, { finalTree });
    if (finalTree !== it.tree) {
      const regressions = await this.#verify(row, it, j, finalTree);
      if (regressions.length && !this.#extra(j).overrideRegressions) {
        throw new StepFailure(`Verify found regressions after merging with ${j.target}: ${regressions.map((r) => `${screenMention(r.screenId, r.device)} (${r.reason})`).join("; ")}. Apply anyway to override.`);
      }
    }
    this.#step(j, "verified");
  }

  async #quiesce(row: TaskRow): Promise<void> {
    const core = this.#core;
    const { t3, git: gitService } = core.services;
    const thread = core.thread(row.threadId);
    if (row.threadId && thread?.activeRunId) {
      await t3.interrupt(row.threadId, { holdQueue: true });
      await t3.waitIdle(row.threadId, QUIESCE_TIMEOUT_MS).catch(() => {
        throw new StepFailure("The agent did not stop within a minute; stop it in T3 and retry.");
      });
    }
    const checkout = core.checkout(row);
    if (row.mode !== "worktree" || !checkout || !existsSync(checkout)) return;
    const last = core.store.iterations(row.id).at(-1);
    const state = await gitService.state(row.projectId, checkout);
    if (state.quality !== "unknown" && state.tree && state.tree !== last?.tree) {
      await gitService.snapshot(checkout, wipRef(row.id), `vibeboard task #${row.number} work after the last try`, { tree: state.tree, parent: state.head });
    }
  }

  /** The target tree plus the chosen paths from the merged tree, built in a temp index in the git dir. */
  async #finalTree(root: string, j: Pick<ApplyJournal, "targetOld" | "files">, mergedTree: string): Promise<string> {
    const commonDir = resolve(root, (await mustGit(root, ["rev-parse", "--git-common-dir"])).trim());
    const index = join(commonDir, `vibeboard-apply-${uuid()}`);
    const env = { GIT_INDEX_FILE: index };
    try {
      await mustGit(root, ["read-tree", j.targetOld], { env });
      const entries = new Map<string, string>();
      for (let i = 0; i < j.files.length; i += 400) {
        const out = await mustGit(root, ["ls-tree", "-z", mergedTree, "--", ...j.files.slice(i, i + 400)]);
        for (const entry of out.split("\0").filter(Boolean)) {
          const tab = entry.indexOf("\t");
          const [mode, , sha] = entry.slice(0, tab).split(" ");
          entries.set(entry.slice(tab + 1), `${mode} ${sha}`);
        }
      }
      const records = j.files.map((path) => `${entries.get(path) ?? `0 ${ZERO_SHA}`}\t${path}`);
      await mustGit(root, ["update-index", "-z", "--index-info"], { env, input: `${records.join("\0")}\0` });
      return (await mustGit(root, ["write-tree"], { env })).trim();
    } finally {
      rmSync(index, { force: true });
      rmSync(`${index}.lock`, { force: true });
    }
  }

  /** Run the affected flows on the final tree in a temporary worktree (ours: removed with --force). */
  async #verify(row: TaskRow, it: Iteration, j: ApplyJournal, finalTree: string): Promise<Iteration["regressions"]> {
    const core = this.#core;
    const { runner, board } = core.services;
    const root = core.project(row).root;
    const commit = (await mustGit(root, ["commit-tree", finalTree, "-p", j.targetOld, "-m", `vibeboard verify of task #${row.number} try ${it.n}`], { env: { ...VIBEBOARD_IDENT, GIT_AUTHOR_DATE: it.createdAt, GIT_COMMITTER_DATE: it.createdAt } })).trim();
    const tryShots = it.shotIds.map((id) => this.#shot(id)).filter((s): s is Shot => s !== null);
    // Only files no app shows differ from the try (the owner's uncommitted config, a README): its screenshots stand.
    const differ = await core.services.git.changedBetween(root, it.tree, finalTree).catch(() => null);
    const config = core.vars.config(row.projectId);
    if (config && differ && !differ.some((p) => appsForPath(config, p).length)) return [];
    const flowIds = await this.#affectedFlows(row, it, finalTree, tryShots);
    if (!flowIds.length) return [];
    const dir = mkdtempSync(join(tmpdir(), "vibeboard-verify-"));
    try {
      await mustGit(root, ["worktree", "add", "--detach", dir, commit]);
      core.update(row.id, { error: `Verifying try ${it.n} merged with ${j.target}…` });
      const runs = await runner.capture({ projectId: row.projectId, checkout: dir, flowIds, trigger: "verify", priority: "task", taskId: null, threadId: null, requestedBy: this.#extra(j).by }).catch(unlessNeedsSignIn);
      const done = await Promise.all(runs.map((r) => runner.wait(r.id)));
      // A check that could not start says nothing about the change: the recapture after landing reports on it.
      for (const error of brokenRuns(done)) core.ctx.log.warn("tasks: the check before landing could not run", { taskId: row.id, error });
      const out: Iteration["regressions"] = [];
      const flows = core.vars.flows(row.projectId);
      for (const run of done) {
        if (!run.failure) continue;
        const flow = flows.find((f) => f.id === run.failure?.flowId);
        out.push({ screenId: flow?.screenIds[0] ?? run.failure.flowId, reason: `flow ${flow?.name ?? run.failure.flowId} failed at "${run.failure.step}"` });
      }
      const threshold = this.#core.vars.config(row.projectId)?.diff?.minChangedPercent ?? core.services.settings.get().diff.minChangedPercent;
      for (const shot of done.flatMap((r) => r.shotIds).map((id) => this.#shot(id)).filter((s): s is Shot => s !== null)) {
        // The try's shot of the same screen on the same device: another device's layout is not a regression.
        const before = tryShots.find((s) => onDevice(s) === onDevice(shot));
        if (!before) continue;
        const diff = await board.compare(before.id, shot.id).catch(() => null);
        if (diff && diff.percent > threshold) out.push({ screenId: shot.screenId, ...(shot.device ? { device: shot.device } : {}), reason: `${Math.round(diff.percent * 10) / 10}% different from try ${it.n}` });
      }
      core.update(row.id, { error: null });
      return out;
    } finally {
      await runner.stopDevServers(dir).catch(() => undefined);
      const removed = await git(root, ["worktree", "remove", "--force", dir]);
      if (removed.code !== 0) {
        rmSync(dir, { recursive: true, force: true });
        await git(root, ["worktree", "prune"]);
      }
    }
  }

  async #affectedFlows(row: TaskRow, it: Iteration, finalTree: string, tryShots: Shot[]): Promise<string[]> {
    const core = this.#core;
    // A flow another thread proposed is only in that thread's worktree: the target has no file to run.
    const flows = core.vars.flows(row.projectId).filter((f) => !f.quarantined && (!f.proposedBy || f.proposedBy === row.id));
    const config = core.vars.config(row.projectId);
    const root = core.project(row).root;
    const differ = await core.services.git.changedBetween(root, it.tree, finalTree).catch(() => [] as string[]);
    const apps = new Set(differ.flatMap((p) => appsForPath(config, p)));
    const screens = new Set(tryShots.map((s) => s.screenId));
    return flows.filter((f) => apps.has(f.app) || f.screenIds.some((s) => screens.has(s))).map((f) => f.id);
  }

  /** Commit C = commit-tree <final> -p <targetOld>, deterministic (fixed dates), signed when the user signs. */
  async #commit(row: TaskRow, j: ApplyJournal): Promise<string> {
    if (j.commit) return j.commit;
    const core = this.#core;
    const it = this.#iteration(row, j.iteration);
    const root = core.project(row).root;
    const finalTree = this.#extra(j).finalTree;
    if (!finalTree) throw new StepFailure("The final tree is missing; retry the apply.");
    const sign = !this.#extra(j).unsigned && (await git(root, ["config", "--bool", "commit.gpgsign"])).stdout.trim() === "true";
    const sha = await this.#commitTree(row, it, finalTree, j.targetOld, sign);
    core.store.updateJournal(j.id, { commit: sha });
    return sha;
  }

  /** The commit a try lands as: `tree` on `parent`, by the owner, dated like the try (so the same input is the same commit). */
  async #commitTree(row: TaskRow, it: Iteration, tree: string, parent: string, sign: boolean): Promise<string> {
    const core = this.#core;
    const root = core.project(row).root;
    const name = (await git(root, ["config", "user.name"])).stdout.trim();
    const email = (await git(root, ["config", "user.email"])).stdout.trim();
    if (!name || !email) throw new StepFailure("Set git config user.name and user.email first: the commit needs an author.");
    const subject = firstLine(core.comments(row)[0]?.text ?? row.title, 72) || row.title;
    const summary = it.summary.trim() && it.summary.trim() !== subject ? `${it.summary.trim()}\n\n` : "";
    const message = `${subject}\n\n${summary}VibeBoard-Task: ${row.id} try ${it.n}\n`;
    const env = { GIT_AUTHOR_NAME: name, GIT_AUTHOR_EMAIL: email, GIT_COMMITTER_NAME: name, GIT_COMMITTER_EMAIL: email, GIT_AUTHOR_DATE: it.createdAt, GIT_COMMITTER_DATE: it.createdAt };
    const r = await git(root, ["commit-tree", tree, "-p", parent, ...(sign ? ["-S"] : []), "-F", "-"], { env, input: message });
    if (r.code !== 0) throw new StepFailure(`${sign ? "Could not sign the commit" : "Could not create the commit"}: ${signFailure(r.stderr)}`);
    return r.stdout.trim();
  }

  /**
   * A local branch with try n as one commit on its target (the plan's default files), for whoever wants to take it from
   * there. When it conflicts with the target it is the try itself, on the commit it was made from. Unsigned: nothing
   * lands. A branch that exists and holds something else is left alone; the new one gets a number.
   */
  async tryBranch(taskId: Id, n: number): Promise<{ branch: string; sha: string }> {
    const row = this.#core.row(taskId);
    const it = this.#iteration(row, n);
    const root = this.#core.project(row).root;
    const plan = await this.planApply(taskId, n);
    let sha = it.sha;
    if (plan.conflicts.every((f) => plan.wipConflicts.includes(f))) {
      const merge = await this.#merge(root, row, it, plan.targetSha);
      const files = plan.files.filter((f) => f.selected).map((f) => f.path);
      if (!merge.conflicts.length && files.length) sha = await this.#commitTree(row, it, await this.#finalTree(root, { targetOld: plan.targetSha, files }, merge.tree), plan.targetSha, false);
    }
    const name = prBranch(row.number, it.n);
    for (let i = 1; i < 100; i++) {
      const branch = i === 1 ? name : `${name}-${i}`;
      const tip = await revParse(root, `refs/heads/${branch}`);
      if (tip === sha) return { branch, sha };
      if (tip) continue;
      const r = await git(root, ["update-ref", "-m", `vibeboard: task #${row.number} try ${it.n}`, `refs/heads/${branch}`, sha, ZERO_SHA]);
      if (r.code !== 0) throw new HttpError(500, `Could not make the branch ${branch}: ${lastLine(r.stderr)}`, "branch_failed");
      return { branch, sha };
    }
    throw new HttpError(409, `There are too many branches named ${name}-…: delete some first.`, "branch_exists");
  }

  /** Fast-forward the checkout that has the target (git refuses on overlapping edits), else CAS the ref. */
  async #land(row: TaskRow, j: ApplyJournal): Promise<void> {
    const core = this.#core;
    const root = core.project(row).root;
    const commit = await this.#commit(row, j);
    const ref = `refs/heads/${j.target}`;
    const current = await revParse(root, ref);
    const already = current !== null && (current === commit || (await isAncestor(root, commit, current)) === true);
    let landedIn: string | null = null;
    if (!already) {
      // A ref task's branch may be missing (created here) or behind the ref it forked from (fast-forwarded).
      const behind = current !== j.targetOld && core.baseRef(row.id) !== null && (current === null || (await isAncestor(root, current, j.targetOld)) === true);
      if (current !== j.targetOld && !behind) throw new StepFailure(`${j.target} moved since you opened Apply: re-open Apply to plan again.`);
      landedIn = current ? await this.#landingCheckout(root, j.target) : null;
      if (landedIn) {
        const r = await git(landedIn, ["merge", "--ff-only", "--no-autostash", "--no-edit", commit]);
        if (r.code !== 0) throw new StepFailure(refusalMessage(r.stderr, j.target));
      } else {
        // Compare-and-swap from what the ref is now ("" = it must not exist yet).
        const r = await git(root, ["update-ref", "-m", `vibeboard: apply task #${row.number} try ${j.iteration}`, ref, commit, current ?? ""]);
        if (r.code !== 0) throw new StepFailure(`${j.target} moved since you opened Apply: re-open Apply to plan again.`);
      }
    }
    this.#setExtra(j, { landedIn });
    const it = this.#iteration(row, j.iteration);
    core.store.updateTask(row.id, { appliedIteration: it.n, appliedCommit: commit });
    this.#markApplied(row, it);
    this.#step(j, "landed", { commit });
    core.ctx.log.info("tasks: try landed", { taskId: row.id, n: it.n, commit, target: j.target, via: landedIn ? "ff-only" : "update-ref" });
  }

  #markApplied(row: TaskRow, it: Iteration): void {
    const { board, runner } = this.#core.services;
    // Before the discovery below: the merged screen takes the members' history before the new flow claims it.
    this.mergeRoles(row);
    try {
      if (it.shotIds.length) board.setShotState(it.shotIds, "applied");
      const proposed = this.#core.vars.flows(row.projectId).filter((f) => f.proposedBy === row.id).map((f) => f.id);
      if (proposed.length) {
        board.setProposed(row.projectId, proposed, null);
        void runner.refreshFlows(row.projectId).catch(() => undefined);
      }
    } catch (error) {
      this.#core.ctx.log.warn("tasks: could not mark the try applied on the board", { taskId: row.id, error: errorText(error) });
    }
  }

  /**
   * A merge-roles task once its try is applied (decision 12): the board folds the member screens into the merged one,
   * each member's versions and comments under its role's variant keys. Once per task once it worked (kv
   * role-merge:<id>; the board's merge is idempotent too); the result is kept with the task, a failure is logged and
   * never fails the apply.
   */
  mergeRoles(row: TaskRow): RoleMergeRecord | null {
    const core = this.#core;
    if (row.kind !== "merge-roles" || !row.plan) return null;
    // A merge that failed is tried again on the next step (the board's merge picks up where it stopped).
    const done = core.store.kvGet<RoleMergeRecord | null>(roleMergeKey(row.id), null);
    if (done && !done.error) return done;
    let record: RoleMergeRecord;
    try {
      const result = core.services.board.mergeRoleScreens(row.projectId, row.plan);
      record = { at: now(), into: result.into, moved: result.moved, error: null };
      core.ctx.log.info("tasks: role screens merged", { taskId: row.id, into: result.into, moved: result.moved });
    } catch (error) {
      record = { at: now(), into: null, moved: [], error: errorText(error) };
      core.ctx.log.warn("tasks: could not merge the role screens", { taskId: row.id, into: row.plan.into, error: record.error });
    }
    core.store.kvSet(roleMergeKey(row.id), record);
    return record;
  }

  /** False when the push was rejected (the task waits in push-failed for Retry or Open PR). */
  async #push(row: TaskRow, j: ApplyJournal): Promise<boolean> {
    const core = this.#core;
    if (!j.push) {
      await this.#settle(row, j);
      return true;
    }
    const root = core.project(row).root;
    const commit = j.commit as string;
    if (!(await this.#remoteHas(root, j.target, commit))) {
      const r = await git(root, ["push", "origin", `${commit}:refs/heads/${j.target}`], { timeoutMs: 180_000 });
      if (r.code !== 0) {
        const reason = lastLine(r.stderr) || "the push failed";
        core.store.updateJournal(j.id, { error: reason });
        core.update(row.id, { state: "push-failed", error: `Landed on ${j.target} as ${short(commit)}, but the push was rejected: ${reason}` });
        core.notify(row, "task-failed", `Push failed for task #${row.number}`, reason);
        return false;
      }
    }
    this.#setExtra(j, { pushedSha: commit });
    if (row.state === "push-failed") core.store.updateTask(row.id, { state: "applying", error: null });
    this.#step(j, "pushed");
    return true;
  }

  async #remoteHas(root: string, branch: string, commit: string): Promise<boolean> {
    const r = await git(root, ["ls-remote", "origin", `refs/heads/${branch}`], { timeoutMs: 60_000 });
    if (r.code !== 0) {
      if (/does not appear to be a git repository|No such remote/i.test(r.stderr)) throw new StepFailure("There is no remote named origin to push to.", true);
      return false;
    }
    const remoteSha = r.stdout.split(/\s/)[0];
    if (!remoteSha) return false;
    return remoteSha === commit || (await isAncestor(root, commit, remoteSha)) === true;
  }

  async #settle(row: TaskRow, j: ApplyJournal): Promise<void> {
    await this.settleThread(row);
    this.#step(j, "settled");
  }

  /** Settle the thread (best effort): while T3 is offline it is settled when T3 is back. */
  async settleThread(row: TaskRow): Promise<void> {
    const core = this.#core;
    if (!row.threadId) return;
    const thread = core.thread(row.threadId);
    if (thread?.settled) return;
    if (!core.t3Connected()) {
      core.store.kvSet(`settle-pending:${row.id}`, true);
      return;
    }
    try {
      await core.services.t3.settle(row.threadId);
      core.store.kvDelete(`settle-pending:${row.id}`);
    } catch (error) {
      if (!isDefiniteT3Error(error)) core.store.kvSet(`settle-pending:${row.id}`, true);
      core.ctx.log.warn("tasks: could not settle the thread", { taskId: row.id, error: errorText(error) });
    }
  }

  async #resolve(row: TaskRow, j: ApplyJournal): Promise<void> {
    const core = this.#core;
    const extra = this.#extra(j);
    const commit = j.commit ?? "";
    const pushed = Boolean(extra.pushedSha) && j.mode === "merge";
    const pr = core.row(row.id).pr;
    const note = j.mode === "pr" && pr ? `Applied try ${j.iteration} through PR #${pr.number} (${pr.url}).` : `Applied try ${j.iteration} as ${short(commit)} on ${j.target}${pushed ? " and pushed" : ""}.`;
    for (const comment of core.comments(row)) {
      if (comment.status === "resolved") continue;
      try {
        core.services.comments.resolve(comment.id, true, extra.by, note);
      } catch (error) {
        core.ctx.log.warn("tasks: could not resolve a comment", { commentId: comment.id, error: errorText(error) });
      }
    }
    core.services.runner.releaseFor({ taskId: row.id }, "task applied");
    // A PR lands without #land: the merge happens once it is merged. A failed merge stays on the task, not fatal.
    const merge = this.mergeRoles(row);
    core.update(row.id, { state: "applied", error: merge?.error ? `Applied, but the screens were not merged on the board: ${merge.error}` : null });
    this.#step(j, "resolved");
    core.notify(row, "applied", `Task #${row.number} applied`, note);
    // A station is free the moment its thread lands, not after the cleanup grace: the next thread is waiting for it.
    await this.#leaveStation(core.row(row.id)).catch((error) => core.ctx.log.warn("tasks: could not clear the applied thread's station", { taskId: row.id, error: errorText(error) }));
    this.scheduleCleanup(row.id);
    if (j.mode === "merge") void this.#confirm(core.row(row.id), j).catch((error) => core.ctx.log.warn("tasks: confirm run failed", { taskId: row.id, error: errorText(error) }));
  }

  /** Recapture the target where it is checked out (new versions); regressions reopen the task. */
  async #confirm(row: TaskRow, j: ApplyJournal): Promise<void> {
    const core = this.#core;
    const { runner } = core.services;
    const project = core.project(row);
    const landedIn = this.#extra(j).landedIn ?? (await this.#landingCheckout(project.root, j.target));
    const main = landedIn !== null && realpathOr(landedIn) === realpathOr(project.root);
    // Not checked out in the main folder: the branch's own page takes the new screenshots, when there is one.
    const page = main ? null : (core.services.pages?.list(row.projectId).find((p) => !p.base && !p.pr && p.branch === j.target) ?? null);
    if (!main && !page) return;
    const it = this.#iteration(row, j.iteration);
    const tryScreens = new Set(it.shotIds.map((id) => this.#shot(id)?.screenId).filter((s): s is string => Boolean(s)));
    const finalTree = this.#extra(j).finalTree ?? it.tree;
    const flowIds = await this.#affectedFlows(row, it, finalTree, it.shotIds.map((id) => this.#shot(id)).filter((s): s is Shot => s !== null));
    if (!flowIds.length) return;
    const runs = await runner.capture({ projectId: row.projectId, ...(page ? { pageId: page.id, flowsFrom: "checkout" as const } : { checkout: project.root }), flowIds, trigger: "confirm", priority: "manual", taskId: null, requestedBy: SYSTEM }).catch(unlessNeedsSignIn);
    const done = await Promise.all(runs.map((r) => runner.wait(r.id)));
    // A run that failed before any flow (the dev server did not start, nothing installed) captured nothing: the
    // try is landed, so the thread stays applied, but it says the board still shows the earlier versions.
    const broken = brokenRuns(done);
    if (broken.length) {
      core.update(row.id, { error: `Applied, but the recapture of ${j.target} failed, so the board still shows the earlier versions: ${broken[0]}` });
      core.notify(row, "task-failed", `Task #${row.number}: recapture failed`, broken[0]);
    }
    const problems = this.#confirmProblems(row, done, tryScreens);
    if (!problems.length) return;
    const message = `The recapture after applying found regressions: ${problems.join("; ")}`;
    core.update(row.id, { state: "review", error: message });
    core.notify(row, "task-failed", `Task #${row.number} reopened`, message);
  }

  #confirmProblems(row: TaskRow, runs: Run[], tryScreens: Set<string>): string[] {
    const threshold = this.#core.vars.config(row.projectId)?.diff?.minChangedPercent ?? this.#core.services.settings.get().diff.minChangedPercent;
    const problems: string[] = [];
    for (const run of runs) if (run.failure) problems.push(`flow ${run.failure.flowId} failed at "${run.failure.step}"`);
    for (const shot of runs.flatMap((r) => r.shotIds).map((id) => this.#shot(id)).filter((s): s is Shot => s !== null)) {
      if (!tryScreens.has(shot.screenId) && shot.version != null && (shot.diffFromPrev ?? 0) > threshold) problems.push(`${screenMention(shot.screenId, shot.device)} changed ${shot.diffFromPrev}%`);
    }
    return problems;
  }

  // ------------------------------------------------------------ pull requests

  async #openPr(row: TaskRow, j: ApplyJournal): Promise<void> {
    const core = this.#core;
    const root = core.project(row).root;
    const it = this.#iteration(row, j.iteration);
    const commit = await this.#commit(row, j);
    const extra = this.#extra(j);
    const branch = extra.prBranch ?? prBranch(row.number, it.n);
    const sha = (await this.#tryIsCleanPr(root, row, it, extra.finalTree)) ? it.sha : commit;
    const remote = await git(root, ["ls-remote", "origin", `refs/heads/${branch}`], { timeoutMs: 60_000 });
    if (remote.code !== 0) throw new StepFailure(`Cannot reach origin: ${lastLine(remote.stderr)}`);
    if (remote.stdout.split(/\s/)[0] !== sha) {
      const r = await git(root, ["push", "origin", `${sha}:refs/heads/${branch}`], { timeoutMs: 180_000 });
      if (r.code !== 0) throw new StepFailure(`Could not push ${branch}: ${lastLine(r.stderr)}`);
    }
    this.#setExtra(j, { prBranch: branch, pushedSha: sha });
    const pr = await this.#createPr(row, it, j, branch);
    core.update(row.id, { state: "pr-open", pr, error: pr ? null : `Pushed ${branch}. Install the GitHub CLI (gh) so vibeboard can open the PR, or open it on your git host.` });
    this.#step(j, "pushed", { commit });
    if (pr) {
      core.noteOnComments(row, `Opened PR #${pr.number} for try ${it.n}: ${pr.url}`);
      core.notify(row, "pr", `PR #${pr.number} opened for task #${row.number}`, pr.url);
    }
  }

  /** The try commit itself makes a clean PR only when it is exactly what lands and the fork had no user WIP. */
  async #tryIsCleanPr(root: string, row: TaskRow, it: Iteration, finalTree: string | null): Promise<boolean> {
    if (finalTree !== it.tree || !row.forkSha) return false;
    const parent = await this.#forkSnapshotParent(root, row);
    if (!parent) return true;
    return (await treeOf(root, parent)) === (await treeOf(root, row.forkSha));
  }

  async #createPr(row: TaskRow, it: Iteration, j: ApplyJournal, branch: string): Promise<PullRequestInfo | null> {
    if (!(await hasGh())) return null;
    const root = this.#core.project(row).root;
    const existing = await this.#prView(root, branch);
    if (existing) return existing;
    const title = firstLine(this.#core.comments(row)[0]?.text ?? row.title, 72) || row.title;
    const dir = mkdtempSync(join(tmpdir(), "vibeboard-pr-"));
    const bodyFile = join(dir, "body.md");
    try {
      writeFileSync(bodyFile, await this.#prBody(row, it, j));
      const r = await exec("gh", ["pr", "create", "--head", branch, "--base", j.target, "--title", title, "--body-file", bodyFile], root, { timeoutMs: 120_000 });
      if (r.code !== 0) {
        const again = await this.#prView(root, branch);
        if (again) return again;
        throw new StepFailure(`Pushed ${branch}, but gh could not open the PR: ${lastLine(r.stderr)}`);
      }
      return (await this.#prView(root, branch)) ?? prFromUrl(r.stdout);
    } finally {
      rmSync(dir, { recursive: true, force: true });
    }
  }

  async #prView(root: string, ref: string | number): Promise<PullRequestInfo | null> {
    const r = await exec("gh", ["pr", "view", String(ref), "--json", "url,number,state,statusCheckRollup"], root, { timeoutMs: 60_000 });
    if (r.code !== 0) return null;
    try {
      const data = JSON.parse(r.stdout) as { url: string; number: number; state: string; statusCheckRollup?: { conclusion?: string; state?: string }[] };
      const checks = data.statusCheckRollup ?? [];
      const passing = checks.filter((c) => c.conclusion === "SUCCESS" || c.state === "SUCCESS").length;
      const state = data.state === "MERGED" ? "merged" : data.state === "CLOSED" ? "closed" : "open";
      return { url: data.url, number: data.number, state, checks: checks.length ? `${passing}/${checks.length} checks passing` : null };
    } catch {
      return null;
    }
  }

  async #prBody(row: TaskRow, it: Iteration, j: ApplyJournal): Promise<string> {
    const core = this.#core;
    const origin = core.ctx.origin;
    const forkTree = row.forkSha ? await treeOf(core.project(row).root, row.forkSha) : null;
    const lines: string[] = [];
    const comments = core.comments(row);
    if (comments.length) for (const c of comments) lines.push(`> ${c.text.split("\n").join("\n> ")}\n> — ${c.author.name}${c.screenId ? ` on \`${c.screenId}\`` : ""}`, "");
    if (it.summary.trim()) lines.push(it.summary.trim(), "");
    const shots = it.shotIds.map((id) => this.#shot(id)).filter((s): s is Shot => s !== null);
    if (shots.length) {
      // A Device column once a shot names one (an app with devices); one row per screen and device.
      const apps = core.vars.config(row.projectId)?.apps ?? {};
      // A role variant's column reads "desktop as member" (never its raw "@member" key).
      const device = (shot: Shot) => {
        const role = parseVariant(shot.device).role;
        const name = deviceName(apps[shot.app], deviceOf(shot.device));
        return role ? `${name ?? ""}${variantWhere(null, role)}`.trim() : name;
      };
      const devices = shots.some((shot) => device(shot) !== null);
      lines.push(devices ? `| Screen | Device | Before | Try ${it.n} |` : `| Screen | Before | Try ${it.n} |`, devices ? "| --- | --- | --- | --- |" : "| --- | --- | --- |");
      // With devices, a screen's devices sit together (a stable sort keeps their order).
      for (const shot of devices ? [...shots].sort((a, b) => a.screenId.localeCompare(b.screenId)) : shots) {
        const before = this.#baselineAt(row.projectId, shot.screenId, shot.device, forkTree);
        const cells = [`\`${shot.screenId}\``, ...(devices ? [device(shot) ?? ""] : []), before ? `![before](${origin}${before.url})` : "new", `![try ${it.n}](${origin}${shot.url})`];
        lines.push(`| ${cells.join(" | ")} |`);
      }
      lines.push("", `_Screenshots are served by vibeboard on the machine that opened this PR (${origin})._`, "");
    }
    lines.push("Files:", ...j.files.map((f) => `- \`${f}\``), "", `VibeBoard-Task: ${row.id} try ${it.n}`);
    return `${lines.join("\n")}\n`;
  }

  /** The screen's baseline version on a device at a tree (else its current or newest version there). */
  #baselineAt(projectId: Id, screenId: string, device: string, tree: string | null): Shot | null {
    try {
      const shots = this.#core.services.board.shots(projectId, { screenId, device }).filter((s) => s.kind === "baseline" && s.version != null);
      return (tree ? shots.find((s) => s.git.tree === tree) : undefined) ?? shots.filter((s) => s.state === "current").at(-1) ?? shots.at(-1) ?? null;
    } catch {
      return null;
    }
  }

  /** Every 2 minutes (and on T3 PR updates): merged PRs settle and resolve; closed ones reopen the task. */
  async pollPullRequests(): Promise<void> {
    const core = this.#core;
    for (const row of core.store.tasks(null, { states: ["pr-open"] })) {
      const j = core.store.latestJournal(row.id);
      if (!j || j.mode !== "pr" || j.step !== "pushed") continue;
      const root = core.project(row).root;
      let pr = row.pr;
      if (pr && (await hasGh())) pr = (await this.#prView(root, pr.number)) ?? pr;
      else if (j.commit) {
        const remote = await revParse(root, `refs/remotes/origin/${j.target}`);
        const pushed = this.#extra(j).pushedSha ?? j.commit;
        if (remote && (await isAncestor(root, pushed, remote)) === true) pr = { url: pr?.url ?? "", number: pr?.number ?? 0, state: "merged", checks: pr?.checks ?? null };
      }
      if (!pr || JSON.stringify(pr) === JSON.stringify(row.pr)) continue;
      core.update(row.id, { pr });
      if (pr.state === "merged") this.#continue(j.id);
      else if (pr.state === "closed") {
        core.store.updateJournal(j.id, { step: "failed", error: `PR #${pr.number} was closed without merging.` });
        core.update(row.id, { state: "review", error: `PR #${pr.number} was closed without merging.` });
      }
    }
  }

  /** T3 learned a PR for the thread (it linked one): record it on a task that has none yet. */
  notePullRequestUrl(row: TaskRow, url: string): void {
    if (row.state !== "pr-open" || row.pr) return;
    this.#core.update(row.id, { pr: prFromUrl(url) });
  }

  // ------------------------------------------------------------ discard, cleanup, retention

  discard(taskId: Id, by: Author): Promise<Task> {
    return this.finish(taskId, "discarded", "Discarded. Try again with another model.", by);
  }

  /**
   * Close a task without applying a try (discarded, or done otherwise: a confirmed setup). Stops the agent,
   * frees its tables, keeps leftovers in refs/vibeboard/tasks/<id>/final, removes the worktree (never forced),
   * settles (when done) and archives the thread.
   */
  async finish(taskId: Id, outcome: "applied" | "discarded", note: string, by: Author): Promise<Task> {
    const core = this.#core;
    return core.serial(taskId, async () => {
      const row = core.row(taskId);
      if (row.state === outcome) return core.task(taskId);
      if (row.state === "applied" || row.state === "applying" || (outcome === "applied" && row.state === "discarded")) {
        throw new HttpError(409, `Task #${row.number} is ${row.state}: it cannot be ${outcome === "applied" ? "finished" : "discarded"}.`, "task_closed");
      }
      core.update(row.id, { state: outcome, error: null });
      const problems: string[] = [];
      const { t3, runner, board } = core.services;
      const thread = core.thread(row.threadId);
      if (row.threadId && thread?.activeRunId) {
        try {
          await t3.interrupt(row.threadId, { holdQueue: true });
          await t3.waitIdle(row.threadId, QUIESCE_TIMEOUT_MS);
        } catch (error) {
          problems.push(`could not stop the agent (${errorText(error)})`);
        }
      }
      runner.releaseFor({ taskId: row.id }, `task ${outcome}`);
      problems.push(...(await this.#cleanupCheckout(core.row(row.id))));
      if (row.threadId && outcome === "applied") await this.settleThread(row);
      // Done without Apply (its changes landed otherwise): a merge-roles task's screens still merge on the board.
      const merge = outcome === "applied" ? this.mergeRoles(row) : null;
      if (merge?.error) problems.push(`the screens were not merged on the board (${merge.error})`);
      if (row.threadId) {
        try {
          await t3.archive(row.threadId);
        } catch (error) {
          if (!isDefiniteT3Error(error)) core.store.kvSet(`archive-pending:${row.id}`, true);
          problems.push(`could not archive the T3 thread (${errorText(error)})`);
        }
      }
      if (outcome === "discarded") for (const it of core.store.iterations(row.id)) if (it.shotIds.length) board.setShotState(it.shotIds, "discarded");
      if (core.vars.flows(row.projectId).some((f) => f.proposedBy === row.id)) void runner.refreshFlows(row.projectId).catch(() => undefined);
      core.store.kvDelete(cleanupKey(row.id));
      core.noteOnComments(row, note);
      core.ctx.log.info(`tasks: ${outcome === "applied" ? "finished" : "discarded"}`, { taskId: row.id, by: by.name, note, problems });
      return core.update(row.id, { error: problems.length ? `${outcome === "applied" ? "Done" : "Discarded"}; ${problems.join("; ")}.` : null });
    });
  }

  scheduleCleanup(taskId: Id): void {
    const hours = this.#core.services.settings.get().git.cleanupGraceHours;
    const due = Date.now() + Math.max(0, hours) * 3_600_000;
    this.#core.store.kvSet(cleanupKey(taskId), { due: new Date(due).toISOString() });
    this.#arm(taskId, due);
  }

  /** Re-arm persisted cleanups after a restart. */
  rescheduleCleanups(): void {
    for (const { key, value } of this.#core.store.kvList<{ due: string }>("cleanup:")) {
      const due = Date.parse(value?.due ?? "");
      if (Number.isFinite(due)) this.#arm(key.slice("cleanup:".length), due);
    }
  }

  #arm(taskId: Id, due: number): void {
    clearTimeout(this.#timers.get(taskId));
    const delay = Math.min(MAX_TIMER_MS, Math.max(0, due - Date.now()));
    const timer = setTimeout(() => {
      this.#timers.delete(taskId);
      if (due > Date.now() + 1000) return this.#arm(taskId, due);
      void this.#core.serial(taskId, () => this.#cleanup(taskId)).catch((error) => this.#core.ctx.log.warn("tasks: cleanup failed", { taskId, error: errorText(error) }));
    }, delay);
    timer.unref?.();
    this.#timers.set(taskId, timer);
  }

  async #cleanup(taskId: Id): Promise<void> {
    const core = this.#core;
    const row = core.store.task(taskId);
    core.store.kvDelete(cleanupKey(taskId));
    if (!row || row.state !== "applied") return;
    const problems = await this.#cleanupCheckout(row);
    const j = core.store.latestJournal(taskId);
    if (j && j.step === "resolved") this.#step(j, "cleaned");
    if (problems.length) core.update(taskId, { error: `Cleanup: ${problems.join("; ")}.` });
  }

  /** Snapshot leftovers to …/final, remove the worktree without force, delete the branch only if reachable. */
  async #cleanupCheckout(row: TaskRow): Promise<string[]> {
    const core = this.#core;
    const { git: gitService, runner, t3 } = core.services;
    const problems: string[] = [];
    const root = core.project(row).root;
    const worktree = row.mode === "worktree" ? row.worktreePath : null;
    const station = await this.#leaveStation(row);
    if (station) problems.push(...station.problems);
    else if (worktree && existsSync(worktree)) {
      await runner.stopDevServers(worktree).catch(() => undefined);
      const state = await gitService.state(row.projectId, worktree);
      const last = core.store.iterations(row.id).at(-1);
      const forkTree = row.forkSha ? await treeOf(root, row.forkSha) : null;
      if (state.quality !== "unknown" && state.tree && state.tree !== (last?.tree ?? forkTree)) {
        await gitService.snapshot(worktree, finalRef(row.id), `vibeboard task #${row.number} final state`, { tree: state.tree, parent: state.head }).catch((error) => problems.push(`could not snapshot the worktree (${errorText(error)})`));
      }
      if (row.threadId && core.t3Connected()) await t3.removeWorktree(row.threadId, worktree).catch(() => undefined);
      if (existsSync(worktree)) {
        const r = await git(root, ["worktree", "remove", worktree]);
        // Never forced: uncommitted agent files stay until T3's own cleanup or the user removes them (all saved in refs).
        if (r.code !== 0) problems.push(`kept the worktree ${worktree} (${/modified or untracked/.test(r.stderr) ? "it has uncommitted files, all saved under " + taskRefPrefix(row.id) : lastLine(r.stderr)})`);
      }
    }
    if (row.mode === "worktree" && row.branch) {
      const kept = await this.#deleteBranchIfSafe(root, row);
      if (kept) problems.push(kept);
    }
    return problems;
  }

  /**
   * A thread that worked in a station leaves it: what it left uncommitted since its last try is kept at …/final, then
   * the folder is cleared for the next thread. A station is never removed, and its dev servers stay. Null when the
   * thread had a worktree of its own (or none).
   */
  async #leaveStation(row: TaskRow): Promise<{ problems: string[] } | null> {
    const core = this.#core;
    const worktree = row.mode === "worktree" ? row.worktreePath : null;
    if (!worktree || vibeboardCheckout(core.ctx.home, row.projectId, worktree) !== "warm") return null;
    const problems: string[] = [];
    let saved = true;
    // Only while the folder still holds this thread's code (parked, its work is in its parked ref already).
    if (core.stationing.record(row.id)?.state === "attached" && existsSync(worktree)) {
      const state = await core.services.git.state(row.projectId, worktree);
      const last = core.store.iterations(row.id).at(-1);
      const forkTree = row.forkSha ? await treeOf(core.project(row).root, row.forkSha) : null;
      if (state.quality === "unknown") saved = false;
      else if (state.tree && state.tree !== (last?.tree ?? forkTree)) {
        await core.services.git.snapshot(worktree, finalRef(row.id), `vibeboard task #${row.number} final state`, { tree: state.tree, parent: state.head }).catch((error) => {
          saved = false;
          problems.push(`could not snapshot the station (${errorText(error)})`);
        });
      }
    }
    await core.stationing.release(row, { saved });
    return { problems };
  }

  /** `git branch -d` semantics with vibeboard refs: delete only a tip that a vibeboard ref or the target keeps. */
  async #deleteBranchIfSafe(root: string, row: TaskRow): Promise<string | null> {
    const branch = row.branch as string;
    const tip = await revParse(root, `refs/heads/${branch}`);
    if (!tip) return null;
    const worktrees = await this.#core.services.git.worktrees(root).catch(() => []);
    if (worktrees.some((w) => w.branch === branch)) return `kept branch ${branch}: it is still checked out`;
    const refs = await git(root, ["for-each-ref", "--format=%(objectname)", taskRefPrefix(row.id)]);
    const keepers = [...refs.stdout.split("\n").filter(Boolean), `refs/heads/${row.targetBranch}`];
    for (const keeper of keepers) {
      if ((await isAncestor(root, tip, keeper)) === true) {
        const r = await git(root, ["update-ref", "-d", `refs/heads/${branch}`, tip]);
        return r.code === 0 ? null : `kept branch ${branch}: ${lastLine(r.stderr)}`;
      }
    }
    return `kept branch ${branch}: it has commits no vibeboard ref keeps`;
  }

  /** Delete refs/vibeboard/tasks/<id>/* of tasks finished more than keepTryRefsDays ago. */
  async sweepRefs(): Promise<void> {
    const core = this.#core;
    const days = core.services.settings.get().git.keepTryRefsDays;
    const cutoff = new Date(Date.now() - days * 86_400_000).toISOString();
    for (const row of core.store.tasks(null, { states: ["applied", "discarded", "failed"] })) {
      if (row.updatedAt > cutoff || core.store.kvGet<boolean>(`refs-swept:${row.id}`, false)) continue;
      let root: string;
      try {
        root = core.project(row).root;
      } catch {
        continue;
      }
      // With its refs goes its parked work: an old failed thread no longer has a station to come back to.
      await core.stationing.release(row);
      const refs = await git(root, ["for-each-ref", "--format=%(refname) %(objectname)", taskRefPrefix(row.id)]);
      if (refs.code !== 0) continue;
      for (const line of refs.stdout.split("\n").filter(Boolean)) {
        const [ref, sha] = line.split(" ");
        await git(root, ["update-ref", "-d", ref, sha]);
      }
      core.store.kvSet(`refs-swept:${row.id}`, true);
      core.ctx.log.info("tasks: try refs expired", { taskId: row.id });
    }
  }

  startTimers(): void {
    const poll = setInterval(() => void this.pollPullRequests().catch((e) => this.#core.ctx.log.warn("tasks: PR poll failed", { error: errorText(e) })), PR_POLL_MS);
    const sweep = setInterval(() => void this.sweepRefs().catch((e) => this.#core.ctx.log.warn("tasks: ref sweep failed", { error: errorText(e) })), SWEEP_MS);
    const firstSweep = setTimeout(() => void this.sweepRefs().catch(() => undefined), 60_000);
    for (const t of [poll, sweep, firstSweep]) t.unref?.();
    this.#intervals.push(poll, sweep, firstSweep);
  }

  stopTimers(): void {
    for (const t of this.#intervals) clearInterval(t);
    for (const t of this.#timers.values()) clearTimeout(t);
    this.#intervals.length = 0;
    this.#timers.clear();
  }

  // ------------------------------------------------------------ rebase and diffs

  /** "Ask the agent to rebase": the rebase template on the task's thread. */
  async askRebase(taskId: Id, n: number): Promise<void> {
    const core = this.#core;
    const row = core.row(taskId);
    if (!row.threadId) throw new HttpError(409, `Task #${row.number} has no T3 thread.`, "no_thread");
    const plan = await this.planApply(taskId, n);
    const behind = row.forkSha ? await git(core.project(row).root, ["rev-list", "--count", `${row.forkSha}..${plan.targetSha}`]) : null;
    const project = core.project(row);
    const text = core.prompts.render("rebase", core.vars.rebaseVars(project, row, { targetSha: plan.targetSha, behindBy: Number(behind?.stdout.trim() ?? 0) || 0, conflicts: plan.conflicts, n }), project.id);
    await core.sendToThread(row, text, { key: `rebase-${row.id}-${n}-${plan.targetSha}` });
  }

  /** Code diff between two tries (or a try and the fork), with numstat. */
  async diff(taskId: Id, a: number, b: number | "fork"): Promise<{ diff: string; files: { path: string; additions: number; deletions: number }[] }> {
    const core = this.#core;
    const row = core.row(taskId);
    const to = this.#iteration(row, a).sha;
    const from = b === "fork" ? row.forkSha : this.#iteration(row, b).sha;
    if (!from) throw new HttpError(409, "This task has no fork to compare with.", "no_fork");
    const root = core.project(row).root;
    const numstat = parseNumstat(await mustGit(root, ["diff", "--no-renames", "--numstat", "-z", from, to]));
    const patch = await mustGit(root, ["diff", "--no-color", "--no-ext-diff", "--no-renames", from, to]);
    const max = 1_500_000;
    return {
      diff: patch.length > max ? `${patch.slice(0, max)}\n… diff truncated (${Math.round(patch.length / 1024)} KB)\n` : patch,
      files: [...numstat.entries()].map(([path, s]) => ({ path, additions: s.additions ?? 0, deletions: s.deletions ?? 0 })),
    };
  }

  #iteration(row: TaskRow, n: number): Iteration {
    const it = Number.isInteger(n) ? this.#core.store.iteration(row.id, n) : null;
    if (!it) throw new HttpError(404, `Task #${row.number} has no try ${n}.`, "unknown_try");
    return it;
  }

  #shot(id: Id): Shot | null {
    try {
      return this.#core.services.board.shot(id);
    } catch {
      return null;
    }
  }
}

// ------------------------------------------------------------ parsing

function parseNameStatus(out: string): { path: string; kind: FileChangeKind }[] {
  const parts = out.split("\0").filter(Boolean);
  const list: { path: string; kind: FileChangeKind }[] = [];
  for (let i = 0; i + 1 < parts.length; i += 2) {
    const code = parts[i][0];
    list.push({ path: parts[i + 1], kind: code === "A" ? "added" : code === "D" ? "deleted" : "modified" });
  }
  return list;
}

function parseNumstat(out: string): Map<string, { additions: number | null; deletions: number | null }> {
  const map = new Map<string, { additions: number | null; deletions: number | null }>();
  for (const entry of out.split("\0").filter(Boolean)) {
    const m = /^(-|\d+)\t(-|\d+)\t(.*)$/s.exec(entry);
    if (m) map.set(m[3], { additions: m[1] === "-" ? null : Number(m[1]), deletions: m[2] === "-" ? null : Number(m[2]) });
  }
  return map;
}

function parseLog(out: string): CommitRef[] {
  return out
    .split("\x1e")
    .map((r) => r.trim())
    .filter(Boolean)
    .map((record) => {
      const [sha, shortSha, subject, author, at, refs] = record.split("\x1f");
      return { sha, short: shortSha, subject, author, at, refs: refs ? refs.split(", ").filter(Boolean) : [] };
    });
}

/** The errors of runs that failed before any flow ran (no flow failure to point at, nothing captured). */
export function brokenRuns(runs: Pick<Run, "status" | "error" | "failure" | "shotIds">[]): string[] {
  return runs.filter((r) => r.status === "failed" && !r.failure && !r.shotIds.length && !!r.error).map((r) => (r.error as string).split("\n")[0].slice(0, 300));
}

/** What a failed commit-tree says, on one line: the signing program's own words before git's "failed to write commit object". */
export function signFailure(stderr: string): string {
  const lines = stderr.split("\n").map((l) => l.trim().replace(/^(?:error|fatal):\s*/i, "")).filter(Boolean);
  return lines.find((l) => !/^(?:gpg|ssh) failed to sign the data|^failed to write commit object/i.test(l)) ?? lines[0] ?? "git gave no reason";
}

/** Why a try that changed the owner's uncommitted files cannot land yet, and what clears it. */
export function wipConflictMessage(files: string[], target: string): string {
  const list = files.join(", ");
  const one = files.length === 1;
  return `${list} ${one ? "has" : "have"} uncommitted changes in your checkout, and the agent changed ${one ? "it" : "them"} too. Commit ${one ? "it" : "them"} on ${target} first (in the Git tab of the board's side panel, or with git commit), then apply.`;
}

/** git's refusal to fast-forward over local edits, in words: which files. */
function refusalMessage(stderr: string, target: string): string {
  const files = stderr
    .split("\n")
    .filter((l) => /^\t/.test(l))
    .map((l) => l.trim())
    .filter(Boolean);
  if (files.length && /would be overwritten/i.test(stderr)) {
    return `Your uncommitted changes in ${files.join(", ")} overlap this change. Commit or move them, then retry — or open a PR instead.`;
  }
  if (/not possible to fast-forward/i.test(stderr)) return `${target} moved since you opened Apply: re-open Apply to plan again.`;
  return `Could not fast-forward ${target}: ${lastLine(stderr)}`;
}

function prFromUrl(text: string): PullRequestInfo | null {
  const url = text.match(/https?:\/\/\S+/)?.[0]?.trim();
  if (!url) return null;
  const number = Number(/\/pull\/(\d+)/.exec(url)?.[1] ?? /\/(\d+)\/?$/.exec(url)?.[1] ?? 0);
  return { url, number, state: "open", checks: null };
}
