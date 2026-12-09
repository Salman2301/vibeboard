// Conflict blocks in the code viewer (web/src/code/conflicts.ts): finding them, their sides and labels, settling one
// (ours, theirs, both), diff3 bases, malformed markers, and a file produced by real git.
import assert from "node:assert/strict";
import { execFileSync } from "node:child_process";
import { mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { test } from "node:test";
import { findConflicts, resolveAll, resolveChange } from "../../../web/src/code/conflicts.ts";

const FILE = ["one", "<<<<<<< HEAD", "ours a", "ours b", "=======", "theirs a", ">>>>>>> origin/main", "two", "<<<<<<< HEAD", "x", "=======", "y", ">>>>>>> origin/main", "three", ""].join("\n");

function apply(text: string, i: number, take: "ours" | "theirs" | "both"): string {
  const c = resolveChange(findConflicts(text)[i]!, take);
  return text.slice(0, c.from) + c.insert + text.slice(c.to);
}

test("finds every block with its lines, sides and labels", () => {
  const blocks = findConflicts(FILE);
  assert.equal(blocks.length, 2);
  assert.deepEqual([blocks[0]!.openLine, blocks[0]!.midLine, blocks[0]!.closeLine], [2, 5, 7]);
  assert.equal(blocks[0]!.ours, "ours a\nours b\n");
  assert.equal(blocks[0]!.theirs, "theirs a\n");
  assert.equal(blocks[0]!.oursLabel, "HEAD");
  assert.equal(blocks[0]!.theirsLabel, "origin/main");
  assert.equal(blocks[0]!.base, null);
  assert.equal(FILE.slice(blocks[0]!.start, blocks[0]!.end).split("\n")[0], "<<<<<<< HEAD");
  assert.equal(findConflicts("no markers\n").length, 0);
  assert.equal(findConflicts("").length, 0);
});

test("settling a block keeps ours, theirs or both and leaves the rest alone", () => {
  assert.equal(apply(FILE, 0, "ours"), ["one", "ours a", "ours b", "two", "<<<<<<< HEAD", "x", "=======", "y", ">>>>>>> origin/main", "three", ""].join("\n"));
  assert.equal(apply(FILE, 1, "theirs"), ["one", "<<<<<<< HEAD", "ours a", "ours b", "=======", "theirs a", ">>>>>>> origin/main", "two", "y", "three", ""].join("\n"));
  assert.equal(apply(FILE, 0, "both"), ["one", "ours a", "ours b", "theirs a", "two", "<<<<<<< HEAD", "x", "=======", "y", ">>>>>>> origin/main", "three", ""].join("\n"));
  assert.equal(resolveAll(FILE, "ours"), "one\nours a\nours b\ntwo\nx\nthree\n");
  assert.equal(findConflicts(resolveAll(FILE, "both")).length, 0);
});

test("diff3 blocks keep the base apart from both sides", () => {
  const text = "<<<<<<< HEAD\nmine\n||||||| base\nold\n=======\nyours\n>>>>>>> other\n";
  const [b] = findConflicts(text);
  assert.equal(b!.ours, "mine\n");
  assert.equal(b!.base, "old\n");
  assert.equal(b!.theirs, "yours\n");
  assert.equal(apply(text, 0, "both"), "mine\nyours\n");
});

test("a block at the end without a final newline, and CRLF files", () => {
  const text = "a\n<<<<<<< HEAD\nx\n=======\ny\n>>>>>>> o";
  assert.equal(apply(text, 0, "theirs"), "a\ny\n");
  const crlf = "<<<<<<< HEAD\r\nx\r\n=======\r\ny\r\n>>>>>>> o\r\n";
  assert.equal(findConflicts(crlf).length, 1);
  assert.equal(apply(crlf, 0, "ours"), "x\r\n");
});

test("markers out of place are plain text", () => {
  assert.equal(findConflicts("<<<<<<< HEAD\nno end\n").length, 0);
  assert.equal(findConflicts("=======\njust a rule\n").length, 0);
  assert.equal(findConflicts("text <<<<<<< not at the start\n=======\n>>>>>>> x\n").length, 0);
  // An open without its close, then a whole block: only the block counts.
  assert.equal(findConflicts("<<<<<<< lost\n<<<<<<< HEAD\nx\n=======\ny\n>>>>>>> o\n").length, 1);
});

test("a file git left half merged parses into the blocks it made", () => {
  const dir = mkdtempSync(join(tmpdir(), "vibeboard-conflict-"));
  const git = (...args: string[]) => execFileSync("git", args, { cwd: dir, encoding: "utf8", env: { ...process.env, GIT_CONFIG_GLOBAL: "/dev/null", GIT_CONFIG_NOSYSTEM: "1", GIT_AUTHOR_NAME: "t", GIT_AUTHOR_EMAIL: "t@t", GIT_COMMITTER_NAME: "t", GIT_COMMITTER_EMAIL: "t@t" } });
  try {
    git("init", "-q", "-b", "main");
    const lines = Array.from({ length: 12 }, (_, i) => `line ${i + 1}`);
    writeFileSync(join(dir, "f.txt"), lines.join("\n") + "\n");
    git("add", "-A");
    git("commit", "-q", "-m", "base");
    git("switch", "-q", "-c", "other");
    writeFileSync(join(dir, "f.txt"), lines.map((l, i) => (i === 1 || i === 10 ? `${l} other` : l)).join("\n") + "\n");
    git("commit", "-q", "-am", "other");
    git("switch", "-q", "main");
    writeFileSync(join(dir, "f.txt"), lines.map((l, i) => (i === 1 || i === 10 ? `${l} main` : l)).join("\n") + "\n");
    git("commit", "-q", "-am", "main");
    assert.throws(() => git("merge", "other"));
    const text = readFileSync(join(dir, "f.txt"), "utf8");
    const blocks = findConflicts(text);
    assert.equal(blocks.length, 2);
    assert.equal(blocks[0]!.ours, "line 2 main\n");
    assert.equal(blocks[0]!.theirs, "line 2 other\n");
    assert.equal(blocks[0]!.theirsLabel, "other");
    assert.equal(resolveAll(text, "theirs"), lines.map((l, i) => (i === 1 || i === 10 ? `${l} other` : l)).join("\n") + "\n");
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
});
