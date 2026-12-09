// The web's unified diff parsing (web/src/ui/diff.ts): files, lines and their numbers (several files, a new, a
// deleted and a renamed one, binary), "\ No newline at end of file", body lines that look like file headers, blank
// context lines, a combined diff of a conflict, hunks grouped with their lines, and the daemon's hunk ids matched
// exactly (the same text through the server's own parseDiff, and a real working diff the daemon answers on a temp
// repo), a cut hunk and a changed body getting none.
import assert from "node:assert/strict";
import { realpathSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { test } from "node:test";
import { parseDiff, workingDiff } from "../../../src/pages/gitwork.ts";
import type { WorkCheckout } from "../../../src/shared/types.ts";
import { groupHunks, matchHunks, parseUnifiedDiff, rawLine } from "../../../web/src/ui/diff.ts";
import { createTempRepo } from "../../helpers/ctx.ts";
import { identity, isolateGit } from "../../helpers/git.ts";

isolateGit();

const TWO_HUNKS = [
  "diff --git a/src/app.ts b/src/app.ts",
  "index 1111111..2222222 100644",
  "--- a/src/app.ts",
  "+++ b/src/app.ts",
  "@@ -1,4 +1,4 @@ export function app() {",
  " one",
  "-two",
  "+TWO",
  " three",
  " four",
  "@@ -10,3 +10,4 @@ function tail() {",
  " ten",
  " eleven",
  "+eleven and a half",
  " twelve",
  "",
].join("\n");

test("one file, two hunks: kinds, old and new numbers, additions and deletions", () => {
  const [f, ...rest] = parseUnifiedDiff(TWO_HUNKS);
  assert.equal(rest.length, 0);
  assert.deepEqual([f.path, f.oldPath, f.status, f.additions, f.deletions], ["src/app.ts", "src/app.ts", "modified", 2, 1]);
  assert.deepEqual(
    f.lines.map((l) => [l.kind, l.text, l.oldNo, l.newNo]),
    [
      ["hunk", "@@ -1,4 +1,4 @@ export function app() {", null, null],
      ["ctx", "one", 1, 1],
      ["del", "two", 2, null],
      ["add", "TWO", null, 2],
      ["ctx", "three", 3, 3],
      ["ctx", "four", 4, 4],
      ["hunk", "@@ -10,3 +10,4 @@ function tail() {", null, null],
      ["ctx", "ten", 10, 10],
      ["ctx", "eleven", 11, 11],
      ["add", "eleven and a half", null, 12],
      ["ctx", "twelve", 12, 13],
    ],
  );
});

test("several files: a new one, a deleted one, a rename with changes, a binary one", () => {
  const text = [
    "diff --git a/src/new.ts b/src/new.ts",
    "new file mode 100644",
    "index 0000000..3333333",
    "--- /dev/null",
    "+++ b/src/new.ts",
    "@@ -0,0 +1,2 @@",
    "+first",
    "+second",
    "diff --git a/src/gone.ts b/src/gone.ts",
    "deleted file mode 100644",
    "index 4444444..0000000",
    "--- a/src/gone.ts",
    "+++ /dev/null",
    "@@ -1 +0,0 @@",
    "-only line",
    "diff --git a/src/old name.ts b/src/new name.ts",
    "similarity index 90%",
    "rename from src/old name.ts",
    "rename to src/new name.ts",
    "index 5555555..6666666 100644",
    "--- a/src/old name.ts",
    "+++ b/src/new name.ts",
    "@@ -1,2 +1,2 @@",
    " kept",
    "-before",
    "+after",
    "diff --git a/logo.png b/logo.png",
    "index 7777777..8888888 100644",
    "Binary files a/logo.png and b/logo.png differ",
    "",
  ].join("\n");
  const files = parseUnifiedDiff(text);
  assert.deepEqual(
    files.map((f) => [f.path, f.oldPath, f.status, f.additions, f.deletions, f.lines.length]),
    [
      ["src/new.ts", null, "added", 2, 0, 3],
      ["src/gone.ts", "src/gone.ts", "deleted", 0, 1, 2],
      ["src/new name.ts", "src/old name.ts", "renamed", 1, 1, 4],
      ["logo.png", "logo.png", "binary", 0, 0, 0],
    ],
  );
  assert.deepEqual(
    files[0].lines.slice(1).map((l) => l.newNo),
    [1, 2],
  );
  assert.deepEqual(
    files[1].lines.slice(1).map((l) => [l.oldNo, l.newNo]),
    [[1, null]],
  );
});

test("\\ No newline at end of file: a meta line in its hunk, before and after the last line, numbers unshifted", () => {
  const text = [
    "diff --git a/a.txt b/a.txt",
    "--- a/a.txt",
    "+++ b/a.txt",
    "@@ -1,2 +1,3 @@",
    " keep",
    "-last",
    "\\ No newline at end of file",
    "+last",
    "+\\ an added line that starts with a backslash",
    "",
  ].join("\n");
  const [f] = parseUnifiedDiff(text);
  assert.deepEqual(
    f.lines.map((l) => [l.kind, l.oldNo, l.newNo]),
    [
      ["hunk", null, null],
      ["ctx", 1, 1],
      ["del", 2, null],
      ["meta", null, null],
      ["add", null, 2],
      ["add", null, 3],
    ],
  );
  assert.equal(f.lines[3].text, "\\ No newline at end of file");
  const [h] = groupHunks(f);
  assert.deepEqual([h.lines.length, h.additions, h.deletions], [5, 2, 1]);

  const atEnd = ["diff --git a/b.txt b/b.txt", "--- a/b.txt", "+++ b/b.txt", "@@ -1 +1 @@", "-old", "+new", "\\ No newline at end of file", ""].join("\n");
  const [g] = parseUnifiedDiff(atEnd);
  assert.deepEqual(
    g.lines.map((l) => l.kind),
    ["hunk", "del", "add", "meta"],
  );
  assert.equal(groupHunks(g)[0].lines.length, 3, "the meta line after the body stays in its hunk");
});

test("inside a hunk, a removed '-- x' and an added '++ y' are lines, not file headers", () => {
  const text = ["diff --git a/q.sql b/q.sql", "--- a/q.sql", "+++ b/q.sql", "@@ -1,2 +1,2 @@", "--- a comment", "+++ counter", " select 1;", ""].join("\n");
  const [f] = parseUnifiedDiff(text);
  assert.deepEqual([f.path, f.oldPath], ["q.sql", "q.sql"]);
  assert.deepEqual(
    f.lines.map((l) => [l.kind, l.text]),
    [
      ["hunk", "@@ -1,2 +1,2 @@"],
      ["del", "-- a comment"],
      ["add", "++ counter"],
      ["ctx", "select 1;"],
    ],
  );
});

test("a blank context line written as an empty line (diff.suppressBlankEmpty) keeps the numbers", () => {
  const text = ["diff --git a/a b/a", "--- a/a", "+++ b/a", "@@ -1,3 +1,3 @@", " top", "", "-x", "+y", ""].join("\n");
  const [f] = parseUnifiedDiff(text);
  assert.deepEqual(
    f.lines.map((l) => [l.kind, l.text, l.oldNo, l.newNo]),
    [
      ["hunk", "@@ -1,3 +1,3 @@", null, null],
      ["ctx", "top", 1, 1],
      ["ctx", "", 2, 2],
      ["del", "x", 3, null],
      ["add", "y", null, 3],
    ],
  );
});

test("a combined diff of a conflict: one sign column per parent, result numbers only", () => {
  const text = ["diff --cc src/app.ts", "index 1111111,2222222..0000000", "--- a/src/app.ts", "+++ b/src/app.ts", "@@@ -1,1 -1,1 +1,5 @@@", "++<<<<<<< HEAD", " +ours", "++=======", "+ theirs", "++>>>>>>> other", ""].join("\n");
  const [f] = parseUnifiedDiff(text);
  assert.equal(f.path, "src/app.ts");
  assert.deepEqual(
    f.lines.map((l) => [l.kind, l.text, l.newNo]),
    [
      ["hunk", "@@@ -1,1 -1,1 +1,5 @@@", null],
      ["add", "<<<<<<< HEAD", 1],
      ["add", "ours", 2],
      ["add", "=======", 3],
      ["add", "theirs", 4],
      ["add", ">>>>>>> other", 5],
    ],
  );
  // Combined lines never match a two-way hunk id.
  assert.equal(matchHunks(groupHunks(f), parseDiff(text).hunks)[0].id, null);
});

test("hunks group their lines in order; lines before the first hunk belong to none", () => {
  const [f] = parseUnifiedDiff(TWO_HUNKS);
  const hunks = groupHunks(f);
  assert.equal(hunks.length, 2);
  assert.deepEqual(
    hunks.map((h) => [h.header.text, h.lines.map(rawLine), h.additions, h.deletions, h.id]),
    [
      ["@@ -1,4 +1,4 @@ export function app() {", [" one", "-two", "+TWO", " three", " four"], 1, 1, null],
      ["@@ -10,3 +10,4 @@ function tail() {", [" ten", " eleven", "+eleven and a half", " twelve"], 1, 0, null],
    ],
  );
  assert.deepEqual(groupHunks({ lines: [{ kind: "ctx", text: "x", oldNo: 1, newNo: 1 }] }), []);
  // DiffTable's hunkActions(index) counts the file's "hunk" lines: the n-th one is the n-th group's header, so a hunk's
  // buttons send that group's id.
  assert.deepEqual(
    hunks.map((h) => h.header),
    f.lines.filter((l) => l.kind === "hunk"),
  );
  for (const [i, h] of hunks.entries()) assert.equal(h.header, f.lines.filter((l) => l.kind === "hunk")[i], `hunk ${i} is the same line object`);
});

test("the daemon's hunk ids (its parseDiff on the same text) match every parsed hunk exactly", () => {
  const server = parseDiff(TWO_HUNKS).hunks;
  assert.equal(server.length, 2);
  const matched = matchHunks(groupHunks(parseUnifiedDiff(TWO_HUNKS)[0]), server);
  assert.deepEqual(
    matched.map((h) => h.id),
    server.map((h) => h.id),
  );

  // "\ No newline" in a hunk: the same ids.
  const noNewline = ["diff --git a/b.txt b/b.txt", "--- a/b.txt", "+++ b/b.txt", "@@ -1 +1 @@", "-old", "+new", "\\ No newline at end of file", ""].join("\n");
  const ids = parseDiff(noNewline).hunks.map((h) => h.id);
  assert.deepEqual(
    matchHunks(groupHunks(parseUnifiedDiff(noNewline)[0]), parseDiff(noNewline).hunks).map((h) => h.id),
    ids,
  );
});

test("a cut last hunk, a hunk whose body differs and a server list in another order get no id", () => {
  // Cut in the middle of the second hunk: the server drops it (its lines do not add up), the parser still shows it.
  const cut = TWO_HUNKS.split("\n").slice(0, -3).join("\n");
  const parsed = groupHunks(parseUnifiedDiff(cut)[0]);
  assert.equal(parsed.length, 2);
  const server = parseDiff(cut).hunks;
  assert.equal(server.length, 1);
  assert.deepEqual(
    matchHunks(parsed, server).map((h) => h.id),
    [server[0].id, null],
  );

  const full = parseDiff(TWO_HUNKS).hunks;
  // Same header, another body: no id.
  const changed = [{ ...full[0], lines: [" one", "-two", "+Two", " three", " four"] }, full[1]];
  assert.deepEqual(
    matchHunks(groupHunks(parseUnifiedDiff(TWO_HUNKS)[0]), changed).map((h) => h.id),
    [null, full[1].id],
  );
  // Ids are taken in order: the first hunk matches the second entry, so the second hunk finds nothing after it.
  assert.deepEqual(
    matchHunks(groupHunks(parseUnifiedDiff(TWO_HUNKS)[0]), [full[1], full[0]]).map((h) => h.id),
    [full[0].id, null],
  );
  assert.deepEqual(
    matchHunks(parsed, []).map((h) => h.id),
    [null, null],
  );
});

test("text before any diff header and an empty diff", () => {
  assert.deepEqual(parseUnifiedDiff(""), []);
  const bare = ["--- a/x", "+++ b/x", "@@ -1 +1 @@", "-a", "+b", ""].join("\n");
  const [f] = parseUnifiedDiff(bare);
  assert.deepEqual([f.path, f.oldPath, f.additions, f.deletions], ["x", "x", 1, 1]);
});

test("a real working diff from the daemon (three hunks, '-- ' lines, no newline at the end): every hunk gets its id", async () => {
  const lines = Array.from({ length: 40 }, (_, i) => `line ${i + 1}`);
  lines[1] = "-- a dashed comment";
  const repo = createTempRepo({ "src/q.sql": lines.join("\n") });
  try {
    identity(repo.root);
    const next = [...lines];
    next[1] = "++ now a plus";
    next.splice(20, 1, "line 21 changed", "line 21b");
    next[next.length - 1] = "last line, still no newline";
    writeFileSync(join(repo.root, "src/q.sql"), next.join("\n"));
    const wc: WorkCheckout = { path: realpathSync(repo.root), kind: "main", writable: true, reason: null, task: null, label: "main checkout" };
    const diff = await workingDiff({} as never, {} as never, wc, { path: "src/q.sql", side: "unstaged" });
    assert.equal(diff.hunkable, true);
    assert.equal(diff.hunks.length, 3);
    const [file] = parseUnifiedDiff(diff.diff);
    assert.equal(file.path, "src/q.sql");
    assert.ok(file.lines.some((l) => l.kind === "del" && l.text === "-- a dashed comment"));
    assert.ok(file.lines.some((l) => l.kind === "add" && l.text === "++ now a plus"));
    assert.ok(file.lines.some((l) => l.kind === "meta"));
    assert.deepEqual(
      matchHunks(groupHunks(file), diff.hunks).map((h) => h.id),
      diff.hunks.map((h) => h.id),
    );
  } finally {
    repo.cleanup();
  }
});
