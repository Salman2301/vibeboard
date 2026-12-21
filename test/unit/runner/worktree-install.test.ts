// A warm checkout installs again when what the install depends on changes, not only its lockfile: a real
// capture kept failing on an ungenerated Prisma client because a fixed install command never ran there.
import assert from "node:assert/strict";
import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { test } from "node:test";
import { openDb } from "../../../src/core/db.ts";
import type { ProcessAdapter } from "../../../src/runner/procs.ts";
import { depsDirOf, ensureCheckoutDeps, installKey, missingDepsDir, outputTail, WorktreeSetup } from "../../../src/runner/worktree.ts";
import type { VibeBoardConfig } from "../../../src/shared/config.ts";

function setup(): { root: string; checkout: string; installs: string[]; envs: Record<string, string | undefined>[]; worktree: WorktreeSetup; done: () => void } {
  const root = mkdtempSync(join(tmpdir(), "vibeboard-install-"));
  const main = join(root, "main");
  const checkout = join(root, "warm");
  mkdirSync(main, { recursive: true });
  mkdirSync(join(checkout, "node_modules"), { recursive: true });
  writeFileSync(join(checkout, "package-lock.json"), '{"lockfileVersion":3}');
  writeFileSync(join(checkout, "package.json"), JSON.stringify({ name: "app", version: "1.0.0", scripts: { dev: "next dev" }, dependencies: { next: "16.0.0" } }));
  const db = openDb(join(root, "home"));
  const installs: string[] = [];
  const envs: Record<string, string | undefined>[] = [];
  const procs: ProcessAdapter = {
    exec: async (_file, args, opts) => {
      installs.push(args[1]);
      envs.push((opts as { env?: Record<string, string | undefined> } | undefined)?.env ?? {});
      return { code: 0, signal: null, stdout: "", stderr: "", timedOut: false, error: null };
    },
    spawn: () => ({ pid: 1, done: new Promise(() => {}) }),
    alive: () => false,
    killGroup: () => {},
    kill: () => {},
  };
  const worktree = new WorktreeSetup(db, procs, join(root, "nvm"));
  return { root: main, checkout, installs, envs, worktree, done: () => (db.close(), rmSync(root, { recursive: true, force: true })) };
}

const config = (install: string): VibeBoardConfig => ({ version: 1, name: "app", baseBranch: "main", apps: {}, worktree: { install } }) as VibeBoardConfig;

test("a warm checkout installs again when the install command, the dependencies in package.json or .npmrc change", async () => {
  const s = setup();
  const ensure = (install: string) => s.worktree.ensure({ mainRoot: s.root, checkout: s.checkout, config: config(install), log: () => {} });
  try {
    assert.equal((await ensure("npm ci")).installed, true, "no record yet: installs");
    assert.equal((await ensure("npm ci")).installed, false, "nothing changed");

    assert.equal((await ensure("npm ci && npx prisma generate")).installed, true, "the install command changed");
    assert.equal((await ensure("npm ci && npx prisma generate")).installed, false);

    // A script the install does not run is no reason to install again.
    writeFileSync(join(s.checkout, "package.json"), JSON.stringify({ name: "app", version: "1.0.1", scripts: { dev: "next dev --turbo" }, dependencies: { next: "16.0.0" } }));
    assert.equal((await ensure("npm ci && npx prisma generate")).installed, false);

    writeFileSync(join(s.checkout, "package.json"), JSON.stringify({ name: "app", scripts: { dev: "next dev", postinstall: "prisma generate" }, dependencies: { next: "16.0.0" } }));
    assert.equal((await ensure("npm ci && npx prisma generate")).installed, true, "a postinstall script was added");

    writeFileSync(join(s.checkout, "package.json"), JSON.stringify({ name: "app", scripts: { dev: "next dev", postinstall: "prisma generate" }, dependencies: { next: "16.0.0", "@prisma/client": "5.14.0" } }));
    assert.equal((await ensure("npm ci && npx prisma generate")).installed, true, "a dependency was added");

    writeFileSync(join(s.checkout, ".npmrc"), "ignore-scripts=true\n");
    assert.equal((await ensure("npm ci && npx prisma generate")).installed, true, ".npmrc changed");

    writeFileSync(join(s.checkout, "package-lock.json"), '{"lockfileVersion":3,"packages":{}}');
    assert.equal((await ensure("npm ci && npx prisma generate")).installed, true, "the lockfile changed");
    assert.equal((await ensure("npm ci && npx prisma generate")).installed, false);
    assert.equal(s.installs.length, 6);
    // A new model in the schema: the generated client must be rebuilt.
    mkdirSync(join(s.checkout, "prisma"), { recursive: true });
    writeFileSync(join(s.checkout, "prisma", "schema.prisma"), "model A { id Int @id }");
    assert.equal((await ensure("npm ci && npx prisma generate")).installed, true, "the Prisma schema appeared");
    writeFileSync(join(s.checkout, "prisma", "schema.prisma"), "model A { id Int @id }\nmodel B { id Int @id }");
    assert.equal((await ensure("npm ci && npx prisma generate")).installed, true, "the Prisma schema changed");
    assert.equal((await ensure("npm ci && npx prisma generate")).installed, false);
    writeFileSync(join(s.checkout, "prisma", "schema.prisma"), "model C { id Int @id }");
    assert.equal((await ensure("npm ci")).installed, true, "the install command changed");
    writeFileSync(join(s.checkout, "prisma", "schema.prisma"), "model D { id Int @id }");
    assert.equal((await ensure("npm ci")).installed, false, "no prisma in the install: the schema does not matter");
  } finally {
    s.done();
  }
});

test("the install lets pnpm run dependencies' build scripts (pnpm 11 fails on them otherwise)", async () => {
  const s = setup();
  try {
    await s.worktree.ensure({ mainRoot: s.root, checkout: s.checkout, config: config("npm ci"), log: () => {} });
    assert.equal(s.envs[0]?.npm_config_dangerously_allow_all_builds, undefined, "an npm checkout: npm would warn about it");
    s.envs.length = 0;
    writeFileSync(join(s.checkout, "pnpm-lock.yaml"), "lockfileVersion: '9.0'\n");
    await s.worktree.ensure({ mainRoot: s.root, checkout: s.checkout, config: config("pnpm install --frozen-lockfile"), log: () => {} });
    assert.equal(s.envs[0]?.pnpm_config_dangerously_allow_all_builds, "true");
    assert.equal(s.envs[0]?.npm_config_dangerously_allow_all_builds, "true");
    assert.equal(s.envs[0]?.CI, "1");
  } finally {
    s.done();
  }
});

function depsProcs(opts: { ignored: boolean; installCode?: number; output?: string }) {
  const calls: string[] = [];
  const procs: ProcessAdapter = {
    exec: async (file, args) => {
      calls.push(file === "git" ? `git ${args.join(" ")}` : args[1]);
      if (file === "git") return { code: opts.ignored ? 0 : 1, signal: null, stdout: "", stderr: "", timedOut: false, error: null };
      return { code: opts.installCode ?? 0, signal: null, stdout: opts.output ?? "", stderr: "", timedOut: false, error: null };
    },
    spawn: () => ({ pid: 1, done: new Promise(() => {}) }),
    alive: () => false,
    killGroup: () => {},
    kill: () => {},
  };
  return { calls, procs };
}

test("the owner's fresh clone gets its dependencies installed only when node_modules is missing and gitignored", async () => {
  const dir = mkdtempSync(join(tmpdir(), "vibeboard-deps-"));
  try {
    writeFileSync(join(dir, "package.json"), "{}");
    const ignored = depsProcs({ ignored: true });
    assert.equal(await ensureCheckoutDeps({ checkout: dir, config: config("npm ci"), procs: ignored.procs }), true);
    assert.deepEqual(ignored.calls, ["git check-ignore -q node_modules", "npm ci"]);

    const tracked = depsProcs({ ignored: false });
    assert.equal(await ensureCheckoutDeps({ checkout: dir, config: config("npm ci"), procs: tracked.procs }), false, "node_modules is not ignored: nothing is written");
    assert.deepEqual(tracked.calls, ["git check-ignore -q node_modules"]);

    const noInstall = depsProcs({ ignored: true });
    assert.equal(await ensureCheckoutDeps({ checkout: dir, config: { ...config("x"), worktree: {} } as VibeBoardConfig, procs: noInstall.procs }), false);
    assert.deepEqual(noInstall.calls, []);

    mkdirSync(join(dir, "node_modules"));
    const partial = depsProcs({ ignored: true });
    await ensureCheckoutDeps({ checkout: dir, config: config("npm ci"), procs: partial.procs });
    assert.ok(partial.calls.some((c) => c.includes("npm ci")), "an install cut off half way (no .package-lock.json, no .bin) installs again");
    writeFileSync(join(dir, "node_modules", ".package-lock.json"), "{}");
    const present = depsProcs({ ignored: true });
    assert.equal(await ensureCheckoutDeps({ checkout: dir, config: config("npm ci"), procs: present.procs }), false, "already installed");
    assert.deepEqual(present.calls, []);
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
});

test("a failed install names the checkout and shows the last lines it printed", async () => {
  const dir = mkdtempSync(join(tmpdir(), "vibeboard-deps-"));
  try {
    writeFileSync(join(dir, "package.json"), "{}");
    const output = ["one", "two", "", "three", "four", "five", "ERR_PNPM_LOCKFILE_BREAKING_CHANGE  Lockfile is too old"].join("\n");
    const { procs } = depsProcs({ ignored: true, installCode: 1, output });
    await assert.rejects(ensureCheckoutDeps({ checkout: dir, config: config("pnpm install --frozen-lockfile"), procs }), (err: Error) => {
      assert.match(err.message, new RegExp(`^installing dependencies in ${dir} failed: \`pnpm install --frozen-lockfile\` exited 1: two\nthree`));
      assert.match(err.message, /ERR_PNPM_LOCKFILE_BREAKING_CHANGE/);
      assert.doesNotMatch(err.message, /one/);
      return true;
    });
    assert.equal(outputTail({ stdout: "", stderr: "" }), "");
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
});

test("a Python checkout counts its virtualenv as installed, and installs again when its requirements change", async () => {
  const dir = mkdtempSync(join(tmpdir(), "vibeboard-py-"));
  try {
    writeFileSync(join(dir, "requirements.txt"), "django==6.1\n");
    const install = "test -x .venv/bin/python || python3 -m venv .venv; .venv/bin/pip install -r requirements.txt";
    assert.equal(missingDepsDir(dir, install), ".venv", "a fresh clone has no virtualenv");
    assert.equal(missingDepsDir(dir, "pip install -r requirements.txt"), null, "a system pip install leaves nothing to look for");
    mkdirSync(join(dir, ".venv"));
    assert.equal(depsDirOf(dir), ".venv");
    assert.equal(missingDepsDir(dir, install), null);
    const before = await installKey(dir, install, null);
    writeFileSync(join(dir, "requirements.txt"), "django==6.1\npsycopg==3.2\n");
    assert.notEqual(await installKey(dir, install, null), before);
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
});

test("a Node checkout's install key ignores Python files it does not have", async () => {
  const dir = mkdtempSync(join(tmpdir(), "vibeboard-node-"));
  try {
    writeFileSync(join(dir, "package.json"), "{}");
    const a = await installKey(dir, "npm ci", null);
    assert.equal(await installKey(dir, "npm ci", null), a);
    assert.equal(missingDepsDir(dir, "npm ci"), "node_modules");
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
});
