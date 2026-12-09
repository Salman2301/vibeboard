import assert from "node:assert/strict";
import { test } from "node:test";
import { ghFailure, githubRepository, issueFromGh, parseReference, prDetailFromGh, prInfo } from "../../../src/pages/github.ts";

// Shaped like the output of `gh pr view <n> --json number,title,url,state,isDraft,headRefName,baseRefName,statusCheckRollup,reviewDecision,mergeable,additions,deletions,changedFiles`.
const GH_PR = {
  additions: 120,
  baseRefName: "main",
  changedFiles: 7,
  deletions: 14,
  headRefName: "fix/sign-in-button",
  isDraft: false,
  mergeable: "MERGEABLE",
  number: 2035,
  reviewDecision: "CHANGES_REQUESTED",
  state: "OPEN",
  statusCheckRollup: [
    { __typename: "CheckRun", name: "build", status: "COMPLETED", conclusion: "SUCCESS", detailsUrl: "https://github.com/acme/app/actions/runs/1", workflowName: "CI" },
    { __typename: "CheckRun", name: "e2e", status: "IN_PROGRESS", conclusion: "", detailsUrl: "https://github.com/acme/app/actions/runs/2", workflowName: "CI" },
    { __typename: "CheckRun", name: "lint", status: "COMPLETED", conclusion: "SKIPPED", detailsUrl: null, workflowName: "CI" },
    { __typename: "StatusContext", context: "vercel", state: "SUCCESS", targetUrl: "https://vercel.com/x" },
  ],
  title: "Sign-in button stays disabled",
  url: "https://github.com/acme/app/pull/2035",
};

test("gh pr view JSON maps to PrDetail in T3's words", () => {
  const detail = prDetailFromGh(GH_PR);
  assert.equal(detail.source, "gh");
  assert.equal(detail.state, "open");
  assert.equal(detail.canMerge, true);
  assert.equal(detail.headBranch, "fix/sign-in-button");
  assert.equal(detail.reviewDecision, "changes-requested");
  assert.equal(detail.mergeable, "mergeable");
  assert.equal(detail.checks.state, "pending");
  assert.deepEqual(
    detail.checks.items.map((i) => `${i.name}:${i.status}`),
    ["build:success", "e2e:pending", "lint:skipped", "vercel:success"],
  );
  assert.equal(detail.checks.items[3].url, "https://vercel.com/x");
  assert.deepEqual(prInfo(detail), { url: GH_PR.url, number: 2035, state: "open", checks: "3/4 checks passing" });

  const failing = prDetailFromGh({ ...GH_PR, statusCheckRollup: [{ __typename: "StatusContext", context: "ci", state: "ERROR" }, GH_PR.statusCheckRollup[1]] });
  assert.equal(failing.checks.state, "failing");
  const merged = prDetailFromGh({ ...GH_PR, state: "MERGED", reviewDecision: "", statusCheckRollup: null });
  assert.equal(merged.state, "merged");
  assert.equal(merged.canMerge, false);
  assert.equal(merged.reviewDecision, null);
  assert.deepEqual(merged.checks, { state: null, items: [] });
});

test("gh issue view JSON maps to IssueInfo", () => {
  const issue = issueFromGh({
    number: 1902,
    title: "Remove user",
    state: "CLOSED",
    body: "Admins need to remove users.",
    url: "https://github.com/acme/app/issues/1902",
    labels: [{ name: "admin" }, { name: "p1" }],
    assignees: [{ login: "alex" }],
    author: { login: "owner" },
    updatedAt: "2026-10-20T10:00:00Z",
  });
  assert.deepEqual(issue, {
    number: 1902,
    url: "https://github.com/acme/app/issues/1902",
    title: "Remove user",
    state: "closed",
    body: "Admins need to remove users.",
    labels: ["admin", "p1"],
    assignees: ["alex"],
    author: "owner",
    updatedAt: "2026-10-20T10:00:00Z",
  });
  assert.equal(issueFromGh({ number: 1, title: "t", state: "OPEN", url: "u", body: null, labels: null, assignees: null, author: null }).body, "");
});

test("references: numbers, #n and GitHub URLs of the right kind", () => {
  assert.deepEqual(parseReference(2035, "pull"), { number: 2035, repository: null });
  assert.deepEqual(parseReference(" #2035 ", "pull"), { number: 2035, repository: null });
  assert.deepEqual(parseReference("https://github.com/acme/app/pull/2035/files", "pull"), { number: 2035, repository: "acme/app" });
  assert.deepEqual(parseReference("https://github.com/acme/app/issues/1902", "issues"), { number: 1902, repository: "acme/app" });
  assert.equal(parseReference("https://github.com/acme/app/issues/1902", "pull"), null);
  for (const bad of ["", "0", "-3", "12abc", "https://gitlab.com/acme/app/pull/1", "https://github.com/acme/app/pull/x", 1.5]) {
    assert.equal(parseReference(bad, "pull"), null, String(bad));
  }
  assert.equal(githubRepository("git@github.com:acme/app.git"), "acme/app");
  assert.equal(githubRepository("https://github.com/acme/app"), "acme/app");
  assert.equal(githubRepository("ssh://git@github.com/acme/app.git"), "acme/app");
  assert.equal(githubRepository("git@gitlab.com:acme/app.git"), null);
});

test("gh failures become errors the web app can act on", () => {
  const missing = ghFailure({ code: 127, stdout: "", stderr: "spawn gh ENOENT" }, "pr view");
  assert.equal(missing.status, 409);
  assert.equal(missing.code, "gh_missing");
  const auth = ghFailure({ code: 4, stdout: "", stderr: "To get started with GitHub CLI, please run:  gh auth login\n" }, "pr view");
  assert.equal(auth.code, "gh_auth");
  const slow = ghFailure({ code: -1, stdout: "", stderr: "\nkilled by SIGKILL" }, "pr view");
  assert.equal(slow.code, "gh_timeout");
  const other = ghFailure({ code: 1, stdout: "", stderr: "GraphQL: Pull request is not mergeable (mergePullRequest)\n" }, "pr merge");
  assert.equal(other.status, 502);
  assert.match(other.message, /gh pr merge failed: GraphQL: Pull request is not mergeable/);
});
