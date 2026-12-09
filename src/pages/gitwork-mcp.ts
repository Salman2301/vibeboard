// MCP surface of the caller's own checkout (docs/plans/git-and-code.md, step A4): git_status, git_diff, git_stage,
// git_commit and git_stash on the checkout the agent works in (checkout.ts callerWorkTree: its task's worktree, else
// the checkout around its cwd, else the main checkout), through the Git panel's own functions (gitwork.ts,
// gitrefs.ts): hooks, signing and every config apply, one action at a time per checkout. vibeboard's MCP install
// auto-approves its tools, so the rules are in code, not only in the descriptions: writes are refused in vibeboard's
// own checkouts and in any checkout but the one around the caller's cwd, a commit never pushes and never amends a
// pushed HEAD, stash entries are named by sha and only the checkout's own (made on its branch, or detached at its very
// commit) are popped or dropped. There is no discard, force, switch, worktree or push tool. git's own refusals (a
// failing hook, a signing failure) are error results carrying git's output. git_diff's diff is in both the text and the
// structured answer (clients read one or the other), so it is cut at 64 KB.
import { HttpError, type Ctx, type McpCallCtx, type McpRegistry, type McpToolResult } from "../core/context.ts";
import { runGit } from "../board/git.ts";
import { parseNameStatus, type GitStash } from "../board/git-parse.ts";
import { groupFiles } from "../shared/git-status.ts";
import type { GitActionResult, Project, StashEntry, WorkCheckout, WorkingFile, WorkingStatus } from "../shared/types.ts";
import { callerWorkTree, requireWritable } from "./checkout.ts";
import { readCapped, safePath } from "./gitpanel.ts";
import { listStashes, stashAction, stashList, stashOwner, stashPush } from "./gitrefs.ts";
import { commit, lastLine, porcelain, readablePath, stage, unstage, workingStatus, type PathsOrAll } from "./gitwork.ts";

/** git_diff's text is cut here (it says so): under 25k tokens, what Claude Code takes from one tool answer by default. */
const MAX_DIFF_BYTES = 64 * 1024;
/** Files an answer lists (conflicted first); the rest are counted in omittedFiles. */
const MAX_FILES = 300;
/** Files listed per stash entry. */
const MAX_STASH_FILES = 50;
/** Paths one call may name. */
const MAX_PATHS = 1000;
/** Every pathspec a call names is a literal path, never a glob or magic. */
const LITERAL = { GIT_LITERAL_PATHSPECS: "1" };
const STASH_ACTIONS = ["list", "push", "apply", "pop", "drop"] as const;
type StashVerb = (typeof STASH_ACTIONS)[number];

function ok(summary: string, data: Record<string, unknown>): McpToolResult {
  return { content: [{ type: "text", text: `${summary}\n\n${JSON.stringify(data, null, 2)}` }], structuredContent: data };
}

function guarded(handler: (args: Record<string, unknown>, mc: McpCallCtx) => Promise<McpToolResult>) {
  return async (args: Record<string, unknown>, mc: McpCallCtx): Promise<McpToolResult> => {
    try {
      return await handler(args ?? {}, mc);
    } catch (error) {
      return { isError: true, content: [{ type: "text", text: error instanceof Error ? error.message : String(error) }] };
    }
  };
}

/** Repo-relative paths (safePath each, unique); undefined when not given. */
function pathArgs(value: unknown): string[] | undefined {
  if (value === undefined || value === null) return undefined;
  if (!Array.isArray(value) || value.some((p) => typeof p !== "string")) throw new HttpError(400, "paths must be a list of paths relative to the repository.", "invalid_args");
  if (value.length > MAX_PATHS) throw new HttpError(400, `At most ${MAX_PATHS} paths at a time: name folders, or pass all: true.`, "invalid_args");
  return [...new Set(value.map((p: string) => safePath(p)))];
}

/** Inside one of `paths` (the path itself or a file under a folder); everything when none are given. */
const inPaths = (path: string, paths: string[]): boolean => !paths.length || paths.some((p) => path === p || path.startsWith(`${p}/`));

// ------------------------------------------------------------------ views

/** A WorkingStatus for an agent: files by group (the first 300), each with the screens it makes stale. */
function statusView(status: WorkingStatus): Record<string, unknown> {
  const listed = status.files.slice(0, MAX_FILES);
  const groups = groupFiles(listed);
  const screens = (f: WorkingFile) => (f.screens.length ? { screens: f.screens } : {});
  const submodule = (f: WorkingFile) => (f.submodule ? { submodule: f.submodule } : {});
  return {
    checkout: status.checkout,
    branch: status.branch,
    head: status.head,
    upstream: status.upstream,
    ahead: status.ahead,
    behind: status.behind,
    base: status.base,
    aheadBase: status.aheadBase,
    behindBase: status.behindBase,
    operation: status.operation,
    conflicted: groups.conflicted.map((f) => ({ path: f.path, conflict: f.conflict, ...submodule(f), ...screens(f) })),
    staged: groups.staged.map((f) => ({ path: f.path, change: f.staged, ...(f.origPath ? { from: f.origPath } : {}), ...submodule(f), ...screens(f) })),
    unstaged: groups.unstaged.map((f) => ({ path: f.path, change: f.unstaged, ...submodule(f), ...screens(f) })),
    untracked: groups.untracked.map((f) => ({ path: f.path, ...screens(f) })),
    omittedFiles: status.omittedFiles + status.files.length - listed.length,
    stashes: status.stashes,
    affectedScreens: status.affectedScreens,
  };
}

/** One line: the checkout, its branch and position, its files by group, its stale screens, and why it is read-only. */
function statusSummary(status: WorkingStatus): string {
  const groups = groupFiles(status.files);
  const branch = !status.head
    ? `${status.branch ? `on ${status.branch}, ` : ""}no commits yet`
    : status.branch
      ? `on ${status.branch}${status.upstream ? ` (${status.ahead ?? 0} ahead, ${status.behind ?? 0} behind ${status.upstream})` : ", no upstream"}`
      : `HEAD detached at ${status.head.slice(0, 10)}`;
  const counts = (
    [
      ["conflicted", groups.conflicted.length],
      ["staged", groups.staged.length],
      ["unstaged", groups.unstaged.length],
      ["untracked", groups.untracked.length],
    ] as const
  )
    .filter(([, n]) => n > 0)
    .map(([what, n]) => `${n} ${what}`);
  const files = counts.length ? `${counts.join(", ")}${status.omittedFiles ? ` (and ${status.omittedFiles} more files)` : ""}` : "nothing to commit";
  const stale = status.affectedScreens.length ? `; ${status.affectedScreens.length} screen${status.affectedScreens.length === 1 ? "" : "s"} stale` : "";
  const operation = status.operation ? ` A ${status.operation} is in progress.` : "";
  const readOnly = status.checkout.writable ? "" : ` Read-only for the git tools: ${status.checkout.reason}`;
  return `${status.checkout.label} (${status.checkout.path}), ${branch}: ${files}${stale}.${operation}${readOnly}`;
}

function stashView(entry: StashEntry): Record<string, unknown> {
  const files = entry.files.slice(0, MAX_STASH_FILES);
  return {
    sha: entry.sha,
    index: entry.index,
    message: entry.message,
    branch: entry.branch,
    createdAt: entry.createdAt,
    mine: entry.mine,
    files,
    omittedFiles: entry.omittedFiles + entry.files.length - files.length,
    screens: entry.screens,
  };
}

/** A write's answer: git's output and the fresh status; git's refusal (ok: false) is an error result with its output. */
function actionResult(what: string, r: GitActionResult, done: string): McpToolResult {
  const data: Record<string, unknown> = { ok: r.ok, exitCode: r.exitCode, output: r.output, ...(r.sha ? { sha: r.sha } : {}), status: statusView(r.status) };
  if (r.ok) return ok(done, data);
  return { isError: true, content: [{ type: "text", text: `${what} failed${r.exitCode ? ` (exit ${r.exitCode})` : ""}; git's output:\n\n${r.output || "(none)"}` }], structuredContent: data };
}

// ------------------------------------------------------------------ tools

const PROJECT = { type: "string", description: "Project slug or id. Default: the project of the current directory." };
const TASK = { type: "string", description: "Task id or #number. Default: the task whose worktree you are in." };
const PATHS = { type: "array", items: { type: "string" }, description: "Paths relative to the repository (files or folders)." };

/** Registers git_status, git_diff, git_stage, git_commit and git_stash. */
export function registerGitWorkMcp(ctx: Ctx, mcp: McpRegistry): void {
  /** The project and the caller's own checkout; with `write`, 409 with the reason when the tools may not change it. */
  const where = async (args: Record<string, unknown>, mc: McpCallCtx, write = false): Promise<{ project: Project; wc: WorkCheckout }> => {
    const project = mc.project(args.project);
    // Without task_id the task comes from the cwd, and yields to the checkout the cwd is in.
    const named = args.task_id !== undefined && args.task_id !== null && args.task_id !== "";
    const wc = await callerWorkTree(ctx, project, mc.task(args.task_id), mc.cwd, named);
    if (write) requireWritable(wc);
    return { project, wc };
  };

  mcp.tool({
    name: "git_status",
    title: "Git status of your checkout",
    description:
      "Your checkout's git status: branch, ahead / behind its upstream and the base branch, a merge or rebase in progress, and its conflicted, staged, unstaged and untracked files with the board screens each makes stale. Your checkout is your task's worktree, else the one around your directory. git_diff shows the changes; git_stage and git_commit commit them.",
    inputSchema: { type: "object", properties: { project: PROJECT, task_id: TASK } },
    annotations: { readOnlyHint: true, idempotentHint: true, openWorldHint: false },
    handler: guarded(async (args, mc) => {
      const { project, wc } = await where(args, mc);
      const status = await workingStatus(ctx, project, wc);
      return ok(statusSummary(status), statusView(status));
    }),
  });

  mcp.tool({
    name: "git_diff",
    title: "Diff of your checkout",
    description:
      "Unified diff of your checkout: the unstaged changes (index to files), or with staged: true what git_commit would commit (HEAD to index). Limit it with paths (files or folders). Cut at 64 KB, and it says so. Untracked files are not in it: they are listed, and git_stage puts them in the staged diff.",
    inputSchema: { type: "object", properties: { project: PROJECT, task_id: TASK, paths: PATHS, staged: { type: "boolean", description: "The staged diff instead of the unstaged one." } } },
    annotations: { readOnlyHint: true, idempotentHint: true, openWorldHint: false },
    handler: guarded(async (args, mc) => {
      const { wc } = await where(args, mc);
      const root = readablePath(wc);
      const paths = pathArgs(args.paths) ?? [];
      const staged = args.staged === true;
      const side = staged ? ["--cached"] : [];
      const r = await readCapped(root, ["-c", "core.quotePath=false", "diff", ...side, "--no-color", "--no-ext-diff", "--no-textconv", "--submodule=short", "--", ...paths], MAX_DIFF_BYTES, { ...LITERAL, LC_ALL: "C" });
      if (!r.truncated && r.code !== 0) throw new HttpError(409, `git diff failed: ${lastLine(r.stderr) || `exit ${r.code}`}`, "git_failed");
      let diff = r.bytes.toString("utf8");
      // Cut at a line end, so the last line is whole.
      if (r.truncated) diff = diff.slice(0, diff.lastIndexOf("\n") + 1);
      const names = await runGit(root, ["-c", "core.quotePath=false", "diff", ...side, "--name-status", "-z", "--no-ext-diff", "--", ...paths], { env: LITERAL });
      const files = names.code === 0 ? parseNameStatus(names.stdout) : [];
      const untracked = staged ? [] : (await porcelain(root)).entries.filter((e) => e.type === "untracked" && inPaths(e.path, paths)).map((e) => e.path);
      const what = staged ? "staged" : "unstaged";
      const summary = [
        files.length ? `${files.length} file${files.length === 1 ? "" : "s"} with ${what} changes in ${wc.label}.` : `No ${what} changes in ${wc.label}${paths.length ? " under those paths" : ""}.`,
        r.truncated ? `The diff is cut at ${MAX_DIFF_BYTES / 1024} KB: pass paths to see the rest.` : "",
        untracked.length ? `${untracked.length} untracked file${untracked.length === 1 ? " is" : "s are"} not in it: ${untracked.slice(0, 20).join(", ")}${untracked.length > 20 ? ", …" : ""}.` : "",
      ]
        .filter(Boolean)
        .join(" ");
      const data = { checkout: wc.path, staged, paths, files, untracked: untracked.slice(0, MAX_FILES), cut: r.truncated, diff };
      return { content: [{ type: "text", text: diff ? `${summary}\n\n${diff}` : summary }], structuredContent: data };
    }),
  });

  mcp.tool({
    name: "git_stage",
    title: "Stage or unstage files",
    description:
      "Stage (git add) the given paths of your checkout, or everything with all: true (git add -A; during a merge, everything but the conflicted files: name one to mark it resolved); with unstage: true take them out of the index instead (git restore --staged), the files unchanged. Never changes or discards file contents. Answers the fresh status; git_commit commits what is staged.",
    inputSchema: {
      type: "object",
      properties: {
        project: PROJECT,
        task_id: TASK,
        paths: PATHS,
        all: { type: "boolean", description: "Every change (git add -A) but conflicted files, instead of paths." },
        unstage: { type: "boolean", description: "Take the paths out of the index instead." },
      },
    },
    annotations: { readOnlyHint: false, destructiveHint: false, idempotentHint: true, openWorldHint: false },
    handler: guarded(async (args, mc) => {
      const paths = pathArgs(args.paths);
      const all = args.all === true;
      if (all && paths?.length) throw new HttpError(400, "Pass paths or all: true, not both.", "invalid_args");
      if (!all && !paths?.length) throw new HttpError(400, "Name the paths to stage (paths), or pass all: true.", "invalid_args");
      const { project, wc } = await where(args, mc, true);
      const input: PathsOrAll = all ? { all: true } : { paths: paths as string[] };
      const undo = args.unstage === true;
      const r = undo ? await unstage(ctx, project, wc, input) : await stage(ctx, project, wc, input);
      const named = all ? "everything" : (paths as string[]).length === 1 ? (paths as string[])[0] : `${(paths as string[]).length} paths`;
      return actionResult(undo ? "git restore --staged" : "git add", r, `${undo ? "Unstaged" : "Staged"} ${named}. ${statusSummary(r.status)}`);
    }),
  });

  mcp.tool({
    name: "git_commit",
    title: "Commit what is staged",
    description:
      "Commit what is staged in your checkout (git_stage first) as git commit in a terminal would: its hooks run and its signing settings apply. A failing hook or signature is an error carrying git's output: fix the cause, stage again and retry. amend: true rewrites the last commit (keeping its message when message is left out), refused when that commit is already pushed. Never pushes. Only call this when the user explicitly asks you to.",
    inputSchema: {
      type: "object",
      properties: {
        project: PROJECT,
        task_id: TASK,
        message: { type: "string", description: "The commit message: subject line, blank line, body. Required unless amend is true." },
        amend: { type: "boolean", description: "Rewrite the last commit (never one already pushed)." },
      },
    },
    annotations: { readOnlyHint: false, destructiveHint: true, idempotentHint: false, openWorldHint: false },
    handler: guarded(async (args, mc) => {
      if (args.message !== undefined && args.message !== null && typeof args.message !== "string") throw new HttpError(400, "message must be a string.", "invalid_args");
      const amend = args.amend === true;
      const { project, wc } = await where(args, mc, true);
      let r: GitActionResult;
      try {
        // Never confirmed from here: amending a pushed HEAD stays the owner's call.
        r = await commit(ctx, project, wc, { message: typeof args.message === "string" ? args.message : undefined, amend, confirm: false });
      } catch (error) {
        if (amend && error instanceof HttpError && error.code === "confirm_required") {
          throw new HttpError(409, "HEAD is already pushed (a remote branch has it): amending would rewrite published history, which the git tools never do. Make a new commit instead, or ask the user to amend it themselves.", "amend_pushed");
        }
        throw error;
      }
      return actionResult("git commit", r, `Committed ${r.sha?.slice(0, 10) ?? ""} in ${wc.label}${amend ? " (amended)" : ""}. Nothing was pushed.`);
    }),
  });

  mcp.tool({
    name: "git_stash",
    title: "Stash changes",
    description:
      "The repo's real git stash, from your checkout: list (default), push (set your changes aside; untracked: true includes new files), and apply, pop or drop the entry with a sha from list. refs/stash is shared by every worktree of the repo, so entries are named by sha and say the branch they were made on; pop and drop take only your checkout's own entries (made on its branch; on a detached HEAD, made detached at the very commit it is on). Only pop or drop when the user explicitly asks you to.",
    inputSchema: {
      type: "object",
      properties: {
        project: PROJECT,
        task_id: TASK,
        action: { type: "string", enum: STASH_ACTIONS, default: "list" },
        sha: { type: "string", description: "apply, pop, drop: the entry's sha from list (at least 7 characters)." },
        message: { type: "string", description: "push: what the entry holds." },
        untracked: { type: "boolean", description: "push: include untracked files." },
      },
    },
    annotations: { readOnlyHint: false, destructiveHint: true, idempotentHint: false, openWorldHint: false },
    handler: guarded(async (args, mc) => {
      const action = (typeof args.action === "string" && args.action ? args.action : "list") as StashVerb;
      if (!STASH_ACTIONS.includes(action)) throw new HttpError(400, `action must be ${STASH_ACTIONS.join(", ")}.`, "invalid_args");
      if (action === "list") {
        const { project, wc } = await where(args, mc);
        const root = readablePath(wc);
        // listStashes marks an entry mine by stashOwner's rule, the one pop and drop check below.
        const [entries, every] = await Promise.all([listStashes(ctx, project, wc), stashList(root)]);
        const stashes = entries.map(stashView);
        const mine = stashes.filter((e) => e.mine).length;
        const listed = every.length > entries.length ? ` (the newest ${entries.length} listed; an older one is named by its sha from git stash list --format=%H)` : "";
        return ok(`${every.length} stash entr${every.length === 1 ? "y" : "ies"}${listed}, ${mine} of them this checkout's own. refs/stash is shared by every worktree of the repo.`, { checkout: wc.path, stashes, omittedStashes: every.length - entries.length });
      }
      const { project, wc } = await where(args, mc, true);
      if (action === "push") {
        const r = await stashPush(ctx, project, wc, { message: args.message as string | undefined, untracked: args.untracked === true });
        return actionResult("git stash push", r, `Stashed the changes of ${wc.label}. ${statusSummary(r.status)}`);
      }
      const root = readablePath(wc);
      const entry = await stashEntry(root, args.sha);
      const own = await stashOwner(root);
      if (action !== "apply" && !own.mine(entry)) {
        const here = own.branch ? `not on ${own.branch} checked out here` : `not detached at ${own.head?.slice(0, 10) ?? "the commit"} as this checkout is`;
        throw new HttpError(
          409,
          `That entry was made on ${entry.branch ?? "a detached HEAD"}, ${here}: refs/stash is shared by every worktree of the repo, so it may be another checkout's work. Apply it instead (the entry stays), or ask the user to ${action} it.`,
          "not_this_branch",
        );
      }
      const r = await stashAction(ctx, project, wc, { sha: entry.sha, action, confirm: action === "drop" });
      const done = { apply: "Applied", pop: "Popped", drop: "Dropped" }[action];
      return actionResult(`git stash ${action}`, r, `${done} ${entry.sha.slice(0, 10)} (${entry.message}). ${statusSummary(r.status)}`);
    }),
  });
}

/** The stash entry whose sha starts with `sha` (7 characters at least), in all of refs/stash: 404 when none, 400 when several. */
async function stashEntry(root: string, sha: unknown): Promise<GitStash> {
  const wanted = typeof sha === "string" ? sha.trim().toLowerCase() : "";
  if (!/^[0-9a-f]{7,64}$/.test(wanted)) throw new HttpError(400, "Name the stash entry by its sha (7 characters at least), from git_stash list.", "invalid_sha");
  const found = new Map((await stashList(root)).filter((e) => e.sha.startsWith(wanted)).map((e) => [e.sha, e]));
  if (!found.size) throw new HttpError(404, `No stash entry has the sha ${wanted} (popped or dropped since?): list the stashes again.`, "not_found");
  if (found.size > 1) throw new HttpError(400, `Several stash entries start with ${wanted}: give more of the sha.`, "ambiguous_sha");
  return [...found.values()][0];
}
