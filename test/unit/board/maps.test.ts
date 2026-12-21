import assert from "node:assert/strict";
import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { dirname, join } from "node:path";
import { test } from "node:test";
import { cleanAria, guestMap, MapStore, normalizeRoute, sanitizeMap } from "../../../src/board/maps.ts";
import { SHOT_RUNTIME } from "../../../src/runner/playwright.ts";
import type { ElementMap } from "../../../src/shared/types.ts";

const HASH = "a".repeat(64);

test("routes drop the query and hash and turn ids into :id", () => {
  assert.equal(normalizeRoute("https://app.example.com/orders/42?tab=items#top"), "/orders/:id");
  assert.equal(normalizeRoute("/users/3f2b8c1e-9d4a-4e2b-8f3c-1a2b3c4d5e6f/settings"), "/users/:id/settings");
  assert.equal(normalizeRoute("/cases/65a1f0c2e4b0a1b2c3d4e5f6"), "/cases/:id");
  assert.equal(normalizeRoute("/settings/:id"), "/settings/:id");
});

test("words that happen to be hex and short numbers-in-words stay", () => {
  assert.equal(normalizeRoute("/facade/decade"), "/facade/decade");
  assert.equal(normalizeRoute("/v2/plans"), "/v2/plans");
});

test("empty paths, trailing and double slashes normalize to one form", () => {
  assert.equal(normalizeRoute(""), "/");
  assert.equal(normalizeRoute("https://app.example.com"), "/");
  assert.equal(normalizeRoute("/inbox/"), "/inbox");
  assert.equal(normalizeRoute("//inbox//7"), "/inbox/:id");
  assert.equal(normalizeRoute("inbox?x=1"), "/inbox");
});

test("maps live next to the images, content-addressed; unknown maps read as null", async () => {
  const home = mkdtempSync(join(tmpdir(), "vibeboard-maps-"));
  try {
    const maps = new MapStore(home);
    const path = maps.path("prj_1", HASH);
    assert.equal(path, join(home, "projects", "prj_1", "maps", `${HASH}.json`));
    assert.throws(() => maps.path("prj_1", "../secrets"), /invalid map hash/);
    assert.equal(await maps.read("prj_1", HASH), null);
    mkdirSync(dirname(path), { recursive: true });
    writeFileSync(path, JSON.stringify({ v: 1, url: "/inbox", title: "Inbox" }));
    assert.equal((await maps.read("prj_1", HASH))?.url, "/inbox");
  } finally {
    rmSync(home, { recursive: true, force: true });
  }
});

/** A map as the runtime (or anything else a test attaches) might send it. */
function rawMap(over: Record<string, unknown> = {}): Record<string, unknown> {
  return {
    v: 1,
    url: "https://app.test/orders/42?token=abc#items",
    title: "Order for ana@example.com",
    viewport: { w: 1280, h: 800 },
    page: { w: 1280, h: 2400 },
    dpr: 2,
    elements: [
      { i: 0, tag: "BODY", role: null, name: null, text: null, testId: null, selector: "body", box: [0, 0, 1280, 2400], parent: null, component: [], source: null, style: 0 },
      { i: 1, tag: "h1", role: "heading", name: "Order of ana@example.com", text: "Order of ana@example.com", testId: null, selector: 'getByRole("heading", { name: "Order of ana@example.com" })', box: [24, 80.4, 600, 32], parent: 0, component: ["OrderPage"], source: "src/orders/page.tsx:12", style: 1 },
      { i: 2, tag: "td", role: "cell", name: "Call +44 20 7946 0958", text: "Call +44 20 7946 0958", testId: null, selector: 'getByRole("cell", { name: "Call +44 20 7946 0958" })', box: [24, 200, 300, 20], parent: 7, component: [], source: null, style: 99 },
      { i: 3, tag: "button", role: "button", name: "Pay with tok_live_123456", text: "Pay", testId: "pay", selector: 'getByTestId("pay")', box: [24, 300, 80, 32], parent: 0, component: ["PayButton", "OrderPage"], source: null, style: null },
    ],
    styles: [{ display: "block" }, { color: "rgb(0, 0, 0)", "font-size": "24px", "bad prop": "x" }],
    links: ["/orders/42?tab=1", "/orders", "/orders", "https://elsewhere.dev/x", "//cdn.test/a.js", 7],
    aria: '- heading "Order" [level=1] [ref=e1]\n- textbox "Card" [ref=e2]: 4242 4242 4242 4242\n- link "Help" [ref=e3]:\n  - /url: /help?ref=nav\n- paragraph [ref=e4]: Shipped to ana@example.com',
    ...over,
  };
}

test("stored maps keep paths only and drop field values; bad indices and props are dropped, not trusted", () => {
  const map = sanitizeMap(rawMap(), { secrets: ["tok_live_123456"] });
  assert.equal(map.url, "/orders/42");
  assert.deepEqual(map.links, ["/orders/42", "/orders"]);
  assert.equal(map.elements[0].tag, "body");
  assert.deepEqual(map.elements[1].box, [24, 80, 600, 32]);
  assert.equal(map.elements[2].parent, null, "a parent must come before its child");
  assert.equal(map.elements[2].style, null, "style indices point into the style table");
  assert.equal(map.elements[3].name, "Pay with •••", "the run's secrets are masked");
  assert.deepEqual(map.styles[1], { color: "rgb(0, 0, 0)", "font-size": "24px" });
  assert.equal(map.aria, '- heading "Order" [level=1]\n- textbox "Card"\n- link "Help":\n  - /url: /help\n- paragraph: Shipped to ana@example.com');
  assert.throws(() => sanitizeMap({ v: 3, elements: [] }), /not an element map/);
  assert.throws(() => sanitizeMap(rawMap({ viewport: null })), /viewport/);
});

test("v2 maps keep scrollers, what was hidden, the cut and the fold, checked like the rest; v1 maps stay as they were", () => {
  const v1 = sanitizeMap(rawMap({ scrollers: [{ box: [0, 0, 1, 1], selector: "aside", down: 9, right: 0 }], cut: 900 }));
  assert.equal(v1.v, 1);
  assert.equal("scrollers" in v1 || "cut" in v1 || "hidden" in v1 || "fold" in v1, false);

  const map = sanitizeMap(
    rawMap({
      v: 2,
      scrollers: [
        { box: [0, 200.6, 300, 40], selector: "#table", down: 0, right: 600.4 },
        { box: [0, 0, 800, 200], selector: '[data-testid="tok_live_123456"]', down: 2140, right: 0 },
        { box: [0, 0, 10, 10], selector: "div", down: 0, right: 0 },
        { box: [0, 0], selector: "short", down: 5, right: 0 },
        "junk",
      ],
      hidden: { count: 3.2, selectors: [".TanStackRouterDevtools", 7, "", "#tok_live_123456"] },
      cut: 25_320.4,
      fold: -1,
    }),
    { secrets: ["tok_live_123456"] },
  );
  assert.equal(map.v, 2);
  assert.deepEqual(map.scrollers, [
    { box: [0, 201, 300, 40], selector: "#table", down: 0, right: 600 },
    { box: [0, 0, 800, 200], selector: '[data-testid="•••"]', down: 2140, right: 0 },
  ]);
  assert.deepEqual(map.hidden, { count: 3, selectors: [".TanStackRouterDevtools", "#•••"] });
  assert.equal(map.cut, 25_320);
  assert.equal(map.fold, null, "not a height");
  assert.equal(sanitizeMap(rawMap({ v: 2, hidden: "x" })).hidden, null);
  assert.deepEqual(sanitizeMap(rawMap({ v: 2 })).scrollers, []);
});

test("with production data, text stays only on interactive elements and headings, emails and phones masked", () => {
  const map = sanitizeMap(rawMap(), { productionData: true });
  assert.equal(map.title, "Order for •••");
  assert.equal(map.elements[1].name, "Order of •••");
  assert.equal(map.elements[1].selector, 'getByRole("heading", { name: "Order of •••" })');
  assert.equal(map.elements[2].name, null);
  assert.equal(map.elements[2].text, null);
  assert.equal(map.elements[2].selector, "td", "a role selector would name the record");
  assert.equal(map.elements[3].text, "Pay");
  assert.equal(map.aria, '- heading "Order" [level=1]\n- textbox "Card"\n- link "Help":\n  - /url: /help\n- paragraph');
  // Dates are not phone numbers.
  assert.equal(sanitizeMap(rawMap({ title: "Due 2026-10-27, call 555-0100-2233" }), { productionData: true }).title, "Due 2026-10-27, call •••");
});

test("a field's value never survives the aria snapshot, also when Playwright puts it under the field", () => {
  const aria = ['- textbox "Email" [ref=e3]:', "  - /placeholder: you@example.com", "  - text: typed@example.com", '- textbox "Notes": |-', "    line one", "    line two", "- combobox:", '  - option "A"', '  - option "B" [selected]', '- button "Go"'].join("\n");
  assert.equal(cleanAria(aria, false), ['- textbox "Email":', "  - /placeholder: you@example.com", '- textbox "Notes"', "- combobox:", '  - option "A"', '  - option "B" [selected]', '- button "Go"'].join("\n"));
});

test("the runtime and the store clean aria snapshots the same way", async () => {
  const runtime = (await import(SHOT_RUNTIME)) as { cleanAria: (aria: string, production: boolean) => string };
  const aria = String(rawMap().aria) + '\n- textbox "Email" [ref=e9]:\n  - /placeholder: x\n  - text: secret@example.com\n- list:\n  - listitem: Bob\n  - text: plain';
  for (const production of [false, true]) assert.equal(runtime.cleanAria(aria, production), cleanAria(aria, production));
});

test("store() is content-addressed and returns the page path and its links", async () => {
  const home = mkdtempSync(join(tmpdir(), "vibeboard-maps-"));
  try {
    const maps = new MapStore(home);
    const file = join(home, "attached.json");
    writeFileSync(file, JSON.stringify(rawMap()));
    const a = await maps.store("prj_1", file);
    const b = await maps.store("prj_1", file);
    assert.equal(a.hash, b.hash);
    assert.match(a.hash, /^[0-9a-f]{64}$/);
    assert.equal(a.url, "/orders/42");
    assert.deepEqual(a.links, ["/orders/42", "/orders"]);
    assert.equal((await maps.read("prj_1", a.hash))?.elements.length, 4);
    // Production masking changes the stored bytes, so the hash too.
    assert.notEqual((await maps.store("prj_1", file, { productionData: true })).hash, a.hash);
    writeFileSync(file, "not json");
    await assert.rejects(maps.store("prj_1", file), /not JSON/);
  } finally {
    rmSync(home, { recursive: true, force: true });
  }
});

/** A v2 map from a React dev build: the table, the build, each element's instances. */
function reactMap(over: Record<string, unknown> = {}): Record<string, unknown> {
  const elements = (rawMap().elements as Record<string, unknown>[]).map((e, i) => ({ ...e, c: [null, 1, 0, 2][i], p: [null, 1, 0, 1][i] }));
  return rawMap({
    v: 2,
    react: { dev: true, version: 19 },
    components: [
      { name: "OrderPage", owner: null, parent: null, at: "src/orders/page.tsx:12:5", usedAt: "src/app.tsx:30:9", approx: true, box: [0, 0, 1280, 2400] },
      { name: "OrderHeader", owner: 0, parent: 0, at: "src/orders/header.tsx:4:3", usedAt: "src/orders/page.tsx:14:7", box: [24, 80.4, 600, 32] },
      { name: "PayButton", owner: 0, parent: 1, at: "node_modules/ui/button.js:9:1", usedAt: "src/orders/page.tsx:20:5", lib: true, env: null, box: null },
    ],
    elements,
    ...over,
  });
}

test("v2 maps keep the component table, the React build and each element's instances, field by field", () => {
  const map = sanitizeMap(reactMap());
  assert.deepEqual(map.react, { dev: true, version: 19 });
  assert.deepEqual(map.components, [
    { name: "OrderPage", owner: null, parent: null, at: "src/orders/page.tsx:12:5", usedAt: "src/app.tsx:30:9", approx: true, box: [0, 0, 1280, 2400] },
    { name: "OrderHeader", owner: 0, parent: 0, at: "src/orders/header.tsx:4:3", usedAt: "src/orders/page.tsx:14:7", box: [24, 80, 600, 32] },
    { name: "PayButton", owner: 0, parent: 1, at: "node_modules/ui/button.js:9:1", usedAt: "src/orders/page.tsx:20:5", lib: true, box: null },
  ]);
  assert.deepEqual(map.elements.map((e) => [e.c, e.p]), [[null, null], [1, 1], [0, 0], [2, 1]]);
  // Stored again, it is the same map (what the store wrote, it reads back as is).
  assert.deepEqual(sanitizeMap(JSON.parse(JSON.stringify(map))), map);

  // Old maps and production builds have no table: no fields made up for them.
  const old = sanitizeMap(rawMap({ v: 2 }));
  assert.equal("components" in old || "react" in old, false);
  assert.equal(old.elements.some((e) => "c" in e || "p" in e), false);
  assert.deepEqual(sanitizeMap(rawMap({ v: 2, react: { dev: false, version: 17 } })).react, { dev: false, version: null });
  assert.equal(sanitizeMap(rawMap({ v: 2, react: "19" })).react, null);
  assert.equal("components" in sanitizeMap(reactMap({ v: 1 })), false, "v1 maps stay as they were");
});

test("the component table is not trusted: indices must point back, junk rows, long names and sites are cut, secrets masked", () => {
  const map = sanitizeMap(
    reactMap({
      components: [
        { name: "A".repeat(200), owner: 0, parent: 3, at: `src/${"x".repeat(400)}.tsx:1`, usedAt: "src/tok_live_123456/a.tsx:2:3", extra: "dropped", box: [1, 2, 3] },
        "junk",
        { name: "  ", owner: 0.5, parent: -1, at: 7, usedAt: null, lib: "yes", approx: 1, env: "Server", box: [0, 0, Number.NaN, 1] },
      ],
      elements: (rawMap().elements as Record<string, unknown>[]).map((e, i) => ({ ...e, c: [3, -1, 1.5, 2][i], p: ["0", null, 0, 9][i] })),
    }),
    { secrets: ["tok_live_123456"] },
  );
  assert.deepEqual(map.components, [
    { name: "A".repeat(80), owner: null, parent: null, at: `src/${"x".repeat(296)}`, usedAt: "src/•••/a.tsx:2:3", box: null },
    { name: "Anonymous", owner: null, parent: null, at: null, usedAt: null, box: null },
    { name: "Anonymous", owner: null, parent: null, at: null, usedAt: null, env: "Server", box: null },
  ]);
  assert.deepEqual(map.elements.map((e) => [e.c, e.p]), [[null, null], [null, null], [null, 0], [2, null]]);
  // An element's source is a site like the table's: masked the same way, whatever runtime sent it.
  const sourced = sanitizeMap(rawMap({ elements: [{ i: 0, tag: "button", box: [0, 0, 1, 1], parent: null, component: [], source: "src/tok_live_123456/Pay.tsx:4" }] }), { secrets: ["tok_live_123456"] });
  assert.equal(sourced.elements[0].source, "src/•••/Pay.tsx:4");
  const many = sanitizeMap(reactMap({ components: Array.from({ length: 3100 }, (_, i) => ({ name: `C${i}`, owner: i - 1, parent: null, at: null, usedAt: null })) }));
  assert.equal(many.components?.length, 3000);
  assert.equal(many.components?.[2999].owner, 2998);
});

/** Every key an object (and the arrays of objects in it) has, as paths ("elements[].c"). */
function keysOf(value: unknown, prefix = ""): string[] {
  if (Array.isArray(value)) return [...new Set(value.flatMap((v) => keysOf(v, `${prefix}[]`)))];
  if (!value || typeof value !== "object") return [];
  return Object.entries(value).flatMap(([k, v]) => {
    const path = prefix ? `${prefix}.${k}` : k;
    return [path, ...(path === "elements[].box" || path === "scrollers[].box" ? [] : keysOf(v, path))];
  });
}

test("guests get the elements without the code behind them", () => {
  const owner = sanitizeMap(reactMap());
  const guest = guestMap(owner);
  assert.equal(guest.aria, null);
  assert.deepEqual(guest.styles, []);
  const { c, p, ...element } = owner.elements[3];
  assert.deepEqual([c, p], [2, 1]);
  assert.deepEqual(guest.elements[3], { ...element, component: [], source: null, style: null });
  assert.equal("components" in guest || "react" in guest, false);
  assert.deepEqual([guest.url, guest.links, guest.scrollers, guest.hidden, guest.cut, guest.fold], [owner.url, owner.links, owner.scrollers, owner.hidden, owner.cut, owner.fold]);
  assert.deepEqual(guestMap(sanitizeMap(rawMap())), { ...sanitizeMap(rawMap()), styles: [], aria: null, elements: sanitizeMap(rawMap()).elements.map((e) => ({ ...e, component: [], source: null, style: null })) }, "a v1 map gets no v2 fields");
});

test("guests get an allow-list: a field the map gains later never reaches them on its own", () => {
  const owner = sanitizeMap(reactMap({ scrollers: [{ box: [0, 0, 10, 10], selector: "aside", down: 9, right: 0 }], hidden: { count: 1, selectors: ["#promo"] }, cut: 900, fold: 600 }));
  // As a newer store might write it: fields this code does not know, at every level.
  const later = {
    ...owner,
    secretTable: [{ path: "src/x.tsx" }],
    viewport: { ...owner.viewport, extra: 1 },
    elements: owner.elements.map((e) => ({ ...e, sourceFull: "/Users/me/src/x.tsx:1:1" })),
    scrollers: owner.scrollers?.map((s) => ({ ...s, owner: 3 })),
    hidden: { ...owner.hidden, source: "x" },
  } as unknown as ElementMap;
  const allowed = new Set([
    "v", "url", "title", "viewport", "viewport.w", "viewport.h", "page", "page.w", "page.h", "dpr", "links", "aria", "styles", "scrollers", "hidden", "cut", "fold",
    "elements", "elements[].i", "elements[].tag", "elements[].role", "elements[].name", "elements[].text", "elements[].testId", "elements[].selector", "elements[].box", "elements[].parent", "elements[].component", "elements[].source", "elements[].style",
    "scrollers[].box", "scrollers[].selector", "scrollers[].down", "scrollers[].right", "hidden.count", "hidden.selectors",
  ]);
  const leaked = keysOf(guestMap(later)).filter((k) => !allowed.has(k));
  assert.deepEqual(leaked, []);
  const guest = guestMap(later);
  assert.ok(guest.elements.every((e) => e.component.length === 0 && e.source === null && e.style === null));
});

test("normalizeRoute treats CUID, cuid2 and nanoid-like segments as ids, but keeps words and slugs", () => {
  assert.equal(normalizeRoute("/notes/cmxwlqmbq0002drhi9howsepw"), "/notes/:id");
  assert.equal(normalizeRoute("/p/tz4a98xxat96iws9zmbrgj3a/edit"), "/p/:id/edit");
  assert.equal(normalizeRoute("/share/V1StGXR8Z5jdHi6B9myT"), "/share/:id");
  assert.equal(normalizeRoute("/settings/notifications"), "/settings/notifications");
  assert.equal(normalizeRoute("/blog/release-notes-2024-12"), "/blog/release-notes-2024-12");
  assert.equal(normalizeRoute("/internationalization"), "/internationalization");
});
