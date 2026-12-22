// The shot runtime against a real page in Playwright's Chromium (skipped when no browser is installed):
// shots, element maps, and React's component table and sources from real React 19 builds and hand-made fibers.
import assert from "node:assert/strict";
import { existsSync, mkdtempSync, readFileSync, realpathSync, rmSync, symlinkSync, writeFileSync } from "node:fs";
import { createServer, type Server } from "node:http";
import { createRequire } from "node:module";
import type { AddressInfo } from "node:net";
import { tmpdir } from "node:os";
import { dirname, join } from "node:path";
import { after, before, test } from "node:test";
import { pathToFileURL } from "node:url";
import { chromium, type Browser, type Page } from "@playwright/test";
import { PNG } from "pngjs";
import { sanitizeMap } from "../../../src/board/maps.ts";
import { SHOT_TS } from "../../../src/runner/helpers.ts";
import { SHOT_RUNTIME } from "../../../src/runner/playwright.ts";
import { SHOT_TS as TASK_SHOT_TS } from "../../../src/tasks/helpers-text.ts";
import type { ElementMap, MapComponent } from "../../../src/shared/types.ts";

type Runtime = {
  DEFAULT_HIDE: string[];
  sourcePath: (url: string) => string | null;
  parseSourceMap: (text: string, base: string) => unknown;
  originalPosition: (map: unknown, line: number, col: number) => { url: string; line: number; col: number } | null;
};
const runtime = (await import(pathToFileURL(SHOT_RUNTIME).href)) as Runtime;
const { DEFAULT_HIDE } = runtime;

const HTML = `<!doctype html><html><head><title>Inbox</title></head>
<body style="margin:0;font-family:Inter,sans-serif">
  <header style="background:#123;color:#fff;padding:8px"><h1>Inbox of ana@example.com</h1>
    <nav><a href="/settings?tab=billing#plan">Settings</a> <a href="https://elsewhere.dev/docs?x=1">Docs</a></nav></header>
  <main>
    <label>Email <input id="email" placeholder="you@example.com"></label>
    <input id="pw" type="password" aria-label="Password">
    <button id="save" data-testid="save" style="background:#2563eb;color:#fff;border-radius:6px;padding:8px 16px">Save</button>
    <p>Call +1 (555) 123-4567 about the invoice due 2026-10-27</p>
    <table><tr><td>Bob Smith</td><td>sk-live-4242-secret</td></tr></table>
    <div style="height:1500px"></div>
    <footer><button>Bottom</button></footer>
  </main>
</body></html>`;

let browser: Browser | null = null;
let skip: string | false = false;
const dir = mkdtempSync(join(tmpdir(), "vibeboard-runtime-"));

before(async () => {
  try {
    browser = await chromium.launch();
  } catch (error) {
    skip = `no Chromium for Playwright here (${(error as Error).message.split("\n")[0]})`;
  }
});

/** The local app servers of the React fixtures, closed with the browser. */
const servers: Server[] = [];

after(async () => {
  await browser?.close();
  for (const server of servers) {
    server.closeAllConnections();
    server.close();
  }
  rmSync(dir, { recursive: true, force: true });
});

/** The app page, served at http://app.test/inbox (a real origin, so paths and links are like an app's). */
async function openApp(): Promise<Page> {
  const page = await browser!.newPage({ viewport: { width: 800, height: 600 } });
  await page.route("http://app.test/**", (route) => route.fulfill({ body: HTML, contentType: "text/html" }));
  await page.goto("http://app.test/inbox?token=abc#top");
  await page.fill("#email", "typed-by-the-flow@example.com");
  await page.fill("#pw", "hunter2-password");
  // A React 19 dev fiber, as react-dom leaves it on host nodes.
  await page.locator("#save").evaluate((button) => {
    function SaveBar() {}
    const fiber = {
      type: "button",
      return: { type: SaveBar },
      _debugOwner: { type: SaveBar, _debugOwner: { type: { displayName: "SettingsPage" }, _debugOwner: null } },
      _debugStack: {
        stack: "Error: react-stack-top-frame\n    at exports.jsxDEV (http://app.test/node_modules/.vite/deps/react_jsx-dev-runtime.js?v=1:250:30)\n    at SaveBar (http://app.test/src/settings/SaveBar.tsx?t=17:12:5)",
      },
    };
    Object.assign(button, { __reactFiber$x1y2: fiber });
  });
  return page;
}

async function capture(page: Page, name: string, env: Record<string, string> = {}): Promise<{ attachments: { name: string; path?: string; contentType?: string }[]; map: ElementMap | null; json: string }> {
  const { captureMap } = (await import(pathToFileURL(SHOT_RUNTIME).href)) as { captureMap: (page: Page, testInfo: unknown, name: string) => Promise<void> };
  const attachments: { name: string; path?: string; contentType?: string }[] = [];
  const testInfo = { outputPath: (file: string) => join(dir, file), attach: async (n: string, a: { path?: string; contentType?: string }) => void attachments.push({ name: n, ...a }) };
  const saved = Object.fromEntries(Object.keys(env).map((k) => [k, process.env[k]]));
  Object.assign(process.env, env);
  try {
    await captureMap(page, testInfo, name);
  } finally {
    for (const [k, v] of Object.entries(saved)) if (v === undefined) delete process.env[k];
    else process.env[k] = v;
  }
  const path = attachments[0]?.path;
  const json = path ? readFileSync(path, "utf8") : "";
  return { attachments, map: json ? (JSON.parse(json) as ElementMap) : null, json };
}

test("a shot's map: elements with boxes, selectors, components and styles; paths only; no field values or secrets", async (t) => {
  if (skip) return t.skip(skip);
  const page = await openApp();
  const { attachments, map, json } = await capture(page, "inbox", { API_TOKEN: "sk-live-4242-secret" });
  await page.close();

  assert.deepEqual(attachments.map((a) => [a.name, a.contentType]), [["vibeboard-map:inbox", "application/json"]]);
  assert.ok(map);
  assert.equal(map.v, 2);
  assert.equal(map.hidden, null, "an older helper's own screenshot: what it hid is not known");
  assert.equal(map.fold, null);
  assert.equal(map.url, "/inbox");
  assert.deepEqual(map.links, ["/settings"]);
  assert.deepEqual(map.viewport, { w: 800, h: 600 });
  assert.ok(map.page.h > 1500, "full-page height");

  const save = map.elements.find((e) => e.testId === "save");
  assert.ok(save);
  assert.equal(save.role, "button");
  assert.equal(save.name, "Save");
  assert.equal(save.selector, 'getByTestId("save")');
  assert.deepEqual(save.component, ["SaveBar", "SettingsPage"]);
  assert.equal(save.source, "src/settings/SaveBar.tsx:12");
  assert.equal(map.styles[save.style!]["background-color"], "rgb(37, 99, 235)");
  assert.equal(map.styles[save.style!]["border-radius"], "6px");

  const heading = map.elements.find((e) => e.role === "heading");
  assert.equal(heading?.selector, 'getByRole("heading", { name: "Inbox of ana@example.com" })');
  const bottom = map.elements.find((e) => e.name === "Bottom");
  assert.ok(bottom && bottom.box[1] > 600, "boxes are in document px, below the fold too");
  assert.equal(map.elements[bottom.parent!].tag, "footer");

  // Typed values never: not from the DOM walk, not from the aria snapshot (Playwright prints them).
  assert.ok(!json.includes("typed-by-the-flow"));
  assert.ok(!json.includes("hunter2-password"));
  assert.ok(!json.includes("sk-live-4242-secret"), "the run's secrets are masked");
  assert.ok(!json.includes("token=abc") && !json.includes("tab=billing"), "no queries");
  assert.match(map.aria ?? "", /button "Save"/);
  assert.doesNotMatch(map.aria ?? "", /\[ref=/);
});

test("with production data only interactive elements and headings keep text, with emails and phones masked", async (t) => {
  if (skip) return t.skip(skip);
  const page = await openApp();
  const { map, json } = await capture(page, "inbox-prod", { VIBEBOARD_PRODUCTION_DATA: "1" });
  await page.close();
  assert.ok(map);
  assert.ok(!json.includes("ana@example.com") && !json.includes("555"), "emails and phone numbers are masked");
  assert.ok(!json.includes("Bob Smith"), "table cells are records, not controls");
  assert.ok(!json.includes("invoice"), "paragraph text is dropped");
  assert.equal(map.elements.find((e) => e.role === "heading")?.name, "Inbox of •••");
  assert.equal(map.elements.find((e) => e.testId === "save")?.name, "Save");
  assert.match(map.aria ?? "", /- paragraph\n/);
});

test("a page it cannot read leaves the shot without a map and the test running", async (t) => {
  if (skip) return t.skip(skip);
  const page = await browser!.newPage();
  await page.close();
  const { attachments } = await capture(page, "closed");
  assert.deepEqual(attachments, []);
  assert.equal(existsSync(join(dir, "vibeboard-map-closed.json")), false);
});

// ------------------------------------------------------------------ capture(): the whole shot

type Attached = { name: string; path?: string; contentType?: string };
type Shoot = (page: Page, testInfo: unknown, name: string, opts?: { fullPage?: boolean }) => Promise<void>;

/** capture() of the runtime, as the helper calls it: the PNG, the settings it was taken with and the map. */
async function shoot(page: Page, name: string, opts: { env?: Record<string, string>; fullPage?: boolean } = {}): Promise<{ attachments: Attached[]; png: PNG; map: ElementMap | null; used: unknown }> {
  const { capture } = (await import(pathToFileURL(SHOT_RUNTIME).href)) as { capture: Shoot };
  const attachments: Attached[] = [];
  const testInfo = { outputDir: dir, outputPath: (file: string) => join(dir, file), attach: async (n: string, a: { path?: string; contentType?: string }) => void attachments.push({ name: n, ...a }) };
  const env = opts.env ?? {};
  const saved = Object.fromEntries(Object.keys(env).map((k) => [k, process.env[k]]));
  Object.assign(process.env, env);
  try {
    await capture(page, testInfo, name, opts.fullPage === undefined ? undefined : { fullPage: opts.fullPage });
  } finally {
    for (const [k, v] of Object.entries(saved)) if (v === undefined) delete process.env[k];
    else process.env[k] = v;
  }
  const read = (prefix: string) => {
    const path = attachments.find((a) => a.name === `${prefix}${name}`)?.path;
    return path ? readFileSync(path) : null;
  };
  const png = read("vibeboard:");
  const map = read("vibeboard-map:");
  const used = read("vibeboard-capture:");
  return { attachments, png: PNG.sync.read(png!), map: map ? (JSON.parse(map.toString("utf8")) as ElementMap) : null, used: used ? JSON.parse(used.toString("utf8")) : null };
}

const rgb = (png: PNG, x: number, y: number): string => {
  const i = (png.width * y + x) * 4;
  return `${png.data[i]},${png.data[i + 1]},${png.data[i + 2]}`;
};
const RED = "255,0,0";
const GREEN = "0,255,0";
const BLUE = "0,0,255";

async function pageWith(html: string, viewport = { width: 800, height: 600 }): Promise<Page> {
  const page = await browser!.newPage({ viewport });
  await page.setContent(html);
  return page;
}

/** An app shell: the document never scrolls, its <main> under a 50px header does (3,000px of rows). */
const SHELL = (extra = "") => `<!doctype html><html style="height:100%;overflow:hidden"><body style="margin:0;height:100%;overflow:hidden">
  <header style="height:50px;background:rgb(0,255,0)">App</header>
  <main id="main" style="height:calc(100vh - 50px);overflow:auto">
    ${Array.from({ length: 29 }, (_, i) => `<div style="height:100px;background:${i % 2 ? "#fff" : "#eee"}">Row ${i + 1}</div>`).join("")}
    <div style="height:100px;background:#fff"><button>Last row</button></div>
  </main>${extra}
</body></html>`;

test("capture(): the picture from the page's top with fixed and sticky bars on the first screen only, its settings, a v2 map; the scroll comes back", async (t) => {
  if (skip) return t.skip(skip);
  const page = await pageWith(`<body style="margin:0">
    <div style="position:fixed;top:0;left:0;width:100%;height:40px;background:rgb(255,0,0)">Bar</div>
    <div style="height:100px"></div>
    <div style="position:sticky;top:0;height:30px;background:rgb(0,255,0)">Sticky</div>
    <div style="height:1870px"></div>
  </body>`);
  await page.evaluate("scrollTo(0, 900)");
  const { attachments, png, map, used } = await shoot(page, "feed");
  assert.equal(await page.evaluate("scrollY"), 900, "the test goes on where it was");
  await page.close();

  assert.deepEqual(attachments.map((a) => [a.name, a.contentType]), [
    ["vibeboard:feed", "image/png"],
    ["vibeboard-capture:feed", "application/json"],
    ["vibeboard-map:feed", "application/json"],
  ]);
  assert.deepEqual(used, { runtime: 2, device: null, hide: DEFAULT_HIDE, maxScreens: 10 });
  assert.deepEqual([png.width, png.height], [800, 2000]);
  assert.equal(rgb(png, 790, 5), RED, "the fixed bar where the first screen has it");
  assert.equal(rgb(png, 790, 110), GREEN, "the sticky bar in its place");
  for (const y of [905, 935]) assert.notEqual(rgb(png, 790, y), RED, "never again further down (a test that scrolled put it mid-page)");
  assert.notEqual(rgb(png, 790, 920), GREEN);

  assert.ok(map);
  assert.equal(map.v, 2);
  assert.deepEqual(map.viewport, { w: 800, h: 600 });
  assert.deepEqual(map.page, { w: 800, h: 2000 });
  assert.equal(map.fold, 600);
  assert.equal(map.cut, null);
  assert.deepEqual(map.hidden, { count: 0, selectors: [] });
  assert.deepEqual(map.elements.find((e) => e.text === "Bar")?.box, [0, 0, 800, 40], "map and picture from one state");
});

test("capture(): dev overlays and capture.hide selectors are out of the picture and the map, and counted", async (t) => {
  if (skip) return t.skip(skip);
  const page = await pageWith(`<body style="margin:0">
    <div class="TanStackRouterDevtools"><button style="position:fixed;bottom:0;right:0;width:60px;height:60px;background:rgb(255,0,0)">Open TanStack Router Devtools</button></div>
    <div data-testid="promo" style="height:100px;background:rgb(0,0,255)">Promo <b>inside</b></div>
    <div data-testid="promo" style="display:none">Promo never shown</div>
    <p>Content</p>
  </body>`);
  const { png, map, used } = await shoot(page, "home", { env: { VIBEBOARD_CAPTURE: JSON.stringify({ hide: ['[data-testid="promo"]', "))not css(("], maxScreens: 4 }) } });
  await page.close();

  assert.notEqual(rgb(png, 790, 590), RED);
  assert.notEqual(rgb(png, 5, 50), BLUE);
  assert.ok(map);
  assert.deepEqual(map.hidden, { count: 2, selectors: [".TanStackRouterDevtools", '[data-testid="promo"]'] }, "a hidden-anyway match is not counted");
  assert.equal(map.elements.find((e) => /Promo|inside|Devtools/.test(`${e.name} ${e.text}`)), undefined);
  assert.ok(map.elements.find((e) => e.text === "Content"));
  assert.deepEqual(used, { runtime: 2, device: null, hide: [...DEFAULT_HIDE, '[data-testid="promo"]', "))not css(("], maxScreens: 4 });
});

test("capture(): an app whose main area scrolls is unrolled to its full height, then put back", async (t) => {
  if (skip) return t.skip(skip);
  const page = await pageWith(SHELL());
  await page.locator("#main").evaluate((el) => (el.scrollTop = 500));
  const { png, map } = await shoot(page, "list");
  assert.deepEqual(page.viewportSize(), { width: 800, height: 600 });
  assert.equal(await page.evaluate("innerHeight"), 600);
  assert.equal(await page.locator("#main").evaluate((el) => el.scrollTop), 500);
  await page.close();

  assert.deepEqual([png.width, png.height], [800, 3050]);
  assert.equal(rgb(png, 790, 5), GREEN, "from the top of the main area");
  assert.ok(map);
  assert.deepEqual(map.viewport, { w: 800, h: 600 }, "the project's viewport, not the grown one");
  assert.deepEqual(map.page, { w: 800, h: 3050 });
  assert.equal(map.fold, 600);
  assert.equal(map.cut, null);
  const last = map.elements.find((e) => e.name === "Last row");
  assert.ok(last && last.box[1] >= 2950, "the main area's end is in the map, where the picture has it");
  assert.deepEqual(map.scrollers, [], "the main scroller is the page now, not a marker");
});

test("capture(): a main area of fixed height or max-height is not unrolled into blank screens: it is a scroll container with a marker", async (t) => {
  if (skip) return t.skip(skip);
  const rows = Array.from({ length: 50 }, (_, i) => `<div style="height:100px">Row ${i + 1}</div>`).join("");
  for (const [box, css] of [
    [[0, 0, 800, 560], "height:560px"],
    [[0, 0, 800, 500], "max-height:500px"],
  ] as const) {
    const page = await pageWith(`<body style="margin:0;overflow:hidden"><div id="main" style="${css};overflow:auto">${rows}</div></body>`);
    await page.locator("#main").evaluate((el) => (el.scrollTop = 700));
    const { png, map } = await shoot(page, "fixed-height");
    assert.deepEqual(page.viewportSize(), { width: 800, height: 600 }, css);
    assert.equal(await page.locator("#main").evaluate((el) => el.scrollTop), 700, "its scroll comes back");
    await page.close();

    assert.deepEqual([png.width, png.height], [800, 600], `the page as seen (${css})`);
    assert.ok(map);
    assert.equal(map.cut, null);
    assert.deepEqual(map.page, { w: 800, h: 600 });
    assert.deepEqual(map.scrollers, [{ box, selector: "#main", down: 5000 - box[3], right: 0 }], "it says how much more it holds");
  }

  // One that grows with the viewport up to a max-height is unrolled that far, the rest a marker.
  const page = await pageWith(`<body style="margin:0;overflow:hidden"><div style="height:50px">App</div><div id="main" style="height:calc(100vh - 50px);max-height:2000px;overflow:auto">${rows}</div></body>`);
  const { png, map } = await shoot(page, "max-height");
  assert.deepEqual(page.viewportSize(), { width: 800, height: 600 });
  await page.close();
  assert.equal(png.height, 2050);
  assert.ok(map);
  assert.equal(map.cut, null);
  assert.deepEqual(map.scrollers, [{ box: [0, 50, 800, 2000], selector: "#main", down: 3000, right: 0 }]);
});

test("capture(): fixed elements of an unrolled app stay on the first screen", async (t) => {
  if (skip) return t.skip(skip);
  const chat = `<button style="position:fixed;right:10px;bottom:10px;width:40px;height:40px;border:0;background:rgb(255,0,0)">Chat</button>`;
  const page = await pageWith(SHELL(chat));
  const { png, map } = await shoot(page, "list-chat");
  const left = await page.locator("[data-vibeboard-pinned]").count();
  await page.close();

  assert.equal(png.height, 3050);
  assert.equal(rgb(png, 753, 553), RED, "on the first screen as a user sees it");
  assert.notEqual(rgb(png, 753, 3003), RED, "not at the end of the grown viewport");
  assert.equal(left, 0, "no marks left in the page");
  assert.ok(map);
  const chats = map.elements.filter((e) => e.name === "Chat");
  assert.equal(chats.length, 1);
  assert.deepEqual(chats[0].box, [750, 550, 40, 40]);
  assert.ok(map.elements.find((e) => e.name === "Last row"));
  for (const e of map.elements) if (e.parent !== null) assert.ok(e.parent < e.i);
});

test("capture(): an app in a fixed full-screen shell is unrolled with it; only the fixed bars beside its main area stay on the first screen", async (t) => {
  if (skip) return t.skip(skip);
  const page = await pageWith(`<body style="margin:0">
    <div id="shell" style="position:fixed;inset:0;display:flex;flex-direction:column">
      <header style="height:50px;flex:none;background:rgb(0,255,0)">App</header>
      <main id="main" style="flex:1;min-height:0;overflow:auto">
        ${Array.from({ length: 29 }, (_, i) => `<div style="height:100px;background:rgb(0,0,255)">Row ${i + 1}</div>`).join("")}
        <div style="height:100px;background:rgb(0,0,255)"><button>Last row</button></div>
      </main>
      <button style="position:fixed;right:10px;bottom:10px;width:40px;height:40px;border:0;background:rgb(255,0,0)">Chat</button>
    </div>
  </body>`);
  const { png, map } = await shoot(page, "shell");
  assert.deepEqual(page.viewportSize(), { width: 800, height: 600 });
  await page.close();

  assert.equal(png.height, 3050);
  assert.equal(rgb(png, 400, 5), GREEN);
  for (const y of [1000, 2500, 3040]) assert.equal(rgb(png, 400, y), BLUE, `the rows below the fold are drawn (y=${y})`);
  assert.equal(rgb(png, 753, 553), RED, "the chat button inside the shell on the first screen");
  assert.notEqual(rgb(png, 753, 3003), RED);
  assert.ok(map);
  const last = map.elements.find((e) => e.name === "Last row");
  assert.ok(last && last.box[1] >= 2950, "the main area's end is in the map");
  assert.deepEqual(map.elements.filter((e) => e.name === "Chat").map((e) => e.box), [[750, 550, 40, 40]]);
});

test("capture(): smooth scrolling pages are shot from the top and left where they were at once", async (t) => {
  if (skip) return t.skip(skip);
  const page = await pageWith(`<html style="scroll-behavior:smooth"><body style="margin:0">
    <div style="height:100px"></div>
    <div style="position:sticky;top:0;height:30px;background:rgb(255,0,0)">Sticky</div>
    <div style="height:5870px"></div>
  </body></html>`);
  await page.evaluate('scrollTo({ top: 5000, behavior: "instant" })');
  const { png, map } = await shoot(page, "smooth");
  assert.equal(await page.evaluate("scrollY"), 5000, "back at once, not on its way");
  await page.close();
  assert.equal(png.height, 6000);
  assert.equal(rgb(png, 790, 110), RED, "the sticky bar where the top of the page has it");
  assert.notEqual(rgb(png, 790, 5010), RED);
  assert.deepEqual(map?.elements.find((e) => e.text === "Sticky")?.box, [0, 100, 800, 30]);

  const shell = await pageWith(SHELL().replace('overflow:auto"', 'overflow:auto;scroll-behavior:smooth"'));
  await shell.locator("#main").evaluate((el) => el.scrollTo({ top: 2000, behavior: "instant" }));
  const list = await shoot(shell, "smooth-list");
  assert.equal(await shell.locator("#main").evaluate((el) => el.scrollTop), 2000, "the main area back at once");
  await shell.close();
  assert.equal(list.png.height, 3050);
  assert.ok(list.map?.elements.find((e) => e.name === "Row 1" || e.text === "Row 1"), "from the main area's top");
});

test("capture(): a full page stops at maxScreens screen heights and says how tall it was", async (t) => {
  if (skip) return t.skip(skip);
  const page = await pageWith(`<body style="margin:0"><div style="height:9900px">Top</div><button>Far below</button></body>`, { width: 400, height: 300 });
  const { png, map } = await shoot(page, "long", { env: { VIBEBOARD_CAPTURE: JSON.stringify({ maxScreens: 3 }) } });
  await page.close();
  assert.deepEqual([png.width, png.height], [400, 900]);
  assert.ok(map);
  assert.deepEqual(map.page, { w: 400, h: 900 });
  assert.ok(map.cut && map.cut > 9900, "the whole page's height");
  assert.equal(map.elements.find((e) => e.name === "Far below"), undefined, "nothing below the cut");
  for (const e of map.elements) assert.ok(e.box[1] + e.box[3] <= 900);

  // An unrolled main area stops there too, and counts what it did not show.
  const shell = await pageWith(SHELL());
  const capped = await shoot(shell, "list-capped", { env: { VIBEBOARD_CAPTURE: JSON.stringify({ maxScreens: 2 }) } });
  assert.deepEqual(shell.viewportSize(), { width: 800, height: 600 });
  await shell.close();
  assert.equal(capped.png.height, 1200);
  assert.equal(capped.map?.cut, 3050);
});

test("capture(): scroll containers that hold more say how much more", async (t) => {
  if (skip) return t.skip(skip);
  const page = await pageWith(`<body style="margin:0">
    <aside data-testid="drawer" style="height:200px;overflow:auto"><div style="height:2340px">Drawer</div></aside>
    <section id="table" style="width:300px;overflow-x:auto"><div style="width:900px;height:40px">Wide</div></section>
    <div style="height:100px;overflow:hidden"><div style="height:500px">Clipped, not scrollable</div></div>
  </body>`);
  const { map } = await shoot(page, "drawer");
  await page.close();
  assert.ok(map);
  assert.deepEqual(map.scrollers, [
    { box: [0, 0, 800, 200], selector: '[data-testid="drawer"]', down: 2140, right: 0 },
    { box: [0, 200, 300, 40], selector: "#table", down: 0, right: 600 },
  ]);
  const stored = sanitizeMap(map);
  assert.deepEqual([stored.v, stored.scrollers, stored.hidden, stored.fold, stored.cut], [2, map.scrollers, map.hidden, 600, null], "the store keeps what the runtime sent");
});

test("capture(): a body whose overflow is the viewport's (body{overflow-x:hidden}) is the page, not a scroll container", async (t) => {
  if (skip) return t.skip(skip);
  for (const css of ["body{margin:0;overflow-x:hidden}", "html,body{height:100%} body{margin:0;overflow-x:hidden}"]) {
    const page = await pageWith(`<style>${css}</style><div style="height:3000px">Long</div>`);
    const full = await shoot(page, "overflow-x");
    const seen = await shoot(page, "overflow-x-viewport", { fullPage: false });
    await page.close();
    assert.equal(full.png.height, 3000, css);
    assert.deepEqual(full.map?.scrollers, [], css);
    assert.deepEqual(seen.map?.scrollers, [], css);
  }
});

test("capture(): a viewport shot is taken as the page is scrolled; open mode takes nothing on the way", async (t) => {
  if (skip) return t.skip(skip);
  const page = await pageWith(`<body style="margin:0"><div style="height:3000px;background:linear-gradient(rgb(255,0,0),rgb(0,0,255))"></div></body>`);
  await page.evaluate("scrollTo(0, 1200)");
  const { png, map } = await shoot(page, "viewport", { fullPage: false });
  assert.equal(await page.evaluate("scrollY"), 1200);
  assert.deepEqual([png.width, png.height], [800, 600]);
  assert.equal(map?.fold, null);
  assert.deepEqual(map?.page, { w: 800, h: 600 });

  const { capture } = (await import(pathToFileURL(SHOT_RUNTIME).href)) as { capture: Shoot };
  const attachments: Attached[] = [];
  process.env.VIBEBOARD_OPEN_AT = "elsewhere";
  try {
    await capture(page, { outputDir: dir, outputPath: (f: string) => join(dir, f), attach: async (n: string) => void attachments.push({ name: n }) }, "viewport");
  } finally {
    delete process.env.VIBEBOARD_OPEN_AT;
  }
  await page.close();
  assert.deepEqual(attachments, []);
});

test("capture(): a page whose network never goes quiet (a captcha polling) is shot after a short wait, not at the test's timeout", async (t) => {
  if (skip) return t.skip(skip);
  const { NETWORK_IDLE_MS } = (await import(pathToFileURL(SHOT_RUNTIME).href)) as { NETWORK_IDLE_MS: number };
  const server = createServer((req, res) => {
    if (req.url === "/poll") return void setTimeout(() => res.end("ok"), 50);
    res.setHeader("content-type", "text/html");
    res.end(`<!doctype html><body style="margin:0;background:rgb(255,0,0)"><script>setInterval(() => fetch("/poll"), 100)</script></body>`);
  });
  await new Promise<void>((resolve) => server.listen(0, "127.0.0.1", resolve));
  servers.push(server);
  const page = await browser!.newPage({ viewport: { width: 800, height: 600 } });
  page.setDefaultTimeout(60_000);
  await page.goto(`http://127.0.0.1:${(server.address() as AddressInfo).port}/`);
  const started = Date.now();
  const { png } = await shoot(page, "polling", { fullPage: false });
  await page.close();
  assert.ok(Date.now() - started < NETWORK_IDLE_MS + 10_000, `took ${Date.now() - started} ms`);
  assert.equal(rgb(png, 10, 10), RED);
});

// ------------------------------------------------------------------ the repo's shot() helper

/** The helper as `vibeboard init` writes it, importable here (its @playwright/test is this checkout's). */
async function helperShot(): Promise<(page: Page, testInfo: unknown, name: string) => Promise<void>> {
  const repo = mkdtempSync(join(dir, "helper-"));
  symlinkSync(join(process.cwd(), "node_modules"), join(repo, "node_modules"));
  writeFileSync(join(repo, "vibeboard.ts"), SHOT_TS);
  return ((await import(pathToFileURL(join(repo, "vibeboard.ts")).href)) as { shot: (page: Page, testInfo: unknown, name: string) => Promise<void> }).shot;
}

test("shot() hands the whole shot to the runtime's capture(); with an older runtime it takes the picture, then the map", async (t) => {
  if (skip) return t.skip(skip);
  assert.equal(SHOT_TS, TASK_SHOT_TS, "the helper the prompts quote is the one init writes");
  const shot = await helperShot();
  const oldRuntime = join(dir, "old-runtime.mjs");
  writeFileSync(oldRuntime, `export async function captureMap(page, testInfo, name) { await testInfo.attach("vibeboard-map:" + name, { body: "{}", contentType: "application/json" }); }\n`);
  const run = async (runtime: string | null) => {
    const page = await pageWith(`<body style="margin:0"><div style="height:1000px">Page</div></body>`);
    await page.evaluate("scrollTo(0, 300)");
    const attachments: Attached[] = [];
    const testInfo = { outputDir: dir, outputPath: (f: string) => join(dir, f), attach: async (n: string, a: { contentType?: string }) => void attachments.push({ name: n, contentType: a.contentType }) };
    const saved = process.env.VIBEBOARD_SHOT_RUNTIME;
    if (runtime) process.env.VIBEBOARD_SHOT_RUNTIME = runtime;
    else delete process.env.VIBEBOARD_SHOT_RUNTIME;
    try {
      await shot(page, testInfo, "page");
    } finally {
      if (saved === undefined) delete process.env.VIBEBOARD_SHOT_RUNTIME;
      else process.env.VIBEBOARD_SHOT_RUNTIME = saved;
      await page.close();
    }
    return attachments.map((a) => a.name);
  };
  assert.deepEqual(await run(SHOT_RUNTIME), ["vibeboard:page", "vibeboard-capture:page", "vibeboard-map:page"]);
  assert.deepEqual(await run(oldRuntime), ["vibeboard:page", "vibeboard-map:page"]);
  assert.deepEqual(await run(null), ["vibeboard:page"]);
  assert.deepEqual(await run(join(dir, "missing.mjs")), ["vibeboard:page"], "a runtime it cannot load leaves a plain shot");
});

// ------------------------------------------------------------------ React: the component table and sources

const cwd = process.cwd();
const reactDir = realpathSync(join(cwd, "node_modules/react"));
const reactDomDir = realpathSync(join(cwd, "node_modules/react-dom"));
// pnpm: scheduler is react-dom's own dependency, not the checkout's.
const schedulerDir = dirname(createRequire(join(reactDomDir, "index.js")).resolve("scheduler"));

/** React's CJS builds served as Vite's pre-bundled dependencies, each wrapped in the page's tiny define(). */
function reactDeps(mode: "development" | "production"): Record<string, [string, string]> {
  return {
    "/node_modules/.vite/deps/scheduler.js": ["scheduler", join(schedulerDir, `cjs/scheduler.${mode}.js`)],
    "/node_modules/.vite/deps/react.js": ["react", join(reactDir, `cjs/react.${mode}.js`)],
    "/node_modules/.vite/deps/react_jsx-dev-runtime.js": ["react/jsx-dev-runtime", join(reactDir, `cjs/react-jsx-dev-runtime.${mode}.js`)],
    "/node_modules/.vite/deps/react_jsx-runtime.js": ["react/jsx-runtime", join(reactDir, `cjs/react-jsx-runtime.${mode}.js`)],
    "/node_modules/.vite/deps/react-dom.js": ["react-dom", join(reactDomDir, `cjs/react-dom.${mode}.js`)],
    "/node_modules/.vite/deps/react-dom_client.js": ["react-dom/client", join(reactDomDir, `cjs/react-dom-client.${mode}.js`)],
  };
}

const DEFINE = (mode: string) =>
  `var process = { env: { NODE_ENV: ${JSON.stringify(mode)} } }; var __defs = {}, __mods = {};
function define(name, fn) { __defs[name] = fn; }
function require(name) { var m = __mods[name]; if (m) return m.exports; m = __mods[name] = { exports: {} }; __defs[name].call(m.exports, m, m.exports, require); return m.exports; }`;

/** What the app server answers for a path besides the page and React: a script, or a file with its headers. */
type Served = string | { body: string; type?: string; headers?: Record<string, string>; hangAfter?: number };

/**
 * An app of classic scripts at Vite-like URLs (in this order, after React; `extra` files are served but
 * not loaded), on a local server at /settings: a real one, as the runtime fetches source maps from Node.
 * `hangAfter: n` answers that path n times, then never (a dev server stuck on it).
 */
async function reactApp(scripts: [string, Served][], mode: "development" | "production" = "development", extra: [string, Served][] = []): Promise<Page> {
  const deps = reactDeps(mode);
  const files = new Map([...scripts, ...extra]);
  const html = `<!doctype html><html><head><title>Settings</title></head><body style="margin:0"><div id="root"></div><script>${DEFINE(mode)}</script>${[...Object.keys(deps), ...scripts.map(([src]) => src)].map((src) => `<script src="${src}"></script>`).join("")}</body></html>`;
  const asked = new Map<string, number>();
  const server = createServer((req, res) => {
    const path = decodeURIComponent(new URL(req.url ?? "/", "http://x").pathname);
    asked.set(path, (asked.get(path) ?? 0) + 1);
    if (path === "/settings") return void res.writeHead(200, { "content-type": "text/html" }).end(html);
    const dep = deps[path];
    if (dep) return void res.writeHead(200, { "content-type": "text/javascript" }).end(`define(${JSON.stringify(dep[0])}, function (module, exports, require) {\n${readFileSync(dep[1], "utf8")}\n});`);
    const served = files.get(path);
    if (served === undefined) return void res.writeHead(404).end();
    const file = typeof served === "string" ? { body: served } : served;
    if (file.hangAfter !== undefined && asked.get(path)! > file.hangAfter) return;
    res.writeHead(200, { "content-type": file.type ?? "text/javascript", ...file.headers }).end(file.body);
  });
  await new Promise<void>((resolve) => server.listen(0, "127.0.0.1", resolve));
  servers.push(server);
  const page = await browser!.newPage({ viewport: { width: 800, height: 600 } });
  await page.goto(`http://127.0.0.1:${(server.address() as AddressInfo).port}/settings`);
  await page.waitForSelector('[data-testid="save"]');
  return page;
}

const B64 = "ABCDEFGHIJKLMNOPQRSTUVWXYZabcdefghijklmnopqrstuvwxyz0123456789+/";
function vlq(n: number): string {
  let v = n < 0 ? (-n << 1) | 1 : n << 1;
  let out = "";
  do {
    let digit = v & 31;
    v >>>= 5;
    if (v) digit |= 32;
    out += B64[digit];
  } while (v);
  return out;
}

/** `code` with an inline source map that puts generated line n at line n + shift, column col + 1, of `source`. */
function withShiftedMap(code: string, source: string, shift: number, col: number): string {
  return `${code}\n//# sourceMappingURL=data:application/json;base64,${Buffer.from(shiftedMap(code, source, shift, col)).toString("base64")}`;
}

/** The source map of withShiftedMap, as JSON text. */
function shiftedMap(code: string, source: string, shift: number, col: number): string {
  const lines = code.split("\n").length;
  const mappings = Array.from({ length: lines }, (_, n) => (n === 0 ? `A${vlq(0)}${vlq(shift)}${vlq(col)}` : `A${vlq(0)}${vlq(1)}${vlq(0)}`)).join(";");
  return JSON.stringify({ version: 3, sources: [source], names: [], mappings });
}

const SHIFT = 10;
const SAVEBAR_TSX = withShiftedMap(
  `var jsxDEV = require("react/jsx-dev-runtime").jsxDEV;
function SaveHint() {
  return jsxDEV("small", { children: "Unsaved changes" });
}
function SaveBar() {
  return jsxDEV("div", { className: "savebar", children: [jsxDEV(SaveHint, {}), jsxDEV(UiButton, { testId: "save", label: "Save" })] }, undefined, true);
}`,
  "SaveBar.tsx",
  SHIFT,
  4,
);
// Under node_modules: a library component (Vite's pre-bundled ui kit).
const UI_JS = `var jsxDEV = require("react/jsx-dev-runtime").jsxDEV;
function UiButton(props) {
  return jsxDEV("button", { "data-testid": props.testId, style: { padding: "8px" }, children: props.label });
}`;
// Outside Vite's root: served as /@fs/<absolute path>.
const X_TSX = `var jsxDEV = require("react/jsx-dev-runtime").jsxDEV;
function Card(props) {
  return jsxDEV("div", { className: "card", style: { border: "1px solid #ccc", padding: "4px" }, children: props.children });
}
function Button(props) {
  return jsxDEV("button", { children: props.label });
}`;
const APP_TSX = `var React = require("react");
var jsxDEV = require("react/jsx-dev-runtime").jsxDEV;
function Panel() {
  return jsxDEV("aside", { children: jsxDEV(SaveBar, {}) });
}
function Section() {
  return jsxDEV(Panel, {});
}
function SettingsForm() {
  return jsxDEV("form", { children: jsxDEV(Section, {}) });
}
function SettingsPage(props) {
  return jsxDEV("main", { children: [
    jsxDEV("h1", { children: "Settings" }),
    jsxDEV(Card, { children: [jsxDEV(Button, { label: "Go" }), jsxDEV("span", { children: "Inside the card" })] }, undefined, true),
    jsxDEV("button", { onClick: props.onMore, children: "More" }),
    props.count > 0 ? jsxDEV("p", { children: "Clicked " + props.count }) : null,
    jsxDEV(SettingsForm, {}),
  ] }, undefined, true);
}
function Shell(props) {
  return jsxDEV("div", { id: "shell", children: jsxDEV(SettingsPage, props) });
}
function App() {
  var state = React.useState(0);
  return jsxDEV(Shell, { count: state[0], onMore: function () { state[1](state[0] + 1); } });
}`;
const MAIN_TSX = `require("react-dom/client").createRoot(document.getElementById("root")).render(require("react/jsx-dev-runtime").jsxDEV(App, {}));`;

const FS_X = `/@fs${cwd}/web/src/x.tsx`;
const DEV_APP: [string, string][] = [
  ["/node_modules/.vite/deps/ui.js", UI_JS],
  ["/src/settings/SaveBar.tsx", SAVEBAR_TSX],
  [FS_X, X_TSX],
  ["/src/shop/App.tsx", APP_TSX],
  ["/src/shop/main.tsx", MAIN_TSX],
];

/** "line:column" (1-based) of the first line of `code` holding `needle`, the column where `at` starts on it. */
function position(code: string, needle: string, at = needle): string {
  const lines = code.split("\n");
  const line = lines.findIndex((l) => l.includes(needle));
  assert.ok(line >= 0, needle);
  return `${line + 1}:${lines[line].indexOf(at) + 1}`;
}

function chainOf(map: ElementMap, i: number | null | undefined, via: "owner" | "parent"): string[] {
  const names: string[] = [];
  for (let k = i ?? null; k !== null; k = map.components![k][via]) names.push(map.components![k].name);
  return names;
}

test("React 19 dev: a table of instances with full owner chains, sources mapped back, libraries and /@fs paths, c and p", async (t) => {
  if (skip) return t.skip(skip);
  const page = await reactApp(DEV_APP);
  const { map } = await capture(page, "settings");
  await page.close();
  assert.ok(map);
  assert.deepEqual(map.react, { dev: true, version: 19 });
  const components = map.components!;
  assert.ok(components.length >= 11);
  components.forEach((c, i) => {
    assert.ok(c.owner === null || c.owner < i, `owner before ${c.name}`);
    assert.ok(c.parent === null || c.parent < i, `parent before ${c.name}`);
  });
  const named = (name: string): MapComponent & { i: number } => {
    const all = components.flatMap((c, i) => (c.name === name ? [{ ...c, i }] : []));
    assert.equal(all.length, 1, name);
    return all[0];
  };

  // The save button: rendered by the library's UiButton, in an owner chain of 8 (no 5-name cap any more).
  const save = map.elements.find((e) => e.testId === "save")!;
  assert.deepEqual(chainOf(map, save.c, "owner"), ["UiButton", "SaveBar", "Panel", "Section", "SettingsForm", "SettingsPage", "Shell", "App"]);
  assert.deepEqual(save.component, ["UiButton", "SaveBar", "Panel", "Section", "SettingsForm", "SettingsPage", "Shell", "App"], "legacy names, innermost first");
  // A library-rendered element gets the app line that used the library component, mapped back.
  const usedSave = position(SAVEBAR_TSX, "jsxDEV(UiButton").split(":")[0];
  assert.equal(save.source, `src/settings/SaveBar.tsx:${Number(usedSave) + SHIFT}`);
  const ui = named("UiButton");
  assert.equal(ui.lib, true);
  assert.equal(ui.at, `node_modules/.vite/deps/ui.js:${position(UI_JS, 'jsxDEV("button"')}`);
  assert.equal(ui.usedAt, `src/settings/SaveBar.tsx:${Number(usedSave) + SHIFT}:5`);

  // Mapped lines: the source map's, not the generated code's; fully mapped instances are not approximate.
  const hint = named("SaveHint");
  assert.equal(hint.at, `src/settings/SaveBar.tsx:${Number(position(SAVEBAR_TSX, 'jsxDEV("small"').split(":")[0]) + SHIFT}:5`);
  assert.equal(hint.usedAt, `src/settings/SaveBar.tsx:${Number(usedSave) + SHIFT}:5`);
  assert.equal(hint.approx, undefined);
  const saveBar = named("SaveBar");
  assert.equal(saveBar.at, `src/settings/SaveBar.tsx:${Number(usedSave) + SHIFT}:5`);
  assert.equal(saveBar.usedAt, `src/shop/App.tsx:${position(APP_TSX, "jsxDEV(SaveBar")}`, "where Panel renders it, unmapped (no source map)");
  assert.equal(saveBar.approx, true);
  assert.equal(saveBar.lib, undefined);
  assert.equal(named("App").usedAt, `src/shop/main.tsx:${position(MAIN_TSX, "jsxDEV(App")}`, "a top-level render");

  // /@fs paths are repo-relative.
  const card = named("Card");
  assert.equal(card.at, `web/src/x.tsx:${position(X_TSX, 'jsxDEV("div"')}`);
  assert.equal(card.usedAt, `src/shop/App.tsx:${position(APP_TSX, "jsxDEV(Card")}`);
  // <Card><Button/></Card> written in SettingsPage: Button is rendered by SettingsPage, inside Card.
  const button = named("Button");
  assert.equal(components[button.owner!].name, "SettingsPage");
  assert.equal(components[button.parent!].name, "Card");
  const span = map.elements.find((e) => e.text === "Inside the card")!;
  assert.deepEqual(chainOf(map, span.c, "owner"), ["SettingsPage", "Shell", "App"]);
  assert.deepEqual(chainOf(map, span.p, "parent"), ["Card", "SettingsPage", "Shell", "App"]);
  assert.equal(span.source, `src/shop/App.tsx:${position(APP_TSX, 'jsxDEV("span"').split(":")[0]}`);
  const go = map.elements.find((e) => e.name === "Go")!;
  assert.equal(go.c, button.i);
  assert.equal(go.p, button.i);

  // Boxes: the instance's host elements, document px.
  const saveBox = save.box;
  assert.deepEqual(ui.box, saveBox);
  assert.ok(card.box && card.box[2] > 0 && card.box[3] > 0);
});

test("React 19 dev: re-renders after state updates keep one row per instance (a fiber and its alternate are one)", async (t) => {
  if (skip) return t.skip(skip);
  const page = await reactApp(DEV_APP);
  await page.click("text=More");
  await page.click("text=More");
  await page.waitForSelector("text=Clicked 2");
  const { map } = await capture(page, "settings-again");
  await page.close();
  assert.ok(map?.components);
  const names = map.components.map((c) => c.name);
  assert.deepEqual([...new Set(names)].sort(), [...names].sort(), "no instance twice");
  // Made after the updates, its owner is the other copy of SettingsPage's fiber than older elements reach.
  const settingsPage = names.indexOf("SettingsPage");
  assert.equal(map.elements.find((e) => e.text === "Clicked 2")?.c, settingsPage);
  assert.equal(map.elements.find((e) => e.text === "Inside the card")?.c, settingsPage);
  assert.equal(map.components[map.components[map.elements.find((e) => e.testId === "save")!.c!].owner!].name, "SaveBar");
});

test("React 19 dev: source maps from .map files and the SourceMap header; a module the server stops answering costs the budget, not the capture", async (t) => {
  if (skip) return t.skip(skip);
  const jsx = `var jsxDEV = require("react/jsx-dev-runtime").jsxDEV;`;
  const tile = `${jsx}\nfunction Tile() {\n  return jsxDEV("section", { children: jsxDEV("button", { "data-testid": "save", children: "Save" }) });\n}`;
  const badge = `${jsx}\nfunction Badge() {\n\n  return jsxDEV("em", { children: "New" });\n}`;
  const slow = `${jsx}\nfunction Slow() {\n  return jsxDEV("small", { children: "Slow" });\n}`;
  const home = `${jsx}\nfunction Home() {\n  return jsxDEV("main", { children: [jsxDEV(Tile, {}), jsxDEV(Badge, {}), jsxDEV(Slow, {})] }, undefined, true);\n}\nrequire("react-dom/client").createRoot(document.getElementById("root")).render(jsxDEV(Home, {}));`;
  const page = await reactApp(
    [
      ["/src/shop/Tile.tsx", `${tile}\n//# sourceMappingURL=Tile.tsx.map`],
      ["/src/shop/Badge.tsx", { body: badge, headers: { SourceMap: "/maps/Badge.map" } }],
      ["/src/shop/Slow.tsx", { body: `${slow}\n//# sourceMappingURL=Slow.tsx.map`, hangAfter: 1 }],
      ["/src/shop/Home.tsx", home],
    ],
    "development",
    [
      ["/src/shop/Tile.tsx.map", { body: shiftedMap(tile, "Tile.tsx", 20, 2), type: "application/json" }],
      ["/maps/Badge.map", { body: shiftedMap(badge, "../src/shop/Badge.tsx", 30, 2), type: "application/json" }],
    ],
  );
  const started = Date.now();
  const { map } = await capture(page, "maps");
  const took = Date.now() - started;
  await page.close();
  assert.ok(map?.components);
  const at = (name: string) => map.components!.find((c) => c.name === name)!;
  const line = (code: string, needle: string) => Number(position(code, needle).split(":")[0]);
  assert.equal(at("Tile").at, `src/shop/Tile.tsx:${line(tile, 'jsxDEV("section"') + 20}:3`, "a .map file next to the module");
  assert.equal(at("Badge").at, `src/shop/Badge.tsx:${line(badge, 'jsxDEV("em"') + 30}:3`, "the map the SourceMap header names");
  assert.equal(at("Slow").at, `src/shop/Slow.tsx:${position(slow, 'jsxDEV("small"')}`, "unmapped: the generated position");
  assert.equal(at("Slow").approx, true);
  assert.ok(took < 4000, `the stuck module held the capture ${took} ms`);
});

test("React 19 production: no table and no sources, the map says so; names from the parent chain", async (t) => {
  if (skip) return t.skip(skip);
  const page = await reactApp(
    [
      [
        "/src/App.tsx",
        `var jsx = require("react/jsx-runtime").jsx;
function SaveBar() { return jsx("button", { "data-testid": "save", children: "Save" }); }
function Page() { return jsx("main", { children: jsx(SaveBar, {}) }); }
function App() { return jsx(Page, {}); }
require("react-dom/client").createRoot(document.getElementById("root")).render(jsx(App, {}));`,
      ],
    ],
    "production",
  );
  const { map } = await capture(page, "prod");
  await page.close();
  assert.ok(map);
  assert.deepEqual(map.react, { dev: false, version: null });
  assert.equal("components" in map, false);
  const save = map.elements.find((e) => e.testId === "save")!;
  assert.deepEqual(save.component, ["SaveBar", "Page", "App"]);
  assert.equal(save.source, null);
  assert.equal("c" in save || "p" in save, false);
});

test("a page without React says so", async (t) => {
  if (skip) return t.skip(skip);
  const page = await pageWith(`<button data-testid="save">Save</button>`);
  const { map } = await shoot(page, "plain");
  await page.close();
  assert.equal(map?.react, null);
  assert.equal(map && "components" in map, false);
});

/** What the hand-made fiber builders use of the page (this file is typed without the DOM). */
type InPage = { document: { querySelector(selector: string): object } };

/** A page whose elements carry hand-made fibers, built by `fibers` in the page (cwd and the file URL of cwd as arguments). */
async function fakeFibers(html: string, fibers: (args: { cwd: string; cwdUrl: string }) => void): Promise<Page> {
  const page = await pageWith(html);
  await page.evaluate(fibers, { cwd, cwdUrl: pathToFileURL(cwd).href });
  return page;
}

test("React 18 dev: _debugSource gives exact sources, absolute paths under the checkout made repo-relative", async (t) => {
  if (skip) return t.skip(skip);
  const page = await fakeFibers(`<form><button id="go">Go</button></form>`, ({ cwd }) => {
    const $ = (selector: string) => (globalThis as unknown as InPage).document.querySelector(selector);
    function LegacyPage() {}
    function Form() {}
    const pageFiber = { tag: 0, type: LegacyPage, return: null, _debugOwner: null, _debugSource: null };
    const form = { tag: 0, type: Form, return: pageFiber, _debugOwner: pageFiber, _debugSource: { fileName: `${cwd}/src/legacy/Page.tsx`, lineNumber: 8, columnNumber: 3 } };
    const formEl = { tag: 5, type: "form", return: form, _debugOwner: form, _debugSource: { fileName: `${cwd}/src/legacy/Form.tsx`, lineNumber: 20, columnNumber: 5 } };
    const button = { tag: 5, type: "button", return: formEl, _debugOwner: form, _debugSource: { fileName: `${cwd}/src/legacy/Form.tsx`, lineNumber: 21, columnNumber: 7 } };
    Object.assign($("form")!, { __reactFiber$abc: formEl });
    Object.assign($("#go")!, { __reactFiber$abc: button });
  });
  const { map } = await capture(page, "legacy");
  await page.close();
  assert.ok(map);
  assert.deepEqual(map.react, { dev: true, version: 18 });
  assert.deepEqual(
    map.components!.map(({ box, ...c }) => c),
    [
      { name: "LegacyPage", owner: null, parent: null, at: "src/legacy/Page.tsx:8:3", usedAt: null },
      { name: "Form", owner: 0, parent: 0, at: "src/legacy/Form.tsx:20:5", usedAt: "src/legacy/Page.tsx:8:3" },
    ],
  );
  const go = map.elements.find((e) => e.name === "Go")!;
  assert.equal(go.source, "src/legacy/Form.tsx:21");
  assert.deepEqual([go.c, go.p], [1, 1]);
});

test("owner and parent cycles (broken or hand-made fibers) end the chain, not the capture", async (t) => {
  if (skip) return t.skip(skip);
  const page = await fakeFibers(`<button id="go">Go</button>`, () => {
    const $ = (selector: string) => (globalThis as unknown as InPage).document.querySelector(selector);
    function A() {}
    function B() {}
    const a: Record<string, unknown> = { tag: 0, type: A, _debugStack: null };
    const b = { tag: 0, type: B, return: a, _debugOwner: a, _debugStack: null };
    Object.assign(a, { return: b, _debugOwner: b });
    Object.assign($("#go")!, { __reactFiber$abc: { tag: 5, type: "button", return: b, _debugOwner: b, _debugStack: null } });
  });
  const { map } = await capture(page, "cycle");
  await page.close();
  assert.ok(map?.components);
  assert.deepEqual(map.components.map(({ name, owner, parent }) => [name, owner, parent]), [["A", null, null], ["B", 0, 0]]);
  assert.deepEqual(map.elements.find((e) => e.name === "Go")?.c, 1);
});

test("server components, webpack and Turbopack frames, UnknownOwner stacks", async (t) => {
  if (skip) return t.skip(skip);
  const page = await fakeFibers(`<button id="card">Card</button><button id="chunk">Chunk</button><button id="unknown">Unknown</button><button id="dialog">Dialog</button>`, ({ cwdUrl }) => {
    const $ = (selector: string) => (globalThis as unknown as InPage).document.querySelector(selector);
    const top = "Error: react-stack-top-frame\n    at exports.jsxDEV (http://localhost:3000/_next/static/chunks/react-jsx-dev-runtime.js:12:3)\n";
    const bottom = "    at Object.react_stack_bottom_frame (http://localhost:3000/_next/static/chunks/react-dom.js:9:9)\n    at renderWithHooks (http://localhost:3000/_next/static/chunks/react-dom.js:10:10)";
    const layout = { name: "RootLayout", env: "Server", owner: null, debugStack: null };
    const serverPage = { name: "Page", env: "Server", owner: layout, debugStack: { stack: `${top}    at RootLayout (rsc://React/Server/${cwdUrl}/src/app/layout.tsx?1:20:7)\n    at react-stack-bottom-frame (rsc://React/Server/x:1:1)` } };
    function ClientCard() {}
    const card = { tag: 0, type: ClientCard, return: null, _debugOwner: serverPage, _debugStack: { stack: `${top}    at Page (rsc://React/Server/${cwdUrl}/src/app/page.tsx?3:9:5)\n${bottom}` } };
    const cardButton = { tag: 5, type: "button", return: card, _debugOwner: card, _debugStack: { stack: `${top}    at ClientCard (webpack-internal:///(app-pages-browser)/./src/app/ClientCard.tsx:14:5)\n${bottom}` } };
    function Chunked() {}
    const chunked = { tag: 0, type: Chunked, return: null, _debugOwner: null, _debugStack: { stack: `${top}    at http://localhost:3000/_next/static/chunks/src_app_page_tsx_1a2b._.js:40:12` } };
    const chunkButton = { tag: 5, type: "button", return: chunked, _debugOwner: chunked, _debugStack: { stack: `${top}    at Chunked (http://localhost:3000/_next/static/chunks/src_app_page_tsx_1a2b._.js:41:9)\n${bottom}` } };
    function Known() {}
    const known = { tag: 0, type: Known, return: card, _debugOwner: card, _debugStack: { stack: `${top}    at ClientCard (webpack-internal:///(app-pages-browser)/./src/app/ClientCard.tsx:16:5)\n${bottom}` } };
    const unknownButton = { tag: 5, type: "button", return: known, _debugOwner: known, _debugStack: { stack: "Error: react-stack-top-frame\n    at UnknownOwner (http://localhost:3000/_next/static/chunks/react-jsx-dev-runtime.js:120:14)\n    at Object.react_stack_bottom_frame (http://localhost:3000/_next/static/chunks/react-jsx-dev-runtime.js:300:1)" } };
    Object.assign($("#card")!, { __reactFiber$abc: cardButton });
    Object.assign($("#chunk")!, { __reactFiber$abc: chunkButton });
    Object.assign($("#unknown")!, { __reactFiber$abc: unknownButton });
    // A library component in one of Turbopack's dependency chunks, used by ClientCard.
    function Dialog() {}
    const dialog = { tag: 0, type: Dialog, return: card, _debugOwner: card, _debugStack: { stack: `${top}    at ClientCard (webpack-internal:///(app-pages-browser)/./src/app/ClientCard.tsx:18:5)\n${bottom}` } };
    const dialogButton = { tag: 5, type: "button", return: dialog, _debugOwner: dialog, _debugStack: { stack: `${top}    at Dialog (http://localhost:3000/_next/static/chunks/node_modules_%40radix-ui_react-dialog_dist_1a2b._.js:30:7)\n${bottom}` } };
    Object.assign($("#dialog")!, { __reactFiber$abc: dialogButton });
  });
  const { map } = await capture(page, "rsc");
  await page.close();
  assert.ok(map?.components);
  const rows = map.components.map(({ box, ...c }) => c);
  assert.deepEqual(rows.slice(0, 3), [
    { name: "RootLayout", owner: null, parent: null, at: "src/app/layout.tsx:20:7", usedAt: null, env: "Server", approx: true },
    { name: "Page", owner: 0, parent: null, at: "src/app/page.tsx:9:5", usedAt: "src/app/layout.tsx:20:7", env: "Server", approx: true },
    { name: "ClientCard", owner: 1, parent: null, at: "src/app/ClientCard.tsx:14:5", usedAt: "src/app/page.tsx:9:5", approx: true },
  ]);
  assert.equal(map.elements.find((e) => e.name === "Card")?.source, "src/app/ClientCard.tsx:14");
  // A bundled chunk names no file.
  assert.deepEqual(rows.find((c) => c.name === "Chunked"), { name: "Chunked", owner: null, parent: null, at: null, usedAt: null });
  assert.equal(map.elements.find((e) => e.name === "Chunk")?.source, null);
  // UnknownOwner: no site of its own; the source falls back to where its owner was used.
  assert.equal(map.elements.find((e) => e.name === "Unknown")?.source, "src/app/ClientCard.tsx:16");
  assert.equal(rows.find((c) => c.name === "Known")?.at, null);
  // A dependency chunk names no file but is the library's; its element gets the app line that used it.
  assert.deepEqual(rows.find((c) => c.name === "Dialog"), { name: "Dialog", owner: 2, parent: 2, at: null, usedAt: "src/app/ClientCard.tsx:18:5", lib: true, approx: true });
  assert.equal(map.elements.find((e) => e.name === "Dialog")?.source, "src/app/ClientCard.tsx:18");
});

test("capture(): the first screen's fixed elements and the rest are one instance table", async (t) => {
  if (skip) return t.skip(skip);
  const chat = `<button id="chat" style="position:fixed;right:10px;bottom:10px;width:40px;height:40px;border:0">Chat</button>`;
  const page = await pageWith(SHELL(chat));
  await page.evaluate(() => {
    const $ = (selector: string) => (globalThis as unknown as InPage).document.querySelector(selector);
    function App() {}
    function Layout() {}
    function ChatButton() {}
    const top = "Error: react-stack-top-frame\n    at exports.jsxDEV (http://app.test/node_modules/.vite/deps/react_jsx-dev-runtime.js:1:1)\n";
    const app = { tag: 0, type: App, return: null, _debugOwner: null, _debugStack: { stack: `${top}    at http://app.test/src/shop/main.tsx:3:9` } };
    const layout = { tag: 0, type: Layout, return: app, _debugOwner: app, _debugStack: { stack: `${top}    at App (http://app.test/src/shop/App.tsx:5:10)` } };
    const chatButton = { tag: 0, type: ChatButton, return: layout, _debugOwner: layout, _debugStack: { stack: `${top}    at Layout (http://app.test/src/Layout.tsx:9:7)` } };
    const host = (owner: object, ret: object, line: number) => ({ tag: 5, type: "button", return: ret, _debugOwner: owner, _debugStack: { stack: `${top}    at Layout (http://app.test/src/Layout.tsx:${line}:7)` } });
    Object.assign($("main button")!, { __reactFiber$abc: host(layout, layout, 12) });
    Object.assign($("#chat")!, { __reactFiber$abc: { ...host(chatButton, chatButton, 3), _debugStack: { stack: `${top}    at ChatButton (http://app.test/src/Chat.tsx:3:5)` } } });
  });
  const { map } = await shoot(page, "shell-react");
  await page.close();
  assert.ok(map?.components);
  assert.deepEqual(map.components.map((c) => c.name), ["App", "Layout", "ChatButton"], "the shell's instances once");
  map.components.forEach((c, i) => assert.ok((c.owner === null || c.owner < i) && (c.parent === null || c.parent < i)));
  const chatEl = map.elements.find((e) => e.name === "Chat")!;
  assert.deepEqual(chainOf(map, chatEl.c, "owner"), ["ChatButton", "Layout", "App"]);
  assert.equal(chatEl.source, "src/Chat.tsx:3");
  assert.equal(map.components[2].at, "src/Chat.tsx:3:5");
  const last = map.elements.find((e) => e.name === "Last row")!;
  assert.deepEqual(chainOf(map, last.c, "owner"), ["Layout", "App"]);
  assert.equal(map.components[1].at, "src/Layout.tsx:12:7");
  assert.deepEqual(sanitizeMap(map).components, map.components, "the store keeps the table as sent");
});

test("capture(): merged walks keep instances that only look alike apart: siblings of one .map() in a fixed bar, a fixed element inside one row of a list", async (t) => {
  if (skip) return t.skip(skip);
  const fixed = `<nav style="position:fixed;left:0;bottom:0;width:300px;height:50px;display:flex">${["A", "B", "C"].map((n) => `<button style="width:100px;height:50px;border:0;padding:0">${n}</button>`).join("")}</nav>
  <div id="tip" style="position:fixed;right:10px;top:60px;width:80px;height:30px">Tip</div>`;
  const page = await pageWith(SHELL(fixed));
  await page.evaluate(() => {
    const doc = (globalThis as unknown as { document: { querySelector(s: string): object; querySelectorAll(s: string): object[] } }).document;
    function App() {}
    function List() {}
    function Row() {}
    function NavBar() {}
    function NavItem() {}
    const top = "Error: react-stack-top-frame\n    at exports.jsxDEV (http://app.test/node_modules/.vite/deps/react_jsx-dev-runtime.js:1:1)\n";
    const made = (fn: string, file: string, line: number) => ({ stack: `${top}    at ${fn} (http://app.test/src/${file}:${line}:5)` });
    const app = { tag: 0, type: App, return: null, _debugOwner: null, _debugStack: made("render", "main.tsx", 1) };
    const list = { tag: 0, type: List, return: app, _debugOwner: app, _debugStack: made("App", "App.tsx", 4) };
    const navBar = { tag: 0, type: NavBar, return: app, _debugOwner: app, _debugStack: made("App", "App.tsx", 5) };
    // One JSX line each: rows.map(() => <Row/>) and items.map(() => <NavItem/>), so their rows only differ by instance.
    const host = (owner: { child?: object; [field: string]: unknown }, el: object, file: string, line: number) => {
      const fiber = { tag: 5, type: "div", return: owner, _debugOwner: owner, _debugStack: made(file.replace(".tsx", ""), file, line), stateNode: el };
      owner.child ??= fiber;
      Object.assign(el, { __reactFiber$abc: fiber });
    };
    const rows = [...doc.querySelectorAll("main > div")].slice(0, 3).map((el) => {
      const row = { tag: 0, type: Row, return: list, _debugOwner: list, _debugStack: made("List", "List.tsx", 7) };
      host(row, el, "Row.tsx", 3);
      return row;
    });
    host(rows[0], doc.querySelector("#tip"), "Row.tsx", 9);
    for (const el of doc.querySelectorAll("nav button")) host({ tag: 0, type: NavItem, return: navBar, _debugOwner: navBar, _debugStack: made("NavBar", "NavBar.tsx", 6) }, el, "NavItem.tsx", 2);
  });
  const { map } = await shoot(page, "lookalikes");
  await page.close();
  assert.ok(map?.components);
  const names = map.components.map((c) => c.name);
  assert.deepEqual([...names].sort(), ["App", "List", "NavBar", "NavItem", "NavItem", "NavItem", "Row", "Row", "Row"]);
  map.components.forEach((c, i) => assert.ok((c.owner === null || c.owner < i) && (c.parent === null || c.parent < i)));
  const items = ["A", "B", "C"].map((n) => map.elements.find((e) => e.name === n)!);
  assert.equal(new Set(items.map((e) => e.c)).size, 3, "one NavItem per button");
  items.forEach((e, k) => {
    assert.equal(map.components![e.c!].name, "NavItem");
    assert.equal(e.p, e.c);
    assert.deepEqual(map.components![e.c!].box, [k * 100, 550, 100, 50], "each instance its own box");
  });
  // The fixed tip is Row #1's: the row the main walk has for "Row 1", not another row of the list.
  const tip = map.elements.find((e) => e.text === "Tip")!;
  const row1 = map.elements.find((e) => e.text === "Row 1")!;
  const row3 = map.elements.find((e) => e.text === "Row 3")!;
  assert.equal(map.components[row1.c!].name, "Row");
  assert.equal(tip.c, row1.c);
  assert.notEqual(row3.c, row1.c);
});

test("sourcePath: dev-server, /@fs, file, webpack, server-component and Turbopack URLs; chunks name no file", () => {
  const cases: [string, string | null][] = [
    ["http://localhost:5173/src/settings/SaveBar.tsx?t=1700000000", "src/settings/SaveBar.tsx"],
    ["http://localhost:5173/@fs/Users/me/lib/x.tsx?v=1", "/Users/me/lib/x.tsx"],
    ["file:///Users/me/app/src/a%20b.tsx", "/Users/me/app/src/a b.tsx"],
    ["webpack-internal:///(app-pages-browser)/./src/app/page.tsx", "src/app/page.tsx"],
    ["webpack-internal:///./src/app/page.tsx", "src/app/page.tsx"],
    ["webpack://_N_E/./src/app/page.tsx?abc", "src/app/page.tsx"],
    ["webpack://my-app/./src/index.js", "src/index.js"],
    ["rsc://React/Server/file:///Users/me/app/src/app/page.tsx?3", "/Users/me/app/src/app/page.tsx"],
    ["about://React/Prerender/webpack-internal:///(rsc)/./src/app/layout.tsx", "src/app/layout.tsx"],
    ["turbopack:///[project]/src/app/page.tsx", "src/app/page.tsx"],
    ["[project]/src/app/page.tsx", "src/app/page.tsx"],
    ["/Users/me/app/src/x.tsx", "/Users/me/app/src/x.tsx"],
    ["http://localhost:3000/_next/static/chunks/src_app_page_tsx_1a2b._.js", null],
    ["http://localhost:4173/assets/index-Dk2s9xQ1.js", null],
    ["http://localhost:4173/assets/js/vendor.4b5c6d7e.js", null],
    // A dev server's own assets/ folder holds sources.
    ["http://localhost:5173/assets/js/App.jsx", "assets/js/App.jsx"],
    ["http://localhost:5173/assets/js/use-settings.js?t=1", "assets/js/use-settings.js"],
    // Next's build output, served or on disk (server components' frames point into it).
    ["rsc://React/Server/file:///Users/me/app/.next/server/chunks/ssr/[root-of-the-server]__abc._.js?7", null],
    ["file:///Users/me/app/.next/server/app/page.js", null],
    [".next/static/chunks/main.js", null],
    ["http://localhost:5173/@id/__x00__virtual", null],
    ["chrome-extension://abc/content.js", null],
    ["http://localhost:5173/node_modules/.vite/deps/ui.js?v=9", "node_modules/.vite/deps/ui.js"],
  ];
  for (const [url, path] of cases) assert.equal(runtime.sourcePath(url), path, url);
});

test("source maps: VLQ mappings decoded, sources resolved against the map and its sourceRoot, junk refused", () => {
  // Line 1: col 0 → a.ts 1:1, col 10 → a.ts 3:5; line 2 (after ";"): col 2 → b.ts 7:1.
  const mappings = `AAAA,UAEI;E${vlq(1)}${vlq(4)}${vlq(-4)}`;
  const map = runtime.parseSourceMap(JSON.stringify({ version: 3, sourceRoot: "src", sources: ["a.ts", "../b.ts"], mappings }), "http://localhost:5173/assets/maps/m.js.map");
  assert.ok(map);
  assert.deepEqual(runtime.originalPosition(map, 1, 1), { url: "http://localhost:5173/assets/maps/src/a.ts", line: 1, col: 1 });
  assert.deepEqual(runtime.originalPosition(map, 1, 9), { url: "http://localhost:5173/assets/maps/src/a.ts", line: 1, col: 1 });
  assert.deepEqual(runtime.originalPosition(map, 1, 25), { url: "http://localhost:5173/assets/maps/src/a.ts", line: 3, col: 5 });
  assert.deepEqual(runtime.originalPosition(map, 2, 3), { url: "http://localhost:5173/assets/maps/b.ts", line: 7, col: 1 });
  assert.equal(runtime.originalPosition(map, 2, 1), null, "before the line's first segment");
  assert.equal(runtime.originalPosition(map, 9, 1), null);
  const absolute = runtime.parseSourceMap(JSON.stringify({ version: 3, sources: [join(cwd, "package.json"), "webpack://_N_E/./src/x.ts"], mappings: "AAAA,CCAA" }), "http://localhost:5173/src/x.ts");
  assert.equal(runtime.originalPosition(absolute!, 1, 1)?.url, pathToFileURL(join(cwd, "package.json")).href, "a file path that exists is a file");
  assert.equal(runtime.originalPosition(absolute!, 1, 2)?.url, "webpack://_N_E/./src/x.ts");
  assert.equal(runtime.parseSourceMap("not json", "http://x/"), null);
  assert.equal(runtime.parseSourceMap(JSON.stringify({ version: 3, sources: [], mappings: "A!" }), "http://x/"), null);
  assert.equal(runtime.parseSourceMap(JSON.stringify({ version: 3, sections: [] }), "http://x/"), null, "an index map without sections");
});

test("source maps: an index map (Turbopack's chunks) is read section by section, each from its offset", () => {
  const seg = (...n: number[]) => n.map(vlq).join("");
  // a: generated 1:1 → a.tsx 1:1, 2:1 → a.tsx 2:1. b: 1:1 → page.tsx 1:5, 1:6 → page.tsx 1:10, 2:1 → page.tsx 2:10.
  const a = { version: 3, sources: ["turbopack:///[project]/src/app/a.tsx"], names: [], mappings: `${seg(0, 0, 0, 0)};${seg(0, 0, 1, 0)}` };
  const b = { version: 3, sources: ["file:///Users/me/app/src/app/page.tsx"], names: [], mappings: `${seg(0, 0, 0, 4)},${seg(5, 0, 0, 5)};${seg(0, 0, 1, 0)}` };
  const index = {
    version: 3,
    sections: [
      { offset: { line: 4, column: 10 }, map: b },
      { offset: { line: 0, column: 0 }, map: a },
      { offset: { line: -1, column: 0 }, map: a },
      { offset: { line: 9, column: 0 }, url: "elsewhere.js.map" },
      { offset: { line: 12, column: 0 }, map: { version: 3, sections: [{ offset: { line: 0, column: 0 }, map: a }] } },
    ],
  };
  const map = runtime.parseSourceMap(JSON.stringify(index), "http://localhost:3000/_next/static/chunks/src_app_page_tsx_1a2b._.js.map");
  assert.ok(map);
  const A = "turbopack:///[project]/src/app/a.tsx";
  const B = "file:///Users/me/app/src/app/page.tsx";
  assert.deepEqual(runtime.originalPosition(map, 1, 1), { url: A, line: 1, col: 1 });
  assert.deepEqual(runtime.originalPosition(map, 2, 3), { url: A, line: 2, col: 1 });
  assert.equal(runtime.originalPosition(map, 5, 5), null, "before the second section starts on its line: the first's, unmapped there");
  assert.deepEqual(runtime.originalPosition(map, 5, 11), { url: B, line: 1, col: 5 }, "the offset's column comes off on its first line");
  assert.deepEqual(runtime.originalPosition(map, 5, 16), { url: B, line: 1, col: 10 });
  assert.deepEqual(runtime.originalPosition(map, 6, 1), { url: B, line: 2, col: 10 }, "and only there");
  assert.equal(runtime.originalPosition(map, 13, 1), null, "sections that are not plain maps are dropped (the nested one would map this)");
  assert.equal(runtime.sourcePath(A), "src/app/a.tsx");
});
