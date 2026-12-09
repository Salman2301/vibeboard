// The code viewer's pure helpers (web/src/code/source.ts, lang.ts): map sites parsed into what to open (never an
// absolute or escaping path), the language mode per file, and the line diff "Compare" shows on a save conflict.
import assert from "node:assert/strict";
import { test } from "node:test";
import { editorLanguage, languageOfPath } from "../../../web/src/code/lang.ts";
import { foldContext, lineDiff, parseSource, pathSegments } from "../../../web/src/code/source.ts";

test("parseSource reads file:line:col, file:line and file, and refuses absolute, escaping and URL paths", () => {
  assert.deepEqual(parseSource("web/src/app/page.tsx:12:5"), { path: "web/src/app/page.tsx", line: 12, col: 5 });
  assert.deepEqual(parseSource("src/x.tsx:12"), { path: "src/x.tsx", line: 12, col: null });
  assert.deepEqual(parseSource("./src/x.tsx"), { path: "src/x.tsx", line: null, col: null });
  assert.deepEqual(parseSource("src\\win\\x.tsx:3"), { path: "src/win/x.tsx", line: 3, col: null });
  assert.deepEqual(parseSource("src/x.tsx:0"), { path: "src/x.tsx", line: null, col: null });
  for (const bad of ["", "   ", null, undefined, "/Users/me/x.tsx:1", "C:/x.tsx", "../x.tsx:2", "src/../../x.tsx", "http://localhost:5173/src/x.tsx:1", "a\nb"]) {
    assert.equal(parseSource(bad), null, String(bad));
  }
});

test("pathSegments splits a repo path for the breadcrumb", () => {
  assert.deepEqual(pathSegments("web/src/app/page.tsx"), ["web", "src", "app", "page.tsx"]);
  assert.deepEqual(pathSegments("README.md"), ["README.md"]);
});

test("editorLanguage maps the daemon's hint onto the bundled modes, plain text for the rest", () => {
  assert.equal(editorLanguage("tsx"), "tsx");
  assert.equal(editorLanguage("scss"), "css");
  assert.equal(editorLanguage("vue"), "html");
  assert.equal(editorLanguage("mdx"), "markdown");
  assert.equal(editorLanguage("python"), "plain");
  assert.equal(editorLanguage(null), "plain");
  assert.equal(languageOfPath("src/a.mjs"), "javascript");
  assert.equal(languageOfPath("src/a.TSX"), "tsx");
  assert.equal(languageOfPath("Makefile"), "plain");
});

test("lineDiff: unchanged lines are context, edits are a delete and an add, numbers follow each side", () => {
  const lines = lineDiff("a\nb\nc\nd", "a\nB\nc\nd\ne")!;
  assert.deepEqual(
    lines.map((l) => [l.kind, l.text, l.oldNo, l.newNo]),
    [
      ["ctx", "a", 1, 1],
      ["del", "b", 2, null],
      ["add", "B", null, 2],
      ["ctx", "c", 3, 3],
      ["ctx", "d", 4, 4],
      ["add", "e", null, 5],
    ],
  );
  assert.deepEqual(lineDiff("same\n", "same\n")!.filter((l) => l.kind !== "ctx"), []);
});

test("lineDiff gives up on files too large to compare in the tab", () => {
  const big = Array.from({ length: 3000 }, (_, i) => `a${i}`).join("\n");
  const other = Array.from({ length: 3000 }, (_, i) => `b${i}`).join("\n");
  assert.equal(lineDiff(big, other), null);
});

test("foldContext keeps the changes with three lines around them and marks what it skipped", () => {
  const before = Array.from({ length: 20 }, (_, i) => `l${i}`).join("\n");
  const after = before.replace("l10", "L10");
  const folded = foldContext(lineDiff(before, after)!);
  assert.equal(folded[0].kind, "hunk");
  assert.match(folded[0].text, /7 unchanged lines/);
  assert.deepEqual(folded.filter((l) => l.kind !== "hunk").map((l) => l.text), ["l7", "l8", "l9", "l10", "L10", "l11", "l12", "l13"]);
  assert.equal(folded.at(-1)!.kind, "hunk");
  assert.deepEqual(foldContext(lineDiff("x", "x")!), []);
});
