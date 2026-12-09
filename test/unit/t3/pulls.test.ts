import assert from "node:assert/strict";
import { test } from "node:test";
import { checksStateOf, editorLaunch, prDetailFromWire, repositoryName } from "../../../src/t3/commands.ts";
import { errorFromCause, T3Error } from "../../../src/t3/errors.ts";
import { T3ServiceImpl } from "../../../src/t3/service.ts";
import type { WirePullRequestSummary } from "../../../src/t3/wire.ts";
import { createTestCtx } from "../../helpers/ctx.ts";

const EDITORS = { availableEditors: ["file-manager", "cursor", "vscode"], shellRevealInFileManager: true };

test("openInEditor input: first real editor by default, :line on the path, reveal only through the file manager", () => {
  assert.deepEqual(editorLaunch("/repo/src/app.ts", { line: 12 }, EDITORS), { cwd: "/repo/src/app.ts:12", editor: "cursor" });
  assert.deepEqual(editorLaunch("/repo/src/app.ts", { editor: "vscode" }, EDITORS), { cwd: "/repo/src/app.ts", editor: "vscode" });
  assert.deepEqual(editorLaunch("/repo/src", { editor: "file-manager", line: 3 }, EDITORS), { cwd: "/repo/src", editor: "file-manager" });
  assert.deepEqual(editorLaunch("/repo/src/app.ts", { reveal: true }, EDITORS), { cwd: "/repo/src/app.ts", editor: "file-manager", reveal: true });
  assert.throws(() => editorLaunch("/repo/a", { reveal: true }, { availableEditors: ["file-manager"] }), /cannot reveal/);
  assert.throws(() => editorLaunch("/repo/a", { editor: "emacs" }, EDITORS), (e: { status?: number; code?: string }) => e.status === 400 && e.code === "unknown_editor");
  assert.throws(() => editorLaunch("/repo/a", {}, { availableEditors: [] }), /no editor/);
});

test("repository names follow T3's selector, with the canonical key as a fallback", () => {
  const locator = { source: "git-remote" as const, remoteName: "origin", remoteUrl: "git@github.com:acme/app.git" };
  assert.equal(repositoryName({ canonicalKey: "github.com/acme/app", locator, displayName: "acme/app", owner: "acme", name: "app" }), "acme/app");
  assert.equal(repositoryName({ canonicalKey: "github.com/acme/app", locator, owner: "acme", name: "app" }), "acme/app");
  assert.equal(repositoryName({ canonicalKey: "github.com/acme/app", locator }), "acme/app");
  assert.equal(repositoryName({ canonicalKey: "local", locator }), null);
  assert.equal(repositoryName(null), null);
});

const SUMMARY: WirePullRequestSummary = {
  provider: "github",
  projectId: "t3p",
  repository: "acme/app",
  number: 7,
  title: "Fix sign-in",
  url: "https://github.com/acme/app/pull/7",
  state: "open",
  isDraft: true,
  headBranch: "fix/sign-in",
  baseBranch: "main",
  additions: 3,
  deletions: 1,
  changedFiles: 2,
  reviewDecision: "approved",
  checksState: "passing",
  mergeability: "mergeable",
};

test("summary + checks map to PrDetail; canMerge needs write access and an open PR", () => {
  const checks = { state: "open" as const, checks: [{ name: "ci", status: "success" as const, description: null, url: "https://ci/1" }] };
  const detail = prDetailFromWire(SUMMARY, checks, true);
  assert.equal(detail.source, "t3");
  assert.equal(detail.draft, true);
  assert.equal(detail.canMerge, true);
  assert.deepEqual(detail.checks, { state: "passing", items: [{ name: "ci", status: "success", url: "https://ci/1" }] });
  assert.equal(prDetailFromWire(SUMMARY, checks, false).canMerge, false);
  assert.equal(prDetailFromWire({ ...SUMMARY, state: "merged" }, null, true).canMerge, false);
  // No summary state: derived from the checks.
  assert.equal(prDetailFromWire({ ...SUMMARY, checksState: undefined }, { ...checks, checks: [{ ...checks.checks[0], status: "failure" }] }, true).checks.state, "failing");
  assert.equal(checksStateOf([]), null);
  assert.equal(checksStateOf(["success", "pending"]), "pending");
  assert.equal(checksStateOf(["success", "skipped"]), "passing");
});

test("a host's not-found answer is t3_not_found; other refusals stay t3_rejected", () => {
  const notFound = errorFromCause([{ _tag: "Fail", error: { _tag: "PullRequestOperationError", operation: "getChangeRequest", detail: "no PR 9", reason: "not-found" } }], "pullRequests.summary");
  assert.equal(notFound.code, "t3_not_found");
  const unavailable = errorFromCause([{ _tag: "Fail", error: { _tag: "PullRequestUnavailableError", reason: "cli-missing" } }], "pullRequests.summary");
  assert.equal(unavailable.code, "t3_rejected");
  assert.match(unavailable.message, /PullRequestUnavailableError/);
});

/** A T3ServiceImpl whose socket is a recorder (its private fields set directly). */
function service(answers: Record<string, unknown>, scopes: string[] | null) {
  const ctx = createTestCtx();
  const t3 = new T3ServiceImpl(ctx);
  const sent: { tag: string; payload: unknown }[] = [];
  const rpc = {
    async request(tag: string, payload: unknown) {
      sent.push({ tag, payload });
      const answer = answers[tag];
      if (answer instanceof Error) throw answer;
      return answer;
    },
  };
  Object.assign(t3 as unknown as Record<string, unknown>, {
    rpc,
    session: { baseUrl: "http://127.0.0.1:1", token: "t", scopes, expiresAt: null },
    config: { environment: {}, providers: [], settings: {}, ...EDITORS },
  });
  return { t3, sent, cleanup: () => ctx.cleanup() };
}

test("T3Service: editors, openInEditor, listRefs, prDetail and prAction send T3's shapes", async () => {
  const s = service(
    {
      "shell.openInEditor": undefined,
      "vcs.listRefs": { refs: [{ name: "main", current: true, isDefault: true, worktreePath: "/repo" }, { name: "origin/staging", isRemote: true, remoteName: "origin", current: false, isDefault: false, worktreePath: null }], isRepo: true, hasPrimaryRemote: true, nextCursor: null, totalCount: 2 },
      "pullRequests.summary": SUMMARY,
      "pullRequests.checks": new T3Error("t3_rejected", "no checks"),
      "pullRequests.runAction": undefined,
    },
    ["orchestration:read", "orchestration:operate"],
  );
  try {
    assert.deepEqual(s.t3.editors(), ["file-manager", "cursor", "vscode"]);
    await s.t3.openInEditor("/repo/src/app.ts", { line: 4 });
    await assert.rejects(s.t3.openInEditor("src/app.ts"), /absolute path/);
    assert.deepEqual(await s.t3.listRefs("/repo", " stag "), [
      { name: "main", current: true, isRemote: false, worktreePath: "/repo" },
      { name: "origin/staging", current: false, isRemote: true, worktreePath: null },
    ]);
    const detail = await s.t3.prDetail({ t3ProjectId: "t3p", repository: "acme/app", number: 7 });
    assert.equal(detail?.checks.items.length, 0);
    // The token lacks source-control:write: no merge through T3.
    assert.equal(detail?.canMerge, false);
    await assert.rejects(s.t3.prAction({ t3ProjectId: "t3p", repository: "acme/app", number: 7, action: "merge" }), (e: { code?: string }) => e.code === "t3_scope");
    assert.deepEqual(
      s.sent.map((m) => [m.tag, m.payload]),
      [
        ["shell.openInEditor", { cwd: "/repo/src/app.ts:4", editor: "cursor" }],
        ["vcs.listRefs", { cwd: "/repo", refKind: "all", limit: 200, query: "stag" }],
        ["pullRequests.summary", { projectId: "t3p", repository: "acme/app", number: 7 }],
        ["pullRequests.checks", { projectId: "t3p", repository: "acme/app", number: 7 }],
      ],
    );
  } finally {
    s.cleanup();
  }
});

test("T3Service: a PR the host does not know is null; runAction carries the merge method", async () => {
  const s = service(
    {
      "pullRequests.summary": new T3Error("t3_not_found", "no PR"),
      "pullRequests.checks": null,
      "git.resolvePullRequest": { pullRequest: { number: 7, title: "Fix sign-in", url: "https://github.com/acme/app/pull/7", baseBranch: "main", headBranch: "fix/sign-in", state: "open" } },
      "pullRequests.runAction": undefined,
    },
    null,
  );
  try {
    assert.equal(await s.t3.prDetail({ t3ProjectId: "t3p", repository: "acme/app", number: 9 }), null);
    assert.deepEqual(await s.t3.resolvePullRequest("/repo", "#7"), { number: 7, url: "https://github.com/acme/app/pull/7", title: "Fix sign-in", state: "open", headBranch: "fix/sign-in", baseBranch: "main" });
    await s.t3.prAction({ t3ProjectId: "t3p", repository: "acme/app", number: 7, action: "merge", mergeMethod: "squash" });
    await s.t3.prAction({ t3ProjectId: "t3p", repository: "acme/app", number: 7, action: "ready", mergeMethod: "squash" });
    assert.deepEqual(
      s.sent.filter((m) => m.tag === "pullRequests.runAction").map((m) => m.payload),
      [
        { projectId: "t3p", repository: "acme/app", number: 7, action: "merge", mergeMethod: "squash" },
        { projectId: "t3p", repository: "acme/app", number: 7, action: "ready" },
      ],
    );
  } finally {
    s.cleanup();
  }
});
