// `vibeboard git`: a checkout's git state as the board sees it. `status`: the branch, ahead / behind its upstream and
// the base branch, the changed files by group and the screens they make stale, and a warning when the board's state of
// the checkout is partial or unknown; `worktrees`: every worktree of the project, labelled by whose it is; `submodules`:
// recorded vs checked-out commits, edits inside and the apps each feeds. Read-only: staging and committing stay plain
// git (agents have the MCP tools git_stage, git_commit, git_stash). The daemon reads git; the CLI only finds the
// checkout it is in (rev-parse), and the daemon checks that it is one of the project's.
import { resolve } from "node:path";
import { groupFiles } from "../../shared/git-status.ts";
import type { CheckoutStatus, ProjectSummary, SubmoduleEntry, WorkingFile, WorktreeEntry } from "../../shared/types.ts";
import { CliError, flagBool, flagString, renderTable, UsageError } from "../args.ts";
import { OK, WARN } from "../command.ts";
import type { Command } from "../command.ts";
import { isMissingRoute, type DaemonClient } from "../daemon.ts";
import { connect, enc, gitMainRoot, resolveProject, samePath } from "../project.ts";
import { exec } from "../which.ts";

const VERBS = ["status", "worktrees", "submodules"] as const;
/** Screens named in the stale line (the rest are counted). */
const MAX_NAMED_SCREENS = 20;
/** Up to this many stale screens, the line says how to recapture them. */
const MAX_RECAPTURE_HINT = 10;

const plural = (n: number, one: string, many = `${one}s`): string => `${n} ${n === 1 ? one : many}`;
const short = (sha: string | null): string => (sha ? sha.slice(0, 10) : "-");

// ------------------------------------------------------------------ formatting

/**
 * `vibeboard git status` for people: where the checkout is (and why the board may not change it), its files by group
 * with their screens, and warnings. `here`: it is the checkout the current directory is in, so the stale line can say
 * how to recapture (`vibeboard capture` captures the checkout it runs in).
 */
export function formatStatus(status: CheckoutStatus, opts: { here?: boolean } = {}): string {
  const { checkout } = status;
  const lines: string[] = [`${checkout.label}${checkout.writable ? "" : " · read-only"}  ${checkout.path ?? ""}`.trimEnd()];
  if (!checkout.writable && checkout.reason) lines.push(checkout.reason);
  lines.push(position(status));
  if (status.operation) lines.push(`A ${status.operation} is in progress: resolve the conflicts and commit, or abort it in a terminal.`);
  const rows = fileRows(status.files);
  lines.push("");
  if (rows.length) {
    lines.push(renderTable(["WHERE", "CHANGE", "PATH", "SCREENS"], rows));
    if (status.omittedFiles) lines.push(`… and ${plural(status.omittedFiles, "more file")}.`);
  } else lines.push(`${OK} Nothing to commit: the working tree is clean.`);
  const stale = status.affectedScreens;
  if (stale.length) {
    const named = stale.slice(0, MAX_NAMED_SCREENS).join(", ");
    const more = stale.length > MAX_NAMED_SCREENS ? ` and ${stale.length - MAX_NAMED_SCREENS} more` : "";
    const hint = opts.here !== false && stale.length <= MAX_RECAPTURE_HINT ? ` (recapture: vibeboard capture --screen ${stale.join(",")})` : "";
    lines.push(`${WARN} ${plural(stale.length, "screen")} stale: ${named}${more}${hint}`);
  }
  if (status.dirtySubmodules.length) lines.push(`${WARN} Edits inside ${plural(status.dirtySubmodules.length, "submodule")} the apps read: ${status.dirtySubmodules.join(", ")}.`);
  if (status.quality === "partial") lines.push(`${WARN} Partial: some untracked files are over 5 MB and are not hashed, so the board cannot tell when they change.`);
  if (status.quality === "unknown") lines.push(`${WARN} Unknown: the board could not read this checkout's state (git failed), so its screens count as stale.`);
  if (status.stashes) lines.push(`${plural(status.stashes, "stash entry", "stash entries")} (refs/stash is shared by every worktree of the repo).`);
  return lines.join("\n");
}

/** The branch and where it stands against its upstream and the base branch. */
function position(status: CheckoutStatus): string {
  if (!status.head) return status.branch ? `On ${status.branch}, no commits yet.` : "No commits yet.";
  const on = status.branch
    ? status.upstream
      ? `On ${status.branch}, tracking ${status.upstream}: ${status.ahead ?? 0} ahead, ${status.behind ?? 0} behind.`
      : `On ${status.branch} (no upstream).`
    : `HEAD detached at ${short(status.head)}.`;
  const atBase = status.branch === status.base && !status.aheadBase && !status.behindBase;
  return atBase ? on : `${on} Against ${status.base}: ${status.aheadBase} ahead, ${status.behindBase} behind.`;
}

/** One row per file and group (a file staged and edited again has two): WHERE, CHANGE, PATH, SCREENS. */
function fileRows(files: WorkingFile[]): string[][] {
  const groups = groupFiles(files);
  const screens = (f: WorkingFile) => (f.screens.length ? f.screens.join(", ") : "-");
  const sub = (f: WorkingFile, change: string) => {
    if (!f.submodule) return change;
    const what = [f.submodule.commitChanged && "new commits", f.submodule.modified && "modified content", f.submodule.untracked && "untracked content"].filter(Boolean);
    return what.length ? `${change} (${what.join(", ")})` : change;
  };
  return [
    ...groups.conflicted.map((f) => ["conflicted", f.conflict ?? "conflicted", f.path, screens(f)]),
    ...groups.staged.map((f) => ["staged", sub(f, f.staged ?? ""), f.origPath ? `${f.origPath} -> ${f.path}` : f.path, screens(f)]),
    ...groups.unstaged.map((f) => ["unstaged", sub(f, f.unstaged ?? ""), f.path, screens(f)]),
    ...groups.untracked.map((f) => ["untracked", "new", f.path, screens(f)]),
  ];
}

/** `vibeboard git worktrees` for people: PATH, BRANCH, KIND (whose it is), DIRTY, AHEAD/BEHIND, BOARD. */
export function formatWorktrees(list: WorktreeEntry[]): string {
  if (!list.length) return "No worktrees.";
  const rows = list.map((w) => [
    w.path,
    w.branch ?? (w.head ? `(detached ${w.head.slice(0, 7)})` : "-"),
    [w.label, w.locked && "locked", w.prunable && "prunable"].filter(Boolean).join(", "),
    w.dirty === null ? "-" : w.dirty ? "yes" : "no",
    w.ahead === null ? "-" : `+${w.ahead} -${w.behind ?? 0}`,
    w.pageSlug ?? "-",
  ]);
  return renderTable(["PATH", "BRANCH", "KIND", "DIRTY", "AHEAD/BEHIND", "BOARD"], rows);
}

/** `vibeboard git submodules` for people: PATH, RECORDED, CHECKED OUT, STATE, DIRTY, APPS. */
export function formatSubmodules(list: SubmoduleEntry[]): string {
  if (!list.length) return "No submodules.";
  const rows = list.map((s) => [
    s.path,
    short(s.recorded),
    short(s.checkedOut),
    s.state,
    s.dirty === null ? "-" : [s.dirty.modified && "modified", s.dirty.untracked && "untracked"].filter(Boolean).join(", ") || "no",
    s.apps.length ? s.apps.join(", ") : "-",
  ]);
  return renderTable(["PATH", "RECORDED", "CHECKED OUT", "STATE", "DIRTY", "APPS"], rows);
}

// ------------------------------------------------------------------ command

/** --project, else the project of the --checkout path, else the current directory's. */
async function projectFor(client: DaemonClient, ref: string | undefined, checkout: string | undefined, cwd: string): Promise<ProjectSummary> {
  if (ref || checkout === undefined) return resolveProject(client, { ref, path: cwd });
  try {
    return await resolveProject(client, { path: checkout });
  } catch (err) {
    // A path in no project: the current directory's project then answers that it is not one of its checkouts.
    if (!(err instanceof CliError)) throw err;
    return resolveProject(client, { path: cwd });
  }
}

/** The checkout around the current directory (its top folder) when it is one of the project's; undefined otherwise. */
async function checkoutHere(cwd: string, project: ProjectSummary): Promise<string | undefined> {
  const root = await gitMainRoot(cwd);
  if (!root || !samePath(root, project.root)) return undefined;
  const top = await exec("git", ["rev-parse", "--show-toplevel"], { cwd });
  return top.code === 0 ? top.stdout.trim() : undefined;
}

/** GET from the daemon; an older daemon without the route is told to restart. */
async function read<T>(client: DaemonClient, path: string): Promise<T> {
  try {
    return await client.get<T>(path);
  } catch (err) {
    if (isMissingRoute(err)) throw new CliError("This vibeboard daemon cannot answer `vibeboard git` yet: restart it (vibeboard serve) to update it.");
    throw err;
  }
}

export const git: Command = {
  name: "git",
  summary: "A checkout's git state as the board sees it (status, worktrees, submodules)",
  usage: `Usage: vibeboard git [status] [--project <p>] [--checkout <path>] [--json]
       vibeboard git worktrees [--project <p>] [--json]
       vibeboard git submodules [--project <p>] [--checkout <path>] [--json]

A checkout's git state as the board sees it. status: the branch, ahead / behind its upstream
and the base branch, the changed files (conflicted, staged, unstaged, untracked) and the
screens they make stale, with a warning when the board cannot fully read the checkout.
worktrees: every worktree of the project, labelled by whose it is (main checkout, Task #12,
T3 thread, vibeboard page, your worktree), dirty, ahead / behind, its board. submodules: each
submodule's recorded and checked-out commit, its state, edits inside, and the apps whose
inputs reach inside it. Read-only: stage and commit with git itself.

Options:
  --project <p>      Project id or slug (default: the project of --checkout, else of the
                     current directory)
  --checkout <path>  status, submodules: this checkout of the project (default: the one you
                     are in, else the main checkout)
  --json             Print the daemon's answer as JSON`,
  flags: { project: "string", checkout: "string", json: "boolean" },
  async run(args, io) {
    const [verb = "status", ...rest] = args.positionals;
    if (!(VERBS as readonly string[]).includes(verb)) throw new UsageError(`Unknown git command "${verb}": use status, worktrees or submodules.`);
    if (rest.length) throw new UsageError(`Unexpected argument "${rest[0]}"`);
    const given = flagString(args, "checkout");
    if (verb === "worktrees" && given !== undefined) throw new UsageError("--checkout is for status and submodules: worktrees lists every checkout of the project.");
    const json = flagBool(args, "json");
    const client = await connect(io);
    const named = given === undefined ? undefined : resolve(io.cwd, given);
    const project = await projectFor(client, flagString(args, "project"), named, io.cwd);
    const base = `/api/p/${enc(project.slug)}/git`;
    if (verb === "worktrees") {
      const list = await read<WorktreeEntry[]>(client, `${base}/worktrees`);
      io.out(json ? JSON.stringify(list, null, 2) : formatWorktrees(list));
      return 0;
    }
    // --checkout, else the checkout you are in, else (no query) the main checkout.
    const here = await checkoutHere(io.cwd, project);
    const checkout = named ?? here;
    const query = checkout ? `?checkout=${enc(checkout)}` : "";
    if (verb === "submodules") {
      const list = await read<SubmoduleEntry[]>(client, `${base}/submodules${query}`);
      io.out(json ? JSON.stringify(list, null, 2) : formatSubmodules(list));
      return 0;
    }
    const status = await read<CheckoutStatus>(client, `${base}/status${query}`);
    io.out(json ? JSON.stringify(status, null, 2) : formatStatus(status, { here: here !== undefined && status.checkout.path !== null && samePath(here, status.checkout.path) }));
    return 0;
  },
};
