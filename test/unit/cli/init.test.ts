// `vibeboard init <repo URL>` against a daemon's routes: the clone goes into the current directory or --into, says how far
// it is and which remote it got, is added with its config committed (or without, when git refuses), and Ctrl-C cancels it.
import assert from "node:assert/strict";
import { mkdirSync, writeFileSync } from "node:fs";
import { homedir } from "node:os";
import { join } from "node:path";
import { after, before, beforeEach, test } from "node:test";
import type { Io } from "../../../src/cli/args.ts";
import { main } from "../../../src/cli/main.ts";
import { HttpError } from "../../../src/core/context.ts";
import type { CloneResult, CloneState } from "../../../src/shared/templates.ts";
import { createTempRepo, createTestCtx } from "../../helpers/ctx.ts";
import type { TempRepo, TestCtx } from "../../helpers/ctx.ts";
import { isolateGit } from "../../helpers/git.ts";
import { MCP_TOKEN, startTestServer } from "../platform/harness.ts";
import type { TestServer } from "../platform/harness.ts";

isolateGit();

let ctx: TestCtx;
let server: TestServer;
/** The repository "cloned" by the stand-in daemon. */
let repo: TempRepo;
/** What the daemon was asked to do, in order. */
let asked: { route: string; body: any }[] = [];
let answer: { clone: () => Promise<CloneResult> | CloneResult; cloning: CloneState[]; commitFails: boolean };

before(async () => {
  ctx = createTestCtx();
  repo = createTempRepo({ "package.json": "{}\n" });
  server = await startTestServer(ctx);
  const post = (path: string, reply: (body: any) => unknown) =>
    server.router.post(path, async (rc) => {
      const body = await rc.body();
      asked.push({ route: path.replace("/api/projects", ""), body });
      return reply(body);
    });
  server.router.get("/api/health", () => ({ ok: true, version: "test" }), { access: "public" });
  server.router.get("/api/projects", () => []);
  server.router.get("/api/templates", () => ({ templates: [], cloneParent: "/elsewhere", cloning: answer.cloning }));
  post("/api/projects/clone", () => answer.clone());
  post("/api/projects/clone/cancel", () => ({ cancelled: true }));
  post("/api/projects/detect", ({ root }) => ({ root, config: { version: 1, apps: {} }, notes: ["No app detected"] }));
  post("/api/projects", ({ root, commitConfig }) => {
    if (commitConfig && answer.commitFails) throw new HttpError(409, "The project was not added: committing vibeboard.config.json failed: the signing key is locked", "commit_failed");
    return { id: "prj_1", slug: "shop", name: "shop", root };
  });
  writeFileSync(join(ctx.home, "daemon.json"), JSON.stringify({ port: server.port, pid: process.pid, token: MCP_TOKEN, startedAt: new Date().toISOString(), version: "test" }));
});
after(async () => {
  await server.close();
  repo.cleanup();
  ctx.cleanup();
});
beforeEach(() => {
  asked = [];
  answer = { clone: () => ({ root: repo.root, url: "https://github.com/acme/shop.git", existed: false, remote: "upstream" }), cloning: [], commitFails: false };
});

async function init(...args: string[]): Promise<{ code: number | null; out: string; err: string }> {
  const out: string[] = [];
  const err: string[] = [];
  const io: Io = { home: ctx.home, cwd: ctx.home, out: (line = "") => void out.push(line), err: (line = "") => void err.push(line), interactive: false, ask: async () => "" };
  const code = await main(["init", ...args, "--yes", "--no-explore", "--no-mcp"], io);
  return { code, out: out.join("\n"), err: err.join("\n") };
}

test("a repo URL is cloned into the current directory, then added like a folder", async () => {
  const r = await init("https://github.com/acme/shop");
  assert.equal(r.code, 0, r.err);
  assert.deepEqual(asked.map((a) => a.route), ["/clone", "/detect", ""]);
  assert.deepEqual(asked[0].body, { repo: "https://github.com/acme/shop", parent: ctx.home });
  assert.equal(asked[1].body.root, repo.root);
  assert.equal(asked[2].body.commitConfig, true);
  assert.match(r.out, /^Cloning github\.com\/acme\/shop into /);
  assert.match(r.out, /Cloned\. Its remote is upstream: vibeboard never pushes to it\./);
  assert.match(r.out, /Added "shop" and committed its vibeboard\.config\.json\./);
});

test("--into says where the clone goes; it needs a URL", async () => {
  await init("acme/shop", "--into", "~/code");
  assert.deepEqual(asked[0].body, { repo: "acme/shop", parent: join(homedir(), "code") });
  await init("acme/shop", "--into", "apps");
  assert.equal(asked[3].body.parent, join(ctx.home, "apps"));
  assert.equal((await init(repo.root, "--into", "apps")).code, 2);
});

test("a folder that is there wins over GitHub's owner/repo of the same name, and other text is neither", async () => {
  mkdirSync(join(ctx.home, "apps/shop"), { recursive: true });
  const folder = await init("apps/shop");
  assert.equal(folder.code, 1);
  assert.match(folder.err, /is not inside a git repository/);
  const neither = await init("shop");
  assert.equal(neither.code, 1);
  assert.match(neither.err, /does not exist, and "shop" is not a repo URL\./);
  assert.deepEqual(asked, []);
});

test("a config git won't commit doesn't stop the add: the owner is told to commit it", async () => {
  answer.commitFails = true;
  const r = await init("acme/shop");
  assert.equal(r.code, 0, r.err);
  assert.deepEqual(asked.slice(2).map((a) => a.body.commitConfig), [true, false]);
  assert.match(r.out, /Added "shop" and wrote vibeboard\.config\.json \(commit it so/);
});

test("while it clones it says how far it is, and Ctrl-C cancels it", async () => {
  let refuse = (_err: Error): void => {};
  answer.clone = () => new Promise((_, reject) => (refuse = reject));
  answer.cloning = [{ root: join(ctx.home, "shop"), repo: "github.com/acme/shop", stage: "downloading", progress: 0.47, received: 1_000_000 }];
  const before = process.listeners("SIGINT");
  const running = init("https://github.com/acme/shop");
  // The progress is asked for every second.
  await new Promise((resolve) => setTimeout(resolve, 1_300));
  const [cancel] = process.listeners("SIGINT").filter((listener) => !before.includes(listener));
  cancel("SIGINT");
  while (!asked.some((a) => a.route === "/clone/cancel")) await new Promise((resolve) => setTimeout(resolve, 10));
  assert.deepEqual(asked[1].body, { repo: "https://github.com/acme/shop", parent: ctx.home });
  refuse(new HttpError(409, "Cloning was cancelled.", "clone_cancelled"));
  const r = await running;
  assert.equal(r.code, 1);
  assert.match(r.err, /^ {2}downloading 40%\n.*Cloning was cancelled\.$/);
  assert.deepEqual(process.listeners("SIGINT"), before, "Ctrl-C is its own again");
});
