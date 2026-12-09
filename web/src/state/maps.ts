// Element maps of web shots (GET /maps/:hash), loaded on first hover rather than with the board. A map
// is content-addressed and never changes, so a small in-memory LRU keyed by project and hash is all the
// caching it needs (a map can be a few hundred KB: the store would keep every one for the session).
import { useEffect, useState } from "react";
import type { ElementMap } from "../../../src/shared/types";
import { api, errorMessage } from "../api";

const MAX_MAPS = 24;
/** Insertion order is recency: a hit moves to the end, the first key is the oldest. */
const cache = new Map<string, ElementMap>();
const inflight = new Map<string, Promise<ElementMap>>();

const keyOf = (slug: string, hash: string): string => `${slug}:${hash}`;

/** The map when it is already loaded (no request). */
export function cachedShotMap(slug: string, hash: string): ElementMap | null {
  const key = keyOf(slug, hash);
  const map = cache.get(key);
  if (!map) return null;
  cache.delete(key);
  cache.set(key, map);
  return map;
}

/** Load a shot's element map once; concurrent callers share the request. */
export function loadShotMap(slug: string, hash: string): Promise<ElementMap> {
  const hit = cachedShotMap(slug, hash);
  if (hit) return Promise.resolve(hit);
  const key = keyOf(slug, hash);
  const pending = inflight.get(key);
  if (pending) return pending;
  const p = api
    .shotMap(slug, hash)
    .then((map) => {
      cache.set(key, map);
      while (cache.size > MAX_MAPS) cache.delete(cache.keys().next().value!);
      return map;
    })
    .finally(() => inflight.delete(key));
  inflight.set(key, p);
  return p;
}

export interface ShotMapState {
  map: ElementMap | null;
  error: string | null;
  loading: boolean;
}

/** A shot's element map, loaded when `enabled` turns true (first hover) and `hash` is set. */
export function useShotMap(slug: string, hash: string | null | undefined, enabled = true): ShotMapState {
  const [st, setSt] = useState<{ key: string; map: ElementMap | null; error: string | null }>({ key: "", map: null, error: null });
  const key = hash ? keyOf(slug, hash) : "";
  const cached = hash ? cachedShotMap(slug, hash) : null;
  useEffect(() => {
    if (!hash || !enabled || cached) return;
    let alive = true;
    loadShotMap(slug, hash).then(
      (map) => alive && setSt({ key, map, error: null }),
      (err: unknown) => alive && setSt({ key, map: null, error: errorMessage(err) }),
    );
    return () => {
      alive = false;
    };
  }, [slug, hash, key, enabled, cached]);
  if (!hash) return { map: null, error: null, loading: false };
  if (cached) return { map: cached, error: null, loading: false };
  const mine = st.key === key ? st : null;
  return { map: mine?.map ?? null, error: mine?.error ?? null, loading: enabled && !mine };
}
