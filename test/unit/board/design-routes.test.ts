// GET /api/p/:project/design-system over a real board (temp repo): usage from the current shots' element maps, and
// the design-system files changed since those shots (working tree and commits) with the screens they reach.
import assert from "node:assert/strict";
import { createHash } from "node:crypto";
import { mkdirSync, mkdtempSync, readFileSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { dirname, join } from "node:path";
import { test } from "node:test";
import type { DiscoveredFlow } from "../../../src/core/context.ts";
import { DesignService, registerDesignRoutes } from "../../../src/board/design-routes.ts";
import { captureOfMap } from "../../../src/board/maps.ts";
import type { ElementMap } from "../../../src/shared/types.ts";
import { createBoardFixture, type BoardFixture } from "../../helpers/board.ts";
import { solidPng } from "../../helpers/ctx.ts";
import { FakeRouter } from "../comments/fixtures.ts";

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

const FILES = {
  "src/styles/globals.css": ":root {\n  --brand: #3366ff;\n  --ink: #111111;\n}\n",
  "src/components/ui/button.tsx": "export function Button() { return null; }\n",
  "src/components/ui/card.tsx": "export function Card() { return null; }\n",
  "src/components/ui/badge.tsx": "export function Badge() { return null; }\n",
  ".storybook/main.ts": "export default {};\n",
  "src/components/ui/button.stories.tsx": "export default {};\n",
};

function png(rgba: [number, number, number, number]): string {
  const path = join(mkdtempSync(join(tmpdir(), "vibeboard-png-")), "shot.png");
  writeFileSync(path, solidPng(8, 8, rgba));
  return path;
}

function mapFile(components: { name: string; at: string }[], styles: Record<string, string>[]): string {
  const path = join(mkdtempSync(join(tmpdir(), "vibeboard-map-")), "map.json");
  const elements = [{ i: 0, tag: "div", role: null, name: null, text: null, testId: null, selector: "#e0", box: [0, 0, 1, 1], parent: null, component: [], source: null, style: 0 }];
  writeFileSync(path, JSON.stringify({ v: 2, url: "/orders", title: "", viewport: { w: 8, h: 8 }, page: { w: 8, h: 8 }, dpr: 1, elements, styles, links: [], aria: null, components: components.map((c, i) => ({ owner: i ? 0 : null, parent: null, usedAt: null, ...c })) }));
  return path;
}

function storeMaps(fx: BoardFixture): void {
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

async function setup() {
  const fx = await createBoardFixture(FILES);
  storeMaps(fx);
  await fx.board.syncFlows(fx.project.id, [ORDERS]);
  await fx.board.ingest({
    projectId: fx.project.id,
    runId: "run_1",
    app: "web",
    flowId: ORDERS.path,
    git: await fx.git.state(fx.project.id),
    trigger: "manual",
    taskId: null,
    tainted: false,
    files: [
      { name: "orders-list", path: png([200, 0, 0, 255]), mapPath: mapFile([{ name: "Button", at: "src/components/ui/button.tsx:1:1" }], [{ color: "rgb(51, 102, 255)", "font-size": "14px" }]) },
      { name: "orders-detail", path: png([0, 0, 200, 255]), mapPath: mapFile([{ name: "Card", at: "src/components/ui/card.tsx:1:1" }], [{ color: "rgb(0, 0, 0)" }]) },
    ],
  });
  const design = new DesignService({ ctx: fx.ctx, projects: fx.ctx.services.projects as never, git: fx.git, board: fx.board, maps: fx.maps });
  return { fx, design };
}

test("the design system: detected files, tokens and components with the screens that use them", async () => {
  const { fx, design } = await setup();
  try {
    const ds = await design.designSystem(fx.project.id);
    assert.equal(ds.source, "detected");
    assert.deepEqual(
      ds.tokens.map((t) => [t.name, t.screens]),
      [
        ["--brand", ["orders-list"]],
        ["--ink", []],
      ],
    );
    assert.deepEqual(
      ds.components.map((c) => [c.name, c.story, c.screens]),
      [
        ["Badge", false, []],
        ["Button", true, ["orders-list"]],
        ["Card", false, ["orders-detail"]],
      ],
    );
    assert.deepEqual(ds.storybook, { dir: ".storybook", stories: 1 });
    assert.deepEqual(ds.changes, { files: [], screens: [] });
  } finally {
    fx.cleanup();
  }
});

test("changes: a token edit in the working tree reaches the app's screens; a committed component edit only its users; Storybook none", async () => {
  const { fx, design } = await setup();
  try {
    fx.repo.write("src/styles/globals.css", ":root {\n  --brand: #ff3366;\n  --ink: #111111;\n}\n");
    let ds = await design.designSystem(fx.project.id);
    assert.deepEqual(ds.changes, { files: [{ path: "src/styles/globals.css", kind: "css", precision: "app", screens: ["orders-list", "orders-detail"] }], screens: ["orders-list", "orders-detail"] });

    fx.repo.write("src/styles/globals.css", FILES["src/styles/globals.css"]);
    fx.repo.write("src/components/ui/button.tsx", "export function Button() { return 1; }\n");
    fx.repo.write(".storybook/main.ts", "export default { stories: [] };\n");
    fx.repo.git("add", "-A");
    fx.repo.git("-c", "commit.gpgsign=false", "commit", "-qm", "button");
    ds = await design.designSystem(fx.project.id);
    assert.deepEqual(ds.changes, { files: [{ path: "src/components/ui/button.tsx", kind: "components", precision: "component", screens: ["orders-list"] }], screens: ["orders-list"] });

    // A shared component no map uses reaches the app's screens (a suggestion: precision app).
    fx.repo.write("src/components/ui/badge.tsx", "export function Badge() { return 2; }\n");
    ds = await design.designSystem(fx.project.id);
    assert.deepEqual(
      ds.changes.files.map((f) => [f.path, f.precision, f.screens]),
      [
        ["src/components/ui/badge.tsx", "app", ["orders-list", "orders-detail"]],
        ["src/components/ui/button.tsx", "component", ["orders-list"]],
      ],
    );
  } finally {
    fx.cleanup();
  }
});

test("the config override names the design system; the route is owner-only", async () => {
  const { fx, design } = await setup();
  try {
    const config = JSON.parse(readFileSync(join(fx.repo.root, "vibeboard.config.json"), "utf8"));
    config.designSystem = { tokens: ["src/styles/*.css"], components: ["src/components/ui/card.tsx"], storybook: false };
    fx.repo.write("vibeboard.config.json", JSON.stringify(config));
    (fx.ctx.services.projects as unknown as { reloadConfig(id: string): void }).reloadConfig(fx.project.id);
    const ds = await design.designSystem(fx.project.id);
    assert.equal(ds.source, "config");
    assert.deepEqual(ds.components.map((c) => c.name), ["Card"]);
    assert.equal(ds.storybook, null);

    const router = new FakeRouter();
    registerDesignRoutes(router, design);
    assert.equal(router.route("GET", "/api/p/:project/design-system").access, "owner");
  } finally {
    fx.cleanup();
  }
});
