// The stations of a project (or of every project), kept fresh: loaded on mount, again when the daemon says a
// station changed (stations.changed), when a thread or a table moved (their lines are part of a station's), and
// every 30 s. One cache for the strip, the popovers and the Stations page.
//   const { view } = useStations(slug);       // one project
//   const { views } = useAllStations();       // the Stations page
import { useCallback, useEffect, useSyncExternalStore } from "react";
import type { StationsView } from "../../../src/shared/stations";
import { stationsApi } from "../api/stations";

interface Entry {
  data: StationsView[] | null;
  at: number;
  busy: boolean;
  /** A change arrived while a load was under way: load once more when it ends. */
  again: boolean;
}

const ALL = "*";
const EMPTY: Entry = { data: null, at: 0, busy: false, again: false };
const cache = new Map<string, Entry>();
const subs = new Set<() => void>();
const emit = (): void => subs.forEach((f) => f());
/** A burst of events (a thread streaming) is one load. */
const MIN_GAP_MS = 400;

export function refreshStations(key: string): void {
  const cur = cache.get(key) ?? EMPTY;
  if (cur.busy) {
    cache.set(key, { ...cur, again: true });
    return;
  }
  const wait = Math.max(0, MIN_GAP_MS - (Date.now() - cur.at));
  cache.set(key, { ...cur, busy: true, again: false });
  setTimeout(() => {
    const load = key === ALL ? stationsApi.all() : stationsApi.project(key).then((v) => [v]);
    load.then(
      (data) => done(key, data),
      () => done(key, null),
    );
  }, wait);
}

function done(key: string, data: StationsView[] | null): void {
  const cur = cache.get(key) ?? EMPTY;
  // A failed load keeps what was there; with nothing yet it is "no stations" (a daemon without them), not loading for ever.
  cache.set(key, { data: data ?? cur.data ?? [], at: Date.now(), busy: false, again: false });
  emit();
  if (cur.again) refreshStations(key);
}

/** Put a view the daemon just answered with (an action's result) in the cache. */
export function setStations(view: StationsView): void {
  cache.set(view.slug, { data: [view], at: Date.now(), busy: false, again: false });
  const all = cache.get(ALL);
  if (all?.data) cache.set(ALL, { ...all, data: all.data.map((v) => (v.projectId === view.projectId ? view : v)) });
  emit();
}

function useEntry(key: string | null): Entry {
  const entry = useSyncExternalStore(
    (cb) => (subs.add(cb), () => void subs.delete(cb)),
    () => (key ? cache.get(key) : undefined) ?? EMPTY,
  );
  useEffect(() => {
    if (!key) return;
    refreshStations(key);
    const onChange = () => refreshStations(key);
    window.addEventListener("vb-stations", onChange);
    const timer = setInterval(onChange, 30_000);
    return () => {
      window.removeEventListener("vb-stations", onChange);
      clearInterval(timer);
    };
  }, [key]);
  return entry;
}

/** A project's stations; null while they load (or for a guest: pass null). */
export function useStations(slug: string | null): { view: StationsView | null; refresh: () => void } {
  const entry = useEntry(slug);
  const refresh = useCallback(() => void (slug && refreshStations(slug)), [slug]);
  return { view: entry.data?.[0] ?? null, refresh };
}

/** Every project's stations. */
export function useAllStations(on = true): { views: StationsView[] | null } {
  return { views: useEntry(on ? ALL : null).data };
}
