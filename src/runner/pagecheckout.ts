// Page worktrees. An explore page other than the base page (and a PR work page) captures from a
// vibeboard-owned detached worktree at <home>/projects/<id>/pages/<pageId>, on the tip of its branch:
// refs/heads/<branch>, else refs/remotes/origin/<branch>; a PR page's refs/vibeboard/pr/<n>. Detached, so
// none of the user's branches is ever locked; fetching is opt-in and writes only remote-tracking refs
// (or vibeboard's own PR refs). A worktree page (the owner's own worktree) never comes here: its folder
// is captured as it is, and ensurePageWorktree refuses any path outside the pages dir.
import { existsSync, realpathSync } from "node:fs";
import { mkdir, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import { basename, dirname, join, resolve, sep } from "node:path";
import type { DatabaseSync } from "node:sqlite";
import { HttpError, type GitService } from "../core/context.ts";
import { now, parseJson, toJson } from "../core/util.ts";
import type { Id, Page, Run } from "../shared/types.ts";

/** The folder of a project's page worktrees (vibeboard-owned, outside the repo). */
export function pageWorktreesDir(home: string, projectId: Id): string {
  return join(home, "projects", projectId, "pages");
}

/** Where a page's worktree lives. */
export function pageCheckoutPath(home: string, projectId: Id, pageId: Id): string {
  return join(pageWorktreesDir(home, projectId), pageId);
}

/** Where vibeboard makes its other worktrees: warm checkouts (<home>/projects/<id>/warm/<n>, warm.ts), verify worktrees (<tmp>/vibeboard-verify-*, tasks/apply.ts). */
const WARM_DIR = "warm";
const VERIFY_PREFIX = "vibeboard-verify-";

/**
 * Which of vibeboard's own checkouts `path` is, if any: a page worktree, a warm checkout (runner/warm.ts), a temporary
 * verify worktree (tasks/apply.ts), or another folder of vibeboard's home. vibeboard resets or deletes these: never
 * the owner's to change or remove.
 */
export function vibeboardCheckout(home: string, projectId: Id, path: string): "page" | "warm" | "verify" | "home" | null {
  if (isInside(path, pageWorktreesDir(home, projectId))) return "page";
  if (isInside(path, join(home, "projects", projectId, WARM_DIR))) return "warm";
  const real = realOrNearest(path);
  if (real === realOrNearest(home) || isInside(real, home)) return "home";
  if (dirname(real) === realOrNearest(tmpdir()) && basename(real).startsWith(VERIFY_PREFIX)) return "verify";
  return null;
}

/** The real path of the deepest part of `path` that exists, then the rest as given (a folder not made yet). */
export function realOrNearest(path: string): string {
  let head = resolve(path);
  const rest: string[] = [];
  while (!existsSync(head) && dirname(head) !== head) {
    rest.unshift(basename(head));
    head = dirname(head);
  }
  try {
    head = realpathSync(head);
  } catch {
    // Unreadable: compared as given.
  }
  return join(head, ...rest);
}

/** True when `path` is strictly inside `dir` (both compared as real paths, as far as they exist). */
export function isInside(path: string, dir: string): boolean {
  const top = realOrNearest(dir);
  return realOrNearest(path).startsWith(top.endsWith(sep) ? top : `${top}${sep}`);
}

/** The vibeboard ref a PR page's head is fetched to. */
export const prRef = (n: number): string => `refs/vibeboard/pr/${n}`;

/** Branch names passed to git: nothing it could read as an option, a range or a path escape. */
const BRANCH_NAME = /^(?![-/])(?!.*\.\.)(?!.*\/\/)[A-Za-z0-9._/-]+$/;

export interface PageTip {
  ref: string;
  /** null while the ref does not exist (a remote branch never fetched, a PR not fetched yet). */
  sha: string | null;
}

type Git = Pick<GitService, "exec">;
type TipPage = Pick<Page, "kind" | "branch" | "pr">;

const prNumber = (page: TipPage): number | null => (page.kind === "work" && page.pr?.number ? page.pr.number : null);

function checkedBranch(branch: string): string {
  if (!BRANCH_NAME.test(branch)) throw new HttpError(400, `"${branch}" is not a branch name vibeboard can check out.`, "bad_branch");
  return branch;
}

async function commitOf(git: Git, cwd: string, ref: string): Promise<string | null> {
  const out = await git.exec(cwd, ["rev-parse", "--verify", "-q", `${ref}^{commit}`], { okCodes: [0, 1] }).catch(() => "");
  return out.trim() || null;
}

/** The ref a page shows and its commit; null for a page without a branch (or PR). */
export async function pageTip(git: Git, root: string, page: TipPage): Promise<PageTip | null> {
  const pr = prNumber(page);
  if (pr) return { ref: prRef(pr), sha: await commitOf(git, root, prRef(pr)) };
  if (!page.branch) return null;
  const branch = checkedBranch(page.branch);
  const local = `refs/heads/${branch}`;
  const localSha = await commitOf(git, root, local);
  if (localSha) return { ref: local, sha: localSha };
  const remote = `refs/remotes/origin/${branch}`;
  return { ref: remote, sha: await commitOf(git, root, remote) };
}

/**
 * Fetch what a page shows from origin: a PR's head into refs/vibeboard/pr/<n> (forced: PR heads are
 * rewritten), a branch into its remote-tracking ref. Never a local branch.
 */
export async function fetchPage(git: Git, root: string, page: TipPage): Promise<void> {
  const pr = prNumber(page);
  const branch = pr ? null : page.branch ? checkedBranch(page.branch) : null;
  if (!pr && !branch) throw new HttpError(409, "This page has no branch or pull request to fetch.", "no_branch");
  const refspec = pr ? `+pull/${pr}/head:${prRef(pr)}` : `+refs/heads/${branch}:refs/remotes/origin/${branch}`;
  try {
    await git.exec(root, ["fetch", "--no-tags", "--quiet", "origin", refspec]);
  } catch (err) {
    const detail = ((err as { stderr?: string }).stderr || (err as Error).message).split("\n").filter((l) => l.trim()).at(-1)?.trim() ?? "";
    throw new HttpError(502, `git fetch origin ${pr ? `pull/${pr}/head` : branch} failed: ${detail}`, "fetch_failed");
  }
}

/**
 * The page's worktree at `sha`: added (detached) when missing or broken, moved with a forced detached
 * checkout otherwise. The checkout's dev servers are stopped before a move, so none keeps serving (or
 * hot-reloading) the old code. Returns whether it was created or moved. Only ever a path inside
 * `pagesDir` (pageWorktreesDir): it resets and deletes, so anything else (the owner's worktree) throws.
 */
export async function ensurePageWorktree(input: { git: Git; root: string; pagesDir: string; path: string; sha: string; stopDevServers: (checkout: string) => Promise<void> }): Promise<{ changed: boolean }> {
  const { git, root, path, sha } = input;
  if (!isInside(path, input.pagesDir)) throw new Error(`refusing to reset ${path}: page worktrees live in ${input.pagesDir}`);
  // Only a worktree's own .git file: a bare folder would make git read the repo it sits in.
  let head: string | null = null;
  if (existsSync(join(path, ".git"))) head = await commitOf(git, path, "HEAD");
  if (head === sha) return { changed: false };
  if (head) {
    await input.stopDevServers(path);
    await git.exec(path, ["checkout", "--quiet", "--detach", "--force", sha]);
    return { changed: true };
  }
  // Missing, or left broken: the folder is vibeboard's own, so it is made again from scratch.
  if (existsSync(path)) {
    await input.stopDevServers(path);
    await rm(path, { recursive: true, force: true });
  }
  await mkdir(dirname(path), { recursive: true });
  // --force: the path may still be registered from a worktree whose folder was deleted.
  await git.exec(root, ["worktree", "add", "--quiet", "--detach", "--force", path, sha]);
  return { changed: true };
}

// ---------------------------------------------------------------- where a page run's flows come from

/** kv: a page run that reads the flows of its own checkout (the default, "base", has no entry). */
const flowsFromKey = (runId: Id): string => `run-flows-from:${runId}`;

export function setRunFlowsFrom(db: DatabaseSync, runId: Id, flowsFrom: "checkout" | "base"): void {
  if (flowsFrom === "base") {
    db.prepare("DELETE FROM kv WHERE key = ?").run(flowsFromKey(runId));
    return;
  }
  db.prepare("INSERT INTO kv (key, value, updated_at) VALUES (?, ?, ?) ON CONFLICT(key) DO UPDATE SET value = excluded.value, updated_at = excluded.updated_at").run(
    flowsFromKey(runId),
    toJson(flowsFrom),
    now(),
  );
}

export function runFlowsFrom(db: DatabaseSync, run: Pick<Run, "id" | "pageId">): "checkout" | "base" {
  if (!run.pageId) return "checkout";
  const row = db.prepare("SELECT value FROM kv WHERE key = ?").get(flowsFromKey(run.id)) as { value: string } | undefined;
  return parseJson<string>(row?.value, "base") === "checkout" ? "checkout" : "base";
}

/**
 * The checkout a run reads its flow files from: a page run on the base flows reads them from the main
 * checkout (by absolute path, as store flows are) while its app, dev servers and git state are the
 * page worktree's; every other run reads its own checkout.
 */
export function runFlowsRoot(db: DatabaseSync, run: Pick<Run, "id" | "pageId" | "checkout">, root: string): string {
  return runFlowsFrom(db, run) === "base" ? root : run.checkout;
}
