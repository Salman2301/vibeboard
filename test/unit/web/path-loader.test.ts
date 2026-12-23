// The path loader is three strokes on one outline that must read as one: at every keyframe they share a head, and the
// last keyframe looks like the first one, so the loop has no jump.
import assert from "node:assert/strict";
import { readFileSync } from "node:fs";
import { join } from "node:path";
import { test } from "node:test";

const css = readFileSync(join(import.meta.dirname, "../../../web/src/ui/ui.css"), "utf8");

/** The keyframes of one stroke, as where its head is on the 100-long outline and how long its dash is. */
function frames(name: string): { at: string; head: number; dash: number }[] {
  const block = new RegExp(`@keyframes path-loader-${name} \\{([\\s\\S]*?)\\n\\}`).exec(css);
  assert.ok(block, `no keyframes for ${name}`);
  return [...block[1].matchAll(/(\d+%) \{([^}]*)\}/g)].map(([, at, body]) => {
    const dash = Number(/dasharray: ([\d.]+)/.exec(body)?.[1] ?? 0);
    const offset = Number(/dashoffset: (-?[\d.]+)/.exec(body)![1]);
    return { at, head: dash - offset, dash };
  });
}

test("the tail, the body and the spark of the path loader share one head at every keyframe", () => {
  const heads = (name: string) => frames(name).map((f) => [f.at, f.head]);
  assert.deepEqual(heads("body"), heads("tail"));
  assert.deepEqual(heads("spark"), heads("tail"));
});

test("the path loader ends one full lap after it starts, with the same dash length", () => {
  for (const name of ["tail", "body", "spark"]) {
    const all = frames(name);
    const [first, last] = [all[0], all[all.length - 1]];
    assert.equal(last.head - first.head, 100, name);
    assert.equal(last.dash, first.dash, name);
  }
});

test("each stroke of the path loader sets its animation's name and duration in one rule, or the build drops them", () => {
  for (const name of ["tail", "body", "spark"]) assert.match(css, new RegExp(`\\.path-loader__${name} \\{[^}]*animation: path-loader-${name} [\\d.]+s [^;]*infinite;`));
  assert.doesNotMatch(css, /animation-name: path-loader/);
});
