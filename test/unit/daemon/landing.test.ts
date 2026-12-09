// A guest link's ?to= (Share this screen): only a board path of a project the link covers is followed.
import assert from "node:assert/strict";
import { test } from "node:test";
import { landingPath } from "../../../src/daemon/server.ts";

test("a board, or a page's board, of a covered project, with its query", () => {
  assert.equal(landingPath("/p/demo/board?screen=checkout", ["demo"]), "/p/demo/board?screen=checkout");
  assert.equal(landingPath("/p/demo/board", ["demo", "other"]), "/p/demo/board");
  assert.equal(landingPath("/p/demo/explore/staging?screen=a&devices=desktop,mobile", ["demo"]), "/p/demo/explore/staging?screen=a&devices=desktop,mobile");
  assert.equal(landingPath("/p/demo/work/issue-12.fix?screen=a", ["demo"]), "/p/demo/work/issue-12.fix?screen=a");
});

test("anything else lands as before", () => {
  for (const to of [
    null,
    "",
    "https://evil.example/p/demo/board",
    "//evil.example/p/demo/board",
    "/\\evil.example",
    "/p/other/board",
    "/p/demo/setup",
    "/p/demo/tasks/3",
    "/settings",
    "/p/demo/board\r\nSet-Cookie: x=1",
    "/p/demo/board#frag",
    "/p/d%E9mo/board",
    "/p/demo/board?screen=é",
  ]) {
    assert.equal(landingPath(to, ["demo"]), null, String(to));
  }
});
