// Pins on an element: the client names the element ({mapHash, element}); the service builds the target
// from the pinned shot's stored map, refuses another shot's map, and guests never see the code behind it.
import assert from "node:assert/strict";
import { mkdirSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { test } from "node:test";
import type { ElementMap } from "../../../src/shared/types.ts";
import { OWNER, guest, guestViewer, rejectsWith, setup, type Fixture } from "./fixtures.ts";

const HASH = "c".repeat(64);
const OTHER = "d".repeat(64);

const MAP: ElementMap = {
  v: 1,
  url: "/",
  title: "Home",
  viewport: { w: 50, h: 100 },
  page: { w: 50, h: 100 },
  dpr: 2,
  elements: [
    { i: 0, tag: "body", role: null, name: null, text: null, testId: null, selector: "body", box: [0, 0, 50, 100], parent: null, component: [], source: null, style: null },
    { i: 1, tag: "button", role: "button", name: "Save", text: "Save", testId: "save", selector: 'getByTestId("save")', box: [10, 20, 25, 10], parent: 0, component: ["SaveBar", "Home"], source: "src/SaveBar.tsx:12", style: 0 },
  ],
  styles: [{ "background-color": "rgb(37, 99, 235)", "font-size": "14px" }],
  links: [],
  aria: null,
};

/** shot-home-2 (100×200 px at dpr 2 = 50×100 CSS px) gets the map. */
function withMap(f: Fixture): void {
  f.ctx.db.prepare("UPDATE shots SET map_hash = ? WHERE id = ?").run(HASH, "shot-home-2");
  mkdirSync(join(f.ctx.home, "maps"), { recursive: true });
  writeFileSync(join(f.ctx.home, "maps", `${HASH}.json`), JSON.stringify(MAP));
}

test("a pin on an element gets its target from the stored map: box in % of the shot, styles from the table", () => {
  const f = setup();
  try {
    withMap(f);
    const c = f.service.create(f.projectId, { screenId: "home", shotId: "shot-home-2", x: 40, y: 25, text: "Make it green", target: { mapHash: HASH, element: 1 } }, OWNER);
    assert.deepEqual(c.target, {
      selector: 'getByTestId("save")',
      tag: "button",
      role: "button",
      name: "Save",
      text: "Save",
      testId: "save",
      component: ["SaveBar", "Home"],
      source: "src/SaveBar.tsx:12",
      box: { x: 20, y: 20, w: 50, h: 10 },
      styles: { "background-color": "rgb(37, 99, 235)", "font-size": "14px" },
    });
    assert.deepEqual(f.service.get(c.id).target, c.target, "stored");
    assert.equal(f.service.create(f.projectId, { screenId: "home", x: 1, y: 1, text: "No element" }, OWNER).target, null);
  } finally {
    f.cleanup();
  }
});

test("another shot's map, a missing element or a board note is refused", async () => {
  const f = setup();
  try {
    withMap(f);
    const pin = { screenId: "home", shotId: "shot-home-2", x: 40, y: 25, text: "Hm" };
    await rejectsWith(() => f.service.create(f.projectId, { ...pin, target: { mapHash: OTHER, element: 1 } }, OWNER), 400);
    await rejectsWith(() => f.service.create(f.projectId, { ...pin, shotId: "shot-home-1", target: { mapHash: HASH, element: 1 } }, OWNER), 400);
    await rejectsWith(() => f.service.create(f.projectId, { ...pin, target: { mapHash: HASH, element: 7 } }, OWNER), 400);
    await rejectsWith(() => f.service.create(f.projectId, { ...pin, target: { mapHash: "x", element: 1 } }, OWNER), 400);
    await rejectsWith(() => f.service.create(f.projectId, { x: 10, y: 10, text: "Note", target: { mapHash: HASH, element: 1 } }, OWNER), 400);
  } finally {
    f.cleanup();
  }
});

test("a map file that is gone leaves the pin without a target", () => {
  const f = setup();
  try {
    f.ctx.db.prepare("UPDATE shots SET map_hash = ? WHERE id = ?").run(HASH, "shot-home-2");
    const c = f.service.create(f.projectId, { screenId: "home", shotId: "shot-home-2", x: 40, y: 25, text: "Hm", target: { mapHash: HASH, element: 1 } }, OWNER);
    assert.equal(c.target, null);
  } finally {
    f.cleanup();
  }
});

test("moving the pin within its element keeps the target; off it, drops it", () => {
  const f = setup();
  try {
    withMap(f);
    const c = f.service.create(f.projectId, { screenId: "home", shotId: "shot-home-2", x: 40, y: 25, text: "Hm", target: { mapHash: HASH, element: 1 } }, OWNER);
    assert.ok(f.service.update(c.id, { x: 60 }).target);
    assert.equal(f.service.update(c.id, { y: 80 }).target, null);
  } finally {
    f.cleanup();
  }
});

test("guests see what the pin is on, not the code behind it", () => {
  const f = setup();
  try {
    withMap(f);
    const c = f.service.create(f.projectId, { screenId: "home", shotId: "shot-home-2", x: 40, y: 25, text: "Hm", target: { mapHash: HASH, element: 1 } }, OWNER);
    const seen = f.service.forViewer(c, guestViewer("g1"));
    assert.deepEqual(seen?.target, { ...c.target!, component: [], source: null, styles: {} });
  } finally {
    f.cleanup();
  }
});

// ---------------------------------------------------------------- components

const TABLE_HASH = "e".repeat(64);

/** A map with a component table: App > Results > Card ×2 (two instances of one type), each rendering a button. */
const TABLE_MAP: ElementMap = {
  ...MAP,
  v: 2,
  elements: [
    { i: 0, tag: "body", role: null, name: null, text: null, testId: null, selector: "body", box: [0, 0, 50, 100], parent: null, component: [], source: null, style: null, c: null, p: null },
    { i: 1, tag: "button", role: "button", name: "Hire", text: "Hire", testId: null, selector: 'getByRole("button", { name: "Hire" }).first()', box: [5, 10, 20, 10], parent: 0, component: ["Card", "Results", "App"], source: "src/Card.tsx:9", style: null, c: 2, p: 2 },
    { i: 2, tag: "button", role: "button", name: "Hire", text: "Hire", testId: null, selector: 'getByRole("button", { name: "Hire" }).nth(1)', box: [5, 50, 20, 10], parent: 0, component: ["Card", "Results", "App"], source: "src/Card.tsx:9", style: null, c: 3, p: 3 },
    { i: 3, tag: "h1", role: "heading", name: "Results", text: "Results", testId: null, selector: "h1", box: [0, 0, 50, 8], parent: 0, component: ["Results", "App"], source: "src/Results.tsx:4", style: null, c: 1, p: 1 },
  ],
  components: [
    { name: "App", owner: null, parent: null, at: "src/App.tsx:3:5", usedAt: null },
    { name: "Results", owner: 0, parent: 0, at: "src/Results.tsx:4:3", usedAt: "src/App.tsx:3:5" },
    { name: "Card", owner: 1, parent: 1, at: "src/Card.tsx:9:7", usedAt: "src/Results.tsx:6:9" },
    { name: "Card", owner: 1, parent: 1, at: "src/Card.tsx:9:7", usedAt: "src/Results.tsx:6:9" },
  ],
  react: { dev: true, version: 19 },
};

function withTableMap(f: Fixture): void {
  f.ctx.db.prepare("UPDATE shots SET map_hash = ? WHERE id = ?").run(TABLE_HASH, "shot-home-2");
  mkdirSync(join(f.ctx.home, "maps"), { recursive: true });
  writeFileSync(join(f.ctx.home, "maps", `${TABLE_HASH}.json`), JSON.stringify(TABLE_MAP));
}

test("a comment about a component instance: its source, its owner chain and the elements inside it", () => {
  const f = setup();
  try {
    withTableMap(f);
    const c = f.service.create(f.projectId, { screenId: "home", shotId: "shot-home-2", x: 30, y: 15, text: "Bigger card", target: { mapHash: TABLE_HASH, element: 1, component: 2 } }, OWNER);
    const about = c.target!.about!;
    assert.equal(about.name, "Card");
    assert.equal(about.source, "src/Card.tsx:9:7");
    assert.deepEqual(about.chain.map((o) => o.name), ["Card", "Results", "App"]);
    assert.equal(about.scope, "instance");
    assert.deepEqual(about.instances.map((i) => i.element), [1]);
    assert.equal(about.instanceCount, 1);
    assert.deepEqual(f.service.get(c.id).target!.about, about, "stored in the target JSON");
  } finally {
    f.cleanup();
  }
});

test("a comment about a component as a whole covers every instance of its type; an outer one covers what is inside it", () => {
  const f = setup();
  try {
    withTableMap(f);
    const type = f.service.create(f.projectId, { screenId: "home", shotId: "shot-home-2", x: 30, y: 15, text: "All cards", target: { mapHash: TABLE_HASH, element: 1, component: 2, scope: "type" } }, OWNER);
    assert.deepEqual(type.target!.about!.instances.map((i) => i.element), [1, 2]);
    assert.equal(type.target!.about!.scope, "type");
    const outer = f.service.create(f.projectId, { screenId: "home", shotId: "shot-home-2", x: 30, y: 15, text: "The list", target: { mapHash: TABLE_HASH, element: 1, component: 1 } }, OWNER);
    assert.deepEqual(outer.target!.about!.instances.map((i) => i.element), [1, 2, 3]);
    assert.deepEqual(outer.target!.about!.chain.map((o) => o.name), ["Results", "App"]);
  } finally {
    f.cleanup();
  }
});

test("a component the element is not part of, a bad depth or a malformed pick is refused", async () => {
  const f = setup();
  try {
    withTableMap(f);
    const make = (target: unknown) => () => f.service.create(f.projectId, { screenId: "home", shotId: "shot-home-2", x: 30, y: 15, text: "x", target: target as never }, OWNER);
    // Element 1 is inside Card #2, not Card #3.
    await rejectsWith(make({ mapHash: TABLE_HASH, element: 1, component: 3 }), 400);
    await rejectsWith(make({ mapHash: TABLE_HASH, element: 1, component: 99 }), 400);
    await rejectsWith(make({ mapHash: TABLE_HASH, element: 1, depth: 3 }), 400);
    await rejectsWith(make({ mapHash: TABLE_HASH, element: 1, component: 2, depth: 0 }), 400);
    await rejectsWith(make({ mapHash: TABLE_HASH, element: 1, component: -1 }), 400);
    await rejectsWith(make({ mapHash: TABLE_HASH, element: 1, scope: "type" }), 400);
    await rejectsWith(make({ mapHash: TABLE_HASH, element: 1, component: 2, scope: "all" }), 400);
  } finally {
    f.cleanup();
  }
});

test("maps without a table: a component picked by depth in the element's names", () => {
  const f = setup();
  try {
    withMap(f);
    const inner = f.service.create(f.projectId, { screenId: "home", shotId: "shot-home-2", x: 40, y: 25, text: "x", target: { mapHash: HASH, element: 1, depth: 0 } }, OWNER);
    assert.equal(inner.target!.about!.name, "SaveBar");
    assert.equal(inner.target!.about!.source, "src/SaveBar.tsx:12");
    assert.deepEqual(inner.target!.about!.chain, [{ name: "SaveBar", source: "src/SaveBar.tsx:12" }, { name: "Home", source: null }]);
    const outer = f.service.create(f.projectId, { screenId: "home", shotId: "shot-home-2", x: 40, y: 25, text: "x", target: { mapHash: HASH, element: 1, depth: 1 } }, OWNER);
    assert.equal(outer.target!.about!.name, "Home");
    assert.equal(outer.target!.about!.source, null);
  } finally {
    f.cleanup();
  }
});

test("only the owner pins a comment to a component; guests never see one", async () => {
  const f = setup();
  try {
    withTableMap(f);
    const err = await rejectsWith(() => f.service.create(f.projectId, { screenId: "home", shotId: "shot-home-2", x: 30, y: 15, text: "x", target: { mapHash: TABLE_HASH, element: 1, component: 2 } }, guest("g1")), 403);
    assert.equal(err.code, "owner_only");
    // A guest's pin on the element itself still works.
    const own = f.service.create(f.projectId, { screenId: "home", shotId: "shot-home-2", x: 30, y: 15, text: "x", target: { mapHash: TABLE_HASH, element: 1 } }, guest("g1"));
    assert.equal(own.target!.about, undefined);
    const c = f.service.create(f.projectId, { screenId: "home", shotId: "shot-home-2", x: 30, y: 15, text: "x", target: { mapHash: TABLE_HASH, element: 1, component: 2 } }, OWNER);
    const seen = f.service.forViewer(c, guestViewer("g1"))!;
    assert.deepEqual(Object.keys(seen.target!).sort(), ["box", "component", "name", "role", "selector", "source", "styles", "tag", "testId", "text"]);
    assert.deepEqual(seen.target!.component, []);
    assert.equal(seen.target!.source, null);
  } finally {
    f.cleanup();
  }
});

test("a pin moved within another element of its component keeps the target", () => {
  const f = setup();
  try {
    withTableMap(f);
    const c = f.service.create(f.projectId, { screenId: "home", shotId: "shot-home-2", x: 30, y: 15, text: "All cards", target: { mapHash: TABLE_HASH, element: 1, component: 2, scope: "type" } }, OWNER);
    // Element 2 (the second card's button) is at 10%..50% across, 50%..60% down.
    assert.ok(f.service.update(c.id, { x: 30, y: 55 }).target, "on another instance");
    assert.equal(f.service.update(c.id, { x: 90, y: 90 }).target, null, "off every instance");
  } finally {
    f.cleanup();
  }
});
