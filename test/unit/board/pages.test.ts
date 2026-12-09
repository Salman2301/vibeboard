import assert from "node:assert/strict";
import { mkdirSync, mkdtempSync, readFileSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { dirname, join } from "node:path";
import { test } from "node:test";
import { createHash } from "node:crypto";
import type { DiscoveredFlow, IngestInput } from "../../../src/core/context.ts";
import { captureOfMap } from "../../../src/board/maps.ts";
import { ensurePageWorktree, pageCheckoutPath, pageWorktreesDir } from "../../../src/runner/pagecheckout.ts";
import type { ElementMap } from "../../../src/shared/types.ts";
import { createBoardFixture, type BoardFixture } from "../../helpers/board.ts";
import { solidPng } from "../../helpers/ctx.ts";

const RED: [number, number, number, number] = [220, 30, 30, 255];
const BLUE: [number, number, number, number] = [30, 30, 220, 255];
const GREEN: [number, number, number, number] = [30, 200, 30, 255];

const ORDERS: DiscoveredFlow = {
  path: "e2e/orders.spec.ts",
  app: "web",
  name: "Orders",
  watch: [],
  roles: ["admin"],
  screens: [
    { name: "orders-list", screenId: "orders-list", via: null },
    { name: "orders-detail", screenId: "orders-detail", via: "open an order" },
  ],
};
const SETTINGS: DiscoveredFlow = { path: "e2e/settings.spec.ts", app: "web", name: "Settings", watch: ["src/settings/**"], roles: [], screens: [{ name: "settings", screenId: "settings", via: null }] };

function pngFile(rgba: [number, number, number, number]): string {
  const path = join(mkdtempSync(join(tmpdir(), "vibeboard-png-")), "shot.png");
  writeFileSync(path, solidPng(8, 8, rgba));
  return path;
}

/** An element map as a run attaches it (only the fields these tests read). */
function mapFile(map: { url: string; links?: string[]; sources?: string[]; components?: { name: string; at: string; lib?: boolean }[] }): string {
  const path = join(mkdtempSync(join(tmpdir(), "vibeboard-map-")), "map.json");
  const elements = (map.sources ?? []).map((source, i) => ({ i, tag: "div", role: null, name: null, text: null, testId: null, selector: `#e${i}`, box: [0, 0, 1, 1], parent: null, component: [], source, style: null }));
  const table = map.components ? { components: map.components.map((c, i) => ({ owner: i ? i - 1 : null, parent: null, usedAt: null, ...c })) } : {};
  writeFileSync(path, JSON.stringify({ v: map.components ? 2 : 1, url: map.url, title: "", viewport: { w: 8, h: 8 }, page: { w: 8, h: 8 }, dpr: 1, elements, styles: [], links: map.links ?? [], aria: null, ...table }));
  return path;
}

/** MapStore.store as the maps track builds it, reduced to what ingest relies on: content-addressed, path-only url. */
function fakeMapStore(fx: BoardFixture): void {
  fx.maps.store = async (projectId, jsonPath) => {
    const text = readFileSync(jsonPath, "utf8");
    const hash = createHash("sha256").update(text).digest("hex");
    const target = fx.maps.path(projectId, hash);
    mkdirSync(dirname(target), { recursive: true });
    writeFileSync(target, text);
    const map = JSON.parse(text) as ElementMap;
    return { hash, url: map.url, links: map.links, capture: captureOfMap(map) };
  };
}

async function ingest(fx: BoardFixture, files: IngestInput["files"], extra: Partial<IngestInput> & { checkout?: string } = {}) {
  const { checkout, ...rest } = extra;
  return fx.board.ingest({
    projectId: fx.project.id,
    runId: "run_1",
    app: "web",
    flowId: ORDERS.path,
    git: await fx.git.state(fx.project.id, checkout),
    trigger: "manual",
    taskId: null,
    tainted: false,
    files,
    ...rest,
  });
}

/** An explore page on `branch` with its detached worktree on the branch's tip. */
async function stagingPage(fx: BoardFixture, slug = "staging") {
  fx.repo.git("branch", slug);
  const page = fx.addPage({ kind: "explore", slug, title: slug, branch: slug });
  const wt = pageCheckoutPath(fx.ctx.home, fx.project.id, page.id);
  await ensurePageWorktree({ git: fx.git, root: fx.project.root, pagesDir: pageWorktreesDir(fx.ctx.home, fx.project.id), path: wt, sha: fx.repo.git("rev-parse", slug), stopDevServers: async () => {} });
  return { page, wt };
}

test("a page capture is that page's: no version, current, on the page's branch; the working board keeps its versions", async () => {
  const fx = await createBoardFixture();
  try {
    await fx.board.syncFlows(fx.project.id, [ORDERS]);
    const main = await ingest(fx, [{ name: "orders-list", path: pngFile(RED) }]);
    assert.equal(main.newVersions, 1);
    const { page, wt } = await stagingPage(fx);

    const res = await ingest(fx, [{ name: "orders-list", path: pngFile(BLUE) }, { name: "orders-detail", path: pngFile(BLUE) }], { checkout: wt, pageId: page.id, branchAs: "staging", trigger: "page" });
    assert.equal(res.newVersions, 0);
    for (const shot of res.shots) {
      assert.equal(shot.version, null);
      assert.equal(shot.kind, "baseline");
      assert.equal(shot.state, "current");
      assert.equal(shot.pageId, page.id);
      assert.equal(shot.git.branch, "staging");
    }

    const working = await fx.board.board(fx.project.id);
    assert.equal(working.lens.kind, "working");
    const list = working.screens.find((s) => s.id === "orders-list");
    assert.equal(list?.current?.id, main.shots[0].id);
    assert.equal(list?.versions, 1);
    assert.equal(working.screens.find((s) => s.id === "orders-detail")?.current, null);
    const detail = await fx.board.screen(fx.project.id, "orders-list");
    assert.deepEqual(detail.versions.map((s) => s.id), [main.shots[0].id]);
    assert.deepEqual(detail.pageShots, []);
  } finally {
    fx.cleanup();
  }
});

test("a newer page shot supersedes the previous one on that page only", async () => {
  const fx = await createBoardFixture();
  try {
    await fx.board.syncFlows(fx.project.id, [ORDERS]);
    const main = await ingest(fx, [{ name: "orders-list", path: pngFile(RED) }]);
    const staging = await stagingPage(fx, "staging");
    const production = await stagingPage(fx, "production");
    const first = await ingest(fx, [{ name: "orders-list", path: pngFile(BLUE) }], { checkout: staging.wt, pageId: staging.page.id, branchAs: "staging" });
    const other = await ingest(fx, [{ name: "orders-list", path: pngFile(GREEN) }], { checkout: production.wt, pageId: production.page.id, branchAs: "production" });
    const second = await ingest(fx, [{ name: "orders-list", path: pngFile(GREEN) }], { checkout: staging.wt, pageId: staging.page.id, branchAs: "staging" });

    assert.equal(fx.board.shot(first.shots[0].id).state, "superseded");
    assert.equal(fx.board.shot(second.shots[0].id).state, "current");
    assert.ok((second.shots[0].diffFromPrev ?? 0) > 50, "compared with the page's previous shot");
    assert.equal(fx.board.shot(other.shots[0].id).state, "current");
    assert.equal(fx.board.shot(main.shots[0].id).state, "current");

    const detail = await fx.board.screen(fx.project.id, "orders-list", { pageId: staging.page.id });
    assert.equal(detail.current?.id, second.shots[0].id);
    assert.deepEqual(detail.pageShots.map((s) => s.id), [first.shots[0].id, second.shots[0].id]);
    assert.deepEqual(detail.versions.map((s) => s.id), [main.shots[0].id]);
  } finally {
    fx.cleanup();
  }
});

test("the page lens picks the page's shots and marks them stale once the branch moves", async () => {
  const fx = await createBoardFixture();
  try {
    await fx.board.syncFlows(fx.project.id, [ORDERS]);
    await ingest(fx, [{ name: "orders-list", path: pngFile(RED) }, { name: "orders-detail", path: pngFile(RED) }]);
    const { page, wt } = await stagingPage(fx);
    const shot = (await ingest(fx, [{ name: "orders-list", path: pngFile(BLUE) }], { checkout: wt, pageId: page.id, branchAs: "staging" })).shots[0];

    const board = await fx.board.board(fx.project.id, { pageId: page.id });
    assert.deepEqual(board.lens, { kind: "page", pageId: page.id, branch: "staging", sha: fx.repo.git("rev-parse", "staging") });
    const list = board.screens.find((s) => s.id === "orders-list");
    assert.equal(list?.current?.id, shot.id);
    assert.equal(list?.badges.includes("stale"), false);
    // Not captured on this page yet: the base version is not shown in its place.
    assert.equal(board.screens.find((s) => s.id === "orders-detail")?.current, null);

    // A commit on staging (made in the page worktree, then the branch moved to it).
    writeFileSync(join(wt, "src/app.ts"), "export const v = 2;\n");
    fx.repo.git("-C", wt, "commit", "-qam", "staging change");
    fx.repo.git("update-ref", "refs/heads/staging", fx.repo.git("-C", wt, "rev-parse", "HEAD"));
    const moved = (await fx.board.board(fx.project.id, { pageId: page.id })).screens.find((s) => s.id === "orders-list");
    assert.ok(moved?.badges.includes("stale"));
    assert.deepEqual(moved?.staleBecause, ["src/app.ts"]);
  } finally {
    fx.cleanup();
  }
});

test("the base page is the working board, and task captures never become page shots", async () => {
  const fx = await createBoardFixture();
  try {
    await fx.board.syncFlows(fx.project.id, [ORDERS]);
    const base = fx.addPage({ kind: "explore", slug: "main", branch: "main", base: true });
    assert.equal((await fx.board.board(fx.project.id, { pageId: base.id })).lens.kind, "working");
    const { page, wt } = await stagingPage(fx);
    const res = await ingest(fx, [{ name: "orders-list", path: pngFile(BLUE) }], { checkout: wt, pageId: page.id, taskId: "tsk_1" });
    assert.equal(res.shots[0].pageId, null);
    assert.equal(res.shots[0].kind, "iteration");
    assert.equal((await fx.board.board(fx.project.id, { pageId: page.id })).screens.find((s) => s.id === "orders-list")?.current, null);
  } finally {
    fx.cleanup();
  }
});

test("element maps: stored on the shot, the route filled, links noted with the flow's roles, refreshed on confirm", async () => {
  const fx = await createBoardFixture();
  try {
    fakeMapStore(fx);
    await fx.board.syncFlows(fx.project.id, [ORDERS]);
    const png = pngFile(RED);
    const first = await ingest(fx, [{ name: "orders-detail", path: png, mapPath: mapFile({ url: "/orders/42", links: ["/orders/new"] }) }]);
    const shot = first.shots[0];
    assert.match(shot.mapHash ?? "", /^[0-9a-f]{64}$/);
    assert.equal(shot.urlPath, "/orders/42");
    assert.equal((await fx.board.screen(fx.project.id, "orders-detail")).route, "/orders/:id");
    assert.deepEqual(fx.notedLinks, [{ pageId: null, app: "web", screenId: "orders-detail", route: "/orders/:id", links: ["/orders/new"], roles: ["admin"] }]);

    // Same pixels: the version is confirmed, with the newer map.
    const again = await ingest(fx, [{ name: "orders-detail", path: png, mapPath: mapFile({ url: "/orders/43", links: [] }) }]);
    assert.equal(again.newVersions, 0);
    assert.equal(again.shots[0].id, shot.id);
    assert.notEqual(again.shots[0].mapHash, shot.mapHash);

    // A map that cannot be stored leaves the shot without one.
    fx.maps.store = async () => {
      throw new Error("bad map");
    };
    const failed = await ingest(fx, [{ name: "orders-list", path: pngFile(BLUE), mapPath: "/nowhere.json" }]);
    assert.equal(failed.shots[0].mapHash, null);
  } finally {
    fx.cleanup();
  }
});

test("scopeFor: components, then routes, then flows; app-wide only as a suggestion", async () => {
  const fx = await createBoardFixture();
  try {
    fakeMapStore(fx);
    await fx.board.syncFlows(fx.project.id, [ORDERS, SETTINGS]);
    await ingest(fx, [
      { name: "orders-list", path: pngFile(RED), mapPath: mapFile({ url: "/orders", sources: [`webpack-internal:///./src/components/OrderRow.tsx:12:5`, `${fx.project.root}/src/components/Table.tsx:3`] }) },
      {
        name: "orders-detail",
        path: pngFile(BLUE),
        // The owner chain's app components count too; a library's do not.
        mapPath: mapFile({ url: "/orders/42", components: [{ name: "OrderLayout", at: "src/components/OrderLayout.tsx:8:3" }, { name: "Dialog", at: "node_modules/ui/dialog.js:3:1", lib: true }] }),
      },
    ]);
    const scope = (files: string[]) => fx.board.scopeFor(fx.project.id, files);
    assert.deepEqual(scope(["src/components/OrderLayout.tsx"]), { screens: ["orders-detail"], precision: "component" });
    assert.notEqual(scope(["node_modules/ui/dialog.js"]).precision, "component");

    assert.deepEqual(scope(["src/components/Table.tsx"]), { screens: ["orders-list"], precision: "component" });
    assert.deepEqual(scope(["apps/web/src/components/OrderRow.tsx"]), { screens: ["orders-list"], precision: "component" });
    assert.deepEqual(scope(["src/app/(shop)/orders/[id]/page.tsx"]), { screens: ["orders-detail"], precision: "route" });
    assert.deepEqual(scope(["src/settings/form.tsx"]), { screens: ["settings"], precision: "flow" });
    // Each file at its own level; precision is the coarsest one used.
    assert.deepEqual(scope(["src/components/Table.tsx", "e2e/settings.spec.ts", "src/lib/util.ts"]), { screens: ["orders-list", "settings"], precision: "flow" });
    assert.deepEqual(scope(["src/lib/util.ts"]).precision, "app");
    assert.deepEqual(new Set(scope(["src/lib/util.ts"]).screens), new Set(["orders-list", "orders-detail", "settings"]));
    assert.deepEqual(scope(["README.md"]), { screens: [], precision: "app" });
  } finally {
    fx.cleanup();
  }
});
