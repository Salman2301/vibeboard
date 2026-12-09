import assert from "node:assert/strict";
import { afterEach, beforeEach, test } from "node:test";
import { HttpError } from "../../../src/core/context.ts";
import type { Run } from "../../../src/shared/types.ts";
import { AUTO_ARCHIVE_MS } from "../../../src/pages/service.ts";
import { OWNER, OWNER_VIEWER, guestViewer, insertShot, makeShot, makeTask, setup, update, type Fixture } from "./fixtures.ts";

let f: Fixture;
beforeEach(() => {
  f = setup();
});
afterEach(() => f.cleanup());

const rejects = async (fn: () => unknown, status: number, code?: string) => {
  try {
    await fn();
  } catch (error) {
    assert.ok(error instanceof HttpError, `expected an HttpError, got ${String(error)}`);
    assert.equal(error.status, status, error.message);
    if (code) assert.equal(error.code, code);
    return;
  }
  assert.fail("expected an error");
};

// ---------------------------------------------------------------- pages

test("the base explore page is created on demand from the project's base branch and follows it", () => {
  const [base] = f.pages.list("p1");
  assert.equal(base.kind, "explore");
  assert.equal(base.base, true);
  assert.equal(base.slug, "main");
  assert.equal(base.branch, "main");
  assert.equal(base.budget, 20);
  assert.equal(f.pages.get("p1", { kind: "explore", slug: "main" }).id, base.id);
  assert.equal(f.pages.get("p1", base.id).id, base.id);
  assert.equal(f.pages.list("p1").length, 1, "only one base page");

  f.project = { ...f.project, baseBranch: "develop" };
  const moved = f.pages.basePage("p1");
  assert.equal(moved.id, base.id);
  assert.equal(moved.branch, "develop");
  assert.equal(moved.slug, "main", "the URL stays");
});

test("explore pages: one per branch, unique slugs, never the base branch twice", async () => {
  const staging = await f.pages.create("p1", { kind: "explore", branch: "staging", production: false, budget: 50 }, OWNER);
  assert.equal(staging.slug, "staging");
  assert.equal(staging.budget, 50);
  assert.deepEqual(
    f.pages.list("p1").map((p) => p.slug),
    ["main", "staging"],
  );
  assert.ok(f.ctx.events.some((e) => e.type === "pages.changed"));
  await rejects(() => f.pages.create("p1", { kind: "explore", branch: "staging" }, OWNER), 409, "slug_taken");
  await rejects(() => f.pages.create("p1", { kind: "explore", branch: "main" }, OWNER), 409, "page_exists");
  await rejects(() => f.pages.create("p1", { kind: "explore", branch: "" }, OWNER), 400);
  const prod = await f.pages.create("p1", { kind: "explore", branch: "release/2.0", production: true, url: "https://app.example.com" }, OWNER);
  assert.equal(prod.slug, "release-2.0");
  assert.equal(prod.production, true);
});

test("update checks its fields; the base page cannot change branch, be archived or removed", async () => {
  const base = f.pages.basePage("p1");
  assert.equal(f.pages.update("p1", base.id, { budget: 50 }).budget, 50);
  assert.throws(() => f.pages.update("p1", base.id, { branch: "dev" }), /follows the project's base branch/);
  assert.throws(() => f.pages.update("p1", base.id, { archivedAt: new Date().toISOString() }), /cannot be archived/);
  assert.throws(() => f.pages.update("p1", base.id, { budget: 0 }), /budget/);
  assert.throws(() => f.pages.update("p1", base.id, { settledAt: new Date().toISOString() }), /Only issue and PR pages/);
  await rejects(() => f.pages.remove("p1", base.id), 400, "base_page");
});

test("removing a page refuses while a capture runs on it, then removes its vibeboard worktree", async () => {
  const staging = await f.pages.create("p1", { kind: "explore", branch: "staging" }, OWNER);
  f.activeRuns.push({ id: "run-9", pageId: staging.id } as Run);
  await rejects(() => f.pages.remove("p1", staging.id), 409, "page_busy");
  f.activeRuns.length = 0;
  await f.pages.remove("p1", staging.id);
  await rejects(() => f.pages.get("p1", staging.id), 404, "page_not_found");
  // No worktree was ever created, so git was not asked to remove one.
  assert.equal(f.gitCalls.length, 0);
});

// ---------------------------------------------------------------- work pages and tasks

test("a live comment task without a page gets its own task-<n> page scoped to its screen", () => {
  f.comments.set("c1", { id: "c1", screenId: "settings" });
  f.tasks.add(makeTask("t1", 7, { commentIds: ["c1"] }));
  update(f, "t1", { state: "working" });
  const page = f.pages.forTask("t1");
  assert.ok(page);
  assert.equal(page.slug, "task-7");
  assert.equal(page.kind, "work");
  assert.deepEqual(page.taskIds, ["t1"]);
  assert.equal(page.branch, "vibeboard/task-7");
  assert.deepEqual(page.scope.screens, ["settings"]);
  assert.equal(page.scope.by, "auto");
  assert.equal(page.status, "active");
  // Further updates find the same page; only a change tells the web app to refetch.
  update(f, "t1", { state: "review" });
  assert.equal(f.pages.list("p1").filter((p) => p.kind === "work").length, 1);
  const changes = () => f.ctx.events.filter((e) => e.type === "pages.changed").length;
  const before = changes();
  update(f, "t1", { state: "review" });
  assert.equal(changes(), before);
});

test("tasks launched for a page are attached to it, never auto-paged; ended tasks set the status", async () => {
  const page = await f.pages.create("p1", { kind: "work", title: "Fix the sign-in button" }, OWNER);
  f.tasks.add(makeTask("t1", 3, { kind: "ask", pageId: page.id }));
  update(f, "t1", { state: "working" });
  assert.deepEqual(f.pages.get("p1", page.id).taskIds, ["t1"]);
  assert.equal(f.pages.list("p1").filter((p) => p.kind === "work").length, 1, "no task-3 page");
  update(f, "t1", { state: "applied" });
  assert.equal(f.pages.get("p1", page.id).status, "applied");
  // The owner settles it by hand (stored, round-trips) and reopens it.
  assert.equal(f.pages.update("p1", page.id, { settledAt: new Date().toISOString() }).status, "settled");
  assert.equal(f.pages.get("p1", page.id).status, "settled");
  assert.equal(f.pages.update("p1", page.id, { settledAt: null }).status, "applied");
  assert.throws(() => f.pages.update("p1", page.id, { settledAt: "soon" }), /settledAt must be a date/);
  // A task belongs to one work page.
  const other = await f.pages.create("p1", { kind: "work", title: "Other" }, OWNER);
  assert.throws(() => f.pages.attachTask("p1", other.id, "t1"), /already on the page/);
});

test("New: the page is created with an ask task bound to it; a refused launch removes the page", async () => {
  const page = await f.pages.create("p1", { kind: "work", ask: "Make the billing page show the plan" }, OWNER);
  assert.equal(page.slug, "make-the-billing-page-show-the-plan");
  assert.equal(f.tasks.launched[0].kind, "ask");
  assert.equal(f.tasks.launched[0].args.pageId, page.id);
  assert.equal(page.taskIds.length, 1);
  f.tasks.failLaunch = true;
  await rejects(() => f.pages.create("p1", { kind: "work", ask: "Something else" }, OWNER), 409);
  assert.equal(f.pages.list("p1").filter((p) => p.kind === "work").length, 1);
});

test("removing a task page keeps its task from being paged again; ended task pages archive after a week", async () => {
  f.tasks.add(makeTask("t1", 1));
  update(f, "t1", { state: "working" });
  const page = f.pages.forTask("t1");
  assert.ok(page);
  await f.pages.remove("p1", page.id);
  update(f, "t1", { state: "review" });
  assert.equal(f.pages.forTask("t1"), null);

  f.tasks.add(makeTask("t2", 2));
  update(f, "t2", { state: "working" });
  const ended = new Date(Date.now() - AUTO_ARCHIVE_MS - 60_000).toISOString();
  update(f, "t2", { state: "discarded", updatedAt: ended });
  assert.equal(f.pages.forTask("t2")?.status, "discarded");
  assert.equal(f.pages.archiveEnded(Date.now()), 0, "the page itself changed just now");
  assert.equal(f.pages.archiveEnded(Date.now() + AUTO_ARCHIVE_MS + 60_000), 1);
  assert.deepEqual(
    f.pages.list("p1").map((p) => p.slug),
    ["main"],
  );
  assert.ok(f.pages.list("p1", undefined, { archived: true }).some((p) => p.slug === "task-2"));
});

test("an app such as issue-1902 becomes a work page scoped to its flows and hidden on explore pages", async () => {
  f.ctx.db.prepare("INSERT INTO flows (project_id, id, app, path, name, screen_ids, added_at) VALUES ('p1', 'issue/a.spec.ts', 'issue-1902', 'issue/a.spec.ts', 'a', '[]', '2026-10-01')").run();
  const staging = await f.pages.create("p1", { kind: "explore", branch: "staging" }, OWNER);
  // Issues are resolved through gh (S3): not built here, so the page goes without the issue.
  const page = await f.pages.create("p1", { kind: "work", fromApp: "issue-1902" }, OWNER);
  assert.equal(page.slug, "issue-1902");
  assert.deepEqual(page.scope.flows, ["issue/a.spec.ts"]);
  assert.deepEqual(f.pages.basePage("p1").hiddenApps, ["issue-1902"]);
  assert.deepEqual(f.pages.get("p1", staging.id).hiddenApps, ["issue-1902"]);
  await f.pages.remove("p1", page.id);
  assert.deepEqual(f.pages.basePage("p1").hiddenApps, []);
});

// ---------------------------------------------------------------- scope and the work board

test("set_board_scope: set, add and remove, with unknown ids refused", async () => {
  const page = await f.pages.create("p1", { kind: "work", title: "Change" }, OWNER);
  assert.deepEqual(f.pages.setScope("p1", page.id, { screens: ["login"], reason: "the form", mode: "set" }, "agent").scope, { screens: ["login"], flows: [], reason: "the form", by: "agent" });
  assert.deepEqual(f.pages.setScope("p1", page.id, { flows: ["flows/settings.spec.ts"], mode: "add" }, "owner").scope.flows, ["flows/settings.spec.ts"]);
  const removed = f.pages.setScope("p1", page.id, { screens: ["login"], mode: "remove" }, "owner");
  assert.deepEqual(removed.scope.screens, []);
  assert.equal(removed.scope.reason, "the form");
  assert.equal(removed.stats.screens, 2, "the flow's two screens");
  assert.throws(() => f.pages.setScope("p1", page.id, { screens: ["nope"], mode: "add" }, "agent"), /Unknown screen id\(s\): nope/);
  assert.throws(() => f.pages.setScope("p1", f.pages.basePage("p1").id, { screens: ["login"], mode: "set" }, "owner"), /Only work pages/);
});

test("a work page board is the explore board narrowed to its scope, with before and after", async () => {
  for (const id of ["login", "home", "settings", "billing"]) f.picks.set(id, makeShot(`v-${id}`, id));
  const page = await f.pages.create("p1", { kind: "work", title: "Billing", scope: { screens: ["billing"] } }, OWNER);
  f.tasks.add(makeTask("t1", 4, { kind: "ask", pageId: page.id }));
  update(f, "t1", { state: "review" });
  insertShot(f.ctx, "try-1", "billing", { kind: "iteration", state: "candidate", taskId: "t1", iteration: 1, createdAt: "2026-10-02T00:00:00.000Z" });
  insertShot(f.ctx, "try-2", "billing", { kind: "iteration", state: "candidate", taskId: "t1", iteration: 2, createdAt: "2026-10-03T00:00:00.000Z" });

  const board = await f.pages.board("p1", page.id);
  assert.deepEqual(
    board.screens.map((s) => s.id),
    ["billing"],
  );
  assert.equal(board.sections.length, 1);
  assert.deepEqual(
    board.sections[0].lanes.map((l) => [l.flow.id, l.screenIds]),
    [["flows/settings.spec.ts", ["billing"]]],
  );
  assert.deepEqual(board.edges, [], "arrows leaving the scope drop out");
  const billing = board.screens[0];
  assert.equal(billing.before?.id, "v-billing");
  assert.equal(billing.current?.id, "try-2", "the newest try of the live task");
  assert.equal(board.lens.kind, "page");
  assert.equal(board.page?.id, page.id);

  // Discarded: the last try stays as "after".
  update(f, "t1", { state: "discarded" });
  assert.equal((await f.pages.board("p1", page.id)).screens[0].current?.id, "try-2");
  assert.equal(f.pages.get("p1", page.id).status, "discarded");
});

test("a work page has a before and an after on each device; guests get both scrubbed", async () => {
  f.picks.set("billing", makeShot("v-billing", "billing"));
  f.devicePicks.set("billing", { mobile: { current: makeShot("v-billing-m", "billing", { device: "mobile" }), versions: 1, candidates: [], stale: false } });
  const page = await f.pages.create("p1", { kind: "work", title: "Billing", scope: { screens: ["billing"] } }, OWNER);
  f.tasks.add(makeTask("t1", 4, { kind: "ask", pageId: page.id }));
  update(f, "t1", { state: "review" });
  insertShot(f.ctx, "try-1", "billing", { kind: "iteration", state: "candidate", taskId: "t1", iteration: 1, createdAt: "2026-10-02T00:00:00.000Z" });
  insertShot(f.ctx, "try-1-m", "billing", { kind: "iteration", state: "candidate", taskId: "t1", iteration: 1, createdAt: "2026-10-02T00:00:01.000Z" });
  insertShot(f.ctx, "try-1-t", "billing", { kind: "iteration", state: "candidate", taskId: "t1", iteration: 1, createdAt: "2026-10-02T00:00:02.000Z" });
  f.ctx.db.prepare("UPDATE shots SET device = 'mobile' WHERE id = 'try-1-m'").run();
  f.ctx.db.prepare("UPDATE shots SET device = 'tablet' WHERE id = 'try-1-t'").run();

  const billing = (await f.pages.board("p1", page.id)).screens[0];
  assert.equal(billing.current?.id, "try-1", "the primary device's after is its own try, not another device's");
  assert.equal(billing.before?.id, "v-billing");
  assert.deepEqual(Object.keys(billing.devices), ["mobile", "tablet"]);
  assert.equal(billing.devices.mobile.current?.id, "try-1-m");
  assert.equal(billing.devices.mobile.before?.id, "v-billing-m");
  assert.equal(billing.devices.tablet.current?.id, "try-1-t");
  assert.equal(billing.devices.tablet.before, null, "never captured on tablet before the task");

  f.tasks.guestTasks.add("t1");
  const guest = (await f.pages.board("p1", page.id, { viewer: guestViewer("g-ana") })).screens[0];
  assert.equal(guest.devices.mobile.current?.git.checkout, "");
  assert.equal(guest.devices.mobile.before?.git.checkout, "");
  assert.equal(guest.devices.mobile.before?.urlPath, null);
});

test("an empty scope shows nothing; the explore board hides apps and carries the frontier and role bands", async () => {
  const page = await f.pages.create("p1", { kind: "work", title: "Empty" }, OWNER);
  const empty = await f.pages.board("p1", page.id);
  assert.deepEqual(empty.sections, []);
  assert.deepEqual(empty.screens, []);

  const base = await f.pages.board("p1", { kind: "explore", slug: "main" });
  assert.equal(base.screens.length, 4);
  assert.deepEqual(base.frontier, []);
  assert.deepEqual(
    base.roles?.map((r) => r.id),
    ["public", "admin"],
    "derived from the flows: public first",
  );
  f.setupRoles = [{ id: "admin", title: "Admin", description: "", public: false, apps: [], home: null, signIn: "email at /login", accountHint: "seed.ts" }];
  assert.deepEqual(
    (await f.pages.board("p1", { kind: "explore", slug: "main" })).roles?.map((r) => r.id),
    ["public", "admin"],
  );
  const staging = await f.pages.create("p1", { kind: "explore", branch: "staging" }, OWNER);
  const board = await f.pages.board("p1", staging.id);
  assert.deepEqual(f.boardCalls.at(-1), { pageId: staging.id }, "another environment reads its page lens");
  assert.equal(board.frontier, undefined, "frontier lives on the base page");
});

// ---------------------------------------------------------------- frontier

test("frontier: normalized, deduplicated, destructive routes skipped for agents, captured derived", () => {
  const base = f.pages.basePage("p1");
  const items = f.pages.reportFrontier(
    "p1",
    base.id,
    [
      { route: "https://app.example.com/orders/42?tab=1", title: "Order", priority: 40 },
      { route: "/orders/77", priority: 70, reason: "checkout path" },
      { route: "/account/delete", title: "Delete account" },
      { route: "/settings/billing", screen: "billing" },
    ],
    "agent",
    "t1",
  );
  assert.deepEqual(
    items.map((i) => [i.route, i.priority, i.state]),
    [
      ["/orders/:id", 70, "open"],
      ["/settings/billing", 50, "open"],
    ],
  );
  assert.equal(items[0].app, "web", "the only app");
  assert.equal(items[0].role, "public");
  assert.equal(items[0].title, "Order");
  assert.ok(f.ctx.events.some((e) => e.type === "frontier.changed"));
  // The owner may add what an agent may not.
  assert.equal(f.pages.reportFrontier("p1", base.id, [{ route: "/account/delete" }], "owner").length, 1);

  // A version of the billing screen makes its item captured; dismissed items stay dismissed.
  insertShot(f.ctx, "v1", "billing", { version: 1 });
  const all = f.pages.frontier("p1", base.id);
  assert.equal(all.find((i) => i.route === "/settings/billing")?.state, "captured");
  const orders = all.find((i) => i.route === "/orders/:id");
  assert.ok(orders);
  assert.equal(f.pages.updateFrontier("p1", orders.id, { state: "dismissed" }).state, "dismissed");
  assert.throws(() => f.pages.updateFrontier("p1", orders.id, { state: "captured" }), /derived/);
  assert.deepEqual(
    f.pages.frontier("p1", base.id, { state: ["open"] }).map((i) => i.route),
    ["/account/delete"],
  );
  assert.equal(f.pages.basePage("p1").stats.frontier, 1);
  assert.equal(f.pages.basePage("p1").stats.captured, 1);
});

test("frontier lives on the base page; bad items are refused before anything is stored", async () => {
  const staging = await f.pages.create("p1", { kind: "explore", branch: "staging" }, OWNER);
  assert.throws(() => f.pages.reportFrontier("p1", staging.id, [{ route: "/a" }], "agent"), /base explore page/);
  const base = f.pages.basePage("p1");
  assert.throws(() => f.pages.reportFrontier("p1", base.id, [{ route: "/a" }, { route: "" }], "agent"), /needs a route/);
  assert.throws(() => f.pages.reportFrontier("p1", base.id, [{ route: "/a", app: "ios" }], "agent"), /Unknown app/);
  assert.deepEqual(f.pages.frontier("p1", base.id), []);
});

test("Continue exploring sends the items to the live explore thread, else launches a budgeted explore", async () => {
  const base = f.pages.basePage("p1");
  const [a, b] = f.pages.reportFrontier("p1", base.id, [{ route: "/orders", priority: 80 }, { route: "/invoices" }], "agent");
  const task = await f.pages.explore("p1", base.id, { budget: 10, frontierIds: [a.id] }, OWNER);
  assert.equal(f.tasks.launched[0].kind, "explore");
  assert.deepEqual(f.tasks.launched[0].args, { pageId: base.id, budget: 10, text: undefined, model: undefined, roles: undefined, frontierIds: [a.id] });
  assert.equal(f.pages.frontier("p1", base.id).find((i) => i.id === a.id)?.state, "queued");

  f.tasks.add({ ...task, state: "review" });
  const again = await f.pages.explore("p1", base.id, { frontierIds: [b.id] }, OWNER);
  assert.equal(again.id, task.id);
  assert.equal(f.tasks.launched.length, 1, "no second explore");
  assert.match(f.tasks.said[0].text, /\/invoices/);
  assert.match(f.tasks.said[0].text, /at most 20 new screens/);

  // The task ends without taking them: open again.
  update(f, task.id, { state: "discarded" });
  assert.deepEqual(
    f.pages.frontier("p1", base.id).map((i) => i.state),
    ["open", "open"],
  );
  const staging = await f.pages.create("p1", { kind: "explore", branch: "staging" }, OWNER);
  await rejects(() => f.pages.explore("p1", staging.id, {}, OWNER), 400, "not_base_page");
});

test("links from element maps become link items, capped, never known routes or destructive ones", () => {
  const base = f.pages.basePage("p1");
  f.pages.noteLinks("p1", { pageId: null, app: "web", screenId: "home", route: "/home", links: ["/home", "/settings", "/logout", "//cdn.example.com/x", "/orders/1", "/orders/2", "/reports"], roles: ["admin"] });
  const items = f.pages.frontier("p1", base.id);
  assert.deepEqual(items.map((i) => i.route).sort(), ["/orders/:id", "/reports"]);
  assert.ok(items.every((i) => i.source === "link" && i.role === "admin" && i.fromScreen === "home" && i.priority === 30));
  // A link reported again by an agent keeps one item, with the agent's title and priority.
  const [orders] = f.pages.reportFrontier("p1", base.id, [{ route: "/orders/9", role: "admin", title: "Orders", priority: 60 }], "agent");
  assert.equal(orders.title, "Orders");
  assert.equal(f.pages.frontier("p1", base.id).length, 2);
  const many = Array.from({ length: 250 }, (_, i) => `/page-${i}`);
  f.pages.noteLinks("p1", { pageId: null, app: "web", screenId: "home", route: "/home", links: many, roles: [] });
  assert.equal(f.pages.frontier("p1", base.id).filter((i) => i.source === "link").length, 200);
});

// ---------------------------------------------------------------- guests

test("guests see explore pages and the work pages of their own tasks, stripped", async () => {
  const mine = makeTask("t1", 1);
  const theirs = makeTask("t2", 2);
  f.tasks.add(mine);
  f.tasks.add(theirs);
  update(f, "t1", { state: "working" });
  update(f, "t2", { state: "working" });
  f.pages.setScope("p1", (f.pages.forTask("t1") as { id: string }).id, { screens: ["login"], reason: "internal note", mode: "set" }, "owner");
  f.tasks.guestTasks.add("t1");
  const ana = guestViewer("g-ana");

  const list = f.pages.list("p1", ana);
  assert.deepEqual(
    list.map((p) => p.slug),
    ["main", "task-1"],
  );
  const page = list[1];
  assert.equal(page.checkout, null);
  assert.equal(page.branch, null);
  assert.deepEqual(page.taskIds, []);
  assert.equal(page.scope.reason, null);
  assert.deepEqual(page.scope.screens, ["login"]);
  assert.equal(f.pages.list("p1", OWNER_VIEWER).length, 3);

  const other = f.pages.forTask("t2");
  assert.ok(other);
  await rejects(() => f.pages.board("p1", other.id, { viewer: ana }), 404, "page_not_found");
  assert.equal(f.pages.mayView(other, ana), false);
});

test("a guest's page board has no git, paths, sign-in notes or app URLs", async () => {
  f.picks.set("login", makeShot("v-login", "login"));
  f.setupRoles = [{ id: "admin", title: "Admin", description: "", public: false, apps: [], home: null, signIn: "email at /login", accountHint: "prisma/seed.ts" }];
  const board = await f.pages.board("p1", { kind: "explore", slug: "main" }, { viewer: guestViewer("g-ana") });
  assert.equal(board.git, null);
  assert.equal(board.project.root, "");
  const login = board.screens.find((s) => s.id === "login");
  assert.equal(login?.current?.git.checkout, "");
  assert.equal(login?.current?.urlPath, null);
  assert.deepEqual(login?.staleBecause, []);
  const admin = board.roles?.find((r) => r.id === "admin");
  assert.equal(admin?.signIn, null);
  assert.equal(admin?.accountHint, null);
  assert.equal(board.sections[0].lanes[0].flow.health.failure?.message, "");
  assert.equal(board.page?.checkout, null);
});

// ---------------------------------------------------------------- capture

test("capture: the base page from the main checkout, another environment from its worktree", async () => {
  const base = f.pages.basePage("p1");
  await f.pages.capture("p1", base.id, { flowIds: ["flows/auth.spec.ts"] }, OWNER);
  assert.equal(f.captures[0].trigger, "manual");
  assert.equal(f.captures[0].pageId, undefined);

  const staging = await f.pages.create("p1", { kind: "explore", branch: "staging" }, OWNER);
  await f.pages.capture("p1", staging.id, { fetch: true }, OWNER);
  assert.deepEqual(f.checkouts, [staging.id]);
  assert.equal(f.captures[1].trigger, "page");
  assert.equal(f.captures[1].pageId, staging.id);
  assert.equal(f.captures[1].flowsFrom, "base");
  assert.match(f.pages.get("p1", staging.id).checkout ?? "", /pages\//);

  const work = await f.pages.create("p1", { kind: "work", title: "Change" }, OWNER);
  await rejects(() => f.pages.capture("p1", work.id, {}, OWNER), 400, "no_checkout");
});
