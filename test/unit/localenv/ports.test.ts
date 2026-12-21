// The localenv prompt's suggested ports: taken from no other project's local env and free on this machine.
import assert from "node:assert/strict";
import { test } from "node:test";
import { freePortBase, portsInEnv } from "../../../src/localenv/ports.ts";

test("ports in env values are found in URLs and bare values", () => {
  assert.deepEqual(portsInEnv({ DATABASE_URL: "postgres://u:p@localhost:54329/app", PGPORT: "54330", NAME: "app" }).sort(), [54329, 54330]);
});

test("the suggested block skips ports another project uses and ports something listens on", async () => {
  const listening = new Set([54345]);
  assert.equal(await freePortBase([54331], async (p) => !listening.has(p)), 54350);
  assert.equal(await freePortBase([], async () => true), 54330);
  assert.equal(await freePortBase([], async () => false), null);
});
