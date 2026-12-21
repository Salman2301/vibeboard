// vibeboard: Apply a try
// A thread's try on a phone: the Apply button, the menu beside it, an apply that git could not sign, and the applied
// thread. The fixture has no T3, so the thread's own answers are made up here (page.route) on the seeded project; no
// request of these flows changes the instance.
import { expect, test, type Page } from "@playwright/test";
import type { ApplyPlan, Task } from "../src/shared/types.ts";
import { apiGet, paintOverSeedValues, prepare, PROJECT, shot, waitForApp } from "./vibeboard.ts";

const PHONE = { width: 390, height: 844 };
const AT = "2026-01-05T09:00:00.000Z";
const SIGN_ERROR = "Could not sign the commit: 1Password: Could not connect to socket. Is the agent running?";

async function thread(over: Partial<Task> = {}): Promise<Task> {
  const project = await apiGet<{ id: string }>(`/api/p/${PROJECT}`);
  const id = "tsk_e2e_apply";
  return {
    id,
    projectId: project.id,
    kind: "comment",
    number: 42,
    commentIds: [],
    flowId: null,
    title: "home: Make the title bigger",
    threadId: "th_e2e",
    thread: null,
    mode: "worktree",
    forkRef: null,
    forkSha: null,
    targetBranch: "main",
    branch: "vibeboard/home-42",
    worktreePath: null,
    setupAt: AT,
    state: "review",
    error: null,
    model: null,
    runtimeMode: null,
    iterations: [{ n: 1, taskId: id, ref: "", sha: "a".repeat(40), tree: "b".repeat(40), label: "Bigger title", summary: "The title is 32px now.", source: "agent", shotIds: [], runIds: [], regressions: [], missing: [], model: null, behindBy: 0, createdAt: AT, seenAt: AT }],
    appliedIteration: null,
    appliedCommit: null,
    apply: null,
    pr: null,
    context: [],
    pageId: null,
    budget: null,
    budgetUsed: 0,
    heal: null,
    tableId: null,
    station: null,
    createdAt: AT,
    updatedAt: AT,
    ...over,
  };
}

/** The thread's page on a phone, with `task` as the project's only thread. */
async function openThread(page: Page, task: Task): Promise<void> {
  await page.setViewportSize(PHONE);
  await prepare(page);
  await page.route(`**/api/p/${PROJECT}/tasks**`, (route) => route.fulfill({ json: [task] }));
  await page.route(`**/api/tasks/${task.id}**`, (route) => route.fulfill({ json: task }));
  await page.route(`**/api/tasks/${task.id}/messages**`, (route) => route.fulfill({ json: [] }));
  await page.goto(`/p/${PROJECT}/threads/${task.number}`);
  await waitForApp(page);
  await expect(page.getByText("Bigger title").first()).toBeVisible();
}

test("A try to apply", async ({ page }, testInfo) => {
  await openThread(page, await thread());
  await expect(page.getByRole("button", { name: /^Apply to main/ })).toBeVisible();
  await shot(page, testInfo, "apply-ready");
  await page.getByRole("button", { name: "More ways to apply" }).click();
  await expect(page.getByText(/Open a pull request/)).toBeVisible();
  await expect(page.getByText(/Copy as a branch/)).toBeVisible();
  await shot(page, testInfo, "apply-menu");
});

test("One tap applies, or asks", async ({ page }, testInfo) => {
  const task = await thread();
  const plan: ApplyPlan = { taskId: task.id, iteration: 1, target: "main", targetSha: "c".repeat(40), base: "c".repeat(40), baseKind: "fork", conflicts: [], wipConflicts: [], files: [{ path: "src/app.ts", kind: "modified", additions: 2, deletions: 1, flags: [], selected: true }], needsVerify: false, unpushed: [], hasOrigin: true, landingCheckout: null, regressions: [] };
  const sent: unknown[] = [];
  await openThread(page, task);
  await page.route(`**/api/tasks/${task.id}/apply-plan**`, (route) => route.fulfill({ json: plan }));
  await page.route(`**/api/tasks/${task.id}/apply`, (route) => (sent.push(route.request().postDataJSON()), route.fulfill({ json: task })));
  const apply = page.getByRole("button", { name: /^Apply to main/ });
  await apply.click();
  await expect.poll(() => sent).toEqual([{ iteration: 1, mode: "merge", push: false, files: ["src/app.ts"] }]);
  await expect(page.getByRole("dialog")).toHaveCount(0);

  plan.conflicts = ["src/app.ts"];
  await apply.click();
  await expect(page.getByRole("dialog")).toContainText("It clashes with main");
  expect(sent).toHaveLength(1);
  await shot(page, testInfo, "apply-conflict");
});

test("An apply git could not sign", async ({ page }, testInfo) => {
  const task = await thread({ error: SIGN_ERROR });
  task.apply = { id: "apl_1", taskId: task.id, iteration: 1, mode: "merge", target: "main", targetOld: "c".repeat(40), commit: null, files: ["src/app.ts"], push: false, step: "failed", error: SIGN_ERROR, createdAt: AT, updatedAt: AT };
  await openThread(page, task);
  const notice = page.getByRole("alert");
  await expect(notice).toContainText("Git couldn't sign the commit");
  await expect(notice.getByRole("button", { name: /Apply without a signature/ })).toBeVisible();
  await expect(page.getByText(/Heal with AI/)).toHaveCount(0);
  await shot(page, testInfo, "apply-unsigned");
});

test("An applied try", async ({ page }, testInfo) => {
  await openThread(page, await thread({ state: "applied", appliedIteration: 1, appliedCommit: "1234567890".repeat(4) }));
  await expect(page.getByText(/^Applied to main/)).toBeVisible();
  await paintOverSeedValues(page);
  await shot(page, testInfo, "apply-done");
});
