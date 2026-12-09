// Home's "Try the demo project": the bundled demo app (examples/demo-web) becomes a git repo with one commit
// under <home>/demo/pulse, once; without the demo in the install it is a 404 that says so.
import assert from "node:assert/strict";
import { existsSync, mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { after, test } from "node:test";
import { DEMO_SOURCE, demoRoot, ensureDemoRepo } from "../../../src/board/demo.ts";
import { gitIn, isolateGit } from "../../helpers/git.ts";

isolateGit();

const dirs: string[] = [];
after(() => dirs.forEach((d) => rmSync(d, { recursive: true, force: true })));
const temp = (): string => {
  const d = mkdtempSync(join(tmpdir(), "vb-demo-"));
  dirs.push(d);
  return d;
};

test("the bundled demo app is in the repo, with its config", () => {
  assert.ok(existsSync(join(DEMO_SOURCE, "vibeboard.config.json")));
});

test("copies the demo app without node_modules or test output and commits it once", async () => {
  const source = temp();
  writeFileSync(join(source, "vibeboard.config.json"), '{"version":1}\n');
  mkdirSync(join(source, "e2e"));
  writeFileSync(join(source, "e2e", "home.spec.ts"), "// flow\n");
  for (const skipped of ["node_modules", "test-results", "playwright-report"]) {
    mkdirSync(join(source, skipped));
    writeFileSync(join(source, skipped, "x.txt"), "x");
  }
  const home = temp();

  const root = await ensureDemoRepo(home, source);
  assert.equal(root, demoRoot(home));
  assert.deepEqual(gitIn(root, "ls-files").split("\n").sort(), ["e2e/home.spec.ts", "vibeboard.config.json"]);
  assert.equal(gitIn(root, "rev-list", "--count", "HEAD"), "1");
  assert.equal(gitIn(root, "branch", "--show-current"), "main");
  assert.equal(gitIn(root, "status", "--porcelain"), "", "node_modules and test output are not left as untracked files");

  // A second call keeps the repo as it is (the user's changes and commits on the demo included).
  writeFileSync(join(root, "vibeboard.config.json"), '{"version":1,"edited":true}\n');
  assert.equal(await ensureDemoRepo(home, source), root);
  assert.match(readFileSync(join(root, "vibeboard.config.json"), "utf8"), /edited/);
});

test("a half-made demo folder without .git is made again", async () => {
  const source = temp();
  writeFileSync(join(source, "vibeboard.config.json"), "{}\n");
  const home = temp();
  mkdirSync(demoRoot(home), { recursive: true });
  writeFileSync(join(demoRoot(home), "leftover.txt"), "x");
  const root = await ensureDemoRepo(home, source);
  assert.equal(gitIn(root, "ls-files"), "vibeboard.config.json");
  assert.ok(!existsSync(join(root, "leftover.txt")));
});

test("without the demo app in the install: 404 no_demo", async () => {
  await assert.rejects(ensureDemoRepo(temp(), join(temp(), "missing")), (e: Error & { status?: number; code?: string }) => e.status === 404 && e.code === "no_demo");
});
