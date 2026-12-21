// The design page's flows, mounted once while the canvas is ready: the overlay uiStore asks for (Build dialog, Play,
// Compare, Code), the background work they rely on (snapshots of settled frames for agents, the pulse of frames an
// agent writes, the threads and board the frame statuses read), and ?frame=<id> from a board link (select the frame
// and fly to it).
import { useEffect } from "react";
import { setQuery, useQueryParam } from "../../router";
import { select, zoomToSelection } from "../ops";
import { useDesign } from "../store";
import { closeOverlay, useDesignUi } from "../uiStore";
import { useArrivals } from "./aiStore";
import { BuildDialog } from "./BuildDialog";
import { CodeOverlay } from "./CodeOverlay";
import { CompareOverlay } from "./CompareOverlay";
import { useStatusData } from "./FrameStatus";
import { PlayOverlay } from "./PlayOverlay";
import { useSnapshotUploads } from "./snapshots";
import "./flows.css";

/** ?frame=<id>: select that frame and fly to it, then drop the parameter. */
function useFrameFromQuery(): void {
  const id = useQueryParam("frame");
  const has = useDesign((s) => (id ? !!s.frames[id] : false));
  const ready = useDesign((s) => s.status === "ready");
  useEffect(() => {
    if (!id || !ready) return;
    if (has) {
      select([id]);
      // After the canvas has measured itself.
      requestAnimationFrame(() => requestAnimationFrame(() => zoomToSelection()));
    }
    setQuery({ frame: null });
  }, [id, has, ready]);
}

export function DesignOverlays() {
  const overlay = useDesignUi((s) => s.overlay);
  const slug = useDesign((s) => s.slug);
  useSnapshotUploads();
  useArrivals();
  useStatusData(slug);
  useFrameFromQuery();
  if (!overlay) return null;
  switch (overlay.kind) {
    case "build":
      return <BuildDialog key={`build-${overlay.frameIds.join()}`} frameIds={overlay.frameIds} onClose={closeOverlay} />;
    case "play":
      return <PlayOverlay key={`play-${overlay.frameId}`} frameId={overlay.frameId} onClose={closeOverlay} />;
    case "compare":
      return <CompareOverlay key={`cmp-${overlay.frameId}`} frameId={overlay.frameId} onClose={closeOverlay} />;
    case "code":
      return <CodeOverlay key={`code-${overlay.nodeId}`} nodeId={overlay.nodeId} onClose={closeOverlay} />;
    default:
      return null;
  }
}
