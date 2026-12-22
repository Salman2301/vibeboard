// Cloning for Add project: what a pasted repository means, where clones go, and the clone itself against a stand-in for
// GitHub: which remote it gets (origin only when the owner can push), how far it is, a second try that reuses it, a second
// ask that joins it, cancelling, and the refusals. Whatever stops a clone, nothing of it is left behind.
import assert from "node:assert/strict";
import { execFileSync } from "node:child_process";
import { mkdirSync, mkdtempSync, readdirSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { after, before, test } from "node:test";
import { cancelClone, cancelClones, cloneRepo, defaultCloneParent, expandHome, readCloneProgress, runningClones, sshUrl } from "../../../src/board/clone.ts";
import { APP_TEMPLATES, parseRepoRef, readAddSource, repoLabel, sameRepo } from "../../../src/shared/templates.ts";
import type { CloneState } from "../../../src/shared/templates.ts";
import { createTempRepo } from "../../helpers/ctx.ts";
import { fakeGitHub } from "../../helpers/git-host.ts";
import type { GitHost } from "../../helpers/git-host.ts";
import { gitIn, identity, isolateGit, rejects } from "../../helpers/git.ts";
import { commitConfigFile } from "../../../src/board/projects.ts";

isolateGit();

let github: GitHost;
const folders: string[] = [];
/** A new empty folder to clone into. */
const into = (): string => {
  const folder = mkdtempSync(join(tmpdir(), "vibeboard-clones-"));
  folders.push(folder);
  return folder;
};
before(async () => {
  github = await fakeGitHub({ mine: ["remix-run"] });
});
after(() => {
  github.cleanup();
  for (const folder of folders) rmSync(folder, { recursive: true, force: true });
});

test("a pasted GitHub page, owner/repo, git URL or clone command all mean the same repository", () => {
  const want = { url: "https://github.com/remix-run/indie-stack.git", name: "indie-stack" };
  assert.deepEqual(parseRepoRef("remix-run/indie-stack"), want);
  assert.deepEqual(parseRepoRef("https://github.com/remix-run/indie-stack"), want);
  assert.deepEqual(parseRepoRef("https://github.com/remix-run/indie-stack.git"), want);
  assert.deepEqual(parseRepoRef("https://github.com/remix-run/indie-stack/tree/main/app"), want);
  assert.deepEqual(parseRepoRef("github.com/remix-run/indie-stack"), want);
  assert.deepEqual(parseRepoRef("  git clone https://github.com/remix-run/indie-stack.git  "), want);
  assert.deepEqual(parseRepoRef("$ git clone --depth 1 -b feat/x https://github.com/remix-run/indie-stack.git my-app"), want, "as a README has it");
  assert.deepEqual(parseRepoRef("gh repo clone remix-run/indie-stack"), want, "as GitHub's Code button has it");
  assert.deepEqual(parseRepoRef("git clone git@github.com:remix-run/indie-stack.git app")?.url, "git@github.com:remix-run/indie-stack.git");
  assert.deepEqual(parseRepoRef("git@github.com:remix-run/indie-stack.git"), { url: "git@github.com:remix-run/indie-stack.git", name: "indie-stack" });
  assert.deepEqual(parseRepoRef("https://gitlab.com/group/sub/app.git"), { url: "https://gitlab.com/group/sub/app.git", name: "app" });
});

test("text that is not a repository, or an option in disguise, is refused", () => {
  for (const bad of ["", "hello world", "--upload-pack=touch /tmp/x", "git clone --upload-pack=x", "ext::sh -c whoami", "https://github.com/onlyowner", "file:///etc", "javascript:alert(1)"]) assert.equal(parseRepoRef(bad), null, bad);
});

test("the page of a repository, or one inside it, is that repository on GitLab, Bitbucket and Codeberg too", () => {
  const url = (text: string) => parseRepoRef(text)?.url;
  assert.equal(url("https://www.github.com/acme/shop/pull/12?tab=files#r1"), "https://github.com/acme/shop.git");
  assert.equal(url("https://gitlab.com/group/sub/app/-/merge_requests/3"), "https://gitlab.com/group/sub/app");
  assert.equal(url("https://bitbucket.org/acme/shop/src/main/"), "https://bitbucket.org/acme/shop.git");
  assert.equal(url("codeberg.org/acme/shop/issues"), "https://codeberg.org/acme/shop.git");
  assert.deepEqual(parseRepoRef("ssh://git@git.acme.dev:2222/team/shop.git"), { url: "ssh://git@git.acme.dev:2222/team/shop.git", name: "shop" });
});

test("Add project's field holds a folder when it starts with / or ~, else a repository", () => {
  assert.deepEqual(readAddSource("~/code/shop"), { kind: "folder", path: "~/code/shop" });
  assert.deepEqual(readAddSource(" '/Users/me/my shop' "), { kind: "folder", path: "/Users/me/my shop" }, "quotes, as Finder's Copy as Pathname and terminals add them");
  assert.deepEqual(readAddSource("acme/shop"), { kind: "repo", url: "https://github.com/acme/shop.git", name: "shop" });
  for (const neither of ["", "   ", "my shop", "github.com/acme", "acme/..", "a/b/c"]) assert.equal(readAddSource(neither), null, neither);
});

test("a repository has one name however its URL is written, and no login in it", () => {
  const forms = ["https://github.com/acme/shop", "https://github.com/acme/shop.git", "http://me:token@GitHub.com/acme/shop/", "git@github.com:acme/shop.git", "ssh://git@github.com:22/acme/shop.git", "github.com/Acme/Shop"];
  for (const form of forms) {
    assert.match(repoLabel(form), /^github\.com\/acme\/shop$/i, form);
    assert.ok(sameRepo(form, forms[0]), form);
  }
  assert.ok(!sameRepo("https://github.com/acme/shop", "https://gitlab.com/acme/shop"));
  assert.ok(!sameRepo("https://github.com/acme/shop", "https://github.com/acme/shop-api"));
  assert.ok(!sameRepo("", ""));
});

test("every template has a clonable GitHub URL and a unique id", () => {
  const ids = new Set(APP_TEMPLATES.map((t) => t.id));
  assert.equal(ids.size, APP_TEMPLATES.length);
  for (const t of APP_TEMPLATES) assert.ok(parseRepoRef(t.repo), t.repo);
});

test("clones go next to most of the owner's projects, never into vibeboard's data folder", () => {
  assert.equal(defaultCloneParent(["/u/work/a", "/u/work/b", "/u/other/c", "/u/.vibeboard/demo/pulse"], "/u/.vibeboard", "/u"), "/u/work");
  assert.equal(defaultCloneParent(["/u/.vibeboard/demo/pulse"], "/u/.vibeboard", "/u"), "/u/vibeboard-apps");
  assert.equal(expandHome("~/x", "/u"), "/u/x");
});

test("a repository is cloned with its remote named upstream, and a second clone of it returns the first", async () => {
  const source = createTempRepo({ "package.json": '{"name":"app"}\n' });
  const parent = mkdtempSync(join(tmpdir(), "vibeboard-clones-"));
  try {
    const first = await cloneRepo(source.root, parent);
    assert.equal(first.existed, false);
    assert.equal(first.root, join(parent, source.root.split("/").pop() as string));
    const remotes = execFileSync("git", ["remote"], { cwd: first.root, encoding: "utf8" }).trim();
    assert.equal(remotes, "upstream", "no origin: vibeboard never pushes to someone else's repo");
    const again = await cloneRepo(source.root, parent);
    assert.equal(again.existed, true);
    assert.equal(again.root, first.root);
  } finally {
    source.cleanup();
    rmSync(parent, { recursive: true, force: true });
  }
});

test("a taken folder, a relative folder or a path that is not a repo is refused before cloning", async () => {
  const source = createTempRepo();
  const parent = mkdtempSync(join(tmpdir(), "vibeboard-clones-"));
  try {
    const name = source.root.split("/").pop() as string;
    mkdirSync(join(parent, name));
    writeFileSync(join(parent, name, "notes.txt"), "mine\n");
    await rejects(cloneRepo(source.root, parent), 409, "clone_exists");
    await rejects(cloneRepo(source.root, "relative/folder"), 400, "bad_parent");
    await rejects(cloneRepo(parent, parent), 400, "bad_repo");
    await rejects(cloneRepo("not a repo", parent), 400, "bad_repo");
  } finally {
    source.cleanup();
    rmSync(parent, { recursive: true, force: true });
  }
});

test("Add project's commit of vibeboard.config.json commits that file alone, and does nothing when it is committed", async () => {
  const repo = createTempRepo();
  try {
    identity(repo.root);
    repo.git("config", "commit.gpgsign", "false");
    repo.write("vibeboard.config.json", '{ "version": 1 }\n');
    repo.write("notes.txt", "mine, not staged\n");
    await commitConfigFile(repo.root);
    assert.equal(repo.git("log", "-1", "--format=%s"), "Add vibeboard config");
    assert.equal(repo.git("show", "--name-only", "--format=", "HEAD"), "vibeboard.config.json");
    assert.equal(repo.git("status", "--porcelain"), "?? notes.txt");
    const head = repo.git("rev-parse", "HEAD");
    await commitConfigFile(repo.root);
    assert.equal(repo.git("rev-parse", "HEAD"), head);
  } finally {
    repo.cleanup();
  }
});

test("the owner's own repository keeps origin; someone else's, and any template, is upstream", async () => {
  const bare = github.repo("mine/shop", { "app.ts": "1\n" });
  github.repo("acme/shop");
  github.repo("remix-run/indie-stack");
  const mine = await cloneRepo("https://github.com/mine/shop", into());
  assert.deepEqual([mine.remote, mine.url, mine.existed], ["origin", "https://github.com/mine/shop.git", false]);
  assert.equal(gitIn(mine.root, "remote", "-v").split("\n").length, 2, "one remote, to fetch and to push");
  assert.equal(gitIn(mine.root, "rev-parse", "--abbrev-ref", "main@{upstream}"), "origin/main", "the branch follows the renamed remote");
  assert.equal(gitIn(mine.root, "status", "--porcelain"), "");
  assert.equal(gitIn(bare, "for-each-ref", "--format=%(refname)"), "refs/heads/main", "asking whether it can push sends nothing");

  const theirs = await cloneRepo("acme/shop", into());
  assert.equal(theirs.remote, "upstream");
  assert.equal(gitIn(theirs.root, "remote"), "upstream");
  // This one could be pushed to (a member of the organisation), but a template is a start for something else.
  assert.equal((await cloneRepo("remix-run/indie-stack", into())).remote, "upstream");
});

test("a private repository whose page was pasted is cloned over SSH when https is refused", async () => {
  github.repo("private/shop");
  const clone = await cloneRepo("https://github.com/private/shop/issues", into());
  assert.deepEqual([clone.url, clone.remote], ["git@github.com:private/shop.git", "origin"]);
  assert.equal(gitIn(clone.root, "remote", "get-url", "origin"), "git@github.com:private/shop.git");
});

test("sshUrl: the hosts that serve every repository both ways, from https only", () => {
  assert.equal(sshUrl("https://github.com/acme/shop.git"), "git@github.com:acme/shop.git");
  assert.equal(sshUrl("https://me@gitlab.com/group/sub/app"), "git@gitlab.com:group/sub/app.git");
  for (const none of ["https://git.acme.dev/team/shop.git", "git@github.com:acme/shop.git", "/Users/me/shop"]) assert.equal(sshUrl(none), null, none);
});

test("a repository that cannot be read says what to check, one without a commit says so, and nothing is left", async () => {
  const parent = into();
  const missing = await rejects(cloneRepo("https://github.com/private/nowhere", parent), 502, "clone_no_access");
  assert.match(missing.message, /^Couldn't read github\.com\/private\/nowhere\. Check the spelling\. .*`gh auth login`/);
  assert.doesNotMatch(missing.message, /fatal|127\.0\.0\.1/, "in plain words, not git's");
  const overSsh = await rejects(cloneRepo("git@github.com:acme/nowhere.git", parent), 502);
  assert.match(overSsh.message, /does not appear to be a git repository/, "git's own words when there is nothing better to say");
  const offline = await rejects(cloneRepo("https://github.com/offline/shop", parent), 502, "clone_offline");
  assert.equal(offline.message, "Couldn't reach github.com. Check your connection, then try again.");
  github.repo("mine/new", null);
  const empty = await rejects(cloneRepo("https://github.com/mine/new", parent), 409, "clone_empty");
  assert.match(empty.message, /^github\.com\/mine\/new has no commits/);
  assert.deepEqual(readdirSync(parent), []);
  assert.deepEqual(runningClones(), []);
});

test("git's progress lines say how far the whole clone is: the download, then the unpacking, then the files", () => {
  const start = "Cloning into '.shop.clone_1'...\nremote: Enumerating objects: 1234, done.\nremote: Counting objects: 100% (200/200), done.\n";
  assert.equal(readCloneProgress(start), null);
  const download = `${start}Receiving objects:  45% (555/1234)\rReceiving objects:  50% (617/1234), 13.20 MiB | 4.10 MiB/s\rReceiving obj`;
  assert.deepEqual(readCloneProgress(download), { stage: "downloading", progress: 0.4, received: Math.round(13.2 * 1024 * 1024) });
  const unpack = `${download}ects: 100% (1234/1234), 20.00 MiB | 4.10 MiB/s, done.\nResolving deltas:  50% (10/20)\r`;
  assert.deepEqual(readCloneProgress(unpack), { stage: "unpacking", progress: 0.8 + 0.5 * 0.12, received: null });
  assert.deepEqual(readCloneProgress(`${unpack}Updating files: 100% (9/9), done.\n`), { stage: "writing", progress: 1, received: null });
});

test("a clone is told about while it runs, and is a folder only once it is whole", async () => {
  github.repo("acme/told", Object.fromEntries(Array.from({ length: 300 }, (_, i) => [`src/${i}.ts`, `export const n = ${i};\n`])));
  const parent = into();
  const told: CloneState[] = [];
  const clone = await cloneRepo("acme/told", parent, {
    onProgress: (state) => {
      told.push(state);
      assert.ok(!readdirSync(parent).includes("told"), "not under its name yet");
    },
  });
  assert.ok(told.length > 0);
  for (const state of told) assert.deepEqual([state.root, state.repo], [join(parent, "told"), "github.com/acme/told"]);
  const steps = told.map((state) => state.progress ?? 0);
  assert.deepEqual(steps, [...steps].sort((a, b) => a - b), "it never goes back");
  assert.deepEqual(readdirSync(parent), ["told"]);
  assert.equal(readdirSync(join(clone.root, "src")).length, 300);
});

test("asking for a clone that is under way waits for that one; another repository can't have its folder", async () => {
  github.repo("acme/joined");
  github.repo("mine/joined");
  const parent = into();
  const first = cloneRepo("https://github.com/acme/joined", parent);
  assert.deepEqual(runningClones(), [{ root: join(parent, "joined"), repo: "github.com/acme/joined", stage: "starting", progress: null, received: null }]);
  const [one, two] = await Promise.all([first, cloneRepo("git@github.com:acme/joined.git", parent), rejects(cloneRepo("mine/joined", parent), 409, "clone_exists")]);
  assert.deepEqual(two, one, "one clone, two answers");
  assert.equal(one.existed, false);
  assert.deepEqual(runningClones(), []);
  // It is there now: the same repository under any of its URLs, and still nobody else's.
  assert.deepEqual(await cloneRepo("git@github.com:acme/joined.git", parent), { root: one.root, url: "git@github.com:acme/joined.git", existed: true, remote: "upstream" });
  await rejects(cloneRepo("mine/joined", parent), 409, "clone_exists");
});

test("a cancelled clone stops git, tells everyone who waited, and leaves nothing", async () => {
  const parent = into();
  assert.equal(cancelClone("slow/shop", parent), false, "nothing to cancel yet");
  const waiting = [cloneRepo("slow/shop", parent), cloneRepo("slow/shop", parent)].map((clone) => rejects(clone, 409, "clone_cancelled"));
  await github.reached;
  assert.equal(readdirSync(parent).length, 1, "git writes into a hidden folder");
  assert.equal(cancelClone("https://github.com/slow/shop", parent), true);
  await Promise.all(waiting);
  assert.deepEqual(readdirSync(parent), []);
  assert.deepEqual(runningClones(), []);
  assert.equal(cancelClone("slow/shop", parent), false);
});

test("closing the daemon stops every clone under way", async () => {
  const parents = [into(), into()];
  const waiting = parents.map((parent) => rejects(cloneRepo("slow/shop", parent), 409, "clone_cancelled"));
  while (parents.some((parent) => readdirSync(parent).length === 0)) await new Promise((resolve) => setTimeout(resolve, 10));
  await cancelClones();
  assert.deepEqual(parents.flatMap((parent) => readdirSync(parent)), []);
  await Promise.all(waiting);
});
