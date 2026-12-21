// web/src/state/share.ts: a refetch keeps every object that says the same as before.
import assert from "node:assert/strict";
import { test } from "node:test";
import { sameList, share } from "../../../web/src/state/share.ts";

test("an equal answer is the old one; a changed one keeps the parts that did not change", () => {
  const before = { project: { id: "p" }, screens: [{ id: "a", badges: ["new"] }, { id: "b", badges: [] }], git: null };
  assert.equal(share(before, structuredClone(before)), before);
  const next = structuredClone(before);
  next.screens[1].badges.push("stale" as never);
  const out = share(before, next);
  assert.deepEqual(out, next);
  assert.notEqual(out, before);
  assert.equal(out.project, before.project);
  assert.equal(out.screens[0], before.screens[0]);
  assert.notEqual(out.screens[1], before.screens[1]);
});

test("added, removed and undefined keys, lengths and types count as changes", () => {
  const cases: [unknown, unknown][] = [
    [{ a: 1 }, { a: 1, b: undefined }],
    [{ a: 1, b: undefined }, { a: 1 }],
    [{ a: undefined }, { b: undefined }],
    [[1, 2], [1]],
    [[1], [1, 2]],
    [[], {}],
    [{}, []],
    [null, {}],
    [{}, null],
    ["1", 1],
  ];
  for (const [prev, next] of cases) {
    const out = share(prev, next);
    assert.deepStrictEqual(out, next);
    assert.notEqual(out, prev);
  }
  const map = new Map([["a", 1]]);
  assert.notEqual(share({ map: new Map(map) }, { map }).map, undefined);
  assert.equal(share({ map: new Map() }, { map }).map, map);
});

test("random values: the result always equals the new value, and is the old one exactly when they are equal", () => {
  let seed = 11;
  const pick = (n: number) => (seed = (seed * 48271) % 2147483647) % n;
  const make = (depth: number): unknown => {
    const kind = pick(depth > 0 ? 6 : 4);
    if (kind === 0) return pick(3);
    if (kind === 1) return ["x", "y", ""][pick(3)];
    if (kind === 2) return null;
    if (kind === 3) return pick(2) === 0;
    if (kind === 4) return Array.from({ length: pick(4) }, () => make(depth - 1));
    return Object.fromEntries(["a", "b", "c"].slice(pick(3)).map((k) => [k, make(depth - 1)]));
  };
  for (let i = 0; i < 3000; i++) {
    const prev = make(3);
    const next = pick(3) === 0 ? structuredClone(prev) : make(3);
    const [p, n] = [JSON.stringify(prev), JSON.stringify(next)];
    const out = share(prev, next);
    assert.equal(JSON.stringify(out), n);
    assert.equal(JSON.stringify(prev), p);
    if (typeof prev === "object" && prev !== null) assert.equal(out === prev, p === n);
  }
});

test("sameList compares one by one", () => {
  const o = {};
  assert.ok(sameList([o, NaN], [o, NaN]));
  assert.ok(!sameList([o], [{}]));
  assert.ok(!sameList([1], [1, 2]));
});
