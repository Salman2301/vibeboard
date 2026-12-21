// Pure helpers on the canvas document (docs/plans/design-canvas.md, "The editor"): find a node and its parent in a
// frame through a per-root index (cached by object identity, so it is rebuilt only for frames that changed), and edit
// trees with structural sharing (only the path from the root to an edited node is copied; untouched subtrees keep
// their identity, which is what lets the canvas skip re-rendering them).
//
//   const hit = locate(doc, nodeId);            // { frameId, node, parentId, index, depth } | null
//   const root2 = editTree(root, new Set([id]), (n) => ({ ...n, name: "Title" }));
import type { DesignFrame, DesignNode } from "../../../src/shared/design";

/** The document the editor holds: frames by id, in canvas order. */
export interface Doc {
  frames: Record<string, DesignFrame>;
  order: string[];
}

export interface IndexEntry {
  node: DesignNode;
  parentId: string | null;
  /** Position among the parent's children (0 for the root). */
  index: number;
  depth: number;
}

const indexes = new WeakMap<DesignNode, Map<string, IndexEntry>>();

/** Every node of the tree by id, with its parent. Cached per root object. */
export function treeIndex(root: DesignNode): Map<string, IndexEntry> {
  let map = indexes.get(root);
  if (map) return map;
  map = new Map();
  const stack: { node: DesignNode; parentId: string | null; index: number; depth: number }[] = [{ node: root, parentId: null, index: 0, depth: 0 }];
  while (stack.length) {
    const it = stack.pop()!;
    map.set(it.node.id, it);
    const kids = it.node.children;
    if (kids) for (let i = kids.length - 1; i >= 0; i--) stack.push({ node: kids[i]!, parentId: it.node.id, index: i, depth: it.depth + 1 });
  }
  indexes.set(root, map);
  return map;
}

export interface Located extends IndexEntry {
  frameId: string;
}

/** Where a node is: its frame, the node, its parent and index. A frame id finds the frame's root. */
export function locate(doc: Doc, id: string): Located | null {
  const direct = doc.frames[id];
  if (direct) return { frameId: id, node: direct.root, parentId: null, index: 0, depth: 0 };
  for (const fid of doc.order) {
    const f = doc.frames[fid];
    if (!f) continue;
    const e = treeIndex(f.root).get(id);
    if (e) return { ...e, frameId: fid };
  }
  return null;
}

/** The ids from the root down to the node (inclusive), or [] when unknown. */
export function pathTo(root: DesignNode, id: string): string[] {
  const idx = treeIndex(root);
  const out: string[] = [];
  let cur = idx.get(id);
  while (cur) {
    out.push(cur.node.id);
    cur = cur.parentId ? idx.get(cur.parentId) : undefined;
  }
  return out.reverse();
}

/** True when `id` is `ancestor` or inside it. */
export function isInside(root: DesignNode, id: string, ancestor: string): boolean {
  return pathTo(root, id).includes(ancestor);
}

/**
 * A copy of the tree where `visit` replaced every node whose id is in `targets` (children are rebuilt first, so
 * `visit` sees the node with its already-edited children). Only the paths to targets are copied.
 */
export function editTree(root: DesignNode, targets: ReadonlySet<string>, visit: (node: DesignNode) => DesignNode): DesignNode {
  if (targets.size === 0) return root;
  const idx = treeIndex(root);
  const needed = new Set<string>();
  for (const id of targets) {
    let cur = idx.get(id);
    while (cur && !needed.has(cur.node.id)) {
      needed.add(cur.node.id);
      cur = cur.parentId ? idx.get(cur.parentId) : undefined;
    }
  }
  const rec = (node: DesignNode): DesignNode => {
    if (!needed.has(node.id)) return node;
    let next = node;
    const kids = node.children;
    if (kids) {
      let changed = false;
      const out = kids.map((k) => {
        const r = rec(k);
        if (r !== k) changed = true;
        return r;
      });
      if (changed) next = { ...node, children: out };
    }
    return targets.has(node.id) ? visit(next) : next;
  };
  return rec(root);
}

/** The tree without the nodes in `ids` (and their subtrees). */
export function removeFromTree(root: DesignNode, ids: ReadonlySet<string>): DesignNode {
  const idx = treeIndex(root);
  const parents = new Set<string>();
  for (const id of ids) {
    const e = idx.get(id);
    if (e?.parentId) parents.add(e.parentId);
  }
  return editTree(root, parents, (n) => ({ ...n, children: (n.children ?? []).filter((c) => !ids.has(c.id)) }));
}

/** The tree with `nodes` inserted into the box `parentId` at `index` (clamped; -1 or past the end appends). */
export function insertIntoTree(root: DesignNode, parentId: string, index: number, nodes: DesignNode[]): DesignNode {
  return editTree(root, new Set([parentId]), (n) => {
    const kids = [...(n.children ?? [])];
    const at = index < 0 || index > kids.length ? kids.length : index;
    kids.splice(at, 0, ...nodes);
    return { ...n, children: kids };
  });
}

/** A frame with a new root (width and height of the root follow the frame). */
export function withRoot(frame: DesignFrame, root: DesignNode): DesignFrame {
  return root === frame.root ? frame : { ...frame, root };
}

/** Of a set of ids in one tree, only the topmost (a node whose ancestor is also listed is dropped). */
export function topmost(root: DesignNode, ids: readonly string[]): string[] {
  const set = new Set(ids);
  return ids.filter((id) => !pathTo(root, id).slice(0, -1).some((a) => set.has(a)));
}

/** A style without the keys whose value is "" or undefined. */
export function cleanStyle<T extends Record<string, string | undefined>>(style: T): T {
  const out: Record<string, string> = {};
  for (const [k, v] of Object.entries(style)) if (v !== undefined && v !== "") out[k] = v;
  return out as T;
}
