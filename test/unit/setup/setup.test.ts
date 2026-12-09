import assert from "node:assert/strict";
import { readFileSync, statSync } from "node:fs";
import { test } from "node:test";
import type { PagesService, Services, TasksService } from "../../../src/core/context.ts";
import { HttpError } from "../../../src/core/context.ts";
import { accountsFile, listAccounts, saveAccount } from "../../../src/runner/accounts.ts";
import { SetupServiceImpl } from "../../../src/setup/service.ts";
import { setupFile } from "../../../src/setup/store.ts";
import type { VibeBoardConfig } from "../../../src/shared/config.ts";
import type { Author, FrontierInput, Page, PageInput, Project, SetupProposalInput, Task } from "../../../src/shared/types.ts";
import { listMemory, memoryFile } from "../../../src/tasks/memory.ts";
import { createTestCtx } from "../../helpers/ctx.ts";

const owner: Author = { kind: "owner", name: "Owner" };

const project: Project = {
  id: "prj_1",
  slug: "demo",
  name: "Demo",
  root: "/tmp/demo",
  t3ProjectId: null,
  icon: null,
  color: "#000",
  baseBranch: "main",
  configError: null,
  createdAt: "2026-10-01T00:00:00.000Z",
  updatedAt: "2026-10-01T00:00:00.000Z",
  archivedAt: null,
};

const config = {
  version: 1,
  apps: { web: { title: "Web", platform: "web", runner: "playwright", flowsDir: "e2e" } },
  accounts: { member: { title: "Member", description: "A gym member", apps: ["web"] } },
} as unknown as VibeBoardConfig;

function task(patch: Partial<Task> = {}): Task {
  return { id: "tsk_init", projectId: project.id, kind: "init", number: 1, state: "working", title: "Set up Demo", ...patch } as Task;
}

/** A setup service over a temp home, with every other service it calls faked and recorded. */
function harness(opts: { tasks?: Task[]; pages?: boolean } = {}) {
  const tasks = new Map((opts.tasks ?? [task()]).map((t) => [t.id, t]));
  const calls = { launched: [] as { kind: string; args: unknown }[], finished: [] as string[], created: [] as PageInput[], updated: [] as string[], frontier: [] as FrontierInput[], notified: [] as string[] };
  const pages: Page[] = [{ id: "pg_main", kind: "explore", slug: "main", base: true, budget: 20 } as Page];
  const fakePages = {
    basePage: () => pages[0],
    get(_projectId: string, ref: unknown) {
      const hit = pages.find((p) => p.id === ref || (typeof ref === "object" && ref && p.slug === (ref as { slug: string }).slug));
      if (!hit) throw new HttpError(404, "Unknown page", "unknown_page");
      return hit;
    },
    update(_projectId: string, pageId: string, patch: Partial<Page>) {
      calls.updated.push(pageId);
      return Object.assign(pages.find((p) => p.id === pageId) as Page, patch);
    },
    async create(_projectId: string, input: PageInput) {
      calls.created.push(input);
      const page = { id: `pg_${input.slug}`, kind: input.kind, slug: input.slug, base: false } as Page;
      pages.push(page);
      return page;
    },
    reportFrontier(_projectId: string, _pageId: string, items: FrontierInput[], source: string) {
      assert.equal(source, "init");
      calls.frontier.push(...items);
      return [];
    },
  } as unknown as PagesService;
  const services = {
    projects: {
      get: (ref: string) => {
        if (ref !== project.id && ref !== project.slug) throw new HttpError(404, "Unknown project", "unknown_project");
        return project;
      },
      config: () => config,
      list: () => [project],
    },
    tasks: {
      get: (id: string) => {
        const t = tasks.get(id);
        if (!t) throw new HttpError(404, "Unknown task", "unknown_task");
        return t;
      },
      list: () => [...tasks.values()],
      async launch(_projectId: string, kind: string, args: unknown) {
        calls.launched.push({ kind, args });
        const t = task({ id: `tsk_${kind}_${calls.launched.length}`, kind: kind as Task["kind"], number: tasks.size + 1 });
        tasks.set(t.id, t);
        return t;
      },
      async finish(taskId: string, outcome: string) {
        calls.finished.push(`${taskId}:${outcome}`);
        const t = tasks.get(taskId) as Task;
        t.state = outcome as Task["state"];
        return t;
      },
    } as unknown as TasksService,
    notify: { notify: (n: { title: string }) => calls.notified.push(n.title) },
    ...(opts.pages === false ? {} : { pages: fakePages }),
  } as unknown as Partial<Services>;
  const ctx = createTestCtx(services);
  const setup = new SetupServiceImpl(ctx);
  return { ctx, setup, tasks, calls, pages };
}

const proposal = (patch: Partial<SetupProposalInput> = {}): SetupProposalInput => ({
  summary: "A gym app: members book classes, admins run the gym.",
  roles: [
    { id: "public", title: "Public", description: "Signed out", public: true, apps: [], home: null, signIn: null, accountHint: null },
    { id: "admin", title: "Admin", description: "Runs the gym", public: false, apps: ["web"], home: "/admin", signIn: "email + password at /login", accountHint: "prisma/seed.ts creates admin1@example.com" },
  ],
  environments: [
    { id: "main", title: "main", branch: "main", production: false, url: null },
    { id: "production", title: "Production", branch: "production", production: true, url: "https://gym.example.com" },
  ],
  routes: [
    { app: "web", role: "admin", route: "/admin/members/42?tab=1", title: "A member", priority: 80 },
    { app: "web", role: "public", route: "/login", title: "Sign in", priority: 90 },
  ],
  notes: ["Classes are booked from /schedule, not the home page."],
  productionData: false,
  ...patch,
});

test("a project without setup.json gets a ready setup from its sign-in roles, with public first", () => {
  const h = harness();
  try {
    saveAccount(config, accountsFile(h.ctx.home, project.id), "coach", { title: "Coach" });
    const s = h.setup.get(project.id);
    assert.equal(s.state, "ready");
    assert.equal(s.confirmedAt, null);
    assert.deepEqual(s.roles.map((r) => r.id), ["public", "member", "coach"]);
    assert.equal(s.roles[0].public, true);
    assert.deepEqual(s.environments, [{ id: "main", title: "main", branch: "main", production: false, url: null }]);
    assert.equal(s.budget, 20);
    assert.equal(s.productionData, false);
  } finally {
    h.ctx.cleanup();
  }
});

test("save writes setup.json (0600), checks what it is given, and tells the board", () => {
  const h = harness();
  try {
    const saved = h.setup.save(project.id, { budget: 50, productionData: true });
    assert.equal(saved.budget, 50);
    assert.equal(saved.productionData, true);
    const file = setupFile(h.ctx.home, project.id);
    assert.equal(statSync(file).mode & 0o777, 0o600);
    assert.equal(JSON.parse(readFileSync(file, "utf8")).budget, 50);
    assert.ok(h.ctx.events.some((e) => e.type === "setup.changed" && e.setup.budget === 50));
    assert.throws(() => h.setup.save(project.id, { budget: 0 }), /budget: must be a whole number/);
    assert.throws(() => h.setup.save(project.id, { environments: [{ id: "Prod!", title: "x", branch: "a b", production: false, url: "https://u:p@x.dev" }] }), (e: HttpError) => {
      assert.equal(e.status, 400);
      assert.match(e.message, /environments\[0\]\.branch/);
      assert.match(e.message, /environments\[0\]\.id/);
      assert.match(e.message, /user name or password/);
      return true;
    });
    // The base branch's environment is always there.
    assert.deepEqual(h.setup.save(project.id, { environments: [{ id: "staging", title: "Staging", branch: "staging", production: false, url: null }] }).environments.map((e) => e.branch), ["main", "staging"]);
  } finally {
    h.ctx.cleanup();
  }
});

test("a project added while the daemon runs starts at new", () => {
  const h = harness();
  try {
    h.setup.markNew(project.id);
    assert.equal(h.setup.get(project.id).state, "new");
    h.setup.save(project.id, { budget: 30 });
    h.setup.markNew(project.id);
    assert.equal(h.setup.get(project.id).budget, 30, "an existing setup.json is left alone");
  } finally {
    h.ctx.cleanup();
  }
});

test("submitProposal stores a clean proposal and the setup turns proposed", () => {
  const h = harness();
  try {
    const s = h.setup.submitProposal("tsk_init", proposal());
    assert.equal(s.state, "proposed");
    assert.equal(s.initTaskId, "tsk_init");
    assert.equal(s.proposal?.taskId, "tsk_init");
    assert.equal(s.proposal?.routes[0].route, "/admin/members/:id", "routes are normalized");
    assert.equal(s.proposal?.roles.length, 2);
  } finally {
    h.ctx.cleanup();
  }
});

test("submitProposal refuses credentials anywhere, URLs with a user, and lists every fix at once", () => {
  const h = harness();
  try {
    saveAccount(config, accountsFile(h.ctx.home, project.id), "member", { email: "m@example.com", password: "s3cret-pw" });
    const bad = proposal({
      roles: [{ id: "Admin", title: "Admin", description: "", public: false, apps: ["mobile"], home: null, signIn: "use s3cret-pw", accountHint: null }],
      environments: [{ id: "main", title: "main", branch: "main", production: false, url: "https://deploy:tok@gym.example.com" }],
      routes: [{ app: "web", role: "owner", route: "/x", title: "X", priority: 50 }],
      notes: ["The admin password: hunter22"],
      summary: "Database at postgres://gym:pw@db.example.com/gym",
    });
    assert.throws(() => h.setup.submitProposal("tsk_init", bad), (e: HttpError) => {
      assert.equal(e.status, 400);
      assert.equal(e.code, "invalid_setup");
      for (const what of [/roles\[0\]\.id: "Admin" is not a role id/, /roles\[0\]\.apps: unknown app mobile/, /roles\[0\]\.signIn: looks like a credential/, /notes\[0\]: looks like a credential/, /summary: has a URL with a user name or password/, /environments\[0\]\.url: has a URL/, /routes\[0\]\.role: unknown role "owner"/]) {
        assert.match(e.message, what);
      }
      assert.doesNotMatch(e.message, /s3cret-pw|hunter22/, "the error never repeats the secret");
      return true;
    });
    assert.throws(() => h.setup.submitProposal("tsk_init", { ...proposal(), productionData: undefined as unknown as boolean }), /productionData: must be true or false/);
    assert.equal(h.setup.get(project.id).proposal, null, "nothing stored");
  } finally {
    h.ctx.cleanup();
  }
});

test("only a live init task submits a proposal", () => {
  const h = harness({ tasks: [task(), task({ id: "tsk_ask", kind: "ask", number: 2 }), task({ id: "tsk_old", state: "discarded", number: 3 })] });
  try {
    assert.throws(() => h.setup.submitProposal("tsk_ask", proposal()), /only project setup tasks/);
    assert.throws(() => h.setup.submitProposal("tsk_old", proposal()), /is discarded/);
  } finally {
    h.ctx.cleanup();
  }
});

test("confirm merges roles by id and never touches a saved sign-in; creates pages, frontier, memory, closes init, explores", async () => {
  const h = harness();
  try {
    const file = accountsFile(h.ctx.home, project.id);
    saveAccount(config, file, "admin", { title: "Gym admin", email: "admin@example.com", password: "s3cret-pw" });
    h.setup.submitProposal("tsk_init", proposal());
    const p = h.setup.get(project.id).proposal!;
    const s = await h.setup.confirm(project.id, { roles: [...p.roles, { id: "coach", title: "Coach", description: "", public: false, apps: ["web"], home: null, signIn: null, accountHint: null }], environments: p.environments, budget: 30 }, owner);

    assert.equal(s.state, "ready");
    assert.ok(s.confirmedAt);
    assert.equal(s.budget, 30);
    assert.deepEqual(s.roles.map((r) => r.id), ["public", "admin", "coach", "member"], "member (config) is kept though the confirmation did not name it");
    const accounts = listAccounts(config, file);
    const admin = accounts.find((a) => a.id === "admin")!;
    assert.equal(admin.title, "Gym admin", "an existing account is left as it was");
    assert.equal(admin.email, "admin@example.com");
    assert.equal(admin.hasPassword, true);
    const coach = accounts.find((a) => a.id === "coach")!;
    assert.equal(coach.email, null);
    assert.equal(coach.hasPassword, false);
    assert.ok(!accounts.some((a) => a.id === "public"), "public has no account");

    assert.deepEqual(h.calls.updated, ["pg_main"], "the base page is refreshed");
    assert.deepEqual(h.calls.created.map((c) => [c.slug, c.branch, c.production]), [["production", "production", true]]);
    assert.deepEqual(h.calls.frontier.map((f) => f.route), ["/admin/members/:id", "/login"]);
    assert.deepEqual(listMemory(memoryFile(h.ctx.home, project.id)).map((n) => n.text), ["Classes are booked from /schedule, not the home page."]);
    assert.deepEqual(h.calls.finished, ["tsk_init:applied"]);
    assert.deepEqual(h.calls.launched, [{ kind: "explore", args: { pageId: "pg_main", budget: 30 } }]);
    assert.deepEqual(h.calls.notified, [], "no problems to report");

    // Confirming again neither duplicates pages nor starts a second explore while one runs.
    await h.setup.confirm(project.id, { roles: [], environments: p.environments, budget: 30 }, owner);
    assert.equal(h.calls.created.length, 1);
    assert.equal(h.calls.launched.length, 1);
  } finally {
    h.ctx.cleanup();
  }
});

test("with production data the first explore waits for an explicit tick", async () => {
  const h = harness();
  try {
    h.setup.submitProposal("tsk_init", proposal({ productionData: true }));
    const s = await h.setup.confirm(project.id, { roles: [], environments: [], budget: 20 }, owner);
    assert.equal(s.productionData, true);
    assert.equal(h.calls.launched.length, 0);
    await h.setup.confirm(project.id, { roles: [], environments: [], budget: 20, explore: true }, owner);
    assert.equal(h.calls.launched.length, 1);
  } finally {
    h.ctx.cleanup();
  }
});

test("confirm refuses bad input before doing anything, and works without the pages module", async () => {
  const h = harness({ pages: false, tasks: [] });
  try {
    const s = await h.setup.confirm(project.id, { roles: [{ id: "x y", title: "", description: "", public: false, apps: [], home: null, signIn: null, accountHint: null }], environments: [], budget: 20 }, owner).catch((e: HttpError) => e);
    assert.ok(s instanceof HttpError && /roles\[0\]\.id/.test(s.message), "bad input is refused before anything happens");
    const ok = await h.setup.confirm(project.id, { roles: [], environments: [], budget: 20, explore: true }, owner);
    assert.equal(ok.state, "ready");
    assert.deepEqual(h.calls.launched, [{ kind: "explore", args: { budget: 20 } }]);
  } finally {
    h.ctx.cleanup();
  }
});

test("initialize launches one init task; an init that ended leaves the setup new", async () => {
  const h = harness({ tasks: [] });
  try {
    const first = await h.setup.initialize(project.id, {}, owner);
    assert.equal(first.kind, "init");
    assert.equal(h.setup.get(project.id).state, "initializing");
    const again = await h.setup.initialize(project.id, {}, owner);
    assert.equal(again.id, first.id, "a second click gets the same task");
    assert.equal(h.calls.launched.length, 1);
    h.tasks.get(first.id)!.state = "failed";
    assert.equal(h.setup.get(project.id).state, "new");
  } finally {
    h.ctx.cleanup();
  }
});

test("a proposed production flag counts until the owner confirms the setup", async () => {
  const { isProductionData } = await import("../../../src/setup/store.ts");
  const base = { projectId: "prj_1", initTaskId: null, roles: [], environments: [], budget: 20, confirmedAt: null, updatedAt: "" };
  const proposal = { productionData: true } as never;
  assert.equal(isProductionData(null), false);
  assert.equal(isProductionData({ ...base, state: "proposed", proposal, productionData: false }), true);
  assert.equal(isProductionData({ ...base, state: "ready", proposal, productionData: false }), false, "the owner said no");
  assert.equal(isProductionData({ ...base, state: "ready", proposal: null, productionData: true }), true);
  assert.equal(isProductionData({ ...base, state: "new", proposal: null, productionData: false }), false);
});
