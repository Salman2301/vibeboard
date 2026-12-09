import assert from "node:assert/strict";
import { test } from "node:test";
import { parseMentions, resolveMentions, type MentionLookup } from "../../../src/comments/mentions.ts";
import { OWNER, insertScreen, insertTask, setup } from "./fixtures.ts";

const pick = (text: string) => parseMentions(text).map((m) => (m.kind === "task" ? `task#${m.number}` : `${m.screenId}${m.version ? ` v${m.version}` : ""}`));

test("parses screens, versions and tasks", () => {
  assert.deepEqual(pick("see @home and @chat-thread v2, then @task#3."), ["home", "chat-thread v2", "task#3"]);
  assert.deepEqual(pick("@home\n@profile_edit v10"), ["home", "profile_edit v10"]);
  assert.deepEqual(pick("(@home) @home."), ["home", "home"]);
  assert.deepEqual(pick("@app.settings works, @end."), ["app.settings", "end"]);
});

test("ignores e-mail addresses, paths and doubled at-signs", () => {
  assert.deepEqual(pick("mail ana@example.com or see src/@home or @@home or x-@home"), []);
});

test("reports the raw text and its position", () => {
  const [m] = parseMentions("fix @home v2 now");
  assert.equal(m.raw, "@home v2");
  assert.equal(m.index, 4);
});

const lookup: MentionLookup = {
  screen: (id) => ({ home: { id: "home", versions: 2 }, start: { id: "home", versions: 2 }, profile: { id: "profile", versions: 1 } })[id] ?? null,
  task: (n) => (n === 3 ? { id: "task-3" } : null),
};

test("only known screens and tasks resolve; unknown ones stay text", () => {
  const resolved = resolveMentions("@home v2 @nope @task#3 @task#9 @t3 please", lookup);
  assert.deepEqual(
    resolved.map((m) => m.raw),
    ["@home v2", "@task#3"],
  );
});

test("aliases resolve to the current id; versions out of range are dropped", () => {
  const [alias, outOfRange, zero] = resolveMentions("@start v1 and @home v3 and @profile v0", lookup);
  assert.deepEqual(alias, { kind: "screen", raw: "@start v1", index: 0, screenId: "home", device: null, version: 1 });
  assert.equal(outOfRange.kind === "screen" && outOfRange.version, null);
  assert.equal(outOfRange.raw, "@home");
  assert.equal(zero.kind === "screen" && zero.version, null);
});

test("the service validates mentions against the project's screens and tasks", () => {
  const f = setup();
  try {
    insertScreen(f.ctx, "p1", "Settings-Page", { versions: 3 });
    insertTask(f.ctx, "p1", "task-a", 3);
    const comment = f.service.create("p1", { x: 0, y: 0, text: "like @start v2 and @settings-page v3, see @task#3, not @ghost or @task#4" }, OWNER);
    assert.deepEqual(
      f.service.mentions("p1", comment.text).map((m) => (m.kind === "task" ? `task ${m.number}` : `${m.screenId} ${m.version}`)),
      ["home 2", "Settings-Page 3", "task 3"],
    );
    assert.equal(comment.text, "like @start v2 and @settings-page v3, see @task#3, not @ghost or @task#4", "the text is stored as written");
  } finally {
    f.cleanup();
  }
});

test("a screen on a device: @screen@device and @screen@device v2", () => {
  assert.deepEqual(pick("see @home@mobile and @home@mobile v2."), ["home", "home v2"]);
  const [m] = parseMentions("fix @Home@Mobile v2 now");
  assert.equal(m.kind === "screen" && m.device, "mobile");
  assert.equal(m.raw, "@Home@Mobile v2");
  const [plain] = parseMentions("@home v2");
  assert.equal(plain.kind === "screen" ? plain.device : undefined, null);
});

test("devices resolve against the screen's own device versions; unknown devices stay text", () => {
  const devices: MentionLookup = {
    screen: (id) => (id === "home" ? { id: "home", versions: 3, devices: { desktop: 3, mobile: 1 } } : id === "profile" ? { id: "profile", versions: 2 } : null),
    task: () => null,
  };
  const [mobile, tooFar, desktop, watch, plain] = resolveMentions("@home@mobile v1, @home@mobile v2, @home@desktop v3, @home@watch v1, @profile@mobile v1", devices);
  assert.deepEqual(mobile, { kind: "screen", raw: "@home@mobile v1", index: 0, screenId: "home", device: "mobile", version: 1 });
  assert.deepEqual([tooFar.raw, tooFar.kind === "screen" && tooFar.device, tooFar.kind === "screen" && tooFar.version], ["@home@mobile", "mobile", null], "mobile has one version");
  assert.deepEqual([desktop.raw, desktop.kind === "screen" && desktop.version], ["@home@desktop v3", 3]);
  assert.deepEqual([watch.raw, watch.kind === "screen" && watch.device, watch.kind === "screen" && watch.version], ["@home", null, null], "a device the app does not have is text");
  assert.deepEqual([plain.raw, plain.kind === "screen" && plain.device], ["@profile", null], "an app without devices");
});
