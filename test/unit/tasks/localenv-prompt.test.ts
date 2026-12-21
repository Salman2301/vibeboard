// The local environment prompt: what it tells the agent about editing the owner's existing files.
import { test } from "node:test";
import assert from "node:assert/strict";
import { readFileSync } from "node:fs";

const LOCALENV = readFileSync(new URL("../../../src/tasks/prompts/localenv.md", import.meta.url), "utf8");

test("the local environment prompt asks to keep an edited file's line endings, so a CRLF package.json is not one big diff", () => {
  assert.match(LOCALENV, /keep its line endings \(CRLF stays CRLF\)/);
  assert.match(LOCALENV, /change only the lines you need/);
});
