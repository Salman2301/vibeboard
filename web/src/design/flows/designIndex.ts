// Which design frame builds into a board screen, for links from the board to the canvas (the screen menu's "Open
// design"). The project's frames are fetched once and kept for a short while (the canvas keeps its own live copy);
// a project with no design module or no frames simply has no links.
//
//   const frame = useDesignFrameFor(slug, screen.id);     // { id, name } | null
//   navigate(designFrameLink(slug, frame.id));
import { useEffect, useState } from "react";
import { api } from "../../api";
import { paths } from "../../router";
import { getDesign } from "../store";

interface Entry {
  at: number;
  byScreen: Map<string, { id: string; name: string }>;
}

const TTL = 20_000;
const cache = new Map<string, Entry>();
const loading = new Map<string, Promise<Entry>>();

function load(slug: string): Promise<Entry> {
  let p = loading.get(slug);
  if (!p) {
    p = api
      .designDoc(slug)
      .then((doc) => {
        const byScreen = new Map<string, { id: string; name: string }>();
        for (const f of doc.frames) if (f.kind === "screen" && !byScreen.has(f.screenId)) byScreen.set(f.screenId, { id: f.id, name: f.name });
        const e = { at: Date.now(), byScreen };
        cache.set(slug, e);
        return e;
      })
      .catch(() => {
        const e = { at: Date.now(), byScreen: new Map() };
        cache.set(slug, e);
        return e;
      })
      .finally(() => loading.delete(slug));
    loading.set(slug, p);
  }
  return p;
}

/** The frame that builds into this screen, or null (also while loading). */
export function useDesignFrameFor(slug: string | null | undefined, screenId: string | null | undefined): { id: string; name: string } | null {
  const lookup = (): { id: string; name: string } | null => {
    if (!slug || !screenId) return null;
    // The open canvas knows best.
    const s = getDesign();
    if (s.slug === slug && s.status === "ready") {
      const f = Object.values(s.frames).find((x) => x.kind === "screen" && x.screenId === screenId);
      return f ? { id: f.id, name: f.name } : null;
    }
    return cache.get(slug)?.byScreen.get(screenId) ?? null;
  };
  const [frame, setFrame] = useState(lookup);
  useEffect(() => {
    if (!slug || !screenId) return;
    const e = cache.get(slug);
    if (e && Date.now() - e.at < TTL) return setFrame(lookup());
    let alive = true;
    void load(slug).then(() => alive && setFrame(lookup()));
    return () => {
      alive = false;
    };
    // lookup reads only slug and screenId.
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [slug, screenId]);
  return frame;
}

/** The canvas, flying to this frame. */
export const designFrameLink = (slug: string, frameId: string): string => `${paths.design(slug)}?frame=${encodeURIComponent(frameId)}`;
