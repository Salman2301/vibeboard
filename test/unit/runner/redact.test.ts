import assert from "node:assert/strict";
import { describe, it } from "node:test";
import { Redactor } from "../../../src/runner/redact.ts";

describe("Redactor", () => {
  it("masks a secret and its URL-encoded form without recursing forever", () => {
    const redactor = new Redactor();
    // A password with "@" and "/" gets encoded once; encoding again used to overflow the stack.
    redactor.addValue("p@ss/word");
    const text = "connect postgres://tms:p%40ss%2Fword@localhost and p@ss/word";
    assert.equal(redactor.redact(text), "connect postgres://tms:•••@localhost and •••");
  });

  it("ignores short values and unrelated env names", () => {
    const redactor = new Redactor();
    redactor.addEnv({ PORT: "4330", HOME_DIR: "/home/someone/very-long-path" });
    assert.equal(redactor.redact("port 4330"), "port 4330");
  });
});
