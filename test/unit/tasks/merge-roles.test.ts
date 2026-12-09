// The merge-roles job (Merge as role variants, docs/plans/screen-flows-and-store.md decision 12): screens that differ
// only by a role prefix become one screen with role variants. Launching it checks the screens and the roles and keeps
// the merge in tasks.plan; its prompt asks for ONE flow signed in as the base role, listing the others in a
// vibeboard-roles header; applying it has the board fold the screens together, once, never failing the apply.
import assert from "node:assert/strict";
import { mkdtempSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { test } from "node:test";
import type { RequestCtx, Router } from "../../../src/core/context.ts";
import { HttpError } from "../../../src/core/context.ts";
import { accountsFile, saveAccount } from "../../../src/runner/accounts.ts";
import type { Flow, RoleMerge } from "../../../src/shared/types.ts";
import { registerTaskRoutes } from "../../../src/tasks/routes.ts";
import { owner, taskHarness, WEB_CONFIG } from "../../helpers/task-harness.ts";

const flow = (over: Partial<Flow>): Flow =>
  ({ app: "web", name: "Flow", screenIds: [], roles: [], targetScreen: null, duplicateOf: null, steps: [], deps: [], variantRoles: [], watch: [], quarantined: false, proposedBy: null, removedAt: null, ...over }) as Flow;

const FLOWS: Flow[] = [
  flow({ id: "e2e/owner-dashboard.spec.ts", path: "e2e/owner-dashboard.spec.ts", name: "Owner dashboard", screenIds: ["owner-dashboard"], roles: ["owner"], targetScreen: "owner-dashboard", deps: ["e2e/login.ts"] }),
  flow({ id: "e2e/member-dashboard.spec.ts", path: "e2e/member-dashboard.spec.ts", name: "Member dashboard", screenIds: ["member-dashboard"], roles: ["member"], targetScreen: "member-dashboard", deps: ["e2e/login.ts"] }),
  // A journey that shoots another screen after the viewer's dashboard: it stays, without that screenshot.
  flow({ id: "e2e/viewer-tour.spec.ts", path: "e2e/viewer-tour.spec.ts", name: "Viewer tour", screenIds: ["viewer-dashboard", "viewer-help"], roles: ["viewer"], targetScreen: "viewer-help" }),
];

const screen = (id: string, flowId: string, over: { aliases?: string[]; removedAt?: string } = {}) => ({ id, title: id, route: "/dashboard", app: "web", flowId, aliases: [] as string[], removedAt: null as string | null, ...over });
const SCREENS: Record<string, ReturnType<typeof screen>> = {
  "owner-dashboard": screen("owner-dashboard", "e2e/owner-dashboard.spec.ts"),
  "member-dashboard": screen("member-dashboard", "e2e/member-dashboard.spec.ts", { aliases: ["member-home"] }),
  "viewer-dashboard": screen("viewer-dashboard", "e2e/viewer-tour.spec.ts"),
  "old-dashboard": screen("old-dashboard", "e2e/gone.spec.ts", { removedAt: "x" }),
};

const MERGE: RoleMerge = {
  into: "dashboard",
  members: [
    { screenId: "owner-dashboard", role: "owner" },
    { screenId: "member-dashboard", role: "member" },
  ],
  reason: "same route /dashboard",
};

function harness(opts: { connected?: boolean } = {}) {
  const h = taskHarness(opts);
  const merged: RoleMerge[] = [];
  let failure: Error | null = null;
  Object.assign(h.ctx.services.board, {
    flows: () => FLOWS,
    screen: async (_p: string, id: string) => {
      // The board resolves old ids to the screen they became.
      const hit = SCREENS[id] ?? Object.values(SCREENS).find((s) => s.aliases.includes(id));
      if (!hit) throw new HttpError(404, `No screen "${id}"`, "screen_not_found");
      return hit;
    },
    roleMerges: () => [MERGE],
    mergeRoleScreens: (_p: string, merge: RoleMerge) => {
      merged.push(merge);
      if (failure) throw failure;
      return { into: merge.into, moved: merge.members.map((m) => ({ screenId: m.screenId, shots: 2, comments: 1 })) };
    },
  });
  for (const id of ["owner", "member", "viewer"]) saveAccount(WEB_CONFIG, accountsFile(h.ctx.home, h.project.id), id, { email: `${id}@example.test` });
  return {
    ...h,
    merged,
    failMerge: (error: Error | null) => {
      failure = error;
    },
  };
}

test("merge-roles keeps the merge in tasks.plan and asks for one flow signed in as the base role", async () => {
  const h = harness({ connected: true });
  try {
    const task = await h.tasks.launch(h.project.id, "merge-roles", { merge: MERGE }, owner);
    assert.equal(task.kind, "merge-roles");
    assert.equal(task.title, "Merge roles: dashboard");
    assert.deepEqual(h.core.store.task(task.id)?.plan, MERGE, "the plan is stored with the task for the apply");
    const prompt = (h.launches[0] as { prompt: string }).prompt;
    assert.match(prompt, /^Merge role screens of Demo into one screen with role variants \(vibeboard task #1, task id tsk_/);
    assert.match(prompt, /one screen seen as different roles \(same route \/dashboard\)/);
    assert.match(prompt, /- owner-dashboard as owner \(\/dashboard\): flow e2e\/owner-dashboard\.spec\.ts \(the base\)\n- member-dashboard as member \(\/dashboard\): flow e2e\/member-dashboard\.spec\.ts\n/);
    assert.match(prompt, /Files those flows run:\n- e2e\/login\.ts\n/);
    assert.match(prompt, /under the base role's variables \(OWNER_EMAIL and OWNER_PASSWORD\) with VIBEBOARD_ROLE set to the role/);
    assert.match(prompt, /ONE flow for the screen dashboard, signed in as owner/);
    assert.match(prompt, /2\. Write the flow in e2e\/dashboard\.spec\.ts:\n/);
    assert.match(prompt, /header comment `\/\/ vibeboard-roles: owner, member`/);
    assert.match(prompt, /`await signIn\(page, "owner", login\)`/);
    assert.match(prompt, /`await expectAccess\(page, <a locator only dashboard shows>\)`/);
    assert.match(prompt, /`await shot\(page, testInfo, "dashboard"\)`/);
    assert.match(prompt, /delete the role flows it replaces:\n {3}- e2e\/owner-dashboard\.spec\.ts\n {3}- e2e\/member-dashboard\.spec\.ts\n/);
    assert.match(prompt, /add_flow, then capture \(task_id tsk_\w+\) and wait_run/);
    assert.match(prompt, /do not change the app's code\. Do not commit, push or merge/);
    assert.doesNotMatch(prompt, /shared\/sign-in\.yaml|takeScreenshot/, "no Maestro advice for a Playwright app");
    assert.doesNotMatch(prompt, /\{\{|\}\}/);
  } finally {
    h.cleanup();
  }
});

test("a member flow that shoots other screens too is kept, without its screenshot of the merged screen", async () => {
  const h = harness({ connected: true });
  try {
    const merge = { into: "dashboard", members: [MERGE.members[1], { screenId: "viewer-dashboard", role: "viewer" }], reason: "" };
    const task = await h.tasks.launch(h.project.id, "merge-roles", { merge }, owner);
    assert.equal(h.core.store.task(task.id)?.plan?.reason, "same screen, one per role", "a default reason");
    const prompt = (h.launches[0] as { prompt: string }).prompt;
    assert.match(prompt, /signed in as member/);
    assert.match(prompt, /`\/\/ vibeboard-roles: member, viewer`/);
    assert.match(prompt, /delete the role flows it replaces:\n {3}- e2e\/member-dashboard\.spec\.ts\n {3}Keep these, they shoot other screens too; remove only their screenshot of the merged screens:\n {3}- e2e\/viewer-tour\.spec\.ts: drop viewer-dashboard, keep viewer-help\n/);
  } finally {
    h.cleanup();
  }
});

test("merge-roles needs two screens or more on the board, each a distinct role the project signs in as", async () => {
  const h = harness();
  try {
    const refused = (code: string, message?: RegExp) => (e: HttpError) => e instanceof HttpError && e.status === 400 && e.code === code && (!message || message.test(e.message));
    const launch = (merge?: unknown) => h.tasks.launch(h.project.id, "merge-roles", { merge: merge as RoleMerge }, owner);
    const [ownerDash, memberDash] = MERGE.members;
    await assert.rejects(launch(), refused("merge_required"));
    await assert.rejects(launch({ ...MERGE, into: "two words" }), refused("invalid_merge", /screen id/));
    await assert.rejects(launch({ ...MERGE, members: [ownerDash] }), refused("invalid_merge", /two screens or more/));
    await assert.rejects(launch({ ...MERGE, members: [ownerDash, { ...memberDash, role: "owner" }] }), refused("invalid_merge", /another role/));
    await assert.rejects(launch({ ...MERGE, members: [ownerDash, ownerDash] }), refused("invalid_merge", /merged once/));
    await assert.rejects(launch({ ...MERGE, members: [ownerDash, { ...memberDash, role: "ghost" }] }), refused("invalid_merge", /Unknown role "ghost".*owner, member, viewer/));
    await assert.rejects(launch({ ...MERGE, members: [ownerDash, { screenId: "nope", role: "member" }] }), refused("unknown_screen", /No screen "nope"/));
    await assert.rejects(launch({ ...MERGE, members: [ownerDash, { screenId: "old-dashboard", role: "member" }] }), refused("unknown_screen"), "a removed screen");
    await assert.rejects(launch({ ...MERGE, members: [ownerDash, { screenId: "member-home", role: "member" }] }), refused("unknown_screen"), "an old id of another screen");
    // `into` must not fold a removed screen's history (or another app's screen) into the merged one.
    await assert.rejects(launch({ ...MERGE, into: "old-dashboard" }), refused("invalid_merge", /"old-dashboard" is a removed screen's id/));
    SCREENS["mobile-dashboard"] = { ...screen("mobile-dashboard", "e2e/gone.spec.ts"), app: "mobile" };
    try {
      await assert.rejects(launch({ ...MERGE, into: "mobile-dashboard" }), refused("invalid_merge", /a screen of another app \(mobile\)/));
    } finally {
      delete SCREENS["mobile-dashboard"];
    }
    assert.equal(h.tasks.list(h.project.id).length, 0, "no task was created");
  } finally {
    h.cleanup();
  }
});

test("HTTP launches merge-roles with a merge body and refuses a malformed one", async () => {
  const h = harness();
  try {
    const routes = new Map<string, (rc: RequestCtx) => unknown>();
    const router = new Proxy({}, { get: (_t, verb: string) => (path: string, handler: (rc: RequestCtx) => unknown) => routes.set(`${verb.toUpperCase()} ${path}`, handler) }) as unknown as Router;
    registerTaskRoutes(router, h.tasks, h.core.prompts);
    const post = routes.get("POST /api/p/:project/tasks") as (rc: RequestCtx) => Promise<{ id: string; kind: string }>;
    const rc = (body: unknown) => ({ project: () => h.project, body: async () => body, viewer: { role: "owner", name: "Owner" }, params: {}, query: new URLSearchParams() }) as unknown as RequestCtx;
    await assert.rejects(post(rc({ kind: "merge-roles", merge: { into: "dashboard", members: "owner-dashboard" } })), (e: HttpError) => e.code === "invalid_body");
    const task = await post(rc({ kind: "merge-roles", merge: MERGE }));
    assert.equal(task.kind, "merge-roles");
    assert.deepEqual(h.core.store.task(task.id)?.plan, MERGE);
  } finally {
    h.cleanup();
  }
});

/** A merge-roles task with one try on top of its fork, in review. */
async function reviewedTask(h: ReturnType<typeof harness>) {
  for (const [k, v] of [["user.name", "vibeboard test"], ["user.email", "test@vibeboard.local"], ["commit.gpgsign", "false"]]) h.repo.git("config", k, v);
  const task = await h.tasks.launch(h.project.id, "merge-roles", { merge: MERGE }, owner);
  const wt = join(mkdtempSync(join(tmpdir(), "vibeboard-try-")), "wt");
  h.repo.git("worktree", "add", "-q", "--detach", wt, h.head);
  writeFileSync(join(wt, "e2e/dashboard.spec.ts"), "// vibeboard-roles: owner, member\n");
  h.repo.git("-C", wt, "add", "-A");
  h.repo.git("-C", wt, "commit", "-qm", "try 1");
  const sha = h.repo.git("-C", wt, "rev-parse", "HEAD");
  h.repo.git("worktree", "remove", "--force", wt);
  h.core.store.insertIteration({ n: 1, taskId: task.id, ref: `refs/vibeboard/tasks/${task.id}/1`, sha, tree: h.repo.git("rev-parse", `${sha}^{tree}`), label: "Try 1", summary: "", source: "agent", shotIds: [], runIds: [], regressions: [], missing: [], model: null, behindBy: 0, createdAt: new Date().toISOString(), seenAt: null });
  h.core.store.updateTask(task.id, { state: "review" });
  return task;
}

test("applying a merge-roles task has the board merge its screens once, with the plan it was launched with", async () => {
  const h = harness();
  try {
    const task = await reviewedTask(h);
    await h.tasks.apply({ taskId: task.id, iteration: 1, mode: "merge", push: false }, owner);
    await h.core.serial(task.id, async () => undefined);
    const done = h.tasks.get(task.id);
    assert.equal(done.state, "applied", done.error ?? "");
    assert.equal(done.error, null);
    assert.deepEqual(h.merged, [MERGE], "merged once, though both the landing and the resolve ask for it");
    const record = h.core.store.kvGet<{ into: string; moved: unknown[]; error: string | null } | null>(`role-merge:${task.id}`, null);
    assert.equal(record?.into, "dashboard");
    assert.equal(record?.moved.length, 2);
    h.tasks.applier.mergeRoles(h.core.row(task.id));
    assert.equal(h.merged.length, 1, "a merge that worked is never run again");
  } finally {
    h.tasks.applier.stopTimers();
    h.cleanup();
  }
});

test("a board merge that fails is logged on the task and does not fail the apply", async () => {
  const h = harness();
  try {
    const task = await reviewedTask(h);
    h.failMerge(new Error("screen dashboard is locked"));
    await h.tasks.apply({ taskId: task.id, iteration: 1, mode: "merge", push: false }, owner);
    await h.core.serial(task.id, async () => undefined);
    const done = h.tasks.get(task.id);
    assert.equal(done.state, "applied");
    assert.equal(done.error, "Applied, but the screens were not merged on the board: screen dashboard is locked");
    assert.equal(h.merged.length, 2, "tried at the landing and again when it resolved");
    // A later call (a retry) runs it again once the board can.
    h.failMerge(null);
    assert.equal(h.tasks.applier.mergeRoles(h.core.row(task.id))?.error, null);
    assert.equal(h.merged.length, 3);
  } finally {
    h.tasks.applier.stopTimers();
    h.cleanup();
  }
});

test("other kinds never merge screens on apply", () => {
  const h = harness();
  try {
    const row = { ...h.core.store.tasks(h.project.id)[0], kind: "ask", plan: MERGE } as Parameters<typeof h.tasks.applier.mergeRoles>[0];
    assert.equal(h.tasks.applier.mergeRoles(row), null);
    assert.equal(h.merged.length, 0);
  } finally {
    h.cleanup();
  }
});

test("the Prompts editor previews merge-roles with the board's first suggestion", async () => {
  const h = harness();
  try {
    Object.assign(h.ctx.services.comments, { list: () => [] });
    const vars = (await h.core.vars.previewVars("merge-roles", h.project.id, null, 7)) as { merge: { into: string; base: string; roles: string }; file: string; remove: { path: string }[] };
    assert.deepEqual([vars.merge.into, vars.merge.base, vars.merge.roles, vars.file], ["dashboard", "owner", "owner, member", "e2e/dashboard.spec.ts"]);
    assert.deepEqual(
      vars.remove.map((r) => r.path),
      ["e2e/owner-dashboard.spec.ts", "e2e/member-dashboard.spec.ts"],
    );
  } finally {
    h.cleanup();
  }
});
