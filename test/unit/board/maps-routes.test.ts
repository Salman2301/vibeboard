// GET /api/p/:project/maps/:hash (only the project's own shots' maps; guests without the code) and the
// screen_text MCP tool.
import assert from "node:assert/strict";
import { mkdirSync, writeFileSync } from "node:fs";
import { dirname } from "node:path";
import { test } from "node:test";
import { HttpError, type BoardService, type PagesService } from "../../../src/core/context.ts";
import { registerMapsMcp } from "../../../src/board/maps-mcp.ts";
import { registerMapRoutes } from "../../../src/board/maps-routes.ts";
import { MapStore } from "../../../src/board/maps.ts";
import type { ElementMap, ScreenDetail } from "../../../src/shared/types.ts";
import { createTestCtx, type TestCtx } from "../../helpers/ctx.ts";
import { FakeMcp, FakeRouter, OWNER_VIEWER, guestViewer, insertProject, insertScreen, insertShot, mcpCall, rejectsWith, requestCtx, type Fixture } from "../comments/fixtures.ts";

const HASH_A = "a".repeat(64);
const HASH_B = "b".repeat(64);

const MAP: ElementMap = {
  v: 2,
  url: "/settings",
  title: "Settings",
  viewport: { w: 1280, h: 800 },
  page: { w: 1280, h: 1600 },
  dpr: 2,
  elements: [
    { i: 0, tag: "body", role: null, name: null, text: null, testId: null, selector: "body", box: [0, 0, 1280, 1600], parent: null, component: [], source: null, style: null },
    { i: 1, tag: "h1", role: "heading", name: "Settings", text: "Settings", testId: null, selector: 'getByRole("heading", { name: "Settings" })', box: [24, 24, 400, 32], parent: 0, component: ["SettingsPage"], source: "web/src/settings/page.tsx:9", style: 0 },
    { i: 2, tag: "p", role: null, name: null, text: "Your plan renews soon", testId: null, selector: "main > p", box: [24, 70, 400, 20], parent: 0, component: ["SettingsPage"], source: null, style: null },
    { i: 3, tag: "button", role: "button", name: "Save", text: "Save", testId: "save", selector: 'getByTestId("save")', box: [24, 120, 80, 32], parent: 0, component: ["SaveBar", "SettingsPage"], source: "web/src/settings/SaveBar.tsx:12", style: 0, c: 1, p: 1 },
  ],
  styles: [{ color: "rgb(255, 255, 255)" }],
  links: ["/settings/billing"],
  aria: '- heading "Settings" [level=1]\n- paragraph: Your plan renews soon\n- button "Save"',
  scrollers: [{ box: [0, 0, 1280, 200], selector: "aside", down: 400, right: 0 }],
  hidden: { count: 1, selectors: [".TanStackRouterDevtools"] },
  cut: null,
  fold: 800,
  react: { dev: true, version: 19 },
  components: [
    { name: "SettingsPage", owner: null, parent: null, at: "web/src/settings/page.tsx:9:3", usedAt: "web/src/App.tsx:20:5", box: [0, 0, 1280, 1600] },
    { name: "SaveBar", owner: 0, parent: 0, at: "web/src/settings/SaveBar.tsx:12:5", usedAt: "web/src/settings/page.tsx:30:7", approx: true, box: [24, 120, 80, 32] },
  ],
};

function setup(): { ctx: TestCtx; maps: MapStore; router: FakeRouter; fixture: Fixture } {
  const ctx = createTestCtx();
  const maps = new MapStore(ctx.home);
  insertProject(ctx, "p1", "demo");
  insertProject(ctx, "p2", "other");
  insertScreen(ctx, "p1", "settings", { title: "Settings" });
  insertScreen(ctx, "p2", "home", { title: "Home" });
  insertShot(ctx, "p1", "settings", { id: "shot-1", version: 1 });
  insertShot(ctx, "p2", "home", { id: "shot-2", version: 1 });
  ctx.db.prepare("UPDATE shots SET map_hash = ? WHERE id = ?").run(HASH_A, "shot-1");
  ctx.db.prepare("UPDATE shots SET map_hash = ? WHERE id = ?").run(HASH_B, "shot-2");
  // The same map file under both projects: only the shot decides who may read it.
  for (const [project, hash] of [["p1", HASH_A], ["p2", HASH_B], ["p1", HASH_B]] as const) {
    mkdirSync(dirname(maps.path(project, hash)), { recursive: true });
    writeFileSync(maps.path(project, hash), JSON.stringify(MAP));
  }
  const router = new FakeRouter();
  registerMapRoutes(ctx, router, maps);
  return { ctx, maps, router, fixture: { ctx, projectId: "p1" } as unknown as Fixture };
}

test("a project's map is served to its owner whole", async () => {
  const { ctx, router, fixture } = setup();
  try {
    const route = router.route("GET", "/api/p/:project/maps/:hash");
    assert.equal(route.access, "viewer");
    const map = (await route.handler(requestCtx(fixture, { viewer: OWNER_VIEWER, params: { hash: HASH_A } }))) as ElementMap;
    assert.deepEqual(map, MAP);
  } finally {
    ctx.cleanup();
  }
});

test("a hash no shot of the project names is 404, even when the file is there", async () => {
  const { ctx, router, fixture } = setup();
  try {
    const route = router.route("GET", "/api/p/:project/maps/:hash");
    await rejectsWith(async () => route.handler(requestCtx(fixture, { viewer: OWNER_VIEWER, params: { hash: HASH_B } })), 404);
    await rejectsWith(async () => route.handler(requestCtx(fixture, { viewer: OWNER_VIEWER, params: { hash: "../../vibeboard.db" } })), 404);
    await rejectsWith(async () => route.handler(requestCtx(fixture, { viewer: OWNER_VIEWER, params: { hash: "c".repeat(64) } })), 404);
  } finally {
    ctx.cleanup();
  }
});

test("guests get the map without sources, components, the component table, styles and aria", async () => {
  const { ctx, router, fixture } = setup();
  try {
    const map = (await router.route("GET", "/api/p/:project/maps/:hash").handler(requestCtx(fixture, { viewer: guestViewer("g1"), params: { hash: HASH_A } }))) as ElementMap;
    assert.equal(map.aria, null);
    assert.deepEqual(map.styles, []);
    const { c, p, ...save } = MAP.elements[3];
    assert.deepEqual([c, p], [1, 1]);
    assert.deepEqual(map.elements[3], { ...save, component: [], source: null, style: null });
    assert.deepEqual(map.links, MAP.links);
    // Nothing else: no component table, no React build, no instance indices.
    const { components, react, ...screen } = MAP;
    assert.ok(components && react);
    assert.deepEqual(map, { ...screen, styles: [], aria: null, elements: MAP.elements.map(({ c: _c, p: _p, ...e }) => ({ ...e, component: [], source: null, style: null })) });
  } finally {
    ctx.cleanup();
  }
});

test("screen_text: the elements to act on and the aria snapshot of the screen's shot, or of a page's", async () => {
  const { ctx, maps } = setup();
  try {
    const calls: unknown[] = [];
    ctx.services.board = {
      async screen(_projectId: string, screenId: string, opts?: { pageId?: string }) {
        calls.push(opts ?? null);
        const current = screenId === "settings" ? { id: "shot-1", version: opts?.pageId ? null : 1, mapHash: HASH_A, urlPath: "/settings" } : null;
        return { id: screenId, title: "Settings", current } as unknown as ScreenDetail;
      },
    } as unknown as BoardService;
    ctx.services.pages = {
      get(_projectId: string, ref: unknown) {
        if (typeof ref === "object" && (ref as { kind: string; slug: string }).kind === "explore" && (ref as { slug: string }).slug === "staging") return { id: "page-staging" };
        throw new HttpError(404, "Unknown page");
      },
    } as unknown as PagesService;
    const mcp = new FakeMcp();
    registerMapsMcp(ctx, mcp, maps);
    const tool = mcp.tools.get("screen_text")!;
    assert.equal(tool.annotations?.readOnlyHint, true);

    const res = await tool.handler({ screen: "settings" }, mcpCall({ ctx, projectId: "p1" } as unknown as Fixture));
    const text = res.content[0].type === "text" ? res.content[0].text : "";
    assert.equal(res.isError, undefined);
    assert.match(text, /^Settings \(settings\) · \/settings · v1 · shot shot-1/);
    assert.match(text, /- button "Save" · getByTestId\("save"\) · SaveBar < SettingsPage · web\/src\/settings\/SaveBar\.tsx:12/);
    assert.match(text, /- heading "Settings" · getByRole/);
    assert.doesNotMatch(text, /- p "Your plan/, "only elements to act on are listed");
    assert.match(text, /Aria snapshot:\n- heading "Settings"/);
    assert.match(text, /Links: \/settings\/billing/);

    await tool.handler({ screen: "settings", page: "explore:staging" }, mcpCall({ ctx, projectId: "p1" } as unknown as Fixture));
    assert.deepEqual(calls.at(-1), { pageId: "page-staging" });
    // A bare slug: an id first, then an explore page, then a work page.
    await tool.handler({ screen: "settings", page: "staging" }, mcpCall({ ctx, projectId: "p1" } as unknown as Fixture));
    assert.deepEqual(calls.at(-1), { pageId: "page-staging" });
    const unknown = await tool.handler({ screen: "settings", page: "nope" }, mcpCall({ ctx, projectId: "p1" } as unknown as Fixture));
    assert.equal(unknown.isError, true);

    const never = await tool.handler({ screen: "home" }, mcpCall({ ctx, projectId: "p1" } as unknown as Fixture));
    assert.match(never.content[0].type === "text" ? never.content[0].text : "", /never captured/);
  } finally {
    ctx.cleanup();
  }
});
