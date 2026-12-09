import assert from "node:assert/strict";
import { mkdtempSync, readFileSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { test } from "node:test";
import type { Author } from "../../../src/shared/types.ts";
import { addMemory, listMemory, MEMORY_MAX_NOTES, memoryFile, removeMemory, updateMemory } from "../../../src/tasks/memory.ts";
import { renderTemplate } from "../../../src/tasks/template.ts";

const owner: Author = { kind: "owner", name: "Owner" };
const agent: Author = { kind: "agent", name: "Claude" };
const file = () => memoryFile(mkdtempSync(join(tmpdir(), "vibeboard-memory-")), "prj_1");

test("notes: saved with who wrote them, the owner's listed first", () => {
  const f = file();
  const a = addMemory(f, { text: "The web app 404s HeadlessChrome: use a desktop Chrome userAgent.", author: agent, taskId: "tsk_1" });
  const o = addMemory(f, { text: "  The database is production:\n  never create data.  ", author: owner });
  assert.equal(a.duplicate, false);
  assert.equal(a.note.source, "agent");
  assert.equal(a.note.taskId, "tsk_1");
  assert.equal(o.note.text, "The database is production: never create data.");
  assert.deepEqual(listMemory(f).map((n) => n.source), ["owner", "agent"]);
});

test("the same note twice is kept once", () => {
  const f = file();
  const first = addMemory(f, { text: "Register goes via start-no-code.", author: agent });
  const again = addMemory(f, { text: "register goes via  START-no-code", author: agent });
  assert.equal(again.duplicate, true);
  assert.equal(again.note.id, first.note.id);
  assert.equal(listMemory(f).length, 1);
});

test("never credentials, never empty, never long", () => {
  const f = file();
  assert.throws(() => addMemory(f, { text: "member password: hunter22", author: agent }), /never holds credentials/);
  assert.throws(() => addMemory(f, { text: "sign in with the usual one, hunter22", author: agent }, ["hunter22"]), /never holds credentials/);
  assert.throws(() => addMemory(f, { text: "   ", author: agent }), /empty/);
  assert.throws(() => addMemory(f, { text: "x".repeat(601), author: agent }), /under 600/);
  // Mentioning passwords is fine; giving one is not.
  assert.equal(addMemory(f, { text: "Passwords are in Sign-in accounts, not in flows.", author: agent }).duplicate, false);
});

test("a full memory refuses new notes", () => {
  const f = file();
  for (let i = 0; i < MEMORY_MAX_NOTES; i++) addMemory(f, { text: `note ${i}`, author: agent });
  assert.throws(() => addMemory(f, { text: "one more", author: agent }), /memory is full/);
});

test("edit and remove", () => {
  const f = file();
  const { note } = addMemory(f, { text: "old", author: owner });
  assert.equal(updateMemory(f, note.id, "new").text, "new");
  removeMemory(f, note.id);
  assert.deepEqual(listMemory(f), []);
  assert.throws(() => removeMemory(f, note.id), /No memory note/);
  writeFileSync(f, "{ nope");
  assert.throws(() => listMemory(f), /not valid JSON/);
});

test("every agent prompt carries the memory and asks for what was learned", () => {
  for (const name of ["comment", "explore", "new-flow", "split-flow", "fix-flow", "regression", "capture-failed"]) {
    const source = readFileSync(new URL(`../../../src/tasks/prompts/${name}.md`, import.meta.url), "utf8");
    const out = renderTemplate(source, { task: { id: "tsk_1", number: 1 }, memory: [{ text: "Use start-no-code to reach register." }] });
    assert.match(out, /Project memory[^\n]*\n- Use start-no-code to reach register\./, name);
    assert.match(out, /remember \(task_id tsk_1/, name);
    assert.doesNotMatch(renderTemplate(source, { task: { id: "tsk_1", number: 1 }, memory: [] }), /Project memory \(/, name);
  }
});
