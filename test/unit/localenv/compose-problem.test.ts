// What Local environment says when `docker compose ps` fails (composePsProblem in src/localenv/service.ts).
import assert from "node:assert/strict";
import { test } from "node:test";
import { composePsProblem } from "../../../src/localenv/service.ts";

test("a compose file with an unset variable names the variable and does not blame Docker", () => {
  const output = 'error while interpolating services.umami.environment.APP_SECRET: required variable APP_SECRET is missing a value: APP_SECRET must be set';
  const text = composePsProblem({ code: 1, timedOut: false, output });
  assert.match(text, /needs APP_SECRET set/);
  assert.doesNotMatch(text, /not answering/);
});

test("a compose file that does not parse says so", () => {
  const text = composePsProblem({ code: 1, timedOut: false, output: "yaml: line 3: mapping values are not allowed in this context" });
  assert.match(text, /could not read the compose file: yaml: line 3/);
});

test("other failures and timeouts still say Docker is not answering", () => {
  assert.match(composePsProblem({ code: 1, timedOut: false, output: "Cannot connect to the Docker daemon" }), /^Docker is not answering/);
  assert.match(composePsProblem({ code: null, timedOut: true, output: "" }), /timed out/);
});
