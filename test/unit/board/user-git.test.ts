// userGit (git run for an explicit owner action) and gitOutput: hooks see the owner's environment (no C locale,
// no optional-locks override, GIT_EDITOR=true), git's refusals are results, signing follows the repo's config,
// inherited repo overrides are dropped, a timeout stops git and its hooks (git removes its lock files), and a hook's
// background job neither holds a run past git's exit nor gets killed. runGit keeps its own environment.
import assert from "node:assert/strict";
import { existsSync, mkdtempSync, readFileSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { test } from "node:test";
import { gitOutput, runGit, userGit } from "../../../src/board/git.ts";
import { createTempRepo } from "../../helpers/ctx.ts";
import { failingHook, gitIn, identity, isolateGit, signingKey, writeHook } from "../../helpers/git.ts";

isolateGit();

/** Run `fn` with these process.env entries set (undefined: removed), then put them back. */
async function withEnv<T>(vars: Record<string, string | undefined>, fn: () => Promise<T>): Promise<T> {
  const saved = Object.fromEntries(Object.keys(vars).map((k) => [k, process.env[k]]));
  const apply = (v: Record<string, string | undefined>) => {
    for (const [k, value] of Object.entries(v)) {
      if (value === undefined) delete process.env[k];
      else process.env[k] = value;
    }
  };
  apply(vars);
  try {
    return await fn();
  } finally {
    apply(saved);
  }
}

/** The pid a hook wrote to `file`. */
const pidIn = (file: string): number => Number(readFileSync(file, "utf8").trim());

const alive = (pid: number): boolean => {
  try {
    process.kill(pid, 0);
    return true;
  } catch {
    return false;
  }
};

/** Whether `pid` ends within a second (a killed orphan is reaped by init shortly after). */
async function ends(pid: number): Promise<boolean> {
  for (let i = 0; i < 20; i++) {
    if (!alive(pid)) return true;
    await new Promise((r) => setTimeout(r, 50));
  }
  return false;
}

const ENV_HOOK = 'echo "editor=${GIT_EDITOR-unset} lc_all=${LC_ALL-unset} locks=${GIT_OPTIONAL_LOCKS-unset} prompt=${GIT_TERMINAL_PROMPT-unset}"';

test("hooks run by userGit see GIT_EDITOR=true and no LC_ALL or optional-locks override; runGit's see its C locale", async () => {
  const repo = createTempRepo();
  try {
    // post-checkout: git sets GIT_EDITOR=: itself for commit hooks, not for this one.
    writeHook(repo.root, "post-checkout", ENV_HOOK);
    await withEnv({ LC_ALL: undefined, GIT_OPTIONAL_LOCKS: undefined, GIT_EDITOR: undefined }, async () => {
      const owner = await userGit(repo.root, ["switch", "-c", "owner"]);
      assert.equal(owner.code, 0, owner.stderr);
      assert.match(gitOutput(owner), /editor=true lc_all=unset locks=unset prompt=0/);
      const own = await runGit(repo.root, ["switch", "-c", "vibeboard"]);
      assert.equal(own.code, 0, own.stderr);
      assert.match(gitOutput(own), /editor=unset lc_all=C locks=0 prompt=0/);
    });
    // The daemon's own locale goes through, as a terminal's would.
    await withEnv({ LC_ALL: "en_US.UTF-8" }, async () => {
      assert.match(gitOutput(await userGit(repo.root, ["switch", "-c", "utf8"])), /lc_all=en_US\.UTF-8/);
    });
    assert.equal((await userGit(repo.root, ["var", "GIT_EDITOR"])).stdout.trim(), "true");
  } finally {
    repo.cleanup();
  }
});

test("userGit never waits on an editor, and a refusal or a failing hook is a result with its output, not a rejection", async () => {
  const repo = createTempRepo({ "a.txt": "a\n" });
  try {
    identity(repo.root);
    const head = gitIn(repo.root, "rev-parse", "HEAD");
    repo.write("a.txt", "b\n");
    gitIn(repo.root, "add", "a.txt");
    // No message and an editor that returns at once: git aborts instead of hanging.
    const noMessage = await userGit(repo.root, ["commit"]);
    assert.equal(noMessage.code, 1);
    assert.match(gitOutput(noMessage), /empty commit message/);

    failingHook(repo.root, "pre-commit", "lint failed: src/a.ts\n  2 problems");
    const hooked = await userGit(repo.root, ["commit", "-F", "-"], { input: "Change a\n" });
    assert.equal(hooked.code, 1);
    assert.equal(gitOutput(hooked), "lint failed: src/a.ts\n  2 problems");
    assert.equal(gitIn(repo.root, "rev-parse", "HEAD"), head);

    rmSync(join(gitIn(repo.root, "rev-parse", "--path-format=absolute", "--git-path", "hooks"), "pre-commit"));
    const ok = await userGit(repo.root, ["commit", "-F", "-"], { input: "Change a\n\nWith a body.\n" });
    assert.equal(ok.code, 0, ok.stderr);
    assert.equal(gitIn(repo.root, "log", "-1", "--format=%B"), "Change a\n\nWith a body.");
    // A git that cannot run its command still resolves.
    const bad = await userGit(repo.root, ["switch", "no-such-branch"]);
    assert.notEqual(bad.code, 0);
    assert.match(gitOutput(bad), /no-such-branch/);
  } finally {
    repo.cleanup();
  }
});

test("userGit leaves signing to the repo's config: an SSH-signed commit with a temp key", async () => {
  const repo = createTempRepo({ "a.txt": "a\n" });
  const keys = mkdtempSync(join(tmpdir(), "vibeboard-key-"));
  try {
    identity(repo.root);
    const key = signingKey(keys);
    gitIn(repo.root, "config", "gpg.format", "ssh");
    gitIn(repo.root, "config", "user.signingkey", key);
    gitIn(repo.root, "config", "commit.gpgsign", "true");
    repo.write("a.txt", "signed\n");
    gitIn(repo.root, "add", "a.txt");
    const r = await userGit(repo.root, ["commit", "-F", "-"], { input: "Signed change\n" });
    assert.equal(r.code, 0, r.stderr);
    assert.match(gitIn(repo.root, "cat-file", "-p", "HEAD"), /-----BEGIN SSH SIGNATURE-----/);
  } finally {
    rmSync(keys, { recursive: true, force: true });
    repo.cleanup();
  }
});

test("userGit and runGit drop inherited GIT_DIR and GIT_WORK_TREE: git runs in the checkout it was given", async () => {
  const repo = createTempRepo();
  const other = createTempRepo();
  try {
    await withEnv({ GIT_DIR: join(other.root, ".git"), GIT_WORK_TREE: other.root, GIT_INDEX_FILE: join(other.root, ".git", "index") }, async () => {
      const top = gitIn(repo.root, "rev-parse", "--show-toplevel");
      for (const run of [userGit, runGit]) assert.equal((await run(repo.root, ["rev-parse", "--show-toplevel"])).stdout.trim(), top);
    });
  } finally {
    repo.cleanup();
    other.cleanup();
  }
});

test("past its timeout git and its hooks are stopped: userGit and runGit settle with code -1 and a note", async () => {
  const repo = createTempRepo();
  try {
    const pidFile = join(repo.root, ".git", "hook.pid");
    // The hook waits on a child of its own: the whole process group goes, not git alone.
    writeHook(repo.root, "post-checkout", `sleep 4 &\necho $! > '${pidFile}'\nwait`);
    for (const [run, branch] of [[userGit, "slow-owner"], [runGit, "slow-own"]] as const) {
      rmSync(pidFile, { force: true });
      const started = Date.now();
      // Past the time git needs to start the hook (over 300 ms on a loaded machine), well before the hook ends.
      const r = await run(repo.root, ["switch", "-c", branch], { timeoutMs: 1000 });
      assert.ok(Date.now() - started < 3000, `took ${Date.now() - started} ms`);
      assert.equal(r.code, -1);
      assert.match(r.stderr, /git switch was stopped after 1 s\.\n$/);
      assert.ok(await ends(pidIn(pidFile)), "the hook's sleep outlived the timeout");
    }
  } finally {
    repo.cleanup();
  }
});

test("a commit stopped past its timeout leaves no index.lock behind: git gets SIGTERM, not SIGKILL", async () => {
  const repo = createTempRepo({ "a.txt": "a\n" });
  try {
    identity(repo.root);
    const head = gitIn(repo.root, "rev-parse", "HEAD");
    writeHook(repo.root, "pre-commit", "sleep 4");
    repo.write("a.txt", "b\n");
    const r = await userGit(repo.root, ["commit", "-a", "-F", "-"], { input: "Change a\n", timeoutMs: 300 });
    assert.equal(r.code, -1);
    assert.match(r.stderr, /git commit was stopped/);
    assert.equal(existsSync(join(repo.root, ".git", "index.lock")), false);
    assert.equal(gitIn(repo.root, "rev-parse", "HEAD"), head);
    // The checkout takes the next write.
    rmSync(join(repo.root, ".git", "hooks", "pre-commit"));
    const next = await userGit(repo.root, ["commit", "-a", "-F", "-"], { input: "Change a\n" });
    assert.equal(next.code, 0, next.stderr);
  } finally {
    repo.cleanup();
  }
});

test("a hook's background job holding git's pipes: the run settles once git exits, with git's code and no stop note, and the job keeps running", async () => {
  const repo = createTempRepo();
  const pidFile = join(repo.root, ".git", "job.pid");
  try {
    // `npm install &` in a post-checkout hook: git returns at once, the job keeps its stdout and stderr.
    writeHook(repo.root, "post-checkout", `echo started\nsleep 5 &\necho $! > '${pidFile}'`);
    const started = Date.now();
    const r = await userGit(repo.root, ["switch", "-c", "x"], { timeoutMs: 1000 });
    assert.ok(Date.now() - started < 3000, `took ${Date.now() - started} ms`);
    assert.equal(r.code, 0, r.stderr);
    assert.equal(gitOutput(r), "Switched to a new branch 'x'\nstarted");
    // Past the timeout now, but git ended before it: nothing is stopped.
    await new Promise((resolve) => setTimeout(resolve, 1200));
    assert.ok(alive(pidIn(pidFile)), "the owner's background job was killed");
  } finally {
    if (existsSync(pidFile)) {
      try {
        process.kill(pidIn(pidFile), "SIGKILL");
      } catch {
        // Ended already.
      }
    }
    repo.cleanup();
  }
});

test("gitOutput joins stdout and stderr, trimmed, and cuts long output with a marker", () => {
  assert.equal(gitOutput({ code: 1, stdout: "\n[main 1a2b3c4] Subject\n", stderr: "hook: warn\n" }), "[main 1a2b3c4] Subject\nhook: warn");
  assert.equal(gitOutput({ code: 0, stdout: "", stderr: "" }), "");
  assert.equal(gitOutput({ code: 1, stdout: "", stderr: "  only stderr \n" }), "only stderr");
  // Cut, stderr (git's refusal, a hook's failure) stays whole when it fits, and keeps its end when it does not.
  assert.equal(gitOutput({ code: 1, stdout: "x".repeat(100), stderr: "fatal: refused" }, 40), `${"x".repeat(26)}\n… (cut)\nfatal: refused`);
  assert.equal(
    gitOutput({ code: 1, stdout: "o".repeat(100), stderr: `${"e".repeat(100)}\nfatal: refused` }, 40),
    `${"o".repeat(20)}\n… (cut)\n… (cut)\neeeee\nfatal: refused`,
  );
  assert.equal(gitOutput({ code: 1, stdout: "", stderr: `${"e".repeat(100)}\nend` }, 40), `… (cut)\n${"e".repeat(36)}\nend`);
  assert.equal(gitOutput({ code: 1, stdout: "y".repeat(64 * 1024 + 10), stderr: "" }).length, 64 * 1024 + "\n… (cut)".length);
});
