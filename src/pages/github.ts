// Pull requests and issues of a project's GitHub repository: T3's PR service first, then the gh CLI
// (T3 has no issues). gh runs in the main checkout with short timeouts and never prompts.
import { realpathSync } from "node:fs";
import { resolve } from "node:path";
import { HttpError, type Ctx } from "../core/context.ts";
import type { IssueInfo, PrAction, PrDetail, Project, PullRequestInfo } from "../shared/types.ts";
import { checksStateOf } from "../t3/commands.ts";
import { exec, git, hasGh, lastLine, type ExecResult } from "../tasks/exec.ts";

const VIEW_TIMEOUT_MS = 20_000;
const ACTION_TIMEOUT_MS = 60_000;
const GH_ENV = { GH_PROMPT_DISABLED: "1", GH_NO_UPDATE_NOTIFIER: "1", NO_COLOR: "1" };
const PR_FIELDS = "number,title,url,state,isDraft,headRefName,baseRefName,statusCheckRollup,reviewDecision,mergeable,additions,deletions,changedFiles";
const ISSUE_FIELDS = "number,title,state,body,url,labels,assignees,author,updatedAt";

export type ResolvedPullRequest = { number: number; url: string; title: string; state: "open" | "closed" | "merged"; headBranch: string | null; baseBranch: string | null };

/** A pull request by number or URL; null when the repository has no such PR. */
export async function resolvePullRequest(ctx: Ctx, project: Project, ref: string | number): Promise<ResolvedPullRequest | null> {
  const number = await referenceNumber(project, ref, "pull");
  const t3 = t3Pulls(ctx, project);
  if (t3) {
    try {
      const pr = await ctx.services.t3.resolvePullRequest(project.root, String(number));
      return pr ? { ...pr, title: pr.title ?? `#${pr.number}` } : null;
    } catch (error) {
      ctx.log.debug("pages: T3 could not resolve the pull request, asking gh", { number, error: (error as Error).message });
    }
  }
  const data = await ghJson<GhPullRequest>(project, ["pr", "view", String(number), "--json", "number,title,url,state,headRefName,baseRefName"], "pr view");
  if (!data) return null;
  return { number: data.number, url: data.url, title: data.title, state: prState(data.state), headBranch: data.headRefName || null, baseBranch: data.baseRefName || null };
}

/** An issue by number or URL (gh issue view); null when the repository has no such issue. */
export async function resolveIssue(_ctx: Ctx, project: Project, ref: string | number): Promise<IssueInfo | null> {
  const number = await referenceNumber(project, ref, "issues");
  const data = await ghJson<GhIssue>(project, ["issue", "view", String(number), "--json", ISSUE_FIELDS], "issue view");
  return data ? issueFromGh(data) : null;
}

/** Status, checks and review of a PR: T3's PR service, else `gh pr view`. canMerge also counts gh as a way to merge. */
export async function prDetail(ctx: Ctx, project: Project, number: number): Promise<PrDetail | null> {
  const t3 = t3Pulls(ctx, project);
  if (t3) {
    try {
      const detail = await ctx.services.t3.prDetail({ ...t3, number });
      if (!detail || detail.canMerge || detail.state !== "open") return detail;
      return { ...detail, canMerge: await hasGh() };
    } catch (error) {
      ctx.log.debug("pages: T3 could not read the pull request, asking gh", { number, error: (error as Error).message });
    }
  }
  const data = await ghJson<GhPullRequest>(project, ["pr", "view", String(number), "--json", PR_FIELDS], "pr view");
  return data ? prDetailFromGh(data) : null;
}

/**
 * Merge / mark ready / update the branch / close on GitHub: T3's pullRequests.runAction, else gh when T3
 * cannot (not connected, no source-control:write, no PR service). A T3 call that failed for another reason is
 * not retried with gh: GitHub would refuse the same way, or the first one went through.
 */
export async function prAction(ctx: Ctx, project: Project, number: number, action: PrAction, mergeMethod?: "merge" | "squash" | "rebase"): Promise<void> {
  const t3 = t3Pulls(ctx, project);
  if (t3) {
    try {
      await ctx.services.t3.prAction({ ...t3, number, action, mergeMethod });
      return;
    } catch (error) {
      const code = (error as { code?: string }).code;
      const unavailable = code === "t3_scope" || /PullRequestUnavailableError/.test((error as Error).message);
      if (!unavailable) throw error;
      ctx.log.info("pages: T3 cannot change pull requests here, using gh", { number, action, error: (error as Error).message });
    }
  }
  const args: Record<PrAction, string[]> = {
    merge: ["pr", "merge", String(number), `--${mergeMethod ?? "merge"}`],
    ready: ["pr", "ready", String(number)],
    "update-branch": ["pr", "update-branch", String(number)],
    close: ["pr", "close", String(number)],
  };
  const result = await gh(project, args[action], ACTION_TIMEOUT_MS);
  if (result.code !== 0) throw ghFailure(result, `pr ${action}`);
}

/** PrDetail → the short PullRequestInfo a page (and a task) keeps. */
export function prInfo(detail: PrDetail): PullRequestInfo {
  const items = detail.checks.items;
  const passing = items.filter((i) => i.status === "success" || i.status === "skipped" || i.status === "neutral").length;
  return { url: detail.url, number: detail.number, state: detail.state, checks: items.length ? `${passing}/${items.length} checks passing` : null };
}

// ------------------------------------------------------------------ T3

/** T3's project id and "owner/name" for this project, when T3 is connected and knows both. */
function t3Pulls(ctx: Ctx, project: Project): { t3ProjectId: string; repository: string } | null {
  const t3 = ctx.services.t3;
  if (!t3?.status().connected) return null;
  const root = canonical(project.root);
  const t3ProjectId = project.t3ProjectId ?? t3.projects().find((p) => canonical(p.workspaceRoot) === root)?.id ?? null;
  const repository = t3ProjectId ? t3.repository(t3ProjectId) : null;
  return t3ProjectId && repository ? { t3ProjectId, repository } : null;
}

function canonical(path: string): string {
  try {
    return realpathSync(path);
  } catch {
    return resolve(path);
  }
}

// ------------------------------------------------------------------ references

/**
 * The number in "123", "#123" or a GitHub URL (…/pull/123, …/issues/123). A URL of another repository than the
 * project's origin is refused: the page's git (fetch pull/<n>/head from origin) would show a different change.
 */
export async function referenceNumber(project: Project, ref: string | number, kind: "pull" | "issues"): Promise<number> {
  const parsed = parseReference(ref, kind);
  if (!parsed) throw new HttpError(400, `Give a ${kind === "pull" ? "pull request" : "issue"} number or its GitHub URL.`, "invalid_reference");
  if (parsed.repository) {
    const origin = await originRepository(project.root);
    if (origin && origin.toLowerCase() !== parsed.repository.toLowerCase()) {
      throw new HttpError(400, `That ${kind === "pull" ? "pull request" : "issue"} is in ${parsed.repository}; ${project.name} is ${origin}.`, "other_repository");
    }
  }
  return parsed.number;
}

/** "123" / "#123" / 123 / https://github.com/o/r/pull/123[/files] → {number, repository?}; null when it is none of these. */
export function parseReference(ref: string | number, kind: "pull" | "issues"): { number: number; repository: string | null } | null {
  if (typeof ref === "number") return Number.isSafeInteger(ref) && ref > 0 ? { number: ref, repository: null } : null;
  const text = ref.trim();
  const plain = /^#?(\d{1,9})$/.exec(text);
  if (plain) return Number(plain[1]) > 0 ? { number: Number(plain[1]), repository: null } : null;
  // An issue URL may also name a PR (GitHub redirects /issues/<pr> to the PR), so issues accept both.
  const kinds = kind === "pull" ? "pull" : "issues|pull";
  const url = new RegExp(`^https?://(?:www\\.)?github\\.com/([\\w.-]+)/([\\w.-]+)/(?:${kinds})/(\\d{1,9})(?:[/?#].*)?$`, "i").exec(text);
  if (!url || Number(url[3]) <= 0) return null;
  return { number: Number(url[3]), repository: `${url[1]}/${url[2].replace(/\.git$/i, "")}` };
}

/** "owner/name" of the origin remote when it is on GitHub; null otherwise (or without an origin). */
async function originRepository(root: string): Promise<string | null> {
  const r = await git(root, ["remote", "get-url", "origin"], { timeoutMs: 10_000 });
  return r.code === 0 ? githubRepository(r.stdout.trim()) : null;
}

/** git@github.com:o/r.git, https://github.com/o/r(.git), ssh://git@github.com/o/r → "o/r". */
export function githubRepository(remoteUrl: string): string | null {
  const m = /github\.com[:/]([\w.-]+)\/([\w.-]+?)(?:\.git)?\/?$/i.exec(remoteUrl);
  return m ? `${m[1]}/${m[2]}` : null;
}

// ------------------------------------------------------------------ gh

interface GhCheck {
  __typename?: string;
  name?: string;
  context?: string;
  status?: string;
  conclusion?: string | null;
  state?: string;
  detailsUrl?: string | null;
  targetUrl?: string | null;
}

interface GhPullRequest {
  number: number;
  title: string;
  url: string;
  state: string;
  isDraft?: boolean;
  headRefName?: string;
  baseRefName?: string;
  statusCheckRollup?: GhCheck[] | null;
  reviewDecision?: string | null;
  mergeable?: string | null;
  additions?: number;
  deletions?: number;
  changedFiles?: number;
}

interface GhIssue {
  number: number;
  title: string;
  state: string;
  body?: string | null;
  url: string;
  labels?: { name: string }[] | null;
  assignees?: { login: string }[] | null;
  author?: { login: string } | null;
  updatedAt?: string | null;
}

function gh(project: Project, args: string[], timeoutMs: number): Promise<ExecResult> {
  return exec("gh", args, project.root, { env: GH_ENV, timeoutMs });
}

/** `gh … --json` parsed; null when GitHub has no such PR / issue; HttpError when gh is missing, signed out or failing. */
async function ghJson<T>(project: Project, args: string[], what: string): Promise<T | null> {
  const result = await gh(project, args, VIEW_TIMEOUT_MS);
  if (result.code !== 0) {
    if (isNotFound(result)) return null;
    throw ghFailure(result, what);
  }
  try {
    return JSON.parse(result.stdout) as T;
  } catch {
    throw new HttpError(502, `gh ${what} answered something that is not JSON.`, "gh_failed");
  }
}

function isNotFound(result: ExecResult): boolean {
  return /no pull requests? found|could not resolve to an? (pull ?request|issue)|not found/i.test(result.stderr);
}

/** A failed gh run as an HttpError the web app can show (and act on: gh_missing / gh_auth). */
export function ghFailure(result: ExecResult, what: string): HttpError {
  const detail = lastLine(result.stderr) || lastLine(result.stdout);
  if (result.code === 127 || /ENOENT/.test(result.stderr)) {
    return new HttpError(409, "The GitHub CLI (gh) is not installed: install it (brew install gh) and run `gh auth login`.", "gh_missing");
  }
  if (/gh auth login|not logged in|authentication required|HTTP 401|bad credentials/i.test(result.stderr)) {
    return new HttpError(409, "The GitHub CLI is not signed in: run `gh auth login`.", "gh_auth");
  }
  if (/killed by SIG/.test(result.stderr)) return new HttpError(504, `gh ${what} did not answer in time.`, "gh_timeout");
  return new HttpError(502, `gh ${what} failed: ${detail || `exit ${result.code}`}`, "gh_failed");
}

function prState(state: string): "open" | "closed" | "merged" {
  const s = state.toUpperCase();
  return s === "MERGED" ? "merged" : s === "CLOSED" ? "closed" : "open";
}

/** A gh check (CheckRun or StatusContext) in T3's status words. */
function checkStatus(check: GhCheck): string {
  if (check.__typename === "StatusContext" || (check.state && !check.status)) {
    const state = (check.state ?? "").toUpperCase();
    if (state === "SUCCESS") return "success";
    if (state === "FAILURE" || state === "ERROR") return "failure";
    return "pending";
  }
  if ((check.status ?? "").toUpperCase() !== "COMPLETED") return "pending";
  switch ((check.conclusion ?? "").toUpperCase()) {
    case "SUCCESS":
      return "success";
    case "FAILURE":
    case "TIMED_OUT":
    case "STARTUP_FAILURE":
      return "failure";
    case "CANCELLED":
      return "cancelled";
    case "SKIPPED":
      return "skipped";
    case "ACTION_REQUIRED":
      return "action-required";
    case "NEUTRAL":
    case "STALE":
      return "neutral";
    default:
      return "pending";
  }
}

/** `gh pr view --json …` → PrDetail (gh can merge whatever is open; GitHub decides). */
export function prDetailFromGh(data: GhPullRequest): PrDetail {
  const items = (data.statusCheckRollup ?? []).map((c) => ({ name: c.name || c.context || "check", status: checkStatus(c), url: c.detailsUrl || c.targetUrl || null }));
  const state = prState(data.state);
  const lower = (value: string | null | undefined) => (value ? value.toLowerCase().replace(/_/g, "-") : null);
  return {
    number: data.number,
    url: data.url,
    title: data.title,
    state,
    draft: data.isDraft === true,
    headBranch: data.headRefName || null,
    baseBranch: data.baseRefName || null,
    checks: { state: checksStateOf(items.map((i) => i.status)), items },
    reviewDecision: lower(data.reviewDecision),
    mergeable: lower(data.mergeable),
    additions: data.additions ?? null,
    deletions: data.deletions ?? null,
    changedFiles: data.changedFiles ?? null,
    source: "gh",
    canMerge: state === "open",
  };
}

/** `gh issue view --json …` → IssueInfo. */
export function issueFromGh(data: GhIssue): IssueInfo {
  return {
    number: data.number,
    url: data.url,
    title: data.title,
    state: data.state.toUpperCase() === "CLOSED" ? "closed" : "open",
    body: data.body ?? "",
    labels: (data.labels ?? []).map((l) => l.name),
    assignees: (data.assignees ?? []).map((a) => a.login),
    author: data.author?.login ?? null,
    updatedAt: data.updatedAt ?? null,
  };
}
