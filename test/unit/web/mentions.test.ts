// Screen mentions in comments and thread text: @screen, @screen@device vN and @task#n, but never the `@` of an
// email, a version pin (pnpm@8) or a scoped package (@playwright/test).
import assert from "node:assert/strict";
import { test } from "node:test";
import { tokenize } from "../../../web/src/board/model.ts";

const mentions = (text: string) => tokenize(text).filter((t) => t.kind === "screen" || t.kind === "task");

test("emails, version pins and scoped packages are plain text, not screen mentions", () => {
  assert.deepEqual(mentions("Sign in as member@vibeboard.test with pnpm@8 and @playwright/test"), []);
});

test("a screen mention at the start, after a space or with a device and version still counts", () => {
  assert.deepEqual(
    mentions("@home and @settings@mobile v2, see @task#3").map((t) => ("id" in t ? t.id : t.kind === "task" ? `#${t.number}` : "")),
    ["home", "settings", "#3"],
  );
});
