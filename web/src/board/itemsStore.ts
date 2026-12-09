// Board items and the design system, per project slug (docs/plans/design-system-and-menus.md, C5). Items are read by
// every viewer and refetched on board.items.changed; the design system is the owner's, refetched (debounced) when the
// board or the main checkout's git state changes. Writes go through the API and land with the event; moves are
// applied here at once so a dragged item does not jump back while the request runs, and a deleted item stays gone
// (a list fetched before the delete landed does not bring it back; an older list never overwrites a newer one).
import { useEffect } from "react";
import { create } from "zustand";
import type { BoardItem, DesignSystem, Id } from "../../../src/shared/types";
import { api } from "../api";
import { slugOf } from "../state/store";
import { withoutRemoved } from "./itemActions";

interface ItemsState {
  items: Record<string, BoardItem[]>;
  design: Record<string, { data: DesignSystem | null; error: string | null; loading: boolean }>;
}

const useItemsStore = create<ItemsState>()(() => ({ items: {}, design: {} }));
const inflight = new Map<string, Promise<void>>();
const designTimers = new Map<string, ReturnType<typeof setTimeout>>();
/** The latest items fetch started per slug, and the latest one applied: a fetch older than the applied one is dropped
 *  (so a late answer never overwrites a newer list, yet an older answer still lands when the newer fetch fails). */
const itemsSeq = new Map<string, number>();
const appliedSeq = new Map<string, number>();
/** Items deleted here: kept out of every list fetched after (ids are never reused), unless the delete failed. */
const removed = new Set<string>();

/** Fetch the items. `fresh` (an event said they changed) starts a new fetch even while one runs: that one may be stale. */
export function loadBoardItems(slug: string, fresh = false): Promise<void> {
  const key = `items:${slug}`;
  const running = inflight.get(key);
  if (running && !fresh) return running;
  const seq = (itemsSeq.get(slug) ?? 0) + 1;
  itemsSeq.set(slug, seq);
  const p = api
    .boardItems(slug)
    .then((list) => {
      if (seq <= (appliedSeq.get(slug) ?? 0)) return;
      appliedSeq.set(slug, seq);
      useItemsStore.setState((s) => ({ items: { ...s.items, [slug]: withoutRemoved(list, removed) } }));
    })
    .catch(() => undefined)
    .finally(() => inflight.get(key) === p && inflight.delete(key));
  inflight.set(key, p);
  return p;
}

/** The board items of a project (loaded on first use); [] while loading. */
export function useBoardItems(slug: string | null): BoardItem[] {
  const list = useItemsStore((s) => (slug ? s.items[slug] : undefined));
  useEffect(() => {
    if (slug && !useItemsStore.getState().items[slug]) void loadBoardItems(slug);
  }, [slug]);
  return list ?? EMPTY;
}
const EMPTY: BoardItem[] = [];

/** Apply a local change at once (a drag, an edit), until the refetch after the server's event. */
export function patchItemLocally(slug: string, id: Id, patch: Partial<BoardItem>): void {
  useItemsStore.setState((s) => ({ items: { ...s.items, [slug]: (s.items[slug] ?? []).map((i) => (i.id === id ? { ...i, ...patch } : i)) } }));
}

export function addItemLocally(slug: string, item: BoardItem): void {
  useItemsStore.setState((s) => ({ items: { ...s.items, [slug]: [...(s.items[slug] ?? []).filter((i) => i.id !== item.id), item] } }));
}

export function removeItemLocally(slug: string, id: Id): void {
  removed.add(id);
  useItemsStore.setState((s) => ({ items: { ...s.items, [slug]: (s.items[slug] ?? []).filter((i) => i.id !== id) } }));
}

/** The delete failed: the item is back (as the server has it). */
export function restoreItemLocally(slug: string, item: BoardItem): void {
  removed.delete(item.id);
  addItemLocally(slug, item);
  void loadBoardItems(slug, true);
}

/** One item of a project's loaded list (the selected one, the one a menu is about). */
export function boardItemOf(slug: string, id: Id): BoardItem | null {
  return useItemsStore.getState().items[slug]?.find((i) => i.id === id) ?? null;
}

export function loadDesignSystem(slug: string): Promise<void> {
  const key = `design:${slug}`;
  const running = inflight.get(key);
  if (running) return running;
  useItemsStore.setState((s) => ({ design: { ...s.design, [slug]: { data: s.design[slug]?.data ?? null, error: null, loading: true } } }));
  const p = api
    .designSystem(slug)
    .then((data) => useItemsStore.setState((s) => ({ design: { ...s.design, [slug]: { data, error: null, loading: false } } })))
    .catch((err: Error) => useItemsStore.setState((s) => ({ design: { ...s.design, [slug]: { data: s.design[slug]?.data ?? null, error: err.message || "Couldn't read the design system", loading: false } } })))
    .finally(() => inflight.delete(key));
  inflight.set(key, p);
  return p;
}

/** The project's design system (owner): loaded on first use when `enabled`. */
export function useDesignSystem(slug: string | null, enabled: boolean): { data: DesignSystem | null; error: string | null; loading: boolean; reload: () => void } {
  const entry = useItemsStore((s) => (slug ? s.design[slug] : undefined));
  useEffect(() => {
    if (enabled && slug && !useItemsStore.getState().design[slug]) void loadDesignSystem(slug);
  }, [slug, enabled]);
  return { data: enabled ? (entry?.data ?? null) : null, error: entry?.error ?? null, loading: !!entry?.loading, reload: () => slug && void loadDesignSystem(slug) };
}

/** live.ts: board.items.changed. */
export function refreshBoardItemsOf(projectId: Id): void {
  const slug = slugOf(projectId);
  if (slug && useItemsStore.getState().items[slug]) void loadBoardItems(slug, true);
}

/** live.ts: board.changed and git.changed refetch a design system already loaded (once a burst settles). */
export function refreshDesignOf(projectId: Id): void {
  const slug = slugOf(projectId);
  if (!slug || !useItemsStore.getState().design[slug]) return;
  clearTimeout(designTimers.get(slug));
  designTimers.set(
    slug,
    setTimeout(() => {
      designTimers.delete(slug);
      void loadDesignSystem(slug);
    }, 1500),
  );
}
