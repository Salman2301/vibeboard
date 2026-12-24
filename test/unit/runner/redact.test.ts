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

  it("masks expanded secret env names and embedded URI passwords", () => {
    const redactor = new Redactor();
    redactor.addEnv({
      AUTH_COOKIE: "sess_cookie_9999",
      STRIPE_ACCESS_KEY: "sk_test_123456",
      SESSION_SECRET: "sess_secret_xyz",
      REDIS_URL: "redis://default:myRedis%21Pass@localhost:6379",
    });
    assert.equal(redactor.redact("cookie=sess_cookie_9999 key=sk_test_123456 sec=sess_secret_xyz"), "cookie=••• key=••• sec=•••");
    assert.equal(redactor.redact("auth failed for myRedis!Pass"), "auth failed for •••");
    assert.equal(redactor.redact("encoded myRedis%21Pass leaked"), "encoded ••• leaked");
  });

  it("does not mask ordinary non-secret env vars", () => {
    const redactor = new Redactor();
    redactor.addEnv({
      POSTGRES_PORT: "5432",
      POSTGRES_USER: "postgres",
      GIT_AUTHOR_NAME: "Alice Example",
      SECURITYSESSIONID: "186a5",
      CACHE_KEY: "board:v1",
    });
    const text = "postgres://postgres@127.0.0.1:5432 by Alice Example (186a5) board:v1";
    assert.equal(redactor.redact(text), text);
  });

  it("masks longest overlapping secret first and escapes regex metacharacters", () => {
    const redactor = new Redactor();
    redactor.addValue("tok_123");
    redactor.addValue("tok_123_extended");
    redactor.addValue("a+b[0].*$");
    assert.equal(redactor.redact("tok_123_extended and tok_123 and a+b[0].*$"), "••• and ••• and •••");
  });
});
