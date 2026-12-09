// One CSS block, one file. A BEM block root (".t3card", ".pnav") must be defined by exactly one stylesheet under
// web/src: two packages styling the same block in two files is how rules drifted apart before. This reads every
// stylesheet and fails when one block root is defined in more than one file.
import assert from "node:assert/strict";
import { readdirSync, readFileSync } from "node:fs";
import { join, relative } from "node:path";
import { test } from "node:test";

const ROOT = join(import.meta.dirname, "../../../web/src");

function cssFiles(dir: string): string[] {
  return readdirSync(dir, { withFileTypes: true }).flatMap((e) => (e.isDirectory() ? cssFiles(join(dir, e.name)) : e.name.endsWith(".css") ? [join(dir, e.name)] : []));
}

/**
 * The block roots a stylesheet defines: a selector that is exactly ".block", with at most states and pseudo-classes
 * (".block.is-open", ".block:hover", ".block::after"). Elements (".block__x"), modifiers (".block--x"), descendants
 * (".block .x") and compounds with another class (".tabs.board-sidebar__tabs") only adjust a block someone else owns.
 */
export function definedBlocks(css: string): Set<string> {
  const noComments = css.replace(/\/\*[\s\S]*?\*\//g, "");
  const blocks = new Set<string>();
  // Selector lists: the text before each "{" (at-rule preludes like @media are skipped).
  for (const m of noComments.matchAll(/(?:^|[}{;])\s*([^@{}][^{}]*)\{/g)) {
    for (const sel of m[1].split(",")) {
      const root = /^\s*\.([a-z][a-z0-9]*(?:-[a-z0-9]+)*)(?:\.is-[\w-]+|::?[\w-]+)*\s*$/.exec(sel);
      if (root) blocks.add(root[1]);
    }
  }
  return blocks;
}

/** block name -> the files that define it. */
export function blockOwners(files: Record<string, string>): Map<string, string[]> {
  const owners = new Map<string, string[]>();
  for (const [file, css] of Object.entries(files)) {
    for (const b of definedBlocks(css)) owners.set(b, [...(owners.get(b) ?? []), file]);
  }
  return owners;
}

const collisions = (owners: Map<string, string[]>) => [...owners].filter(([, f]) => f.length > 1).map(([b, f]) => `.${b}: ${f.join(", ")}`);

// Collisions that were already in the tree when this test was added. The list only shrinks: a block that is
// fixed must leave it (the second test fails when it stays), and a new collision fails the first.
const KNOWN: string[] = [];

test("no BEM block root is defined in two stylesheets under web/src", () => {
  // styles/ holds the global tokens and utilities (.mono, .muted); pages.css repeats two of them.
  const files = Object.fromEntries(
    cssFiles(ROOT)
      .map((f) => relative(ROOT, f))
      .filter((f) => !f.startsWith("styles/"))
      .map((f) => [f, readFileSync(join(ROOT, f), "utf8")]),
  );
  assert.ok(Object.keys(files).length > 5, "the stylesheets were found");
  const found = collisions(blockOwners(files));
  assert.deepEqual(
    found.filter((c) => !KNOWN.includes(c)),
    [],
    "a block root is defined in two files: move it to one",
  );
  assert.deepEqual(
    KNOWN.filter((c) => !found.includes(c)),
    [],
    "a known collision is fixed: remove it from KNOWN",
  );
});

test("the check itself: a block in two files is a collision, elements, modifiers and overrides are not", () => {
  assert.deepEqual(collisions(blockOwners({ "a.css": ".t3card { color: red; } .t3card__title { x: y; }", "b.css": ".t3card:hover, .t3card.is-open { x: y; }" })), [".t3card: a.css, b.css"]);
  assert.deepEqual(
    collisions(blockOwners({ "a.css": ".pnav { a: b; } .pnav__item:hover, .pnav.is-x .pnav__item { a: b; }", "b.css": "@media (max-width: 1px) { .other { a: b; } } .pnav__item { a: b; } .pnav--wide { a: b; } .pnav.local { a: b; } .pnav .x { a: b; }" })),
    [],
  );
  assert.deepEqual(definedBlocks("/* .ghost { } */ .real-one { a: b; } .x .not-first { a: b; } .y::after { a: b; }"), new Set(["real-one", "y"]));
});
