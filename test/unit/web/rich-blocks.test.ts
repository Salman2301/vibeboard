// The block structure of thread messages (web/src/task/richBlocks.ts): a lead-in line followed by a list in the same
// paragraph, numbered lists keeping their start, an item continued on an indented line, headings, and plain text.
import assert from "node:assert/strict";
import { test } from "node:test";
import { richBlocks } from "../../../web/src/task/richBlocks.ts";

test("a lead-in line then bullets in one paragraph: a paragraph, then a list", () => {
  assert.deepEqual(richBlocks("Learned:\n- Blank white pages mean no .env\n- Invalid origin is the auth URL"), [
    { kind: "p", lines: ["Learned:"] },
    { kind: "list", ordered: false, start: 1, items: ["Blank white pages mean no .env", "Invalid origin is the auth URL"] },
  ]);
});

test("an indented line continues its item; a numbered list keeps its start; * and • are bullets", () => {
  assert.deepEqual(richBlocks("3. three\n   still three\n4) four\n\n* a\n• b"), [
    { kind: "list", ordered: true, start: 3, items: ["three still three", "four"] },
    { kind: "list", ordered: false, start: 1, items: ["a", "b"] },
  ]);
});

test("headings, plain lines kept together, and a list switching from bullets to numbers", () => {
  assert.deepEqual(richBlocks("## Summary\nOne line\nanother line\n\n- x\n1. y"), [
    { kind: "h", text: "Summary" },
    { kind: "p", lines: ["One line", "another line"] },
    { kind: "list", ordered: false, start: 1, items: ["x"] },
    { kind: "list", ordered: true, start: 1, items: ["y"] },
  ]);
});

test("text after a list is its own paragraph; blank and whitespace-only text has no blocks", () => {
  assert.deepEqual(richBlocks("- a\nafter"), [
    { kind: "list", ordered: false, start: 1, items: ["a"] },
    { kind: "p", lines: ["after"] },
  ]);
  assert.deepEqual(richBlocks("\n\n  \n"), []);
  assert.deepEqual(richBlocks("-not a bullet\n2026 was a year"), [{ kind: "p", lines: ["-not a bullet", "2026 was a year"] }]);
});

test("a pipe table becomes a table block: the first row is the head and the --- rule is dropped", () => {
  assert.deepEqual(richBlocks("Results:\n\n| Flow | Result |\n|---|:---:|\n| home | passed |\n| login | failed |"), [
    { kind: "p", lines: ["Results:"] },
    { kind: "table", head: ["Flow", "Result"], rows: [["home", "passed"], ["login", "failed"]] },
  ]);
});
