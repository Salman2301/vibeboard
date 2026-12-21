// Toasts: a project's notification pops up only on that project's pages or on pages outside any project.
import assert from "node:assert/strict";
import { test } from "node:test";
import { projectSlugOfPath, toastsHere } from "../../../web/src/state/notify-scope.ts";

test("a project's notification toasts on its own pages and on Home, never on another project's board", () => {
  assert.equal(projectSlugOfPath("/p/pern-store/board?screen=x"), "pern-store");
  assert.equal(projectSlugOfPath("/inbox"), null);
  assert.equal(toastsHere("pern-store", "/p/pern-store/board"), true);
  assert.equal(toastsHere("pern-store", "/p/saas-starter/board"), false);
  assert.equal(toastsHere("pern-store", "/"), true);
  assert.equal(toastsHere(null, "/p/saas-starter/board"), true);
});
