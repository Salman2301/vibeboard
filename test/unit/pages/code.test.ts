// The code viewer's server side (src/pages/code.ts, code-routes.ts) on temp repos and a real board: reads of the
// working tree (an uncommitted edit on the base page, a task's worktree, a page without a checkout at its head), saves
// compare-and-swap (mode kept, no temp file left, a stale base answered 409 file_changed with the hash now, force,
// create), every refused path (.., absolute, .git in any case, symlinked files and folders, binary and oversized
// files), read-only checkouts, the screens a save touches (scopeFor: component, app, none) and the recapture it
// queues with settings git.recaptureOnSave, find and locate with their pure helpers, and the routes: all owner-only (a
// guest refused by the real checkAccess), the conflict's details through the real daemon, a cross-site PUT refused.
import assert from "node:assert/strict";
import { createHash } from "node:crypto";
import { chmodSync, existsSync, mkdirSync, mkdtempSync, readdirSync, readFileSync, realpathSync, rmSync, statSync, symlinkSync, unlinkSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { dirname, join } from "node:path";
import { test } from "node:test";
import { captureOfMap } from "../../../src/board/maps.ts";
import { HttpError, type CaptureRequest, type DiscoveredFlow, type IngestInput, type RequestCtx } from "../../../src/core/context.ts";
import { checkAccess, HttpRouter } from "../../../src/daemon/router.ts";
import { defaultSettings } from "../../../src/platform/settings.ts";
import {
  codePath,
  definitionKind,
  definitionLine,
  findComponent,
  grepPatterns,
  isGitName,
  jsxLine,
  languageOf,
  lineOfSource,
  locateCode,
  locateIn,
  parseGrep,
  rankHits,
  readCode,
  repoPath,
  saveCode,
  readTaskCode,
} from "../../../src/pages/code.ts";
import { registerCodeRoutes } from "../../../src/pages/code-routes.ts";
import { registerPageGitRoutes } from "../../../src/pages/gitroutes.ts";
import { registerGitWorkRoutes } from "../../../src/pages/gitwork-routes.ts";
import { RunnerServiceImpl } from "../../../src/runner/service.ts";
import { EMPTY_PROGRESS, insertRun } from "../../../src/runner/store.ts";
import type { Author, CodeFile, CodeHit, CodeSaved, ElementMap, Page, Run, Settings, Task } from "../../../src/shared/types.ts";
import { createBoardFixture, type BoardFixture } from "../../helpers/board.ts";
import { solidPng } from "../../helpers/ctx.ts";
import { addWorktree, isolateGit, rejects } from "../../helpers/git.ts";
import { FakeRouter, OWNER_VIEWER, guestViewer } from "../comments/fixtures.ts";
import { send, startTestServer, TUNNEL } from "../platform/harness.ts";

isolateGit();

const OWNER: Author = { kind: "owner", name: "Alex" };
const CARD = "import { memo } from 'react';\n\nexport function StatCard({ name }: { name: string }) {\n  return (\n    <div className=\"card\">\n      <Avatar name={name} />\n    </div>\n  );\n}\n";
const FILES = { "README.md": "# demo\n", "src/components/Card.tsx": CARD, "src/lib/util.ts": "export const one = 1;\n", "e2e/orders.spec.ts": "// orders\n" };
const ORDERS: DiscoveredFlow = {
  path: "e2e/orders.spec.ts",
  app: "web",
  name: "Orders",
  watch: [],
  roles: [],
  screens: [
    { name: "orders-list", screenId: "orders-list", via: null },
    { name: "orders-detail", screenId: "orders-detail", via: "open an order" },
  ],
};
const SETTINGS_FLOW: DiscoveredFlow = { path: "e2e/settings.spec.ts", app: "web", name: "Settings", watch: [], roles: [], screens: [{ name: "settings", screenId: "settings", via: null }] };

const sha256 = (text: string | Buffer) => createHash("sha256").update(text).digest("hex");

async function setup() {
  const fx = await createBoardFixture(FILES);
  let settings: Settings = defaultSettings();
  const captures: CaptureRequest[] = [];
  const runs: Run[] = [];
  const tasks = new Map<string, Task>();
  let refuse: string | null = null;
  const services = fx.ctx.services as unknown as Record<string, unknown>;
  services.settings = { get: () => structuredClone(settings) };
  services.runner = {
    runs: () => runs,
    busyCheckout: () => false,
    capture: async (req: CaptureRequest) => {
      if (refuse) throw new HttpError(409, refuse, "quarantined");
      captures.push(req);
      return [{ id: `run_${captures.length}` }];
    },
  };
  services.tasks = {
    get: (id: string) => {
      const task = tasks.get(id);
      if (!task) throw new Error(`unknown task ${id}`);
      return task;
    },
  };
  const cleanups: (() => void)[] = [];
  const root = realpathSync(fx.repo.root);
  const base = fx.addPage({ kind: "explore", slug: "main", title: "main", base: true, branch: "main" });
  return {
    fx,
    root,
    base,
    captures,
    runs,
    tasks,
    cleanups,
    project: fx.project,
    ctx: fx.ctx,
    setGit: (patch: Partial<Settings["git"]>) => (settings = { ...settings, git: { ...settings.git, ...patch } }),
    refuseCaptures: (message: string | null) => (refuse = message),
    write: (path: string, content: string | Buffer, at = root) => {
      mkdirSync(dirname(join(at, path)), { recursive: true });
      writeFileSync(join(at, path), content);
    },
    read: (path: string, at = root) => readFileSync(join(at, path), "utf8"),
    readCode: (path: string, page: Page = base) => readCode(fx.ctx, fx.project, page, path),
    save: (input: { path: string; content: string; base: string | null; force?: boolean }, page: Page = base) => saveCode(fx.ctx, fx.project, page, input, OWNER),
    cleanup: () => {
      cleanups.reverse().forEach((c) => c());
      fx.cleanup();
    },
  };
}
type Setup = Awaited<ReturnType<typeof setup>>;

/** A temp dir removed at cleanup. */
function tempDir(s: Setup, prefix: string): string {
  const dir = realpathSync(mkdtempSync(join(tmpdir(), prefix)));
  s.cleanups.push(() => rmSync(dir, { recursive: true, force: true }));
  return dir;
}

/** Leftover `.vibeboard-*.tmp` files under `dir`. */
function tempFiles(dir: string): string[] {
  return (readdirSync(dir, { recursive: true }) as string[]).filter((name) => /\.vibeboard-[0-9a-f]+\.tmp$/.test(name));
}

/** A live task's worktree and its work page (read-only for the owner). */
function taskPage(s: Setup): { page: Page; path: string } {
  const wt = addWorktree(s.root, "vibeboard/home-12");
  s.cleanups.push(wt.cleanup);
  s.tasks.set("tsk_1", { id: "tsk_1", number: 12, kind: "comment", mode: "worktree", worktreePath: wt.path, branch: "vibeboard/home-12", targetBranch: "main", state: "review", threadId: "thr_1", thread: null, iterations: [] } as unknown as Task);
  return { page: s.fx.addPage({ kind: "work", slug: "task-12", title: "Task 12", taskIds: ["tsk_1"] }), path: wt.path };
}

/** One of the owner's own worktrees and its worktree page (writable). */
function worktreePage(s: Setup): { page: Page; path: string } {
  const wt = addWorktree(s.root, "feature/wt");
  s.cleanups.push(wt.cleanup);
  return { page: s.fx.addPage({ kind: "explore", slug: "wt", title: "wt", branch: "feature/wt", worktree: true, checkout: wt.path }), path: wt.path };
}

// ------------------------------------------------------------------ board fixtures (element maps)

function pngFile(s: Setup, rgba: [number, number, number, number]): string {
  const path = join(tempDir(s, "vibeboard-png-"), "shot.png");
  writeFileSync(path, solidPng(8, 8, rgba));
  return path;
}

/** An element map naming `sources` (only the fields scopeFor reads). */
function mapFile(s: Setup, url: string, sources: string[]): string {
  const path = join(tempDir(s, "vibeboard-map-"), "map.json");
  const elements = sources.map((source, i) => ({ i, tag: "div", role: null, name: null, text: null, testId: null, selector: `#e${i}`, box: [0, 0, 1, 1], parent: null, component: [], source, style: null }));
  writeFileSync(path, JSON.stringify({ v: 1, url, title: "", viewport: { w: 8, h: 8 }, page: { w: 8, h: 8 }, dpr: 1, elements, styles: [], links: [], aria: null }));
  return path;
}

/** Flows on the board and the orders screens captured, orders-list's map naming src/components/Card.tsx. */
async function boardWithMaps(s: Setup, fx: BoardFixture = s.fx): Promise<void> {
  fx.maps.store = async (projectId, jsonPath) => {
    const text = readFileSync(jsonPath, "utf8");
    const hash = sha256(text);
    const target = fx.maps.path(projectId, hash);
    mkdirSync(dirname(target), { recursive: true });
    writeFileSync(target, text);
    const map = JSON.parse(text) as ElementMap;
    return { hash, url: map.url, links: map.links, capture: captureOfMap(map) };
  };
  await fx.board.syncFlows(fx.project.id, [ORDERS, SETTINGS_FLOW]);
  const files: IngestInput["files"] = [
    { name: "orders-list", path: pngFile(s, [220, 30, 30, 255]), mapPath: mapFile(s, "/orders", ["webpack-internal:///./src/components/Card.tsx:5:5"]) },
    { name: "orders-detail", path: pngFile(s, [30, 30, 220, 255]), mapPath: mapFile(s, "/orders/1", ["src/components/Detail.tsx:3"]) },
  ];
  await fx.board.ingest({ projectId: fx.project.id, runId: "run_0", app: "web", flowId: ORDERS.path, git: await fx.git.state(fx.project.id), trigger: "manual", taskId: null, tainted: false, files });
}

// ------------------------------------------------------------------ read

test("reads the working tree: the base page sees an uncommitted edit, with a stable sha-256 of the bytes and a language", async () => {
  const s = await setup();
  try {
    s.write("src/lib/util.ts", "export const one = 2; // edited\n");
    const file = await s.readCode("src/lib/util.ts");
    assert.deepEqual(file, {
      path: "src/lib/util.ts",
      content: "export const one = 2; // edited\n",
      hash: sha256("export const one = 2; // edited\n"),
      size: 32,
      binary: false,
      truncated: false,
      exists: true,
      writable: true,
      reason: null,
      language: "typescript",
      checkout: { kind: "main", label: "main checkout" },
    } satisfies CodeFile);
    assert.equal((await s.readCode("./src/lib//util.ts")).hash, file.hash);
    assert.equal((await s.readCode("src/components/Card.tsx")).language, "tsx");
    // Untracked files are read too.
    s.write("src/new.ts", "new\n");
    assert.equal((await s.readCode("src/new.ts")).content, "new\n");
    await rejects(s.readCode("src/missing.ts"), 404, "not_found");
    await rejects(s.readCode("src/lib"), 400, "not_a_file");
    await rejects(s.readCode(""), 400, "invalid_path");
  } finally {
    s.cleanup();
  }
});

test("a task's worktree is read from disk, read-only with its reason; a page without a checkout reads its head", async () => {
  const s = await setup();
  try {
    const task = taskPage(s);
    writeFileSync(join(task.path, "src/lib/util.ts"), "agent edit\n");
    const file = await s.readCode("src/lib/util.ts", task.page);
    assert.deepEqual([file.content, file.writable, file.checkout.kind, file.reason], ["agent edit\n", false, "task", "Thread #12 works in this worktree: reply on the thread, or apply its try."]);

    s.fx.repo.git("checkout", "-q", "-b", "feature");
    s.write("src/lib/util.ts", "on feature\n");
    s.fx.repo.git("commit", "-qam", "feature");
    s.fx.repo.git("checkout", "-q", "main");
    const branchPage = s.fx.addPage({ kind: "explore", slug: "feature", title: "feature", branch: "feature" });
    const atHead = await s.readCode("src/lib/util.ts", branchPage);
    assert.deepEqual([atHead.content, atHead.hash, atHead.size, atHead.writable, atHead.checkout.kind], ["on feature\n", sha256("on feature\n"), 11, false, "none"]);
    await rejects(s.readCode("src/nope.ts", branchPage), 404, "not_found");
    await rejects(s.save({ path: "src/lib/util.ts", content: "x\n", base: atHead.hash }, branchPage), 409, "no_checkout");
  } finally {
    s.cleanup();
  }
});

// ------------------------------------------------------------------ save

test("a save writes the file compare-and-swap: content on disk, the mode kept, no temp file left", async () => {
  const s = await setup();
  try {
    chmodSync(join(s.root, "src/lib/util.ts"), 0o755);
    const before = await s.readCode("src/lib/util.ts");
    const saved = await s.save({ path: "src/lib/util.ts", content: "export const one = 3;\n", base: before.hash });
    assert.deepEqual([saved.path, saved.hash, saved.size, saved.created, saved.tainting, saved.runIds], ["src/lib/util.ts", sha256("export const one = 3;\n"), 22, false, false, []]);
    assert.equal(s.read("src/lib/util.ts"), "export const one = 3;\n");
    assert.equal(statSync(join(s.root, "src/lib/util.ts")).mode & 0o777, 0o755);
    assert.deepEqual(tempFiles(s.root), []);
    // The next save names the hash the last one answered.
    assert.equal((await s.save({ path: "src/lib/util.ts", content: "export const one = 4;\n", base: saved.hash })).hash, sha256("export const one = 4;\n"));
    // The edit is in the working tree, ready to stage.
    assert.equal(s.fx.repo.git("diff", "--name-only"), "src/lib/util.ts");
  } finally {
    s.cleanup();
  }
});

test("a save keeps the file's name as it is on disk, and a file or folder it may not write is refused without a temp file", async () => {
  const s = await setup();
  try {
    // On a case-insensitive file system (macOS) another spelling names the same file: its name on disk stays.
    if (existsSync(join(s.root, "SRC/LIB/UTIL.TS"))) {
      const opened = await s.readCode("SRC/LIB/UTIL.TS");
      await s.save({ path: "SRC/LIB/UTIL.TS", content: "export const one = 7;\n", base: opened.hash });
      assert.deepEqual(readdirSync(join(s.root, "src/lib")), ["util.ts"]);
      assert.equal(s.read("src/lib/util.ts"), "export const one = 7;\n");
    }
    if (process.getuid?.() === 0) return;
    chmodSync(join(s.root, "src/lib/util.ts"), 0o444);
    s.cleanups.push(() => chmodSync(join(s.root, "src/lib/util.ts"), 0o644));
    const locked = await s.readCode("src/lib/util.ts");
    await rejects(s.save({ path: "src/lib/util.ts", content: "x\n", base: locked.hash }), 409, "read_only_file");
    chmodSync(join(s.root, "src/components"), 0o555);
    s.cleanups.push(() => chmodSync(join(s.root, "src/components"), 0o755));
    const card = await s.readCode("src/components/Card.tsx");
    await rejects(s.save({ path: "src/components/Card.tsx", content: "x\n", base: card.hash }), 409, "write_failed");
    await rejects(s.save({ path: "src/components/New.tsx", content: "x\n", base: null }), 409, "write_failed");
    assert.equal(s.read("src/components/Card.tsx"), CARD);
    assert.deepEqual(tempFiles(s.root), []);
  } finally {
    s.cleanup();
  }
});

test("a stale base is 409 file_changed with the file's hash now; force overwrites; a file gone since is file_changed with hash null", async () => {
  const s = await setup();
  try {
    const opened = await s.readCode("src/lib/util.ts");
    s.write("src/lib/util.ts", "changed elsewhere\n");
    const refused = await rejects(s.save({ path: "src/lib/util.ts", content: "mine\n", base: opened.hash }), 409, "file_changed");
    assert.equal(refused.message, "The file changed on disk since you opened it.");
    assert.deepEqual(refused.details, { hash: sha256("changed elsewhere\n") });
    assert.equal(s.read("src/lib/util.ts"), "changed elsewhere\n");
    const forced = await s.save({ path: "src/lib/util.ts", content: "mine\n", base: opened.hash, force: true });
    assert.equal(forced.hash, sha256("mine\n"));
    assert.equal(s.read("src/lib/util.ts"), "mine\n");

    unlinkSync(join(s.root, "src/lib/util.ts"));
    const gone = await rejects(s.save({ path: "src/lib/util.ts", content: "back\n", base: forced.hash }), 409, "file_changed");
    assert.deepEqual(gone.details, { hash: null });
    assert.equal((await s.save({ path: "src/lib/util.ts", content: "back\n", base: forced.hash, force: true })).created, true);
    assert.equal(s.read("src/lib/util.ts"), "back\n");
    await rejects(s.save({ path: "src/lib/util.ts", content: "x\n", base: "abc" }), 400, "invalid_body");
  } finally {
    s.cleanup();
  }
});

test("base null creates a new file in a folder that exists; an existing file is 409 file_exists", async () => {
  const s = await setup();
  try {
    const made = await s.save({ path: "src/components/New.tsx", content: "export const New = () => null;\n", base: null });
    assert.deepEqual([made.created, made.hash], [true, sha256("export const New = () => null;\n")]);
    assert.equal(s.read("src/components/New.tsx"), "export const New = () => null;\n");
    assert.equal(statSync(join(s.root, "src/components/New.tsx")).isFile(), true);
    await rejects(s.save({ path: "src/components/New.tsx", content: "again\n", base: null }), 409, "file_exists");
    await rejects(s.save({ path: "src/brand-new/x.ts", content: "x\n", base: null }), 400, "no_folder");
    await rejects(s.save({ path: "src/lib/util.ts/x.ts", content: "x\n", base: null }), 400, "not_a_folder");
    await rejects(s.save({ path: "src/lib", content: "x\n", base: null, force: true }), 400, "not_a_file");
    assert.equal(s.read("src/components/New.tsx"), "export const New = () => null;\n");
    assert.deepEqual(tempFiles(s.root), []);
  } finally {
    s.cleanup();
  }
});

test("paths that leave the checkout are refused: .., absolute, .git in any case, a symlinked file, a symlinked folder", async () => {
  const s = await setup();
  try {
    const outside = tempDir(s, "vibeboard-outside-");
    writeFileSync(join(outside, "secret.ts"), "secret\n");
    const save = (path: string) => s.save({ path, content: "pwned\n", base: null, force: true });
    for (const path of ["../x.ts", "src/../../x.ts", "/etc/passwd", `${outside}/secret.ts`, "C:/x.ts"]) await rejects(save(path), 400, "invalid_path");
    for (const path of [".git/config", ".GIT/config", "src/.Git/hooks/pre-commit", ".git./HEAD", ".g\u200cit/config"]) {
      await rejects(save(path), 400, "invalid_path");
      await rejects(s.readCode(path), 400, "invalid_path");
    }
    // A symlinked file, inside the checkout: read (writable false, the reason says so), never written through.
    symlinkSync(join(s.root, "src/lib/util.ts"), join(s.root, "src/link.ts"));
    const linked = await s.readCode("src/link.ts");
    assert.deepEqual([linked.content, linked.writable, linked.reason], ["export const one = 1;\n", false, "src/link.ts is a symlink: open the file it points to."]);
    await rejects(s.save({ path: "src/link.ts", content: "pwned\n", base: linked.hash }), 400, "symlink");
    assert.equal(s.read("src/lib/util.ts"), "export const one = 1;\n");
    // A symlinked folder pointing outside: neither read nor written.
    symlinkSync(outside, join(s.root, "src/out"));
    await rejects(s.readCode("src/out/secret.ts"), 400, "outside_checkout");
    await rejects(save("src/out/secret.ts"), 400, "symlink");
    await rejects(save("src/out/new.ts"), 400, "symlink");
    assert.deepEqual(readdirSync(outside), ["secret.ts"]);
    assert.equal(readFileSync(join(outside, "secret.ts"), "utf8"), "secret\n");
    // A symlink to the git dir is caught by its inode whatever its name.
    symlinkSync(join(s.root, ".git"), join(s.root, "src/gitdir"));
    await rejects(s.readCode("src/gitdir/HEAD"), 400, "invalid_path");
    await rejects(save("src/gitdir/HEAD"), 400, "symlink");
  } finally {
    s.cleanup();
  }
});

test("binary and oversized files are read but never saved; content over 512 KB is 413 too_large", async () => {
  const s = await setup();
  try {
    s.write("assets/logo.png", Buffer.from([0x89, 0x50, 0x4e, 0x47, 0, 1, 2, 3]));
    const binary = await s.readCode("assets/logo.png");
    assert.deepEqual([binary.binary, binary.content, binary.writable, binary.size], [true, "", false, 8]);
    assert.match(binary.reason ?? "", /binary/);
    await rejects(s.save({ path: "assets/logo.png", content: "text now\n", base: binary.hash }), 400, "not_editable");
    await rejects(s.save({ path: "assets/logo.png", content: "text now\n", base: binary.hash, force: true }), 400, "not_editable");

    const big = `${"x".repeat(99)}\n`.repeat(6000);
    s.write("src/big.ts", big);
    const read = await s.readCode("src/big.ts");
    assert.deepEqual([read.truncated, read.content.length, read.size, read.writable], [true, 512 * 1024, big.length, false]);
    await rejects(s.save({ path: "src/big.ts", content: "small\n", base: read.hash, force: true }), 400, "not_editable");
    assert.equal(s.read("src/big.ts"), big);
    await rejects(s.save({ path: "src/lib/util.ts", content: "y".repeat(512 * 1024 + 1), base: null, force: true }), 413, "too_large");
    // Exactly 512 KB is fine.
    const max = "z".repeat(512 * 1024);
    assert.equal((await s.save({ path: "src/max.ts", content: max, base: null })).size, 512 * 1024);
    assert.equal((await s.readCode("src/max.ts")).writable, true);
  } finally {
    s.cleanup();
  }
});

test("task and page worktrees are read-only: a save is 409 read_only_checkout and changes nothing", async () => {
  const s = await setup();
  try {
    const task = taskPage(s);
    const opened = await s.readCode("src/lib/util.ts", task.page);
    await rejects(s.save({ path: "src/lib/util.ts", content: "owner edit\n", base: opened.hash }, task.page), 409, "read_only_checkout");
    await rejects(s.save({ path: "src/new.ts", content: "owner edit\n", base: null }, task.page), 409, "read_only_checkout");
    assert.equal(readFileSync(join(task.path, "src/lib/util.ts"), "utf8"), "export const one = 1;\n");

    const pageWt = addWorktree(s.root, null);
    s.cleanups.push(pageWt.cleanup);
    const page = s.fx.addPage({ kind: "explore", slug: "staging", title: "staging", branch: "main", checkout: pageWt.path });
    const read = await s.readCode("src/lib/util.ts", page);
    assert.deepEqual([read.checkout.kind, read.writable], ["page", false]);
    await rejects(s.save({ path: "src/lib/util.ts", content: "owner edit\n", base: read.hash }, page), 409, "read_only_checkout");
    assert.equal(readFileSync(join(pageWt.path, "src/lib/util.ts"), "utf8"), "export const one = 1;\n");
  } finally {
    s.cleanup();
  }
});

test("the owner's own worktree page is writable, and its recapture is that page's", async () => {
  const s = await setup();
  try {
    await boardWithMaps(s);
    s.setGit({ recaptureOnSave: true });
    const wt = worktreePage(s);
    const opened = await s.readCode("src/components/Card.tsx", wt.page);
    assert.deepEqual([opened.checkout.kind, opened.writable], ["worktree", true]);
    const saved = await s.save({ path: "src/components/Card.tsx", content: CARD.replace("card", "card big"), base: opened.hash }, wt.page);
    assert.equal(readFileSync(join(wt.path, "src/components/Card.tsx"), "utf8"), CARD.replace("card", "card big"));
    assert.equal(s.read("src/components/Card.tsx"), CARD);
    assert.deepEqual([saved.screens, saved.precision, saved.runIds], [["orders-list"], "component", ["run_1"]]);
    assert.deepEqual(s.captures[0], { projectId: s.project.id, screenIds: ["orders-list"], trigger: "edit", priority: "manual", requestedBy: OWNER, pageId: wt.page.id, flowsFrom: "base" });
  } finally {
    s.cleanup();
  }
});

// ------------------------------------------------------------------ screens and recapture

test("the screens a save touches come from scopeFor: a map naming the file is component, a file only under inputs app, anything else none", async () => {
  const s = await setup();
  try {
    await boardWithMaps(s);
    const card = await s.readCode("src/components/Card.tsx");
    const saved = await s.save({ path: "src/components/Card.tsx", content: `${CARD}// more\n`, base: card.hash });
    assert.deepEqual([saved.screens, saved.precision], [["orders-list"], "component"]);
    const util = await s.readCode("src/lib/util.ts");
    const app = await s.save({ path: "src/lib/util.ts", content: "export const one = 9;\n", base: util.hash });
    assert.equal(app.precision, "app");
    assert.deepEqual(new Set(app.screens), new Set(["orders-list", "orders-detail", "settings"]));
    const readme = await s.readCode("README.md");
    assert.deepEqual(await s.save({ path: "README.md", content: "# docs\n", base: readme.hash }).then((r) => [r.screens, r.precision, r.runIds]), [[], "none", []]);
    // recaptureOnSave is off by default: nothing was queued.
    assert.deepEqual(s.captures, []);
  } finally {
    s.cleanup();
  }
});

test("recaptureOnSave queues the capture of those screens (trigger edit, by the owner); a queued one takes later saves; quarantined screens are left out", async () => {
  const s = await setup();
  try {
    await boardWithMaps(s);
    s.setGit({ recaptureOnSave: true });
    let hash = (await s.readCode("src/components/Card.tsx")).hash;
    const first = await s.save({ path: "src/components/Card.tsx", content: `${CARD}// 1\n`, base: hash });
    assert.deepEqual(first.runIds, ["run_1"]);
    assert.deepEqual(s.captures, [{ projectId: s.project.id, screenIds: ["orders-list"], trigger: "edit", priority: "manual", requestedBy: OWNER, checkout: s.root }]);
    // While that capture is still queued with the flow it needs, another save rides along with it.
    s.runs.push({ id: "run_1", status: "queued", trigger: "edit", checkout: s.fx.project.root, pageId: null, flowIds: [ORDERS.path] } as unknown as Run);
    hash = first.hash;
    const second = await s.save({ path: "src/components/Card.tsx", content: `${CARD}// 2\n`, base: hash });
    assert.deepEqual([second.runIds, s.captures.length], [["run_1"], 1]);
    // Once it runs, a save is a new capture, and the answer says the running one will be tainted.
    s.runs[0] = { ...s.runs[0], status: "running" };
    const third = await s.save({ path: "src/components/Card.tsx", content: `${CARD}// 3\n`, base: second.hash });
    assert.deepEqual([third.runIds, third.tainting, s.captures.length], [["run_2"], true, 2]);

    // App-wide: the settings flow is quarantined, so only the orders screens are captured.
    s.fx.board.updateFlow(s.project.id, SETTINGS_FLOW.path, { quarantined: true });
    s.runs.length = 0;
    const util = await s.readCode("src/lib/util.ts");
    const app = await s.save({ path: "src/lib/util.ts", content: "export const one = 5;\n", base: util.hash });
    assert.equal(app.precision, "app");
    assert.deepEqual(new Set(s.captures[2].screenIds), new Set(["orders-list", "orders-detail"]));
    assert.equal(app.recaptureError, null);
    // A refusal is reported, the save stands.
    s.refuseCaptures("Every flow is quarantined.");
    const refused = await s.save({ path: "src/lib/util.ts", content: "export const one = 6;\n", base: app.hash });
    assert.deepEqual([refused.runIds, refused.recaptureError], [[], "Every flow is quarantined."]);
    assert.equal(s.read("src/lib/util.ts"), "export const one = 6;\n");
  } finally {
    s.cleanup();
  }
});

test("with the real runner's runs: a queued edit capture of the checkout takes the save, a running one is tainted by it", async () => {
  const s = await setup();
  const runner = new RunnerServiceImpl(s.ctx);
  s.ctx.services.runner = runner;
  try {
    await boardWithMaps(s);
    s.setGit({ recaptureOnSave: true });
    // Stored under the path the project was added with, as the runner stores main-checkout runs.
    const run: Run = {
      id: "run_edit",
      projectId: s.project.id,
      app: "web",
      platform: "web",
      priority: "manual",
      flowIds: [ORDERS.path],
      tableId: null,
      checkout: s.project.root,
      git: null,
      treeAfter: null,
      tainted: false,
      trigger: "edit",
      taskId: null,
      pageId: null,
      interactive: false,
      threadId: null,
      requestedBy: OWNER,
      status: "queued",
      progress: { ...EMPTY_PROGRESS },
      attempt: 1,
      retryReasons: [],
      error: null,
      failure: null,
      logTail: [],
      shotIds: [],
      newVersions: 0,
      queuedAt: new Date().toISOString(),
      startedAt: null,
      finishedAt: null,
    };
    insertRun(s.ctx.db, run, null);
    const card = await s.readCode("src/components/Card.tsx");
    const saved = await s.save({ path: "src/components/Card.tsx", content: `${CARD}// a\n`, base: card.hash });
    assert.deepEqual([saved.runIds, saved.tainting], [["run_edit"], false]);
    s.ctx.db.prepare("UPDATE runs SET status = 'running' WHERE id = ?").run(run.id);
    s.setGit({ recaptureOnSave: false });
    const during = await s.save({ path: "src/components/Card.tsx", content: `${CARD}// b\n`, base: saved.hash });
    assert.deepEqual([during.runIds, during.tainting], [[], true]);
    // An open session holds the app: a save does not taint it.
    s.ctx.db.prepare("UPDATE runs SET trigger = 'open' WHERE id = ?").run(run.id);
    assert.equal((await s.save({ path: "src/components/Card.tsx", content: `${CARD}// c\n`, base: during.hash })).tainting, false);
  } finally {
    s.cleanup();
  }
});

test("a save invalidates the board's cached state of the main checkout", async () => {
  const s = await setup();
  try {
    const invalidated: string[] = [];
    const board = s.fx.board as unknown as { invalidateState: (id: string) => void };
    board.invalidateState = (id) => void invalidated.push(id);
    const util = await s.readCode("src/lib/util.ts");
    await s.save({ path: "src/lib/util.ts", content: "export const one = 2;\n", base: util.hash });
    assert.deepEqual(invalidated, [s.project.id]);
    const wt = worktreePage(s);
    const there = await s.readCode("src/lib/util.ts", wt.page);
    await s.save({ path: "src/lib/util.ts", content: "export const one = 3;\n", base: there.hash }, wt.page);
    assert.deepEqual(invalidated, [s.project.id]);
  } finally {
    s.cleanup();
  }
});

// ------------------------------------------------------------------ find

test("find: a component's definitions, .tsx first, untracked files in, node_modules out; at the head without a checkout", async () => {
  const s = await setup();
  try {
    s.write("src/legacy/Card.js", "class StatCard extends React.Component {}\n");
    s.write("src/components/index.ts", "export { StatCard } from './Card';\nexport default StatCard;\n");
    s.write("src/other.tsx", "const StatCardList = () => null;\nconst x = <StatCard />;\n");
    s.fx.repo.git("add", "-A");
    s.fx.repo.git("commit", "-qm", "more");
    s.write("src/draft.tsx", "export const StatCard = memo(() => null);\n");
    s.write("node_modules/ui/index.js", "export function StatCard() {}\n");
    const hits = await findComponent(s.ctx, s.project, s.base, "StatCard");
    assert.deepEqual(
      hits.map((h) => `${h.path}:${h.line} ${h.kind}`),
      ["src/components/Card.tsx:3 function", "src/draft.tsx:1 const", "src/legacy/Card.js:1 class", "src/components/index.ts:1 export", "src/components/index.ts:2 export"],
    );
    assert.equal(hits[0].text, "export function StatCard({ name }: { name: string }) {");
    assert.deepEqual(await findComponent(s.ctx, s.project, s.base, "Nowhere"), []);
    for (const bad of ["", "1Card", "Card.tsx", "a b", "(.*)"]) await rejects(findComponent(s.ctx, s.project, s.base, bad), 400, "invalid_name");

    const branchPage = s.fx.addPage({ kind: "explore", slug: "main-ref", title: "main", branch: "main" });
    const atHead = await findComponent(s.ctx, s.project, branchPage, "StatCard");
    assert.deepEqual(atHead.map((h) => h.path), ["src/components/Card.tsx", "src/legacy/Card.js", "src/components/index.ts", "src/components/index.ts"]);
  } finally {
    s.cleanup();
  }
});

test("grep helpers: patterns, kinds, parsing at a revision, ranking", () => {
  assert.deepEqual(grepPatterns("$Card"), ["(function|class|const|let|var)[[:space:]]+\\$Card", "function[[:space:]]*\\*[[:space:]]*\\$Card", "export[[:space:]]+default[[:space:]]+\\$Card", "export[[:space:]]*\\{[^}]*\\$Card"]);
  assert.equal(definitionKind("export default function Card() {", "Card"), "function");
  assert.equal(definitionKind("function* Card() {", "Card"), "function");
  assert.equal(definitionKind("export class Card extends Base {", "Card"), "class");
  assert.equal(definitionKind("export const Card: FC<Props> = (p) => null;", "Card"), "const");
  assert.equal(definitionKind("export { Card as default, Other }", "Card"), "export");
  assert.equal(definitionKind("export default Card;", "Card"), "export");
  assert.equal(definitionKind("const CardList = 1;", "Card"), null);
  assert.equal(definitionKind("const x = Card;", "Card"), null);
  assert.equal(definitionKind("obj.class Card", "Card"), null);
  assert.deepEqual(parseGrep("refs/heads/main:src/a:b.tsx\u00002\u0000  function Card() {}\nbroken\n", "refs/heads/main", "Card"), [{ path: "src/a:b.tsx", line: 2, text: "function Card() {}", kind: "function" }]);
  const hit = (path: string, kind: CodeHit["kind"], line = 1): CodeHit => ({ path, line, text: "", kind });
  assert.deepEqual(
    rankHits([hit("src/types.d.ts", "function"), hit("src/b.ts", "function"), hit("src/a.vue", "const"), hit("src/x.tsx", "export"), hit("src/y.jsx", "const"), hit("src/z.tsx", "function", 9), hit("src/z.tsx", "function", 3)]).map((h) => `${h.path}:${h.line}`),
    ["src/z.tsx:3", "src/z.tsx:9", "src/y.jsx:1", "src/x.tsx:1", "src/b.ts:1", "src/a.vue:1", "src/types.d.ts:1"],
  );
});

// ------------------------------------------------------------------ locate

test("locate: the definition of a name near the map's line, the nearest <tag for an approximate one, the given line otherwise", () => {
  const text = ["import x from 'y';", "", "function Avatar() {", "  return <img />;", "}", "", "export function StatCard() {", "  return (", "    <div>", "      <Avatar />", "    </div>", "  );", "}"].join("\n");
  const lines = text.split("\n");
  assert.equal(definitionLine(lines, "StatCard", 10), 7);
  assert.equal(definitionLine(lines, "Avatar", 10), 3);
  assert.equal(definitionLine(lines, "Missing", 10), null);
  assert.equal(jsxLine(lines, "Avatar", 12), 10);
  assert.equal(jsxLine(lines, "div", 8), 9);
  assert.equal(jsxLine(lines, "Avatar", 100), null);
  assert.deepEqual(locateIn(text, { line: 9, name: "StatCard" }), { line: 7, exact: true });
  assert.deepEqual(locateIn(text, { line: 12, name: "Avatar", approx: true }), { line: 10, exact: true });
  // Not near: the definition anywhere in the file.
  assert.deepEqual(locateIn(text, { line: 13, name: "Avatar", approx: true }), { line: 10, exact: true });
  assert.deepEqual(locateIn(text, { line: 4 }), { line: 4, exact: true });
  assert.deepEqual(locateIn(text, { line: 400 }), { line: 13, exact: true });
  assert.deepEqual(locateIn(text, { line: 5, name: "Nothing" }), { line: 5, exact: false });
  assert.deepEqual(locateIn(text, { line: 5, approx: true }), { line: 5, exact: false });
  // Within the window first: a far definition loses to a near one.
  const far = ["function Card() {}", ...Array.from({ length: 100 }, () => ""), "const Card = 1;", "", "<Card />"].join("\n").split("\n");
  assert.equal(definitionLine(far, "Card", 104), 102);
  assert.equal(definitionLine(far, "Card", 1), 1);
  assert.equal(lineOfSource("webpack-internal:///./src/a.tsx:12:5"), 12);
  assert.equal(lineOfSource("src/a.tsx:7"), 7);
  assert.equal(lineOfSource("src/a.tsx"), null);
  assert.equal(repoPath("/repo/wt/src/a.tsx:3", ["/repo/wt", "/repo/main"]), "src/a.tsx");
  assert.equal(repoPath("/repo/main/src/a.tsx", ["/repo/wt", "/repo/main"]), "src/a.tsx");
  assert.equal(repoPath("/elsewhere/a.tsx", ["/repo/wt"]), "/elsewhere/a.tsx");
});

test("locateCode: a map source normalized, a missing monorepo prefix found by suffix, refused outside the checkout", async () => {
  const s = await setup();
  try {
    s.write("apps/web/src/widgets/Badge.tsx", "export function Badge() {\n  return <span />;\n}\n");
    assert.deepEqual(await locateCode(s.ctx, s.project, s.base, { path: "webpack-internal:///./src/components/Card.tsx:10:7", name: "StatCard" }), { path: "src/components/Card.tsx", line: 3, exact: true });
    assert.deepEqual(await locateCode(s.ctx, s.project, s.base, { path: `${s.root}/src/components/Card.tsx`, line: 9, name: "Avatar", approx: true }), { path: "src/components/Card.tsx", line: 6, exact: true });
    assert.deepEqual(await locateCode(s.ctx, s.project, s.base, { path: "src/widgets/Badge.tsx:2", name: "Badge" }), { path: "apps/web/src/widgets/Badge.tsx", line: 1, exact: true });
    await rejects(locateCode(s.ctx, s.project, s.base, { path: "src/nowhere.tsx" }), 404, "not_found");
    await rejects(locateCode(s.ctx, s.project, s.base, { path: "/etc/passwd" }), 400, "invalid_path");
    await rejects(locateCode(s.ctx, s.project, s.base, { path: "src/components/Card.tsx", name: "<script>" }), 400, "invalid_name");
    await rejects(locateCode(s.ctx, s.project, s.base, { path: "src/components/Card.tsx", line: 0 }), 400, "invalid_line");
  } finally {
    s.cleanup();
  }
});

test("path and language helpers: .git in every spelling, safe paths, extension hints", () => {
  for (const name of [".git", ".GIT", ".Git", ".git.", ".git ", ".g\u200cit", "GIT~1", "\uff0egit"]) assert.equal(isGitName(name), true, JSON.stringify(name));
  for (const name of [".gitignore", ".github", "git", ".gitkeep", "src"]) assert.equal(isGitName(name), false, name);
  assert.equal(codePath("./src//a.ts"), "src/a.ts");
  assert.throws(() => codePath("src/.GIT/x"), (error: HttpError) => error.code === "invalid_path");
  assert.throws(() => codePath(42), (error: HttpError) => error.code === "invalid_path");
  assert.deepEqual(
    ["a.ts", "a.tsx", "a.mjs", "a.jsx", "a.css", "a.json", "a.md", "a.yml", "Dockerfile", ".env.local", "a.unknown", "LICENSE"].map(languageOf),
    ["typescript", "tsx", "javascript", "jsx", "css", "json", "markdown", "yaml", "shell", "shell", "plain", "plain"],
  );
});

// ------------------------------------------------------------------ routes

const ROUTES = ["GET /api/p/:project/pages/:page/code", "PUT /api/p/:project/pages/:page/code", "GET /api/p/:project/pages/:page/code/find", "GET /api/p/:project/pages/:page/code/locate", "GET /api/tasks/:id/code"];

function routeCtx(s: Setup, opts: { method: string; body?: unknown; query?: Record<string, string>; viewer?: RequestCtx["viewer"] }): RequestCtx {
  return {
    req: { headers: {}, method: opts.method } as unknown as RequestCtx["req"],
    res: {} as RequestCtx["res"],
    url: new URL("http://127.0.0.1/"),
    params: { project: s.project.slug, page: s.base.id },
    query: new URLSearchParams(opts.query ?? {}),
    viewer: opts.viewer ?? OWNER_VIEWER,
    body: async <T>() => opts.body as T,
    raw: async () => Buffer.alloc(0),
    project: () => s.project,
  };
}

test("the code routes are all owner-only: the access table, and a guest refused by the real checkAccess", async () => {
  const s = await setup();
  try {
    const router = new FakeRouter();
    registerCodeRoutes(s.ctx, router);
    assert.deepEqual(Object.fromEntries(router.routes.map((r) => [`${r.method} ${r.path}`, r.access])), Object.fromEntries(ROUTES.map((r) => [r, "owner"])));
    for (const route of router.routes) {
      assert.throws(() => checkAccess(route.access, routeCtx(s, { method: route.method, viewer: guestViewer("g1") })), (error: HttpError) => error.status === 403 && error.code === "owner_only", `${route.method} ${route.path}`);
      assert.doesNotThrow(() => checkAccess(route.access, routeCtx(s, { method: route.method })));
    }
  } finally {
    s.cleanup();
  }
});

test("a thread's code is read from its own worktree, never writable; no worktree is 409 no_checkout", async () => {
  const dir = mkdtempSync(join(tmpdir(), "vibeboard-taskcode-"));
  try {
    mkdirSync(join(dir, "src"));
    writeFileSync(join(dir, "src", "a.ts"), "export const a = 1;\n");
    const file = await readTaskCode({ number: 7, worktreePath: dir }, "src/a.ts");
    assert.equal(file.content, "export const a = 1;\n");
    assert.equal(file.writable, false);
    assert.equal(file.checkout.kind, "task");
    assert.equal(file.language, "typescript");
    await rejects(readTaskCode({ number: 7, worktreePath: dir }, "src/missing.ts"), 404, "not_found");
    await rejects(readTaskCode({ number: 7, worktreePath: dir }, "../etc/passwd"), 400);
    await rejects(readTaskCode({ number: 7, worktreePath: null }, "src/a.ts"), 409, "no_checkout");
    await rejects(readTaskCode({ number: 7, worktreePath: join(dir, "gone") }, "src/a.ts"), 409, "no_checkout");
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
});

test("the routes resolve the page and parse their bodies and queries", async () => {
  const s = await setup();
  try {
    const router = new FakeRouter();
    registerCodeRoutes(s.ctx, router);
    const call = (method: string, path: string, opts: { body?: unknown; query?: Record<string, string> } = {}) =>
      Promise.resolve().then(() => router.route(method, `/api/p/:project/pages/:page/code${path}`).handler(routeCtx(s, { method, ...opts })));
    const file = (await call("GET", "", { query: { path: "src/lib/util.ts" } })) as CodeFile;
    assert.equal(file.content, "export const one = 1;\n");
    const saved = (await call("PUT", "", { body: { path: "src/lib/util.ts", content: "export const one = 2;\n", base: file.hash } })) as CodeSaved;
    assert.equal(saved.hash, sha256("export const one = 2;\n"));
    assert.equal(((await call("PUT", "", { body: { path: "src/made.ts", content: "", base: null } })) as CodeSaved).created, true);
    assert.equal(s.read("src/made.ts"), "");
    await rejects(call("PUT", "", { body: { path: "src/lib/util.ts", content: "x" } }), 400, "invalid_body");
    await rejects(call("PUT", "", { body: { path: "src/lib/util.ts", content: "x", base: 12 } }), 400, "invalid_body");
    await rejects(call("PUT", "", { body: { path: "src/lib/util.ts", base: null } }), 400, "invalid_body");
    await rejects(call("PUT", "", { body: { path: "src/lib/util.ts", content: "x", base: null, force: "yes" } }), 400, "invalid_body");
    await rejects(call("PUT", "", { body: [] }), 400, "invalid_body");
    assert.equal(((await call("GET", "/find", { query: { name: "StatCard" } })) as CodeHit[])[0].path, "src/components/Card.tsx");
    assert.deepEqual(await call("GET", "/locate", { query: { path: "src/components/Card.tsx", line: "9", name: "Avatar", approx: "1" } }), { path: "src/components/Card.tsx", line: 6, exact: true });
    await rejects(call("GET", "/locate", { query: { path: "src/components/Card.tsx", line: "x" } }), 400, "invalid_line");
  } finally {
    s.cleanup();
  }
});

test("in the real router the code routes sit beside the page's file and git routes", async () => {
  const s = await setup();
  try {
    const router = new HttpRouter();
    registerPageGitRoutes(s.ctx, router);
    registerGitWorkRoutes(s.ctx, router);
    registerCodeRoutes(s.ctx, router);
    for (const [method, path] of [["GET", "code"], ["PUT", "code"], ["GET", "code/find"], ["GET", "code/locate"], ["GET", "file"]]) {
      const m = router.match(method, `/api/p/demo/pages/explore%3Amain/${path}`);
      assert.equal(m.kind, "found", `${method} ${path}`);
      if (m.kind === "found") assert.equal(m.route.path, `/api/p/:project/pages/:page/${path}`);
    }
    assert.equal(router.match("POST", "/api/p/demo/pages/explore%3Amain/code").kind, "method-not-allowed");
  } finally {
    s.cleanup();
  }
});

test("through the daemon: a conflict answers its details, a cross-site PUT and a request through the tunnel are refused", async () => {
  const s = await setup();
  const server = await startTestServer(s.ctx);
  try {
    registerCodeRoutes(s.ctx, server.router);
    const path = `/api/p/${s.project.slug}/pages/${s.base.id}/code`;
    const opened = await send(server.port, "GET", `${path}?path=src/lib/util.ts`);
    assert.equal(opened.status, 200, opened.text);
    s.write("src/lib/util.ts", "moved on\n");
    const conflict = await send(server.port, "PUT", path, { headers: { "content-type": "application/json" }, body: { path: "src/lib/util.ts", content: "mine\n", base: opened.json.hash } });
    assert.deepEqual([conflict.status, conflict.json], [409, { error: "The file changed on disk since you opened it.", code: "file_changed", details: { hash: sha256("moved on\n") } }]);
    const cross = await send(server.port, "PUT", path, { headers: { "content-type": "application/json", origin: "https://evil.example" }, body: { path: "src/lib/util.ts", content: "evil\n", base: null, force: true } });
    assert.equal(cross.status, 403);
    const tunnel = await send(server.port, "PUT", path, { headers: { ...TUNNEL, "content-type": "application/json" }, body: { path: "src/lib/util.ts", content: "evil\n", base: null, force: true } });
    assert.equal(tunnel.status, 401);
    assert.equal((await send(server.port, "GET", `${path}?path=src/lib/util.ts`, { headers: TUNNEL })).status, 401);
    assert.equal(s.read("src/lib/util.ts"), "moved on\n");
    // Errors without details keep their shape.
    const missing = await send(server.port, "GET", `${path}?path=src/none.ts`);
    assert.deepEqual([missing.status, Object.keys(missing.json).sort()], [404, ["code", "error"]]);
  } finally {
    await server.close();
    s.cleanup();
  }
});
