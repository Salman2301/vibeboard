// A run's log: lines are stripped of ANSI codes and redacted before they reach disk, the in-memory tail keeps
// only the last non-empty lines, and tailFile reads the end of a log without loading all of it.
import assert from "node:assert/strict";
import { mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { test } from "node:test";
import { Redactor } from "../../../src/runner/redact.ts";
import { RunLog, stripAnsi, tailFile } from "../../../src/runner/runlog.ts";

const tempDir = () => mkdtempSync(join(tmpdir(), "vb-runlog-"));

test("stripAnsi removes color codes, cursor moves and OSC titles, and leaves plain text alone", () => {
  assert.equal(stripAnsi("\u001b[31mred\u001b[0m text"), "red text");
  assert.equal(stripAnsi("\u001b[2K\u001b[1Gprogress 50%"), "progress 50%");
  assert.equal(stripAnsi("\u001b]0;window title\u0007after"), "after");
  assert.equal(stripAnsi("no codes here"), "no codes here");
});

test("RunLog writes every line redacted and without ANSI codes, in a directory it creates", async () => {
  const dir = tempDir();
  try {
    const redactor = new Redactor();
    redactor.addEnv({ API_TOKEN: "s3cr3t-value", HOME: "/home/dev" });
    const path = join(dir, "nested", "run.log");
    let calls = 0;
    const log = new RunLog(path, redactor, () => calls++);
    log.line("\u001b[32mstarting\u001b[0m with s3cr3t-value\nsecond line in /home/dev");
    log.section("Flows");
    await log.close();
    const text = readFileSync(path, "utf8");
    assert.match(text, /^starting with •••\nsecond line in \/home\/dev\n== Flows \(\d{4}-\d{2}-\d{2}T/);
    assert.ok(!text.includes("s3cr3t-value"));
    assert.ok(text.includes("/home/dev"), "only secret-named env values are masked");
    assert.equal(calls, 2, "onLine fires once per line() call");
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
});

test("RunLog keeps the last 40 non-empty lines in its tail; close is safe to call twice", async () => {
  const dir = tempDir();
  try {
    const log = new RunLog(join(dir, "run.log"), new Redactor());
    for (let i = 1; i <= 50; i++) log.line(`line ${i}\n`);
    log.line("   ");
    assert.equal(log.tail.length, 40);
    assert.equal(log.tail[0], "line 11");
    assert.equal(log.tail.at(-1), "line 50");
    await log.close();
    await log.close();
    log.line("after close is dropped, not thrown");
    assert.equal(log.tail.at(-1), "after close is dropped, not thrown");
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
});

test("tailFile returns the last n non-empty lines, reads only the end, and is empty for a missing file", async () => {
  const dir = tempDir();
  try {
    const path = join(dir, "run.log");
    writeFileSync(path, Array.from({ length: 100 }, (_, i) => `row ${i + 1}`).join("\n") + "\n\n");
    assert.deepEqual(await tailFile(path, 3), ["row 98", "row 99", "row 100"]);
    // A 20-byte window holds only the last few rows (the first may be cut mid-line).
    const small = await tailFile(path, 40, 20);
    assert.ok(small.length < 5);
    assert.equal(small.at(-1), "row 100");
    assert.deepEqual(await tailFile(join(dir, "missing.log")), []);
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
});
