// Canvas renders for agents: while the design page is open (owner only), each frame that changed is rendered to a
// PNG once its edit has settled and reached the daemon, and stored as the frame's snapshot (PUT …/snapshot?version=n)
// so design_read_frame can show the AI designer and the builder what the frame looks like. Frames an agent writes are
// rendered too: that is how the designer sees its own work. One render at a time; nothing while a drag runs.
//
//   useSnapshotUploads();                       // mounted once by the design page's overlays
//   await uploadSnapshot(slug, frame);          // the Build dialog: render and store now (returns the PNG)
import { useEffect } from "react";
import type { DesignFrame } from "../../../../src/shared/design";
import { api } from "../../api";
import { getDesign, inTx, useDesign } from "../store";
import { hasUnsaved, serverVersionOf } from "../sync";
import { rasterizeFrame } from "./rasterize";

const SETTLE_MS = 2500;

/** The version whose snapshot the daemon has, per frame (what we uploaded this session). */
const uploaded = new Map<string, number>();

/** Render the frame and store it as its snapshot at the version the daemon has. Returns the PNG. */
export async function uploadSnapshot(slug: string, frame: DesignFrame): Promise<Blob> {
  const png = await rasterizeFrame(frame);
  const version = serverVersionOf(frame.id);
  if (version !== null && version === frame.version && uploaded.get(frame.id) !== version) {
    try {
      await api.putDesignSnapshot(slug, frame.id, version, png);
      uploaded.set(frame.id, version);
    } catch {
      /* stale (the frame moved on) or offline: the next settle renders it again */
    }
  }
  return png;
}

/** While mounted: render and store a snapshot of every frame whose edit settled. */
export function useSnapshotUploads(): void {
  const slug = useDesign((s) => s.slug);
  const readOnly = useDesign((s) => s.readOnly);
  useEffect(() => {
    if (!slug || readOnly) return;
    uploaded.clear();
    const pending = new Set<string>();
    let timer: ReturnType<typeof setTimeout> | null = null;
    let busy = false;
    let alive = true;

    const schedule = (ms = SETTLE_MS) => {
      if (timer) clearTimeout(timer);
      timer = setTimeout(run, ms);
    };

    const run = async () => {
      timer = null;
      if (!alive || busy || !pending.size) return;
      const s = getDesign();
      if (s.slug !== slug || s.status !== "ready") return;
      // Not while the owner drags or types, nor while a save is on its way.
      if (s.interaction || s.editing || inTx() || hasUnsaved() || document.visibilityState === "hidden") return schedule(1500);
      const id = pending.values().next().value as string;
      pending.delete(id);
      const frame = s.frames[id];
      const version = serverVersionOf(id);
      if (!frame || version === null) return schedule(0);
      if (frame.version !== version) {
        // The local copy is not what the daemon has yet; the save's echo brings it back here.
        return schedule(0);
      }
      if (uploaded.get(id) === version) return schedule(0);
      busy = true;
      try {
        await uploadSnapshot(slug, frame);
      } catch {
        /* the browser could not draw it (a tainted canvas): nothing to store */
      } finally {
        busy = false;
      }
      if (alive && pending.size) schedule(200);
    };

    const unsub = useDesign.subscribe((s, prev) => {
      if (s.frames === prev.frames || s.slug !== slug) return;
      // The first load is not a change: only edits after the page opened are rendered.
      if (prev.status !== "ready") return;
      let any = false;
      for (const id of Object.keys(s.frames)) {
        if (s.frames[id] !== prev.frames[id]) {
          pending.add(id);
          any = true;
        }
      }
      for (const id of [...pending]) if (!s.frames[id]) pending.delete(id);
      if (any) schedule();
    });
    return () => {
      alive = false;
      unsub();
      if (timer) clearTimeout(timer);
    };
  }, [slug, readOnly]);
}
