// Adding a project: which folders are taken (`~` paths too) and which are refused before anything is read or written,
// and cloning one first over the routes and MCP: where clones go by default, the progress events, and cancelling.
import assert from "node:assert/strict";
import { existsSync, mkdirSync, mkdtempSync, readdirSync, realpathSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { basename, dirname, join } from "node:path";
import { after, before, test } from "node:test";
import { ImageStore } from "../../../src/board/images.ts";
import { registerBoardMcp } from "../../../src/board/mcp.ts";
import type { ProjectsServiceImpl } from "../../../src/board/projects.ts";
import { registerBoardRoutes } from "../../../src/board/routes.ts";
import type { CloneResult, CloneState } from "../../../src/shared/templates.ts";
import type { Project, VibeBoardEvent } from "../../../src/shared/types.ts";
import { createBoardFixture } from "../../helpers/board.ts";
import type { BoardFixture } from "../../helpers/board.ts";
import { createTempRepo } from "../../helpers/ctx.ts";
import { fakeGitHub } from "../../helpers/git-host.ts";
import type { GitHost } from "../../helpers/git-host.ts";
import { addWorktree, gitIn, isolateGit, rejects } from "../../helpers/git.ts";
import { FakeMcp, FakeRouter, OWNER_VIEWER, mcpCall, requestCtx } from "../comments/fixtures.ts";
import type { Fixture } from "../comments/fixtures.ts";

isolateGit();
// The config of a clone is committed: as somebody.
for (const who of ["AUTHOR", "COMMITTER"]) Object.assign(process.env, { [`GIT_${who}_NAME`]: "vibeboard test", [`GIT_${who}_EMAIL`]: "test@vibeboard.local" });

let fx: BoardFixture;
let github: GitHost;
let folder: string;
before(async () => {
  fx = await createBoardFixture();
  github = await fakeGitHub();
  folder = realpathSync(mkdtempSync(join(tmpdir(), "vibeboard-add-")));
});
after(() => {
  github.cleanup();
  fx.cleanup();
  rmSync(folder, { recursive: true, force: true });
});

const projects = (): ProjectsServiceImpl => fx.ctx.services.projects as ProjectsServiceImpl;

/** Calls a board route as the owner. */
async function call<T>(method: string, path: string, body?: unknown): Promise<T> {
  const router = new FakeRouter();
  registerBoardRoutes(router, { ctx: fx.ctx, projects: projects(), git: fx.git, board: fx.board, images: new ImageStore(fx.ctx.home) });
  const route = router.route(method, path);
  assert.equal(route.access, "owner");
  return (await route.handler(requestCtx({ ctx: fx.ctx } as unknown as Fixture, { viewer: OWNER_VIEWER, body }))) as T;
}

const progressOf = (events: VibeBoardEvent[]): CloneState[] => events.flatMap((e) => (e.type === "clone.progress" ? [e.clone] : []));

test("a folder can be given from the home folder, and is read and added under its real path", async () => {
  const repo = createTempRepo({ "package.json": '{"name":"shop"}\n' });
  const home = process.env.HOME;
  process.env.HOME = dirname(repo.root);
  try {
    const given = `~/${basename(repo.root)}`;
    const found = await projects().detect(given);
    assert.equal(found.root, realpathSync(repo.root));
    const added = await projects().add({ root: `${given} ` });
    assert.equal(added.root, found.root);
    assert.equal((await projects().add({ root: repo.root })).id, added.id, "the same folder, however it is written, is one project");
  } finally {
    process.env.HOME = home;
    repo.cleanup();
  }
});

test("reading a folder refuses at once what adding it would refuse later", async () => {
  const repo = createTempRepo({ "apps/web/package.json": "{}\n" });
  const worktree = addWorktree(repo.root, "feature");
  const plain = join(folder, "plain");
  mkdirSync(plain);
  try {
    for (const take of [(root: string) => projects().detect(root), (root: string) => projects().add({ root })]) {
      await rejects(take(join(folder, "nowhere")), 400, "not_a_directory");
      await rejects(take(plain), 400, "not_a_repo");
      assert.match((await rejects(take(join(repo.root, "apps/web")), 400, "not_repo_root")).message, /add the repository root$/);
      assert.match((await rejects(take(worktree.path), 400, "is_worktree")).message, /add the main checkout instead$/);
    }
  } finally {
    worktree.cleanup();
    repo.cleanup();
  }
});

test("the clone routes: progress events while it runs, then the clone; the page can find a running one and cancel it", async () => {
  github.repo("acme/shop");
  const start = await call<{ cloneParent: string; cloning: CloneState[]; templates: unknown[] }>("GET", "/api/templates");
  assert.equal(start.cloneParent, dirname(fx.project.root), "next to the project that is there");
  assert.deepEqual(start.cloning, []);

  fx.ctx.events.length = 0;
  const clone = await call<CloneResult>("POST", "/api/projects/clone", { repo: "https://github.com/acme/shop", parent: folder });
  assert.deepEqual(clone, { root: join(folder, "shop"), url: "https://github.com/acme/shop.git", existed: false, remote: "upstream" });
  const told = progressOf(fx.ctx.events);
  assert.ok(told.length > 0);
  assert.equal(told[0].repo, "github.com/acme/shop");

  const waiting = rejects(call("POST", "/api/projects/clone", { repo: "slow/app", parent: folder }), 409, "clone_cancelled");
  await github.reached;
  assert.deepEqual((await call<{ cloning: CloneState[] }>("GET", "/api/templates")).cloning.map((c) => c.root), [join(folder, "app")]);
  assert.deepEqual(await call("POST", "/api/projects/clone/cancel", { repo: "slow/app", parent: folder }), { cancelled: true });
  await waiting;
  assert.deepEqual(await call("POST", "/api/projects/clone/cancel", { repo: "slow/app", parent: folder }), { cancelled: false });
  await rejects(call("POST", "/api/projects/clone", { parent: folder }), 400);
  assert.ok(!existsSync(join(folder, "app")));
});

test("the add_project tool clones a URL, tells its caller how far it is, and adds the clone with its config committed", async () => {
  github.repo("acme/tool", { "package.json": '{"name":"tool","dependencies":{"vite":"6"},"scripts":{"dev":"vite"}}\n', "index.html": "<html></html>\n" });
  const mcp = new FakeMcp();
  registerBoardMcp(mcp, { ctx: fx.ctx, projects: projects(), board: fx.board, images: new ImageStore(fx.ctx.home) });
  const told: string[] = [];
  const mc = { ...mcpCall({ ctx: fx.ctx, projectId: fx.project.id } as unknown as Fixture), progress: (_at: number, _of?: number, message?: string) => void told.push(message ?? "") };
  const result = await mcp.tools.get("add_project")?.handler({ repo: "https://github.com/acme/tool", folder }, mc);
  assert.equal(result?.isError, undefined, JSON.stringify(result?.content));
  const { project } = result?.structuredContent as { project: Project };
  assert.equal(project.root, join(folder, "tool"));
  assert.ok(told.includes("clone: downloading"), told.join());
  assert.equal(gitIn(project.root, "remote"), "upstream");
  assert.equal(gitIn(project.root, "status", "--porcelain"), "", "the config vibeboard wrote is committed");
  assert.equal(gitIn(project.root, "log", "-1", "--format=%s"), "Add vibeboard config");
  assert.ok(!readdirSync(folder).some((name) => name.startsWith(".")), "no half clone left");
});
