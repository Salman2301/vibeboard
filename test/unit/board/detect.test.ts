// detectConfig: a Vite app whose index.html is below its package.json is started at that root (vibeboard's own
// repo: `vite` from the root answered 404 for every page), and a Prisma app's install generates the client.
import assert from "node:assert/strict";
import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { dirname, join } from "node:path";
import { test } from "node:test";
import { detectConfig } from "../../../src/board/detect.ts";

function repo(files: Record<string, string>): { root: string; done: () => void } {
  const root = mkdtempSync(join(tmpdir(), "vibeboard-detect-"));
  for (const [path, text] of Object.entries(files)) {
    mkdirSync(dirname(join(root, path)), { recursive: true });
    writeFileSync(join(root, path), text);
  }
  return { root, done: () => rmSync(root, { recursive: true, force: true }) };
}

test("a Vite app with its index.html in a folder below the package.json is started with that root", async () => {
  const r = repo({
    "package.json": JSON.stringify({ name: "tool", devDependencies: { vite: "^8.0.0" } }),
    "pnpm-lock.yaml": "lockfileVersion: '9.0'\n",
    "web/index.html": "<!doctype html>",
    "web/vite.config.ts": "export default {}",
  });
  try {
    const { config } = await detectConfig(r.root, { baseBranch: "main" });
    assert.equal(config.services?.web?.start, "pnpm exec vite web --port ${port} --strictPort");
    assert.equal(config.services?.web?.cwd, undefined);
  } finally {
    r.done();
  }
});

test("a Vite app with its own index.html, or more than one candidate root, is started where its package.json is", async () => {
  const own = repo({ "package.json": JSON.stringify({ devDependencies: { vite: "^8.0.0" } }), "index.html": "<!doctype html>", "web/index.html": "", "web/vite.config.ts": "" });
  const two = repo({ "package.json": JSON.stringify({ devDependencies: { vite: "^8.0.0" } }), "a/index.html": "", "a/vite.config.ts": "", "b/index.html": "", "b/vite.config.ts": "" });
  try {
    assert.equal((await detectConfig(own.root, { baseBranch: "main" })).config.services?.web?.start, "npx vite --port ${port} --strictPort");
    assert.equal((await detectConfig(two.root, { baseBranch: "main" })).config.services?.web?.start, "npx vite --port ${port} --strictPort");
  } finally {
    own.done();
    two.done();
  }
});

test("a Prisma app's worktree install also generates the client", async () => {
  const r = repo({
    "package.json": JSON.stringify({ name: "app", dependencies: { next: "16.0.0", "@prisma/client": "5.14.0" }, devDependencies: { prisma: "5.14.0" } }),
    "package-lock.json": "{}",
    ".npmrc": "ignore-scripts=true\n",
    "prisma/schema.prisma": "generator client { provider = \"prisma-client-js\" }",
  });
  const plain = repo({ "package.json": JSON.stringify({ dependencies: { next: "16.0.0" } }), "package-lock.json": "{}" });
  try {
    assert.equal((await detectConfig(r.root, { baseBranch: "main" })).config.worktree?.install, "npm ci && npx prisma generate");
    assert.equal((await detectConfig(plain.root, { baseBranch: "main" })).config.worktree?.install, "npm ci");
  } finally {
    r.done();
    plain.done();
  }
});
