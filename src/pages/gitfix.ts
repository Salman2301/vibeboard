// Git recovery on the page's checkout (docs/plans/core-flow-redesign.md, decisions 26 to 28): finish or abandon a
// stopped merge, rebase, cherry-pick or revert (continue, skip, abort), settle one conflicted file by taking a side,
// track an upstream, and Fix with AI (a thread in the page's own checkout, never a new worktree). Pull and its
// classification are in gitwork.ts. Like every Git panel write these run in the checkout's queue as the owner's git,
// and git's own refusals are results, never HTTP errors.
import { HttpError, type Ctx } from "../core/context.ts";
import { realpathOr, userGit } from "../board/git.ts";
import type { FixAction, OperationAction, ResolveTake } from "../shared/gitfix.ts";
import type { Author, GitActionResult, GitOperation, Project, Task, WorkCheckout, WorkingStatus } from "../shared/types.ts";
import { inCheckout, requireWritable } from "./checkout.ts";
import { safePath } from "./gitpanel.ts";
import { classifyPull, confirmed, fixThreads, operationOf, porcelain, readablePath, refuseBusy, result, revParse, workingStatus } from "./gitwork.ts";

const LITERAL = { GIT_LITERAL_PATHSPECS: "1" };
const OPERATION_ACTIONS: readonly OperationAction[] = ["continue", "abort", "skip"];
/** Git's output in a Fix with AI prompt: its end, where the refusal is. */
export const FIX_OUTPUT_BYTES = 8 * 1024;

// ------------------------------------------------------------------ continue, skip, abort

/**
 * `<operation> --continue | --skip | --abort` of the merge, rebase, cherry-pick or revert stopped in this checkout.
 * continue is refused (409 conflicts_left) while a file is still conflicted; skip is for a rebase or cherry-pick
 * (409 cannot_skip); abort needs confirm (it throws away what was resolved so far). 409 no_operation when none is
 * stopped; checkout_busy while a capture runs on the checkout.
 */
export async function operate(ctx: Ctx, project: Project, wc: WorkCheckout, input: { action: OperationAction; confirm?: boolean }): Promise<GitActionResult> {
  if (!OPERATION_ACTIONS.includes(input.action)) throw new HttpError(400, `action must be ${OPERATION_ACTIONS.join(", ")}.`, "invalid_action");
  if (input.action === "abort") confirmed(input.confirm, "Aborting puts the branch back as it was before and drops what was resolved: send confirm: true (the board asks first).");
  const root = requireWritable(wc);
  return inCheckout(root, async () => {
    refuseBusy(ctx, project, root, `${input.action} it`);
    const op: GitOperation | null = await operationOf(root);
    if (!op) throw new HttpError(409, "No merge, rebase, cherry-pick or revert is stopped in this checkout.", "no_operation");
    if (input.action === "skip" && op !== "rebase" && op !== "cherry-pick") throw new HttpError(409, `A ${op} cannot be skipped: continue or abort it.`, "cannot_skip");
    if (input.action === "continue") {
      const left = (await porcelain(root)).entries.filter((e) => e.type === "unmerged").length;
      if (left) throw new HttpError(409, `${left === 1 ? "1 file is" : `${left} files are`} still conflicted: resolve ${left === 1 ? "it" : "them"} first.`, "conflicts_left");
    }
    const command = op === "merge" && input.action === "continue" ? ["merge", "--continue"] : [op, `--${input.action}`];
    return result(ctx, project, wc, await userGit(root, command));
  });
}

// ------------------------------------------------------------------ one conflicted file

/** Which sides lack the file, by the conflict's XY letters (X is ours, Y is theirs): `deleted by us` is DU. */
const MISSING: Record<string, { ours: boolean; theirs: boolean }> = {
  DD: { ours: true, theirs: true },
  DU: { ours: true, theirs: false },
  UA: { ours: true, theirs: false },
  UD: { ours: false, theirs: true },
  AU: { ours: false, theirs: true },
};

/**
 * Settle one conflicted path by taking git's `ours` or `theirs` whole (the Git panel labels them with the branches
 * from conflictSides): the file of that side is checked out and added; when that side deleted it, the file is
 * removed. 409 not_conflicted for a path that is not conflicted. Taking both is done in the code viewer.
 */
export async function resolveConflict(ctx: Ctx, project: Project, wc: WorkCheckout, input: { path: string; take: ResolveTake }): Promise<GitActionResult> {
  if (input.take !== "ours" && input.take !== "theirs") throw new HttpError(400, "take must be ours or theirs.", "invalid_body");
  const path = safePath(input.path);
  const root = requireWritable(wc);
  return inCheckout(root, async () => {
    refuseBusy(ctx, project, root, "resolve a file");
    const entry = (await porcelain(root)).entries.find((e) => e.type === "unmerged" && e.path === path);
    if (!entry) throw new HttpError(409, `${path} is not conflicted.`, "not_conflicted");
    const missing = (MISSING[`${entry.x}${entry.y}`] ?? { ours: false, theirs: false })[input.take];
    if (missing) return result(ctx, project, wc, await userGit(root, ["rm", "-q", "-f", "--", path], { env: LITERAL }));
    const out = await userGit(root, ["checkout", `--${input.take}`, "--", path], { env: LITERAL });
    if (out.code !== 0) return result(ctx, project, wc, out);
    return result(ctx, project, wc, await userGit(root, ["add", "--", path], { env: LITERAL }));
  });
}

// ------------------------------------------------------------------ upstream

/** `git branch --set-upstream-to=<upstream>` for the current branch: the upstream must be a remote-tracking branch that exists. */
export async function setUpstream(ctx: Ctx, project: Project, wc: WorkCheckout, input: { upstream: string }): Promise<GitActionResult> {
  const upstream = input.upstream;
  if (typeof upstream !== "string" || !upstream.includes("/") || upstream.startsWith("-") || /[\0\s]/.test(upstream)) throw new HttpError(400, "upstream must be a remote branch like origin/main.", "invalid_body");
  const root = requireWritable(wc);
  return inCheckout(root, async () => {
    const status = await porcelain(root);
    if (!status.branch) throw new HttpError(409, "HEAD is detached: switch to a branch first.", "detached");
    if (!(await revParse(root, `refs/remotes/${upstream}`))) throw new HttpError(409, `There is no ${upstream} here: fetch first, or push to create it.`, "no_such_branch");
    return result(ctx, project, wc, await userGit(root, ["branch", `--set-upstream-to=${upstream}`, status.branch]));
  });
}

// ------------------------------------------------------------------ Fix with AI

const WHAT: Record<string, string> = {
  "local-changes": "A pull was refused because it would overwrite uncommitted edits.",
  "untracked-in-way": "A pull was refused because untracked files are in the way.",
  diverged: "A pull was refused because this branch and its upstream have each moved on.",
  auth: "A pull or push could not sign in to the remote.",
  network: "A pull or push could not reach the remote.",
  other: "A git command failed.",
};

/** The end of git's output, cut to FIX_OUTPUT_BYTES on a line start. */
export function capOutput(text: string, max = FIX_OUTPUT_BYTES): string {
  const clean = text.trim();
  if (Buffer.byteLength(clean) <= max) return clean;
  const tail = Buffer.from(clean).subarray(-max).toString("utf8").replace(/^[^\n]*\n/, "");
  return `... (earlier output cut)\n${tail}`;
}

/** The prompt of a Fix with AI thread, from the checkout's fresh git state and git's own output. */
export async function fixPrompt(root: string, status: WorkingStatus, input: { action: FixAction; output: string }): Promise<{ title: string; text: string }> {
  const lines: string[] = [];
  const conflicted = status.files.filter((f) => f.conflicted);
  const edited = status.files.filter((f) => !f.conflicted);
  let title = "Fix a git problem";
  let what = "Something went wrong with git in this checkout.";
  if (status.operation) {
    const p = status.operationProgress;
    title = `Finish the ${status.operation}`;
    what = `A ${status.operation} is stopped${p?.step && p.total ? ` at step ${p.step} of ${p.total}` : ""}${p?.onto ? `, onto ${p.onto}` : ""}.`;
  } else if (input.action === "pull") {
    const failure = await classifyPull(root, input.output, status);
    title = failure.kind === "diverged" ? "Fix a diverged branch" : failure.kind === "local-changes" ? "Fix a pull blocked by edits" : "Fix a failed pull";
    what = WHAT[failure.kind] ?? WHAT.other ?? what;
    if (failure.files.length) lines.push(`Files in the way: ${failure.files.slice(0, 20).join(", ")}${failure.files.length > 20 ? ", and more" : ""}.`);
  }
  const position = status.upstream ? `tracking ${status.upstream} (${status.ahead ?? 0} ahead, ${status.behind ?? 0} behind)` : "with no upstream";
  const out = [
    `${title}. ${what}`,
    "",
    `Branch ${status.branch ?? "(detached HEAD)"}, ${position}. ${status.stashes ? `${status.stashes} stash${status.stashes === 1 ? "" : "es"} exist.` : "No stashes."}`,
    ...lines,
  ];
  if (status.operationProgress || conflicted.length) out.push(`Conflicted files (${conflicted.length}): ${conflicted.slice(0, 20).map((f) => f.path).join(", ") || "none"}.`);
  if (status.conflictSides) out.push(`In the conflicts, ours is ${status.conflictSides.ours} and theirs is ${status.conflictSides.theirs}.`);
  out.push(`Edited files: ${edited.length}${edited.length ? ` (${edited.slice(0, 12).map((f) => f.path).join(", ")}${edited.length > 12 ? ", and more" : ""})` : ""}.`);
  const output = capOutput(input.output);
  if (output) out.push("", "What git said:", "```", output, "```");
  out.push(
    "",
    "Work only in this checkout. Look at the state yourself first (git status, git log, git diff).",
    "Keep every uncommitted edit of mine: stash or commit rather than discard.",
    "Do not force-push, do not run `git reset --hard`, and do not drop or clear a stash without asking me first.",
    "If a choice is mine to make, ask. When you are done, say in two lines what you did and what the branch looks like now.",
  );
  return { title, text: out.join("\n") };
}

/**
 * Start a thread that fixes the git problem of the page's checkout. The prompt is built here from fresh state and git's
 * output (8 KB cap). The main checkout or an owner worktree gets a thread that runs in it (LaunchArgs.checkoutPath, no
 * new worktree); a thread already fixing it, or the live task whose worktree this is, gets the text instead.
 */
export async function fix(ctx: Ctx, project: Project, wc: WorkCheckout, input: { action: FixAction; output: string }, by: Author): Promise<Task> {
  if (!["pull", "operation", "other"].includes(input.action)) throw new HttpError(400, "action must be pull, operation or other.", "invalid_action");
  if (typeof input.output !== "string") throw new HttpError(400, "output must be text.", "invalid_body");
  const root = readablePath(wc);
  const tasks = ctx.services.tasks;
  const status = await workingStatus(ctx, project, wc);
  const { text } = await fixPrompt(root, status, input);
  if (wc.kind === "task" && wc.task) {
    await tasks.say(wc.task.id, text, by);
    return tasks.get(wc.task.id);
  }
  if (wc.kind !== "main" && wc.kind !== "worktree") throw new HttpError(409, wc.reason ?? "This page has no checkout to fix.", "no_checkout");
  const running = status.fixThread;
  if (running) {
    await tasks.say(running.taskId, text, by);
    return tasks.get(running.taskId);
  }
  const task = await tasks.launch(project.id, "ask", { text, checkoutPath: root }, by);
  fixThreads.set(realpathOr(root), { taskId: task.id, number: task.number });
  return task;
}
