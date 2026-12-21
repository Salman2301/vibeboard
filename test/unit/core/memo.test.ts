// DbMemo: an answer is handed out again until a row, one of its parts or its age changes.
import assert from "node:assert/strict";
import { DatabaseSync } from "node:sqlite";
import { test } from "node:test";
import { keepStatements } from "../../../src/core/db.ts";
import { DbMemo, jsonOf } from "../../../src/core/memo.ts";
import { createTestCtx } from "../../helpers/ctx.ts";

test("an answer is kept while nothing changed, and made again after a write, another part or its age", async () => {
  const ctx = createTestCtx();
  try {
    const memo = new DbMemo(ctx.db);
    let made = 0;
    const ask = (part = "a", age = 60_000) => memo.get("n", [part], age, async () => ({ made: ++made }));
    const first = await ask();
    assert.equal(await ask(), first);
    ctx.db.prepare("INSERT INTO kv (key, value, updated_at) VALUES ('k', 'v', 't')").run();
    assert.deepEqual(await ask(), { made: 2 }, "a write on this connection");
    const other = new DatabaseSync(`${ctx.home}/vibeboard.db`);
    other.exec("UPDATE kv SET value = 'w'");
    other.close();
    assert.deepEqual(await ask(), { made: 3 }, "a write on another connection");
    assert.deepEqual(await ask("b"), { made: 4 }, "another part");
    assert.deepEqual(await ask("b", -1), { made: 5 }, "too old");
  } finally {
    ctx.cleanup();
  }
});

test("callers that ask at once share one answer, and a failure is not kept", async () => {
  const ctx = createTestCtx();
  try {
    const memo = new DbMemo(ctx.db);
    let calls = 0;
    const slow = () => memo.get("s", [], 60_000, async () => (await new Promise((r) => setTimeout(r, 5)), { calls: ++calls }));
    const [a, b] = await Promise.all([slow(), slow()]);
    assert.equal(a, b);
    assert.equal(calls, 1);
    await assert.rejects(memo.get("f", [], 60_000, async () => Promise.reject(new Error("no"))), /no/);
    assert.deepEqual(await memo.get("f", [], 60_000, async () => ({ ok: true })), { ok: true });
    assert.equal(jsonOf(a), '{"calls":1}');
    assert.equal(jsonOf(undefined), "null");
  } finally {
    ctx.cleanup();
  }
});

test("a kept statement gives each call its own rows, also after the table changed", () => {
  const db = keepStatements(new DatabaseSync(":memory:"));
  db.exec("CREATE TABLE t (a INTEGER)");
  const sql = "SELECT * FROM t WHERE a >= ? ORDER BY a";
  for (const a of [1, 2, 3]) db.prepare("INSERT INTO t VALUES (?)").run(a);
  assert.equal(db.prepare(sql), db.prepare(sql));
  const two = db.prepare(sql).all(2);
  assert.equal(db.prepare(sql).all(1).length, 3);
  assert.equal(two.length, 2);
  db.exec("ALTER TABLE t ADD COLUMN b TEXT DEFAULT 'x'");
  assert.deepEqual({ ...db.prepare(sql).get(3) }, { a: 3, b: "x" });
  db.close();
});
