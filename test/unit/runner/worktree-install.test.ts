// A warm checkout installs again when what the install depends on changes, not only its lockfile: a real
// capture kept failing on an ungenerated Prisma client because a fixed install command never ran there.
import assert from "node:assert/strict";
import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { test } from "node:test";
import { openDb } from "../../../src/core/db.ts";
import type { ProcessAdapter } from "../../../src/runner/procs.ts";
import { WorktreeSetup } from "../../../src/runner/worktree.ts";
import type { VibeBoardConfig } from "../../../src/shared/config.ts";

function setup(): { root: string; checkout: string; installs: string[]; worktree: WorktreeSetup; done: () => void } {
  const root = mkdtempSync(join(tmpdir(), "vibeboard-install-"));
  const main = join(root, "main");
  const checkout = join(root, "warm");
  mkdirSync(main, { recursive: true });
  mkdirSync(join(checkout, "node_modules"), { recursive: true });
  writeFileSync(join(checkout, "package-lock.json"), '{"lockfileVersion":3}');
  writeFileSync(join(checkout, "package.json"), JSON.stringify({ name: "app", version: "1.0.0", scripts: { dev: "next dev" }, dependencies: { next: "16.0.0" } }));
  const db = openDb(join(root, "home"));
  const installs: string[] = [];
  const procs: ProcessAdapter = {
    exec: async (_file, args) => {
      installs.push(args[1]);
      return { code: 0, signal: null, stdout: "", stderr: "", timedOut: false, error: null };
    },
    spawn: () => ({ pid: 1, done: new Promise(() => {}) }),
    alive: () => false,
    killGroup: () => {},
    kill: () => {},
  };
  const worktree = new WorktreeSetup(db, procs, join(root, "nvm"));
  return { root: main, checkout, installs, worktree, done: () => (db.close(), rmSync(root, { recursive: true, force: true })) };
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
