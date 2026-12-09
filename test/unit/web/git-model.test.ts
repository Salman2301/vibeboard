// The Git panel's model (web/src/git/model.ts): files grouped as git status shows them, the actions each file offers
// per group and checkout (stage, mark resolved, unstage, discard sides, ignore options, open), the discard dialog's
// words and warning, checkout and worktree labels, the commit and push gates, branch filtering, tracking and the
// switcher's Enter (a remote branch by its short name), stash titles, the default worktree path (the daemon's own
// rule), submodule states and updates, screens in words, the note of a conflict with no text diff, which running
// action shows busy, and the toast titles of the API error codes the panel knows.
import assert from "node:assert/strict";
import { test } from "node:test";
import { defaultWorktreePath as serverDefaultPath } from "../../../src/pages/worktrees.ts";
import type { BranchEntry, BranchList, WorkingFile, WorkingStatus } from "../../../src/shared/types.ts";
import {
  resolveChoices,
  FILE_GROUPS,
  SUBMODULE_STATE,
  WORKTREE_TONE,
  branchByName,
  branchElsewhere,
  branchTrack,
  checkoutTitle,
  commitBlocked,
  conflictNote,
  defaultWorktreePath,
  discardCopy,
  escapeIgnore,
  extOf,
  fileActions,
  fileLetter,
  filterBranches,
  gitErrorTitle,
  groupWorkingFiles,
  ignoreOptions,
  joinMessage,
  kindWords,
  newBranchName,
  pullWasNoop,
  pushState,
  runningAfter,
  screensSummary,
  stashTitle,
  stashWhere,
  submoduleAction,
  worktreeBoardRoute,
} from "../../../web/src/git/model.ts";

function file(path: string, more: Partial<WorkingFile> = {}): WorkingFile {
  return { path, origPath: null, staged: null, unstaged: null, untracked: false, conflicted: false, conflict: null, submodule: null, screens: [], ...more };
}

function status(more: Partial<WorkingStatus> = {}, checkout: Partial<WorkingStatus["checkout"]> = {}): WorkingStatus {
  return {
    checkout: { kind: "main", label: "main checkout", writable: true, reason: null, path: "/repo", ...checkout },
    branch: "main",
    head: "a".repeat(40),
    upstream: "origin/main",
    ahead: 1,
    behind: 0,
    base: "main",
    aheadBase: 0,
    behindBase: 0,
    operation: null,
    files: [],
    omittedFiles: 0,
    stashes: 0,
    affectedScreens: [],
    boardPush: true,
    pushPolicy: "ask",
    ...more,
  };
}

function branch(name: string, more: Partial<BranchEntry> = {}): BranchEntry {
  return { name, ref: `refs/heads/${name}`, remote: false, sha: "b".repeat(40), upstream: null, ahead: 0, behind: 0, gone: false, current: false, worktree: null, date: "2026-01-01T00:00:00Z", subject: "s", ...more };
}

const remote = (name: string): BranchEntry => branch(name, { ref: `refs/remotes/${name}`, remote: true });

// ---------------------------------------------------------------- files

test("files group as git status shows them: conflicted alone, a file staged and edited again in both, untracked last", () => {
  const files = [
    file("a.ts", { conflicted: true, conflict: "both modified" }),
    file("b.ts", { staged: "modified" }),
    file("c.ts", { staged: "added", unstaged: "modified" }),
    file("d.ts", { unstaged: "deleted" }),
    file("e.ts", { untracked: true }),
  ];
  const g = groupWorkingFiles(files);
  assert.deepEqual(
    Object.fromEntries(Object.entries(g).map(([k, v]) => [k, v.map((f) => f.path)])),
    { conflicted: ["a.ts"], staged: ["b.ts", "c.ts"], unstaged: ["c.ts", "d.ts"], untracked: ["e.ts"] },
  );
  assert.deepEqual(
    FILE_GROUPS.map((x) => [x.id, x.side]),
    [
      ["conflicted", "conflicted"],
      ["staged", "staged"],
      ["unstaged", "unstaged"],
      ["untracked", "untracked"],
    ],
  );
  assert.deepEqual(
    [fileLetter(files[0], "conflicted"), fileLetter(files[2], "staged"), fileLetter(files[2], "unstaged"), fileLetter(files[3], "unstaged"), fileLetter(files[4], "untracked")],
    ["U", "A", "M", "D", "?"],
  );
  assert.equal(kindWords(files[0], "conflicted"), "both modified");
  assert.equal(kindWords(files[4], "untracked"), "new file, not in git");
  assert.equal(kindWords(file("libs/ui", { unstaged: "modified", submodule: { commitChanged: true, modified: false, untracked: true } }), "unstaged"), "submodule: new commit, untracked content");
});

test("actions per group in a writable checkout: stage, mark resolved, unstage, the discard side, hunks, ignore, open", () => {
  const conflicted = fileActions(file("a.ts", { conflicted: true, conflict: "both modified" }), "conflicted", true);
  assert.deepEqual([conflicted.resolve, conflicted.stage, conflicted.unstage, conflicted.discard, conflicted.open], [true, false, false, null, true]);
  assert.equal(fileActions(file("a.ts", { conflicted: true, conflict: "both deleted" }), "conflicted", true).open, false);

  const both = file("c.ts", { staged: "modified", unstaged: "modified" });
  const staged = fileActions(both, "staged", true);
  assert.deepEqual([staged.unstage, staged.stage, staged.discard, staged.hunks], [true, false, "all", { stage: false, unstage: true, discard: false }]);
  const unstaged = fileActions(both, "unstaged", true);
  assert.deepEqual([unstaged.stage, unstaged.unstage, unstaged.discard, unstaged.hunks], [true, false, "unstaged", { stage: true, unstage: false, discard: true }]);

  const untracked = fileActions(file("src/new.ts", { untracked: true }), "untracked", true);
  assert.deepEqual([untracked.stage, untracked.discard, untracked.open, untracked.ignore.length], [true, "untracked", true, 4]);
  assert.deepEqual(untracked.hunks, { stage: false, unstage: false, discard: false });
});

test("a submodule is staged and unstaged whole, never discarded; a deletion cannot be opened", () => {
  const sub = file("libs/ui", { staged: "modified", unstaged: "modified", submodule: { commitChanged: true, modified: true, untracked: false } });
  const staged = fileActions(sub, "staged", true);
  const unstaged = fileActions(sub, "unstaged", true);
  assert.deepEqual([staged.unstage, staged.discard, staged.hunks.unstage, unstaged.stage, unstaged.discard, unstaged.hunks.stage], [true, null, false, true, null, false]);

  assert.equal(fileActions(file("gone.ts", { unstaged: "deleted" }), "unstaged", true).open, false);
  assert.equal(fileActions(file("gone.ts", { staged: "deleted" }), "staged", true).open, false);
  // Staged, then deleted from disk: the staged row cannot open it either.
  assert.equal(fileActions(file("x.ts", { staged: "added", unstaged: "deleted" }), "staged", true).open, false);
  assert.equal(fileActions(file("x.ts", { staged: "modified" }), "staged", true).open, true);
});

test("a read-only checkout offers only open: no stage, unstage, discard, ignore or hunks", () => {
  for (const [f, g] of [
    [file("a.ts", { conflicted: true, conflict: "both modified" }), "conflicted"],
    [file("b.ts", { staged: "modified" }), "staged"],
    [file("c.ts", { unstaged: "modified" }), "unstaged"],
    [file("d.ts", { untracked: true }), "untracked"],
  ] as const) {
    const a = fileActions(f, g, false);
    assert.deepEqual([a.stage, a.resolve, a.unstage, a.discard, a.ignore, a.hunks, a.open], [false, false, false, null, [], { stage: false, unstage: false, discard: false }, true], `${g}`);
  }
});

test("ignore options: the file, its folder, its extension, the file here only; none of folder or extension when absent", () => {
  assert.deepEqual(
    ignoreOptions("logs/debug.log").map((o) => [o.pattern, o.local, o.label, o.hint]),
    [
      ["file", false, "Ignore this file", "Adds /logs/debug.log to .gitignore"],
      ["folder", false, "Ignore the folder logs/", "Adds /logs/ to .gitignore"],
      ["extension", false, "Ignore every *.log file", "Adds *.log to .gitignore"],
      ["file", true, "Ignore this file here only", "Adds /logs/debug.log to info/exclude (not committed)"],
    ],
  );
  assert.deepEqual(
    ignoreOptions(".env").map((o) => o.pattern),
    ["file", "file"],
  );
  assert.deepEqual([extOf("a.tar.gz"), extOf(".env.local"), extOf(".env"), extOf("file."), extOf("dir.d/Makefile")], [".gz", ".local", "", "", ""]);
  // Escaped as the daemon writes them: glob characters and trailing spaces.
  assert.equal(escapeIgnore("a*b?[c]\\ "), "a\\*b\\?\\[c]\\\\\\ ");
  assert.equal(ignoreOptions("[draft].md")[0].hint, "Adds /\\[draft].md to .gitignore");
});

test("the discard dialog says what goes, and warns when undo cannot bring the staged version back", () => {
  const untracked = discardCopy(file("src/new.ts", { untracked: true }), "untracked");
  assert.deepEqual([untracked.title, untracked.confirm, untracked.warning], ["Delete new.ts?", "Delete", null]);
  assert.match(untracked.body, /deleted from disk/);

  assert.match(discardCopy(file("a.ts", { unstaged: "modified" }), "unstaged").body, /goes back to the last commit/);
  assert.match(discardCopy(file("a.ts", { staged: "modified", unstaged: "modified" }), "unstaged").body, /goes back to its staged version/);
  assert.match(discardCopy(file("a.ts", { unstaged: "deleted" }), "unstaged").body, /comes back/);

  const all = discardCopy(file("a.ts", { staged: "modified", unstaged: "modified" }), "all");
  assert.equal(all.title, "Discard every change to a.ts?");
  assert.match(all.warning ?? "", /not the staged version in between/);
  assert.equal(discardCopy(file("a.ts", { staged: "modified" }), "all").warning, null);
  assert.match(discardCopy(file("n.ts", { staged: "added" }), "all").body, /is new: it is taken out of the index and deleted/);
  assert.match(discardCopy(file("b.ts", { staged: "renamed", origPath: "a.ts" }), "all").body, /The rename from a\.ts is undone/);
});

// ---------------------------------------------------------------- checkout, commit, push

test("checkout titles: main checkout, your worktree, Thread #12 · read-only, a T3 thread's, a page worktree, none", () => {
  const t = (kind: WorkingStatus["checkout"]["kind"], label: string, writable: boolean) => checkoutTitle({ kind, label, writable, reason: writable ? null : "why", path: null });
  assert.deepEqual(t("main", "main checkout", true), { title: "main checkout", tone: "neutral", readOnly: false });
  assert.deepEqual(t("worktree", "your worktree app-fix", true), { title: "your worktree", tone: "done", readOnly: false });
  assert.deepEqual(t("worktree", "T3 thread's worktree t3-abc", false), { title: "T3 thread · read-only", tone: "agent", readOnly: true });
  assert.deepEqual(t("task", "Task #12's worktree", false), { title: "Thread #12 · read-only", tone: "agent", readOnly: true });
  assert.equal(t("page", "page worktree", false).title, "page worktree · read-only");
  assert.deepEqual(t("none", "no checkout", false), { title: "no checkout", tone: "neutral", readOnly: true });
});

test("Commit is disabled with a reason: read-only, conflicts, nothing staged, no message; amend needs only a commit", () => {
  const stagedFile = file("a.ts", { staged: "modified" });
  assert.equal(commitBlocked(status({ files: [stagedFile] }, { writable: false, reason: "Task #3 works in this worktree." }), { message: "x", amend: false }), "Task #3 works in this worktree.");
  assert.match(commitBlocked(status({ files: [stagedFile, file("b.ts", { conflicted: true })] }), { message: "x", amend: false }) ?? "", /Resolve the conflicts/);
  assert.match(commitBlocked(status({ files: [file("a.ts", { unstaged: "modified" })] }), { message: "x", amend: false }) ?? "", /Stage the changes/);
  assert.match(commitBlocked(status({ files: [stagedFile] }), { message: "  \n", amend: false }) ?? "", /Write a commit message/);
  assert.equal(commitBlocked(status({ files: [stagedFile] }), { message: "Fix it", amend: false }), null);
  // A merge may conclude with nothing staged.
  assert.equal(commitBlocked(status({ operation: "merge" }), { message: "Merge", amend: false }), null);
  // Amend rewords with nothing staged and an empty message (git keeps HEAD's).
  assert.equal(commitBlocked(status(), { message: "", amend: true }), null);
  assert.match(commitBlocked(status({ head: null }), { message: "", amend: true }) ?? "", /no commit to amend/);
  assert.equal(joinMessage("Subject", "  body\n"), "Subject\n\nbody");
  assert.equal(joinMessage("Subject", " "), "Subject");
});

test("A pull says nothing was pulled only for git's Already up to date, not for a stash pop's status", () => {
  assert.equal(pullWasNoop("Already up to date."), true);
  assert.equal(pullWasNoop("Already up-to-date."), true);
  assert.equal(pullWasNoop("Updating 91f5874..e6372a2\nFast-forward\n README.md | 1 +\nOn branch main\nYour branch is up to date with 'origin/main'."), false);
});

test("Push shows only with the setting on in a writable checkout; detached or nothing ahead disables it; Ask confirms", () => {
  assert.deepEqual(pushState(status()), { show: true, off: null, confirm: true });
  assert.equal(pushState(status({ boardPush: false })).show, false);
  assert.equal(pushState(status({}, { writable: false })).show, false);
  assert.match(pushState(status({ branch: null })).off ?? "", /detached/);
  assert.match(pushState(status({ ahead: 0 })).off ?? "", /Nothing to push/);
  // No upstream yet: the push sets it.
  assert.equal(pushState(status({ upstream: null, ahead: null })).off, null);
  assert.equal(pushState(status({ pushPolicy: "always" })).confirm, false);
});

// ---------------------------------------------------------------- branches, stashes, worktrees

test("branches: a query filters both lists; remote ones a local branch tracks or shares a name with, and origin/HEAD, are left out", () => {
  const list: Pick<BranchList, "local" | "remote"> = {
    local: [branch("main", { upstream: "origin/main", current: true }), branch("fix/cart", { upstream: "origin/fix/cart" }), branch("spike")],
    remote: [remote("origin/HEAD"), remote("origin/main"), remote("origin/fix/cart"), remote("origin/spike"), remote("origin/feature/login"), remote("upstream/feature/login")],
  };
  const all = filterBranches(list, "");
  assert.deepEqual(
    all.local.map((b) => b.name),
    ["main", "fix/cart", "spike"],
  );
  assert.deepEqual(
    all.remote.map((b) => b.name),
    ["origin/feature/login", "upstream/feature/login"],
  );
  const q = filterBranches(list, " LOG ");
  assert.deepEqual(
    [q.local.map((b) => b.name), q.remote.map((b) => b.name)],
    [[], ["origin/feature/login", "upstream/feature/login"]],
  );
});

test("a branch's tracking and where else it is checked out; a new name to create", () => {
  assert.equal(branchTrack(branch("a", { upstream: "origin/a", ahead: 2, behind: 1 })), "↑2 ↓1");
  assert.equal(branchTrack(branch("a", { upstream: "origin/a" })), "");
  assert.equal(branchTrack(branch("a", { ahead: 3 })), "", "no upstream: nothing to say");
  assert.equal(branchTrack(branch("a", { upstream: "origin/a", gone: true })), "gone");
  assert.equal(branchElsewhere(branch("a", { worktree: "/work/app-a" })), "checked out in app-a");
  assert.equal(branchElsewhere(branch("a", { worktree: "/work/app", current: true })), null);
  assert.equal(branchElsewhere(branch("a")), null);

  const list = { local: [branch("main"), branch("fix/x")], remote: [remote("origin/main"), remote("origin/feature"), remote("upstream/team/y")] };
  assert.equal(newBranchName(" fix/y ", list), "fix/y");
  for (const bad of ["", "main", "fix/x", "has space", "a..b", "-x", "x.lock", "a:b", "@{-1}", "end/", ".hidden", "a/.b", "a~1", "q?"]) assert.equal(newBranchName(bad, list), null, bad);
  // A remote branch's name, full or short: switching to it tracks it, a new local branch at HEAD would not.
  for (const remoteName of ["feature", "origin/feature", "team/y", "upstream/team/y"]) assert.equal(newBranchName(remoteName, list), null, remoteName);
});

test("Enter in the branch switcher: a local branch by name first, else a remote one by its full or short name", () => {
  const shown = { local: [branch("main"), branch("feature")], remote: [remote("origin/feature"), remote("origin/login"), remote("upstream/team/y")] };
  assert.equal(branchByName(shown, " feature ")?.ref, "refs/heads/feature");
  assert.equal(branchByName(shown, "origin/feature")?.ref, "refs/remotes/origin/feature");
  assert.equal(branchByName(shown, "login")?.name, "origin/login");
  assert.equal(branchByName(shown, "team/y")?.name, "upstream/team/y");
  assert.equal(branchByName(shown, "logi"), null);
  assert.equal(branchByName(shown, " "), null);
});

test("stash titles and where they were made", () => {
  assert.equal(stashTitle({ message: "On main: half done" }), "half done");
  assert.equal(stashTitle({ message: "WIP on fix/x: 1a2b3c4 Fix the total" }), "WIP · 1a2b3c4 Fix the total");
  assert.equal(stashTitle({ message: "On (no branch): detached work" }), "detached work");
  assert.equal(stashTitle({ message: "something else" }), "something else");
  assert.equal(stashWhere({ branch: "main" }), "on main");
  assert.equal(stashWhere({ branch: null }), "on a detached HEAD");
});

test("worktrees: how each kind's board opens, its tone, and the default path the daemon would pick", () => {
  assert.deepEqual(
    (["main", "user", "t3", "task", "t3-bound", "page", "vibeboard"] as const).map((kind) => [kind, worktreeBoardRoute({ kind, pageId: "pg_1" }), worktreeBoardRoute({ kind, pageId: null })]),
    [
      ["main", "base", "base"],
      ["user", "create", "create"],
      ["t3", "create", "create"],
      ["task", "page", null],
      ["t3-bound", "page", null],
      ["page", "page", null],
      ["vibeboard", null, null],
    ],
  );
  assert.equal(WORKTREE_TONE.user, "done");
  assert.equal(WORKTREE_TONE.task, "agent");
  for (const [root, b] of [
    ["/nonexistent-vb/Work/app", "fix/Cart Total"],
    ["/nonexistent-vb/Work/app/", "feature/login"],
    ["/nonexistent-vb/Work/my.repo", "---"],
  ]) {
    assert.equal(defaultWorktreePath(root, b), serverDefaultPath(root, b), `${root} ${b}`);
  }
  assert.equal(defaultWorktreePath("/w/app", "fix/Cart Total"), "/w/app-fix-cart-total");
});

// ---------------------------------------------------------------- submodules, screens, errors

test("submodules: state words and the update each offers (init, back to recorded with confirm; none read-only or nested)", () => {
  assert.equal(SUBMODULE_STATE["out-of-sync"].tone, "needs");
  assert.deepEqual(submoduleAction({ state: "uninitialized", url: "../ui.git" }, true), { label: "Init & update", init: true, confirm: false });
  assert.deepEqual(submoduleAction({ state: "out-of-sync", url: "../ui.git" }, true), { label: "Update to recorded", init: false, confirm: true });
  assert.equal(submoduleAction({ state: "clean", url: "../ui.git" }, true), null);
  assert.equal(submoduleAction({ state: "conflict", url: "../ui.git" }, true), null);
  assert.equal(submoduleAction({ state: "out-of-sync", url: "../ui.git" }, false), null);
  assert.equal(submoduleAction({ state: "uninitialized", url: null }, true), null, "a nested one updates through its parent");
});

test("screens in words, titles from the board (the id when it has none)", () => {
  const titles: Record<string, string> = { cart: "Cart", home: "Home", checkout: "Checkout" };
  const of = (id: string) => titles[id] ?? null;
  assert.deepEqual(screensSummary([], of), { count: 0, text: "", full: "" });
  assert.equal(screensSummary(["cart"], of).text, "Cart");
  assert.equal(screensSummary(["cart", "home"], of).text, "Cart and Home");
  assert.deepEqual(screensSummary(["cart", "home", "checkout", "orphan"], of), { count: 4, text: "Cart, Home and 2 more", full: "Cart, Home, Checkout, orphan" });
});

test("a conflict with no text diff (one side deleted the file) says what marking it resolved does", () => {
  assert.equal(conflictNote({ conflict: "deleted by them" }), "Deleted by them: git has no text diff for it. Keep the file or delete it, then mark it resolved (that stages what is on disk).");
  assert.match(conflictNote({ conflict: "deleted by us" }), /^Deleted by us: /);
  assert.equal(conflictNote({ conflict: "both deleted" }), "Both deleted: git has no text diff for it. Mark it resolved to keep it deleted.");
  assert.match(conflictNote({ conflict: null }), /^Conflicted: /);
});

test("running actions: the oldest still running shows busy, so one that ends sooner (an Undo) never clears a commit's", () => {
  let st = runningAfter([], "commit", "start");
  assert.deepEqual(st, { running: ["commit"], busy: "commit" });
  st = runningAfter(st.running, "undo", "start");
  assert.equal(st.busy, "commit");
  st = runningAfter(st.running, "undo", "end");
  assert.deepEqual(st, { running: ["commit"], busy: "commit" });
  // Two of the same key end one at a time; an end with nothing running changes nothing.
  st = runningAfter(runningAfter(st.running, "commit", "start").running, "commit", "end");
  assert.deepEqual(st, { running: ["commit"], busy: "commit" });
  st = runningAfter(st.running, "commit", "end");
  assert.deepEqual(st, { running: [], busy: null });
  assert.deepEqual(runningAfter([], "stage", "end"), { running: [], busy: null });
});

test("API error codes the panel knows get their own toast title; others the action's", () => {
  assert.equal(gitErrorTitle("diff_changed", "Couldn't stage the hunk"), "The file changed since you looked");
  assert.equal(gitErrorTitle("stash_moved", "x"), "The stash list changed");
  assert.equal(gitErrorTitle("checkout_busy", "x"), "A capture is running on this checkout");
  assert.equal(gitErrorTitle("read_only_checkout", "x"), "This checkout is read-only here");
  assert.equal(gitErrorTitle("confirm_required", "x"), "This needs confirming first");
  assert.equal(gitErrorTitle("push_disabled", "x"), "Pushing from the board is off");
  assert.equal(gitErrorTitle("something_else", "Couldn't stash"), "Couldn't stash");
  assert.equal(gitErrorTitle(null, "Couldn't stash"), "Couldn't stash");
});

test("resolve choices: labelled from the status's sides (swapped in a rebase), and the side that deleted the file says so", () => {
  const rebase = { ours: "origin/main", theirs: "my-branch" };
  assert.deepEqual(resolveChoices({ conflict: "both modified" }, rebase), [
    { take: "ours", label: "Keep origin/main", hint: "ours" },
    { take: "theirs", label: "Keep my-branch", hint: "theirs" },
  ]);
  assert.deepEqual(resolveChoices({ conflict: "deleted by them" }, rebase).map((c) => c.hint), ["ours", "deletes the file"]);
  assert.deepEqual(resolveChoices({ conflict: "deleted by us" }, null).map((c) => [c.label, c.hint]), [["Keep ours", "deletes the file"], ["Keep theirs", "theirs"]]);
  assert.deepEqual(resolveChoices({ conflict: "both deleted" }, null).map((c) => c.hint), ["deletes the file", "deletes the file"]);
});
