// Cloning a repository for Add project, `vibeboard init <url>` and the add_project tool: a URL the owner pastes, or a
// template. Its remote is named `origin` only when the owner can push to it. Someone else's repository, and every
// template, is `upstream`: vibeboard only ever pushes to `origin`, so nothing done on the board can reach it by accident.
//
// git writes into a hidden folder next to the target, which gets its name once the clone is whole: a folder called
// `shop` is never half a clone, whatever stopped it. Asking for a clone that is under way waits for that one.
import { existsSync, readdirSync, statSync } from "node:fs";
import { mkdir, rename, rm } from "node:fs/promises";
import { homedir } from "node:os";
import { basename, dirname, join, resolve } from "node:path";
import { HttpError } from "../core/context.ts";
import { newId } from "../core/util.ts";
import { APP_TEMPLATES, parseRepoRef, repoLabel, sameRepo } from "../shared/templates.ts";
import type { CloneResult, CloneState, RepoRef } from "../shared/templates.ts";
import { gitOutput, runGit, userGit } from "./git.ts";
import type { GitResult } from "./git.ts";

/** A big repository on a slow line takes its time: the page shows how far it is, and can cancel it. */
const CLONE_TIMEOUT_MS = 60 * 60_000;
const PUSH_CHECK_TIMEOUT_MS = 20_000;
/** How often progress is told while a stage lasts. */
const PROGRESS_EVERY_MS = 200;

/** `~/x` and `~` as absolute paths. */
export function expandHome(path: string, home = homedir()): string {
  if (path === "~") return home;
  if (path.startsWith("~/")) return join(home, path.slice(2));
  return path;
}

/**
 * The folder new clones go into by default: the folder holding most of the owner's projects (vibeboard's own demo
 * left out), else ~/vibeboard-apps.
 */
export function defaultCloneParent(roots: string[], dataHome: string, home = homedir()): string {
  const counts = new Map<string, number>();
  for (const root of roots) {
    if (root.startsWith(dataHome)) continue;
    const parent = dirname(root);
    counts.set(parent, (counts.get(parent) ?? 0) + 1);
  }
  let best: string | null = null;
  for (const [parent, n] of counts) if (!best || n > (counts.get(best) ?? 0)) best = parent;
  return best ?? join(home, "vibeboard-apps");
}

// ------------------------------------------------------------------ clones under way

interface Clone {
  url: string;
  state: CloneState;
  stop: AbortController;
  result: Promise<CloneResult>;
}

/** By the folder each one becomes. */
const underWay = new Map<string, Clone>();

/** The clones under way, for a page that opens (or reloads) while one runs. */
export const runningClones = (): CloneState[] => [...underWay.values()].map((c) => c.state);

/** Stops the clone that cloneRepo(input, parent) started: its callers get 409 clone_cancelled, and nothing is left on disk. False when none is under way. */
export function cancelClone(input: string, parent: string): boolean {
  const clone = underWay.get(target(input, parent).root);
  clone?.stop.abort();
  return !!clone;
}

/** Stops every clone under way, as cancelClone does, and resolves once git is gone: it would go on after the daemon closed. */
export async function cancelClones(): Promise<void> {
  const clones = [...underWay.values()];
  for (const clone of clones) clone.stop.abort();
  await Promise.allSettled(clones.map((clone) => clone.result));
}

type Progress = Pick<CloneState, "stage" | "progress" | "received">;

const UNIT: Record<string, number> = { bytes: 1, KiB: 1024, MiB: 1024 ** 2, GiB: 1024 ** 3 };

/**
 * How far a clone is, from the last progress line in what git wrote to stderr: the download is most of the way, then
 * git unpacks it (resolves deltas) and writes the files. null when no line says.
 */
export function readCloneProgress(text: string): Progress | null {
  const lines = text.split(/[\r\n]+/);
  for (let i = lines.length - 1; i >= 0; i--) {
    const m = /^(Receiving objects|Resolving deltas|Updating files):\s+(\d+)%(?:[^,]*, ([\d.]+) (bytes|[KMG]iB))?/.exec(lines[i]);
    if (!m) continue;
    const part = Number(m[2]) / 100;
    if (m[1] === "Resolving deltas") return { stage: "unpacking", progress: 0.8 + part * 0.12, received: null };
    if (m[1] === "Updating files") return { stage: "writing", progress: 0.92 + part * 0.08, received: null };
    return { stage: "downloading", progress: part * 0.8, received: m[3] ? Math.round(Number(m[3]) * UNIT[m[4]]) : null };
  }
  return null;
}

// ------------------------------------------------------------------ cloning

/** What `input` names and the folder its clone becomes under `parent`. 400 when either makes no sense. */
function target(input: string, parent: string): { ref: RepoRef; root: string; local: boolean } {
  const text = input.trim();
  const local = text.startsWith("/") || text.startsWith("~") ? resolve(expandHome(text)) : null;
  if (local && !existsSync(join(local, ".git"))) throw new HttpError(400, `${local} is not a git repository.`, "bad_repo");
  const ref = local ? { url: local, name: basename(local) } : parseRepoRef(text);
  if (!ref) throw new HttpError(400, "That doesn't look like a git repository. Paste a GitHub URL, owner/repo, or a git URL.", "bad_repo");
  const base = parent.trim();
  if (!base.startsWith("/") && !base.startsWith("~")) throw new HttpError(400, "Use an absolute folder (starting with / or ~).", "bad_parent");
  return { ref, root: join(resolve(expandHome(base)), ref.name), local: local !== null };
}

/**
 * Clone what the owner gave (see parseRepoRef, or the absolute path of a local repo to use as a template) into
 * `parent/<repo name>`. A folder that is already a clone of the same repository is returned as it is, so trying again
 * after a failed add is safe. `onProgress` hears where it is while it runs.
 */
export async function cloneRepo(input: string, parent: string, opts: { onProgress?: (state: CloneState) => void } = {}): Promise<CloneResult> {
  const { ref, root, local } = target(input, parent);
  const other = underWay.get(root);
  if (other && sameRepo(other.url, ref.url)) return other.result;
  if (other) throw taken(root);

  // Its result comes last: nothing is awaited before the clone is in the map, so a second call always finds it.
  const clone = { url: ref.url, state: { root, repo: repoLabel(ref.url), stage: "starting", progress: null, received: null }, stop: new AbortController() } as Clone;
  let toldAt = 0;
  const report = (next: Progress) => {
    const percent = (p: Progress) => Math.round((p.progress ?? 0) * 100);
    const newStage = next.stage !== clone.state.stage;
    if (!newStage && percent(next) === percent(clone.state)) return;
    clone.state = { ...clone.state, ...next };
    if (!newStage && Date.now() - toldAt < PROGRESS_EVERY_MS) return;
    toldAt = Date.now();
    opts.onProgress?.(clone.state);
  };
  const template = local || APP_TEMPLATES.some((t) => sameRepo(t.repo, ref.url));
  const work = async () => (await existingClone(root, ref.url)) ?? (await fetchClone(root, ref, { template, report, signal: clone.stop.signal }));
  clone.result = work().finally(() => underWay.delete(root));
  underWay.set(root, clone);
  return clone.result;
}

/** `root` when it already is a clone of `url`; null when nothing is there. 409 when something else is. */
async function existingClone(root: string, url: string): Promise<CloneResult | null> {
  if (!existsSync(root)) return null;
  if (existsSync(join(root, ".git"))) {
    // As configured, not `git remote -v`: that shows what url.<base>.insteadOf makes of it.
    const remotes = await runGit(root, ["config", "--local", "-z", "--get-regexp", "^remote\\..*\\.url$"]);
    for (const entry of remotes.stdout.split("\0")) {
      const [key, value = ""] = entry.split("\n");
      if (value && sameRepo(value, url)) return { root, url, existed: true, remote: key.slice("remote.".length, -".url".length) };
    }
  }
  if (statSync(root).isDirectory() && readdirSync(root).length === 0) return null;
  throw taken(root);
}

async function fetchClone(root: string, ref: RepoRef, opts: { template: boolean; report: (p: Progress) => void; signal: AbortSignal }): Promise<CloneResult> {
  const base = dirname(root);
  await mkdir(base, { recursive: true }).catch((err: Error) => {
    throw new HttpError(400, `Can't use ${base}: ${err.message}`, "bad_parent");
  });
  const part = join(base, `.${ref.name}.${newId("clone")}`);
  const clone = (url: string) => {
    let said = "";
    return userGit(base, ["clone", "--progress", "--origin", "upstream", "--", url, basename(part)], {
      timeoutMs: CLONE_TIMEOUT_MS,
      signal: opts.signal,
      env: { LC_ALL: "C" }, // The progress and the refusals are read below.
      onStderr: (chunk) => {
        said = (said + chunk).slice(-400);
        const at = readCloneProgress(said);
        if (at) opts.report(at);
      },
    });
  };
  const cancelled = () => {
    if (opts.signal.aborted) throw new HttpError(409, "Cloning was cancelled.", "clone_cancelled");
  };
  try {
    let url = ref.url;
    let r = await clone(url);
    cancelled();
    const ssh = r.code !== 0 && NO_ACCESS.test(r.stderr) ? sshUrl(url) : null;
    if (ssh) {
      const again = await clone(ssh);
      cancelled();
      if (again.code === 0) [r, url] = [again, ssh];
    }
    if (r.code !== 0) throw cloneError(r, ref.url);
    if ((await runGit(part, ["rev-parse", "--verify", "--quiet", "HEAD^{commit}"])).code !== 0) {
      throw new HttpError(409, `${repoLabel(url)} has no commits on its default branch yet. Push a first one, then try again.`, "clone_empty");
    }
    const mine = !opts.template && (await canPush(part, opts.signal)) && (await userGit(part, ["remote", "rename", "upstream", "origin"])).code === 0;
    cancelled();
    await rename(part, root).catch((err: NodeJS.ErrnoException) => {
      throw ["EEXIST", "ENOTEMPTY", "ENOTDIR"].includes(err.code ?? "") ? taken(root) : err;
    });
    return { root, url, existed: false, remote: mine ? "origin" : "upstream" };
  } finally {
    // What a failed or cancelled clone left; after a rename there is nothing.
    await rm(part, { recursive: true, force: true });
  }
}

/**
 * Whether the owner's git may push to the clone's remote, asked with a dry run: the server answers, nothing is sent.
 * It never asks for a login: a public repository the owner only reads must not open one.
 */
async function canPush(clone: string, signal: AbortSignal): Promise<boolean> {
  const quiet = { GIT_ASKPASS: "true", SSH_ASKPASS_REQUIRE: "never", GCM_INTERACTIVE: "never" };
  // No hook has a say in a question (core.hooksPath can be set for every repository).
  const args = ["-c", "core.hooksPath=/dev/null", "-c", "credential.interactive=false", "push", "--dry-run", "upstream", "HEAD:refs/heads/vibeboard-can-push"];
  return (await userGit(clone, args, { timeoutMs: PUSH_CHECK_TIMEOUT_MS, signal, env: quiet })).code === 0;
}

// ------------------------------------------------------------------ refusals

const taken = (root: string) => new HttpError(409, `${root} already exists. Pick another folder.`, "clone_exists");

const NO_ACCESS = /could not read (Username|Password)|Authentication failed|Repository not found|repository '.*' not found|Access denied|Permission denied|returned error: 40[134]/i;
const OFFLINE = /Could not resolve host|Failed to connect|Couldn't connect|Network is unreachable|Connection (?:timed out|refused|reset)|Operation timed out/i;
const PROGRESS_LINE = /^(?:Cloning into|remote: (?:Enumerating|Counting|Compressing|Total)|Receiving objects|Resolving deltas|Updating files)/;

/**
 * The same repository over SSH, on the hosts that serve every repository both ways: a page's URL is https, and a
 * machine that only has an SSH key there can still clone a private one from it. null elsewhere.
 */
export function sshUrl(url: string): string | null {
  const m = /^https?:\/\/(?:[^@/]+@)?(github\.com|gitlab\.com|bitbucket\.org)\/(.+?)(?:\.git)?\/?$/i.exec(url);
  return m ? `git@${m[1].toLowerCase()}:${m[2]}.git` : null;
}

/** What to tell the owner about a clone git refused: what to do next where it is known, else git's own words. */
function cloneError(r: GitResult, url: string): HttpError {
  const lines = r.stderr.split(/[\r\n]+/).filter((line) => line && !PROGRESS_LINE.test(line));
  const said = gitOutput({ ...r, stderr: lines.join("\n") }, 600);
  const repo = repoLabel(url);
  const host = repo.split("/")[0];
  if (/Host key verification failed/i.test(said)) return new HttpError(502, `This computer has not connected to ${host} over SSH yet. Run \`ssh -T git@${host}\` in a terminal, accept its key, then try again.`, "clone_no_access");
  if (NO_ACCESS.test(said)) {
    const access = /^https?:/i.test(url) ? `sign git in to ${host} with an account that can read it${host === "github.com" ? " (`gh auth login` in a terminal)" : ""}` : `add this computer's SSH key to a ${host} account that can read it`;
    // What the server adds is worth more than "not found": an organisation's sign-in rule, a blocked account.
    const why = lines.flatMap((line) => /^remote: +(.*\S)/.exec(line)?.[1] ?? []).filter((line) => !/^(Repository )?not found\.?$/i.test(line)).join(" ");
    return new HttpError(502, `Couldn't read ${repo}. Check the spelling. If it is private, ${access}, then try again.${why ? ` ${host} says: ${why}` : ""}`, "clone_no_access");
  }
  if (OFFLINE.test(said)) return new HttpError(502, `Couldn't reach ${host}. Check your connection, then try again.`, "clone_offline");
  return new HttpError(502, `git clone failed: ${said}`, "clone_failed");
}
