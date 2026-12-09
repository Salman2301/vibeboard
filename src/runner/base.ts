// The latest commit of a project's base branch, for a warm-up (decision 38 of docs/plans/core-flow-redesign.md).
// The base is fetched from its upstream remote into vibeboard's own ref (refs/vibeboard/base/<projectId>): never
// a local branch, a remote-tracking ref (--refmap= turns off git's opportunistic update of those), FETCH_HEAD, the
// index or the working tree (docs/DESIGN.md principle 4). The local branch wins when it already contains the
// fetched tip (the owner is ahead of the remote), and when the two have diverged (the board's flows and config are
// read from the owner's checkout: commits only the local branch has may hold them), with a note; without a remote,
// or when the fetch fails, the local tip is used.
import type { WarmBase } from "../shared/station.ts";
import type { ProcessAdapter } from "./procs.ts";

export const BASE_REF_PREFIX = "refs/vibeboard/base";
const FETCH_TIMEOUT_MS = 60_000;
/** Branch names passed to git: nothing it could read as an option, a range or a path escape (as pagecheckout.ts). */
const BRANCH_NAME = /^(?![-/])(?!.*\.\.)(?!.*\/\/)[A-Za-z0-9._/-]+$/;
/** Remote names: the same, without slashes. */
const REMOTE_NAME = /^(?!-)[A-Za-z0-9._-]+$/;

export const baseRef = (projectId: string): string => `${BASE_REF_PREFIX}/${projectId}`;

export interface ResolveBaseInput {
  procs: ProcessAdapter;
  /** The project's main checkout (git runs there). */
  root: string;
  projectId: string;
  branch: string;
  signal?: AbortSignal;
  /** Called before the fetch (the warm-up shows "Fetching main"). */
  onFetch?: (remote: string) => void;
}

/** The commit to warm at. Throws (with a reason to show) when neither the remote nor the local branch has it. */
export async function resolveBase(input: ResolveBaseInput): Promise<WarmBase> {
  const { branch } = input;
  if (!BRANCH_NAME.test(branch)) throw new Error(`"${branch}" is not a branch name vibeboard can warm at`);
  const git = (args: string[], opts: { timeoutMs?: number; env?: Record<string, string> } = {}) =>
    input.procs.exec("git", args, { cwd: input.root, signal: input.signal, timeoutMs: opts.timeoutMs ?? 30_000, env: { ...process.env, GIT_TERMINAL_PROMPT: "0", ...opts.env } });
  const commit = async (ref: string): Promise<string | null> => {
    const res = await git(["rev-parse", "--verify", "-q", `${ref}^{commit}`]);
    return res.code === 0 ? res.stdout.trim() || null : null;
  };
  const local = await commit(`refs/heads/${branch}`);
  const upstream = await upstreamOf(git, branch);
  let fetched: string | null = null;
  let fetchError: string | null = null;
  if (upstream) {
    input.onFetch?.(upstream.remote);
    const res = await git(
      ["fetch", "--quiet", "--no-tags", "--no-write-fetch-head", "--recurse-submodules=no", "--refmap=", upstream.remote, `+${upstream.ref}:${baseRef(input.projectId)}`],
      { timeoutMs: FETCH_TIMEOUT_MS },
    );
    if (res.code === 0) fetched = await commit(baseRef(input.projectId));
    else fetchError = res.timedOut ? "timed out" : (res.stderr || res.error || `exit ${res.code}`).trim().split("\n").filter(Boolean).at(-1) ?? "failed";
  }
  // Stopped (a capture took the slot): the failed git calls above say nothing about the remote or the branch.
  if (input.signal?.aborted) throw new Error("The warm-up was stopped.");
  if (fetched) {
    if (local && local !== fetched) {
      const ahead = await git(["merge-base", "--is-ancestor", fetched, local]);
      if (ahead.code === 0) return { branch, sha: local, source: "local", note: `your ${branch} is ahead of ${upstream?.remote}: using it` };
      const behind = await git(["merge-base", "--is-ancestor", local, fetched]);
      const shared = behind.code !== 0 ? await git(["merge-base", local, fetched]) : null;
      if (shared?.code === 0 && !input.signal?.aborted) {
        // Diverged (a common ancestor, neither contains the other): the owner's commits stay (the board was read
        // from them). Unrelated histories (another repo configured as upstream) take the fetched tip.
        const counts = await git(["rev-list", "--left-right", "--count", `${local}...${fetched}`]);
        const [mine, theirs] = counts.code === 0 ? counts.stdout.trim().split(/\s+/).map(Number) : [];
        const by = Number.isFinite(mine) && Number.isFinite(theirs) ? ` (${mine} ahead, ${theirs} behind)` : "";
        return { branch, sha: local, source: "local", note: `your ${branch} and ${upstream?.remote}'s have diverged${by}: using yours; pull to warm at theirs too` };
      }
    }
    return { branch, sha: fetched, source: "remote", note: null };
  }
  const why = upstream ? `could not fetch ${upstream.remote}` : "no remote to fetch from";
  if (local) return { branch, sha: local, source: "local", note: `${why}: using local ${branch}` };
  throw new Error(`No branch ${branch} to warm at: it is not in this repo${upstream ? `, and fetching it from ${upstream.remote} failed (${fetchError})` : " and it has no remote"}.`);
}

/** The branch's configured upstream (branch.<b>.remote / .merge), else origin's branch of the same name; null without a remote. */
async function upstreamOf(git: (args: string[]) => Promise<{ code: number | null; stdout: string }>, branch: string): Promise<{ remote: string; ref: string } | null> {
  const config = async (key: string): Promise<string | null> => {
    const res = await git(["config", "--get", key]);
    return res.code === 0 ? res.stdout.trim() || null : null;
  };
  const remote = await config(`branch.${branch}.remote`);
  if (remote && remote !== "." && REMOTE_NAME.test(remote)) {
    const merge = await config(`branch.${branch}.merge`);
    const ref = merge && merge.startsWith("refs/heads/") && BRANCH_NAME.test(merge.slice("refs/heads/".length)) ? merge : `refs/heads/${branch}`;
    return { remote, ref };
  }
  const remotes = await git(["remote"]);
  if (remotes.code === 0 && remotes.stdout.split("\n").map((r) => r.trim()).includes("origin")) return { remote: "origin", ref: `refs/heads/${branch}` };
  return null;
}
