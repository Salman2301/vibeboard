// The board's mention tokens (web/src/board/model.ts tokenize): @screen, @screen v2, @screen@device (v2), @task#3.
import assert from "node:assert/strict";
import { test } from "node:test";
import { tokenize } from "../../../web/src/board/model.ts";

test("a screen on a device is one token with its device and version", () => {
  assert.deepEqual(tokenize("see @home@mobile v2 now"), [
    { kind: "text", text: "see " },
    { kind: "screen", raw: "@home@mobile v2", id: "home", device: "mobile", version: 2 },
    { kind: "text", text: " now" },
  ]);
  assert.deepEqual(tokenize("@Home@Tablet"), [{ kind: "screen", raw: "@Home@Tablet", id: "home", device: "tablet", version: null }]);
});

test("screens without a device, tasks, code and e-mail addresses read as before", () => {
  assert.deepEqual(
    tokenize("@home v3 and @task#4, `code`, ana@example.com").filter((t) => t.kind !== "text"),
    [
      { kind: "screen", raw: "@home v3", id: "home", device: null, version: 3 },
      { kind: "task", raw: "@task#4", number: 4 },
      { kind: "code", text: "code" },
    ],
  );
});
