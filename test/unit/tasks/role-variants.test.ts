// Comments on role variants (docs/plans/screen-flows-and-store.md decision 13): a comment pins to one (role, device)
// variant, stored under a key such as "tablet@member" or "@member" (src/shared/variants.ts), and the task prompt names
// it as "<device> as <role>" while the capture still asks for the device alone (the role variants are captured with it).
import assert from "node:assert/strict";
import { test } from "node:test";
import type { Services } from "../../../src/core/context.ts";
import type { VibeBoardConfig } from "../../../src/shared/config.ts";
import type { Comment, ScreenRoles, Shot } from "../../../src/shared/types.ts";
import { describeContext } from "../../../src/tasks/context.ts";
import { deviceSuffix, screenMention } from "../../../src/tasks/naming.ts";
import { owner, taskHarness, WEB_CONFIG } from "../../helpers/task-harness.ts";

const DEVICES_CONFIG = { version: 1, apps: { web: { ...WEB_CONFIG.apps.web, devices: ["desktop", "tablet"] } } } as unknown as VibeBoardConfig;

const shot = (id: string, device: string, version: number): Shot =>
  ({ id, screenId: "home", app: "web", device, version, pageId: null, imageHash: null, capture: device.startsWith("tablet") ? { viewport: { w: 800, h: 1280 }, dpr: 2, fold: null } : null, git: { branch: "main", head: "abc1234def", dirty: false, tree: "t" } }) as unknown as Shot;

const SHOTS: Record<string, Shot> = { sht_base: shot("sht_base", "", 2), sht_tablet: shot("sht_tablet", "tablet@member", 3), sht_member: shot("sht_member", "@member", 4) };

const comment = (id: string, number: number, shotId: string, text: string): Comment =>
  ({ id, projectId: "prj_1", number, screenId: "home", shotId, device: SHOTS[shotId].device, x: 10, y: 10, text, approval: "approved", status: "open", annotations: [], attachments: [], replies: [], target: null, author: owner }) as unknown as Comment;

const COMMENTS: Record<string, Comment> = {
  cmt_1: comment("cmt_1", 1, "sht_tablet", "Bigger title"),
  cmt_2: comment("cmt_2", 2, "sht_member", "No billing link for members"),
  cmt_3: comment("cmt_3", 3, "sht_base", "Make the plans table denser"),
};

function harness(config: VibeBoardConfig, variants?: ScreenRoles) {
  const h = taskHarness();
  Object.assign(h.ctx.services.projects, { config: () => config });
  Object.assign(h.ctx.services.comments, { get: (id: string) => COMMENTS[id], list: () => [] });
  Object.assign(h.ctx.services.board, {
    shot: (id: string) => SHOTS[id],
    screen: async () => ({ id: "home", title: "Home", route: "/", app: "web", flowId: "e2e/home.spec.ts", badges: [], current: SHOTS.sht_base, devices: { "@member": { current: SHOTS.sht_member } }, variants }),
  } as unknown as Partial<Services["board"]>);
  return h;
}

const TASK = { id: "tsk_1", number: 4, branch: "vibeboard/home-4", targetBranch: "main" };

test("a comment on a role variant names its device and role, and captures the device alone", async () => {
  const h = harness(DEVICES_CONFIG);
  try {
    const vars = await h.core.vars.commentVars(h.project, TASK, COMMENTS.cmt_1, { others: [COMMENTS.cmt_2] });
    const text = h.core.prompts.render("comment", vars, h.project.id);
    assert.match(text, /Screen: Home \(home\) on tablet \(800×1280\) as member, v3/);
    assert.match(text, /capture \(task_id tsk_1, screens \["home"\], devices \["tablet"\]\)/, "the capture takes a device id: the member variant comes with it");
    assert.match(text, /--screen home --device tablet`/);
    assert.match(text, /The comment is on the screen as member sees it/);
    assert.match(text, /comment #2 \(id cmt_2\) on @home \(desktop\) as member: No billing link for members/, "the primary device's member variant");
    assert.doesNotMatch(text, /tablet@member|@member\b|\{\{|\}\}/, "no raw variant keys");
    const reply = h.core.prompts.render("reply", await h.core.vars.replyVars(h.project, TASK, COMMENTS.cmt_1, { author: owner, text: "And bolder" }), h.project.id);
    assert.match(reply, /screen @home on tablet as member\) from Owner/);
    // A new comment added to the task (a pin on its try) reads as one, and says how to continue a flow.
    const added = h.core.prompts.render("reply", await h.core.vars.replyVars(h.project, TASK, COMMENTS.cmt_1, { author: owner, text: "Continue the flow with I train at home" }, { newComment: true }), h.project.id);
    assert.match(added, /^New comment #\d+ \(comment id cmt_1\) from Owner, pinned on @home on tablet as member as this task's try shows it; it continues task #\d+ in this thread:/);
    assert.match(added, /Extend the flow that reaches @home past it/);
    assert.doesNotMatch(added, /New reply on/);
    assert.doesNotMatch(reply, /New comment #/);
  } finally {
    h.cleanup();
  }
});

test("an app with one device names the role alone", async () => {
  const h = harness(WEB_CONFIG);
  try {
    const text = h.core.prompts.render("comment", await h.core.vars.commentVars(h.project, TASK, COMMENTS.cmt_2), h.project.id);
    assert.match(text, /Screen: Home \(home\) as member, v4 · app Web/);
    assert.match(text, /capture \(task_id tsk_1, screens \["home"\]\), then wait_run/, "no device to ask for");
    const regression = h.core.prompts.render("regression", await h.core.vars.regressionVars(h.project, TASK, SHOTS.sht_member, ""), h.project.id);
    assert.match(regression, /Screen: Home \(home\) as member \(a role variant: the screen's flow run signed in as member\) · app Web/);
    assert.match(regression, /mentioning @home as member\./);
  } finally {
    h.cleanup();
  }
});

test("on a screen shown as several roles, a comment on the flow's own role names that role too", async () => {
  const h = harness(WEB_CONFIG, { base: "admin", primary: "admin", ticked: ["admin", "member"], edited: false });
  try {
    const text = h.core.prompts.render("comment", await h.core.vars.commentVars(h.project, TASK, COMMENTS.cmt_3, { others: [COMMENTS.cmt_2] }), h.project.id);
    assert.match(text, /Screen: Home \(home\) as admin, v2 · app Web/);
    assert.match(text, /The comment is on the screen as admin sees it .*keep the other roles' view as it is/);
    assert.match(text, /comment #2 \(id cmt_2\) on @home as member: No billing link for members/);
    const reply = h.core.prompts.render("reply", await h.core.vars.replyVars(h.project, TASK, COMMENTS.cmt_3, { author: owner, text: "Denser still" }), h.project.id);
    assert.match(reply, /screen @home as admin\) from Owner/);
  } finally {
    h.cleanup();
  }
  // A screen of one role: nothing to tell apart, so no role is named.
  const plain = harness(WEB_CONFIG, { base: "admin", primary: "admin", ticked: ["admin"], edited: false });
  try {
    const text = plain.core.prompts.render("comment", await plain.core.vars.commentVars(plain.project, TASK, COMMENTS.cmt_3), plain.project.id);
    assert.match(text, /Screen: Home \(home\), v2 · app Web/);
    assert.doesNotMatch(text, /as admin/);
  } finally {
    plain.cleanup();
  }
});

test("attached comments and screens name their role variants too", async () => {
  const h = harness(DEVICES_CONFIG);
  try {
    const described = await describeContext(h.ctx, h.project, [
      { kind: "comment", id: "cmt_2" },
      { kind: "screen", id: "home" },
    ]);
    const [noted, screen] = described.blocks.map((b) => b.text);
    assert.match(noted, /^Comment #2 by Owner on @home \(desktop\) as member \(open\): No billing link for members/);
    assert.match(screen, /Current version on desktop: v2/);
    assert.match(screen, /Current version on desktop as member: v4/);
  } finally {
    h.cleanup();
  }
});

test("file names and mentions of a role variant spell out the role", () => {
  assert.equal(deviceSuffix(""), "");
  assert.equal(deviceSuffix("mobile"), "@mobile");
  assert.equal(deviceSuffix("@member"), "-as-member");
  assert.equal(deviceSuffix("tablet@member"), "@tablet-as-member");
  assert.equal(screenMention("home", ""), "@home");
  assert.equal(screenMention("home", "mobile"), "@home@mobile");
  assert.equal(screenMention("home", "@member"), "@home as member");
  assert.equal(screenMention("home", "tablet@member"), "@home@tablet as member");
});
