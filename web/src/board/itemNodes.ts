// One canvas node per board item, kept as long as the item is the same object: the canvas measures and draws a node
// again whenever it gets a new one.

/** The node kept for `item` in `store`, made on first use. An edited item is a new object, so it gets a new node. */
export function kept<I extends object, N>(store: WeakMap<I, N>, item: I, make: () => N): N {
  const known = store.get(item);
  if (known !== undefined) return known;
  const node = make();
  store.set(item, node);
  return node;
}
