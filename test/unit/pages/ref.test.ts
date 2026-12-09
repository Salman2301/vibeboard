import assert from "node:assert/strict";
import { test } from "node:test";
import { pageRefParam, parsePageRef } from "../../../src/pages/ref.ts";

test("a page param is an id, or <kind>:<slug>", () => {
  assert.equal(parsePageRef("pg_4f2a9c1b7e3d"), "pg_4f2a9c1b7e3d");
  assert.deepEqual(parsePageRef("explore:main"), { kind: "explore", slug: "main" });
  assert.deepEqual(parsePageRef("work:pr-2035"), { kind: "work", slug: "pr-2035" });
  // Only the two kinds count; anything else is taken as an id.
  assert.equal(parsePageRef("issue:12"), "issue:12");
  assert.equal(parsePageRef(":main"), ":main");
});

test("pageRefParam writes what parsePageRef reads", () => {
  for (const ref of ["pg_1", { kind: "explore" as const, slug: "staging" }, { kind: "work" as const, slug: "task-7" }]) {
    assert.deepEqual(parsePageRef(pageRefParam(ref)), ref);
  }
});
