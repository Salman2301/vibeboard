import assert from "node:assert/strict";
import { realpathSync } from "node:fs";
import { join } from "node:path";
import { test } from "node:test";
import { createTempRepo, createTestCtx, solidPng } from "../helpers/ctx.ts";

test("test ctx opens the schema and repos commit", () => {
  const ctx = createTestCtx();
  const tables = ctx.db.prepare("select name from sqlite_master where type='table'").all() as { name: string }[];
  assert.ok(tables.some((t) => t.name === "shots"));
  ctx.cleanup();
  const repo = createTempRepo();
  assert.match(repo.git("rev-parse", "HEAD"), /^[0-9a-f]{40}$/);
  repo.cleanup();
  const png = solidPng(4, 3, [255, 0, 0, 255]);
  assert.equal(png.readUInt32BE(16), 4);
});

test("createTempRepo ignores inherited repo overrides (a suite run from a git hook): the repo and its commit are its own", () => {
  const other = createTempRepo();
  const keys = ["GIT_DIR", "GIT_WORK_TREE", "GIT_INDEX_FILE", "GIT_COMMON_DIR"] as const;
  const saved = keys.map((k) => process.env[k]);
  const restore = () => keys.forEach((k, i) => (saved[i] === undefined ? delete process.env[k] : (process.env[k] = saved[i])));
  let repo: ReturnType<typeof createTempRepo> | null = null;
  try {
    const head = other.git("rev-parse", "HEAD");
    const gitDir = join(other.root, ".git");
    Object.assign(process.env, { GIT_DIR: gitDir, GIT_WORK_TREE: other.root, GIT_INDEX_FILE: join(gitDir, "index"), GIT_COMMON_DIR: gitDir });
    repo = createTempRepo({ "own.txt": "own\n" });
    assert.equal(repo.git("rev-parse", "--show-toplevel"), realpathSync(repo.root));
    assert.equal(repo.git("ls-files"), "own.txt");
    restore();
    assert.equal(other.git("rev-parse", "HEAD"), head);
    assert.equal(other.git("ls-files"), "README.md");
  } finally {
    restore();
    repo?.cleanup();
    other.cleanup();
  }
});
