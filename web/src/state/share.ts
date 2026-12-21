// Keeping what did not change. Every refetch parses a whole new board or comment list; almost all of it says the same as
// before. Reusing the old objects for the parts that are equal lets React skip everything that shows them.

/**
 * `next`, with every part that equals its counterpart in `prev` replaced by that very part: `prev` itself when nothing
 * changed. Arrays are compared by position, objects by key; anything that is not a plain array or object (a Map, a
 * function) only counts as equal when it is the same one. Neither input is changed.
 */
export function share<T>(prev: unknown, next: T): T {
  if (Object.is(prev, next)) return next;
  if (typeof prev !== "object" || typeof next !== "object" || prev === null || next === null) return next;
  if (Array.isArray(next)) {
    if (!Array.isArray(prev)) return next;
    let same = prev.length === next.length;
    const out = next.map((v, i) => {
      const kept = i < prev.length ? share(prev[i], v) : v;
      if (same && !Object.is(kept, prev[i])) same = false;
      return kept;
    });
    return (same ? prev : out) as T;
  }
  if (Object.getPrototypeOf(next) !== Object.prototype || Object.getPrototypeOf(prev) !== Object.prototype) return next;
  const before = prev as Record<string, unknown>;
  const keys = Object.keys(next);
  let same = keys.length === Object.keys(before).length;
  const out: Record<string, unknown> = {};
  for (const k of keys) {
    const kept = share(before[k], (next as Record<string, unknown>)[k]);
    out[k] = kept;
    if (same && (!Object.is(kept, before[k]) || !(k in before))) same = false;
  }
  return (same ? prev : out) as T;
}

/** Whether two lists hold the same values, one by one (Object.is). */
export function sameList(a: readonly unknown[], b: readonly unknown[]): boolean {
  return a.length === b.length && a.every((v, i) => Object.is(v, b[i]));
}
