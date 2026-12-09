// Submodules in the inputs key (docs/plans/git-and-code.md, decision 10): reachesInside / coversPath / pathMatcher,
// then on temp repos with a real submodule: a submodule commit (the gitlink) and edits inside it move the key and mark
// the state dirty; inputsKeyAt a commit equals the clean working key; repos without submodules under the inputs keep
// byte-identical keys; affectedScreens and staleBecause name the submodule; a recapture after a bump is a new version;
// the watcher's poll of those submodules' HEADs sees a commit inside one.
import assert from "node:assert/strict";
import { execFileSync } from "node:child_process";
import { mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { test } from "node:test";
import { coversPath, matchesAny, pathMatcher, reachesInside, toPathspecs } from "../../../src/board/globs.ts";
import { pollSubmoduleHeads } from "../../../src/board/watcher.ts";
import { sha256 } from "../../../src/core/util.ts";
import type { AppConfig, VibeBoardConfig } from "../../../src/shared/config.ts";
import { BOARD_CONFIG, createBoardFixture, type BoardFixture } from "../../helpers/board.ts";
import { solidPng } from "../../helpers/ctx.ts";
import { addSubmodule, gitIn, isolateGit } from "../../helpers/git.ts";

isolateGit();

const EMPTY_TREE = "4b825dc642cb6eb9a060e54bf8d69288fbee4904";
const RED: [number, number, number, number] = [220, 30, 30, 255];
const BLUE: [number, number, number, number] = [30, 30, 220, 255];
const FLOW = { path: "e2e/orders.spec.ts", app: "web", name: "Orders", watch: [], roles: [], screens: [{ name: "orders", screenId: "orders", via: null }] };

/** BOARD_CONFIG with other inputs for the web app. */
function withInputs(inputs: string[]): VibeBoardConfig {
  const config = structuredClone(BOARD_CONFIG);
  (config.apps.web as AppConfig).inputs = inputs;
  return config;
}

/** The inputs key as it was before submodules counted: the diff-tree listing and the env part, nothing else. */
function legacyKey(root: string, tree: string, inputs: string[]): string {
  const specs = toPathspecs(inputs);
  const env = { ...process.env, GIT_CONFIG_GLOBAL: "/dev/null", GIT_CONFIG_NOSYSTEM: "1" };
  const listing = specs.length ? execFileSync("git", ["diff-tree", "-r", "--no-renames", "-z", EMPTY_TREE, tree, "--", ...specs], { cwd: root, encoding: "utf8", env }) : "";
  return sha256(`${listing}\0env\0`);
}

function pngFile(rgba: [number, number, number, number]): string {
  const path = join(mkdtempSync(join(tmpdir(), "vibeboard-png-")), "shot.png");
  writeFileSync(path, solidPng(8, 8, rgba));
  return path;
}

async function capture(fx: BoardFixture, rgba: [number, number, number, number]) {
  return fx.board.ingest({ projectId: fx.project.id, runId: "run_1", app: "web", flowId: FLOW.path, git: await fx.git.state(fx.project.id), trigger: "manual", taskId: null, tainted: false, files: [{ name: "orders", path: pngFile(rgba) }] });
}

/** A repo whose web app reads `inputs`, with a submodule at libs/ui (one commit: button.tsx). */
async function withSubmodule(inputs: string[]) {
  const fx = await createBoardFixture({}, withInputs(inputs));
  const added = addSubmodule(fx.repo.root, "libs/ui", { "button.tsx": "export const Button = 1;\n" });
  const sub = join(fx.project.root, "libs/ui");
  const inSub = (...args: string[]) => gitIn(sub, ...args);
  return {
    fx,
    sub,
    inSub,
    commitInSub: (content: string) => {
      writeFileSync(join(sub, "button.tsx"), content);
      inSub("commit", "-q", "-am", "change the button");
    },
    cleanup: () => {
      fx.cleanup();
      added.cleanup();
    },
  };
}

// ------------------------------------------------------------------ globs

test("reachesInside: a glob that can match something under the folder, ** standing for any number of segments", () => {
  for (const glob of ["libs/ui/**", "libs/**", "**/*.tsx", "libs", "libs/ui", "**", "libs/u*/x/**", "**/ui/**", "libs/*/src/**"]) assert.ok(reachesInside("libs/ui", glob), glob);
  for (const glob of ["src/**", "libs/web/**", "lib/**", "libs/uix/**", "*.tsx", "ui/**"]) assert.ok(!reachesInside("libs/ui", glob), glob);
  assert.ok(reachesInside("vendor", "vendor/**"));
  assert.ok(!reachesInside("", "**"));
});

test("coversPath: matchesAny, or an include glob reaching inside with no exclude leaving all of it out", () => {
  assert.ok(!matchesAny("libs/ui", ["libs/ui/**"]), "git's ** after a folder never matches the folder itself");
  assert.ok(coversPath("libs/ui", ["libs/ui/**"]));
  assert.ok(coversPath("libs/ui", ["src/**", "**/*.tsx"]));
  assert.ok(coversPath("libs/ui", ["libs/**"]));
  assert.ok(!coversPath("libs/ui", ["src/**"]));
  assert.ok(!coversPath("libs/ui", ["**/*.tsx", "!libs/ui/**"]), "an exclude of everything inside it");
  assert.ok(!coversPath("libs/ui", ["**/*.tsx", "!libs/**"]));
  assert.ok(!coversPath("libs/ui", ["libs/ui/**", "!libs/ui"]));
  assert.ok(coversPath("libs/ui", ["**/*.tsx", "!**/*.test.tsx"]), "an exclude of some files inside it leaves the rest");
  assert.ok(!coversPath("libs/ui", ["!libs/ui/**"]), "exclusions alone select nothing");
  // An exclude of all of it wins over an include that matches the gitlink itself.
  assert.ok(matchesAny("libs/ui", ["libs/**", "!libs/ui/**"]), "git's pathspecs select the gitlink here");
  assert.ok(!coversPath("libs/ui", ["libs/**", "!libs/ui/**"]));
  assert.ok(!coversPath("libs/ui", ["**", "!libs/ui/**"]));
  assert.ok(coversPath("libs/web", ["libs/**", "!libs/ui/**"]));
});

test("pathMatcher: coversPath for the submodule paths it is given, exactly matchesAny for every other path", () => {
  const globs = ["src/**", "**/*.tsx", "!**/*.test.tsx"];
  const matches = pathMatcher(["libs/ui"]);
  assert.ok(matches("libs/ui", globs));
  for (const path of ["src/a.ts", "src/b/c.tsx", "src/a.test.tsx", "docs/readme.md", "libs/ui/button.tsx", "libs/uix", "app.json"]) {
    assert.equal(matches(path, globs), matchesAny(path, globs), path);
  }
  assert.ok(!matches("docs/notes", globs), "a plain path is never a folder something could be under");
  assert.ok(matches("libs/ui", ["libs/**", "!libs/ui/**"]), "a gitlink git's own pathspecs list (its commit is in the key) still counts");
  assert.equal(pathMatcher([]), matchesAny);
});

// ------------------------------------------------------------------ inputs key

test("a submodule commit under the inputs moves the key (the gitlink); committing the bump keeps it; inputsKeyAt agrees", async () => {
  const s = await withSubmodule(["src/**", "libs/ui/**"]);
  try {
    const before = await s.fx.git.state(s.fx.project.id);
    assert.equal(before.dirty, false);
    assert.equal(before.dirtySubmodules, undefined);
    s.commitInSub("export const Button = 2;\n");
    const bumped = await s.fx.git.state(s.fx.project.id);
    assert.notEqual(bumped.tree, before.tree, "add -A records the submodule's new HEAD");
    assert.equal(legacyKey(s.fx.project.root, bumped.tree, ["src/**", "libs/ui/**"]), legacyKey(s.fx.project.root, before.tree, ["src/**", "libs/ui/**"]), "the old key never saw the gitlink");
    assert.notEqual(bumped.inputs.web, before.inputs.web);
    assert.equal(bumped.dirty, true);

    s.fx.repo.git("add", "libs/ui");
    s.fx.repo.git("commit", "-q", "-m", "bump ui");
    const committed = await s.fx.git.state(s.fx.project.id);
    assert.equal(committed.dirty, false);
    assert.equal(committed.inputs.web, bumped.inputs.web, "same gitlink, same key");
    const app = withInputs(["src/**", "libs/ui/**"]).apps.web as AppConfig;
    assert.equal(await s.fx.git.inputsKeyAt(s.fx.project.root, "HEAD", app, s.fx.project.root), committed.inputs.web, "a clean working tree has its commit's key");
    assert.equal(await s.fx.git.inputsKeyAt(s.fx.project.root, "HEAD~1", app, s.fx.project.root), before.inputs.web);
  } finally {
    s.cleanup();
  }
});

test("edits inside the submodule (tracked or untracked) move the key and mark the state dirty; undone, the key is back", async () => {
  const s = await withSubmodule(["src/**", "**/*.tsx"]);
  try {
    const clean = await s.fx.git.state(s.fx.project.id);
    writeFileSync(join(s.sub, "button.tsx"), "export const Button = 3;\n");
    const edited = await s.fx.git.state(s.fx.project.id);
    assert.equal(edited.tree, clean.tree, "the superproject's tree does not see edits inside a submodule");
    assert.equal(edited.dirty, true);
    assert.deepEqual(edited.dirtySubmodules, ["libs/ui"]);
    assert.notEqual(edited.inputs.web, clean.inputs.web);
    writeFileSync(join(s.sub, "button.tsx"), "export const Button = 4;\n");
    const again = await s.fx.git.state(s.fx.project.id);
    assert.notEqual(again.inputs.web, edited.inputs.web, "the submodule's working tree is in the key, not just 'dirty'");

    s.inSub("checkout", "-q", "--", "button.tsx");
    const undone = await s.fx.git.state(s.fx.project.id);
    assert.equal(undone.inputs.web, clean.inputs.web);
    assert.equal(undone.dirty, false);

    writeFileSync(join(s.sub, "new.tsx"), "export const New = 1;\n");
    const untracked = await s.fx.git.state(s.fx.project.id);
    assert.notEqual(untracked.inputs.web, clean.inputs.web);
    assert.deepEqual(untracked.dirtySubmodules, ["libs/ui"]);
  } finally {
    s.cleanup();
  }
});

test("keys stay byte-identical without submodules, with one outside the inputs, and with one the globs already listed", async () => {
  const plain = await createBoardFixture({ "src/a.ts": "a\n", "docs/x.md": "x\n" });
  try {
    const state = await plain.git.state(plain.project.id);
    assert.equal(state.inputs.web, legacyKey(plain.project.root, state.tree, ["src/**"]));
    plain.repo.write("src/a.ts", "a2\n");
    const dirty = await plain.git.state(plain.project.id);
    assert.equal(dirty.inputs.web, legacyKey(plain.project.root, dirty.tree, ["src/**"]));
  } finally {
    plain.cleanup();
  }
  const outside = await withSubmodule(["src/**"]);
  try {
    writeFileSync(join(outside.sub, "button.tsx"), "edited\n");
    const state = await outside.fx.git.state(outside.fx.project.id);
    assert.equal(state.inputs.web, legacyKey(outside.fx.project.root, state.tree, ["src/**"]));
    assert.equal(state.dirtySubmodules, undefined, "not under the inputs: not looked into");
  } finally {
    outside.cleanup();
  }
  const listed = await withSubmodule(["src/**", "libs/**"]);
  try {
    const state = await listed.fx.git.state(listed.fx.project.id);
    assert.equal(state.inputs.web, legacyKey(listed.fx.project.root, state.tree, ["src/**", "libs/**"]), "libs/** lists the gitlink already: nothing appended");
  } finally {
    listed.cleanup();
  }
});

test("a submodule an exclude leaves out (libs/** with !libs/ui/**): edits inside it neither move the key nor mark the state dirty", async () => {
  const s = await withSubmodule(["src/**", "libs/**", "!libs/ui/**"]);
  try {
    const clean = await s.fx.git.state(s.fx.project.id);
    writeFileSync(join(s.sub, "button.tsx"), "export const Button = 3;\n");
    writeFileSync(join(s.sub, "new.tsx"), "export const New = 1;\n");
    const edited = await s.fx.git.state(s.fx.project.id);
    assert.equal(edited.inputs.web, clean.inputs.web);
    assert.equal(edited.dirty, false);
    assert.equal(edited.dirtySubmodules, undefined);
    assert.equal(edited.inputs.web, legacyKey(s.fx.project.root, edited.tree, ["src/**", "libs/**", "!libs/ui/**"]), "the key is the old formula's");
  } finally {
    s.cleanup();
  }
});

test("affectedScreens counts the submodule's path for libs/ui/**, staleBecause names it, and a recapture after a bump is a new version", async () => {
  const s = await withSubmodule(["src/**", "libs/ui/**"]);
  try {
    await s.fx.board.syncFlows(s.fx.project.id, [FLOW]);
    await s.fx.git.state(s.fx.project.id);
    assert.deepEqual(s.fx.board.affectedScreens(s.fx.project.id, ["libs/ui"]), ["orders"]);
    assert.deepEqual(s.fx.board.affectedScreens(s.fx.project.id, ["libs/uix"]), []);
    assert.deepEqual(s.fx.board.affectedScreens(s.fx.project.id, ["docs/readme.md"]), []);

    const first = await capture(s.fx, RED);
    assert.equal(first.newVersions, 1);
    s.commitInSub("export const Button = 2;\n");
    const board = await s.fx.board.board(s.fx.project.id);
    const orders = board.screens.find((x) => x.id === "orders");
    assert.ok(orders?.badges.includes("stale"), JSON.stringify(orders?.badges));
    assert.deepEqual(orders?.staleBecause, ["libs/ui"]);

    const second = await capture(s.fx, BLUE);
    assert.equal(second.newVersions, 1, "the inputs moved: a new version, not flaky");
    assert.deepEqual(second.flaky, []);

    // Back on the recorded commit: clean again, captured there.
    s.inSub("checkout", "-q", "HEAD~1");
    assert.equal((await capture(s.fx, RED)).newVersions, 1);
    writeFileSync(join(s.sub, "button.tsx"), "export const Button = 9;\n");
    const edited = (await s.fx.board.board(s.fx.project.id)).screens.find((x) => x.id === "orders");
    assert.ok(edited?.badges.includes("stale"));
    assert.deepEqual(edited?.staleBecause, ["libs/ui"], "edits inside it: the submodule, not the env files");
  } finally {
    s.cleanup();
  }
});

test("a new worktree's submodule is not checked out: its key has the gitlink, nothing is read inside", async () => {
  const s = await withSubmodule(["src/**", "libs/ui/**"]);
  const dir = mkdtempSync(join(tmpdir(), "vibeboard-wt-"));
  try {
    const wt = join(dir, "wt");
    s.fx.repo.git("worktree", "add", "-q", "--detach", wt, "HEAD");
    const main = await s.fx.git.state(s.fx.project.id);
    const other = await s.fx.git.state(s.fx.project.id, wt);
    assert.equal(other.quality, "ok");
    assert.equal(other.dirtySubmodules, undefined);
    assert.equal(other.inputs.web, main.inputs.web, "same commit, clean: same key");
  } finally {
    rmSync(dir, { recursive: true, force: true });
    s.cleanup();
  }
});

test("the watcher's submodule poll: the HEADs of checked-out submodules under the inputs, a commit inside one is a move", async () => {
  const s = await withSubmodule(["src/**", "libs/ui/**"]);
  const outside = await withSubmodule(["src/**"]);
  try {
    assert.deepEqual([...(await pollSubmoduleHeads(s.fx.git, s.fx.project.root, new Map())).heads], [], "nothing before the first state");
    await s.fx.git.state(s.fx.project.id);
    const first = await pollSubmoduleHeads(s.fx.git, s.fx.project.root, new Map());
    assert.deepEqual([[...first.heads.keys()], first.moved], [["libs/ui"], false], "first seen: not a move");
    assert.equal((await pollSubmoduleHeads(s.fx.git, s.fx.project.root, first.heads)).moved, false);
    s.commitInSub("export const Button = 2;\n");
    const moved = await pollSubmoduleHeads(s.fx.git, s.fx.project.root, first.heads);
    assert.equal(moved.moved, true);
    assert.equal(moved.heads.get("libs/ui"), s.inSub("rev-parse", "HEAD"));

    await outside.fx.git.state(outside.fx.project.id);
    assert.deepEqual([...(await pollSubmoduleHeads(outside.fx.git, outside.fx.project.root, new Map())).heads], [], "not under the inputs: not polled");
  } finally {
    s.cleanup();
    outside.cleanup();
  }
});
