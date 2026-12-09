import assert from "node:assert/strict";
import { readFileSync } from "node:fs";
import { test } from "node:test";
import type { Project } from "../../../src/shared/types.ts";
import { checkContext, describeContext, MAX_CONTEXT, parseContext } from "../../../src/tasks/context.ts";
import { renderTemplate } from "../../../src/tasks/template.ts";
import { createTestCtx } from "../../helpers/ctx.ts";

const project = { id: "prj_1", name: "Demo" } as Project;

const flow = (id: string, app: string, patch: Record<string, unknown> = {}) => ({
  id,
  name: id,
  app,
  path: `flows/${id}.yaml`,
  screenIds: [`${id}-home`],
  quarantined: false,
  removedAt: null,
  health: { lastStatus: "passed", failure: null, needsSignIn: null },
  ...patch,
});

function ctx() {
  return createTestCtx({
    projects: { config: () => ({ apps: { web: { title: "Web app", platform: "web", runner: "playwright", flowsDir: "e2e" } } }) },
    board: {
      flows: () => [
        flow("signup", "web", { health: { lastStatus: "failed", failure: { stepIndex: 3, step: "click Sign up", message: "Timed out", since: null, imageUrl: null }, needsSignIn: null } }),
        flow("login", "web"),
      ],
      shots: () => [],
      imagePath: () => null,
    },
    comments: { get: () => ({ projectId: "prj_other" }) },
    tasks: { get: () => ({ projectId: "prj_1" }) },
  } as never);
}

test("parseContext keeps known kinds, drops duplicates and refuses the rest", () => {
  assert.deepEqual(parseContext(undefined), []);
  assert.deepEqual(
    parseContext([
      { kind: "flow", id: "signup", extra: 1 },
      { kind: "flow", id: "signup" },
      { kind: "section", id: "web" },
    ]),
    [
      { kind: "flow", id: "signup" },
      { kind: "section", id: "web" },
    ],
  );
  assert.throws(() => parseContext("flow:signup"), /must be a list/);
  assert.throws(() => parseContext([{ kind: "file", id: "x" }]), /context items must be/);
  assert.throws(() => parseContext([{ kind: "flow", id: "" }]), /context items must be/);
  assert.throws(() => parseContext(Array.from({ length: MAX_CONTEXT + 1 }, (_, i) => ({ kind: "flow", id: `f${i}` }))), /at most/);
});

test("checkContext refuses what is not on this project's board", () => {
  const c = ctx();
  try {
    checkContext(c, project, [{ kind: "section", id: "web" }, { kind: "flow", id: "login" }, { kind: "screen", id: "login-home" }, { kind: "task", id: "tsk_1" }]);
    assert.throws(() => checkContext(c, project, [{ kind: "flow", id: "nope" }]), /Unknown flow "nope"/);
    assert.throws(() => checkContext(c, project, [{ kind: "section", id: "ios" }]), /Unknown section/);
    assert.throws(() => checkContext(c, project, [{ kind: "comment", id: "cmt_1" }]), /Unknown comment/);
  } finally {
    c.cleanup();
  }
});

test("a section describes its flows and what fails; the ask prompt carries it", async () => {
  const c = ctx();
  try {
    const described = await describeContext(c, project, [{ kind: "section", id: "web" }, { kind: "flow", id: "signup" }]);
    assert.equal(described.blocks.length, 2);
    assert.match(described.blocks[0].text, /Section Web app \(app web: web, playwright flows in e2e\/\)/);
    assert.match(described.blocks[0].text, /flow signup — flows\/signup\.yaml; screens @signup-home \(failing\)/);
    assert.match(described.blocks[0].text, /1 of 2 flows fail now\./);
    assert.match(described.blocks[1].text, /Failing at step 3: click Sign up\n {2}Error: Timed out/);
    assert.deepEqual(described.flowIds.sort(), ["login", "signup"]);
    assert.deepEqual(described.screenIds, ["signup-home"]);

    const source = readFileSync(new URL("../../../src/tasks/prompts/ask.md", import.meta.url), "utf8");
    const out = renderTemplate(source, {
      task: { id: "tsk_1", number: 1 },
      request: "Fix the sign-up flow",
      author: "Owner",
      context: described.blocks.map((b) => ({ ...b })),
      screenIds: described.screenIds.map((s) => `"${s}"`).join(", "),
      images: [],
      memory: [],
    });
    assert.match(out, /Fix the sign-up flow/);
    assert.match(out, /Section Web app/);
    assert.match(out, /Failing at step 3/);
    assert.match(out, /"signup-home"/);
  } finally {
    c.cleanup();
  }
});

test("the ask prompt names devices only for a project whose apps capture several", () => {
  const source = readFileSync(new URL("../../../src/tasks/prompts/ask.md", import.meta.url), "utf8");
  const base = { task: { id: "tsk_1", number: 1 }, request: "Make it blue", author: "Owner", context: [], images: [], memory: [] };
  const without = renderTemplate(source, { ...base, devices: "" });
  assert.doesNotMatch(without, /--device|@screen-id@mobile/);
  assert.match(without, /it runs the e2e flows from your worktree, and returns the screenshots/);
  const withDevices = renderTemplate(source, { ...base, devices: "desktop, mobile" });
  assert.match(withDevices, /on every device of the app \(desktop, mobile: devices \["mobile"\] or `--device mobile` for fewer\)/);
  assert.match(withDevices, /@screen-id@mobile v2/);
});
