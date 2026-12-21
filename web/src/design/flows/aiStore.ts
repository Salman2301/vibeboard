// The AI designer's state on the design page: the design thread the AI bar follows (per project, kept across reloads
// until dismissed), the bar's remembered choices (platform, device, model), and the frames an agent just wrote, which
// pulse for a moment on the canvas so the owner sees where the work lands.
//
//   const id = useAi((s) => s.followed[slug]);     followTask(slug, task.id);   unfollowTask(slug);
//   useArrivals();                                  // mounted once: watches the document for agent writes
import { useEffect } from "react";
import { create } from "zustand";
import type { DesignPlatform } from "../../../../src/shared/design";
import type { Id, ModelSelection } from "../../../../src/shared/types";
import { zoomToFit } from "../ops";
import { useDesign } from "../store";

const FOLLOW_KEY = "vibeboard:design:ai-thread";
const PREFS_KEY = "vibeboard:design:ai-prefs";

export interface AiPrefs {
  platform: DesignPlatform | null;
  device: string | null;
  model: ModelSelection | null;
}

export interface AiState {
  /** The design thread the bar shows, by project slug. */
  followed: Record<string, Id>;
  /** Threads the owner closed in the bar: not picked up again on their own. */
  dismissed: Record<string, Id>;
  prefs: AiPrefs;
  /** Frames an agent just wrote → when (ms). */
  arrivals: Record<string, number>;
  /** The last frame an agent wrote, for the bar's "Show". */
  lastArrival: { frameId: string; at: number } | null;
  /** Phones: the bar is open (the AI tool of the bottom strip). */
  phoneOpen: boolean;
}

function read<T>(key: string, fallback: T): T {
  try {
    const v = JSON.parse(localStorage.getItem(key) ?? "null") as T | null;
    return v && typeof v === "object" ? v : fallback;
  } catch {
    return fallback;
  }
}

function write(key: string, value: unknown): void {
  try {
    localStorage.setItem(key, JSON.stringify(value));
  } catch {
    /* private mode */
  }
}

const stored = read<{ followed?: Record<string, Id>; dismissed?: Record<string, Id> }>(FOLLOW_KEY, {});

export const useAi = create<AiState>()(() => ({
  followed: stored.followed ?? {},
  dismissed: stored.dismissed ?? {},
  prefs: { platform: null, device: null, model: null, ...read<Partial<AiPrefs>>(PREFS_KEY, {}) },
  arrivals: {},
  lastArrival: null,
  phoneOpen: false,
}));

/** Phones: open or close the bar. */
export const setPhoneAiOpen = (open: boolean): void => useAi.setState({ phoneOpen: open });

const persistFollow = () => {
  const s = useAi.getState();
  write(FOLLOW_KEY, { followed: s.followed, dismissed: s.dismissed });
};

/** The bar follows this design thread. */
export function followTask(slug: string, taskId: Id): void {
  useAi.setState((s) => ({ followed: { ...s.followed, [slug]: taskId } }));
  persistFollow();
}

/** The owner closed the thread in the bar. */
export function unfollowTask(slug: string): void {
  useAi.setState((s) => {
    const followed = { ...s.followed };
    const id = followed[slug];
    delete followed[slug];
    return { followed, dismissed: id ? { ...s.dismissed, [slug]: id } : s.dismissed };
  });
  persistFollow();
}

export function setAiPrefs(patch: Partial<AiPrefs>): void {
  useAi.setState((s) => ({ prefs: { ...s.prefs, ...patch } }));
  write(PREFS_KEY, useAi.getState().prefs);
}

const PULSE_MS = 1800;

/** While mounted: frames an agent writes (a remote write with updatedBy agent) pulse briefly. */
export function useArrivals(): void {
  useEffect(() => {
    const timers = new Set<ReturnType<typeof setTimeout>>();
    const unsub = useDesign.subscribe((s, prev) => {
      if (s.frames === prev.frames || prev.status !== "ready" || s.slug !== prev.slug) return;
      const now = Date.now();
      const hits: string[] = [];
      for (const [id, f] of Object.entries(s.frames)) {
        const before = prev.frames[id];
        if (f.updatedBy.kind !== "agent" || before === f) continue;
        if (before && before.version === f.version) continue;
        // A Build recording itself on the frame (markBuilt) is not new design work.
        if (before && (before.build?.taskId ?? null) !== (f.build?.taskId ?? null)) continue;
        hits.push(id);
      }
      if (!hits.length) return;
      // The first frames on an empty canvas: bring them into view.
      if (Object.keys(prev.frames).length === 0 && !s.interaction) requestAnimationFrame(() => requestAnimationFrame(() => zoomToFit()));
      useAi.setState((a) => {
        const arrivals = { ...a.arrivals };
        for (const id of hits) arrivals[id] = now;
        return { arrivals, lastArrival: { frameId: hits[hits.length - 1]!, at: now } };
      });
      const t = setTimeout(() => {
        timers.delete(t);
        useAi.setState((a) => {
          const arrivals = { ...a.arrivals };
          for (const id of hits) if (arrivals[id] === now) delete arrivals[id];
          return { arrivals };
        });
      }, PULSE_MS);
      timers.add(t);
    });
    return () => {
      unsub();
      for (const t of timers) clearTimeout(t);
    };
  }, []);
}
