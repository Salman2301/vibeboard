// UI requests between the parts of the design page: which overlay is open (Build dialog, Play, Compare, Code, which
// web/src/design/flows renders), the AI bar's focus request, the canvas context menu and inline renames. The toolbar,
// the context menu and the shortcuts set these; the overlays and panels read them.
//
//   openOverlay({ kind: "build", frameIds: ["frm_…"] });   closeOverlay();
//   focusAi(["frm_…"]);          // focus the AI bar with these frames attached (consumeAiFocus() once handled)
//   startRename(id);             // a frame label or a layer row turns into an input
import { create } from "zustand";

export type DesignOverlay =
  | { kind: "build"; frameIds: string[] }
  | { kind: "play"; frameId: string }
  | { kind: "compare"; frameId: string }
  | { kind: "code"; nodeId: string }
  | null;

export interface DesignUiState {
  overlay: DesignOverlay;
  /** A request to focus the AI bar with these frames attached; null when none is pending. `at` tells repeats apart. */
  aiFocus: { frameIds: string[]; at: number } | null;
  /** The canvas context menu, at a screen point. */
  menu: { x: number; y: number } | null;
  /** The node or frame whose name is being edited inline (frame label or layer row). */
  renaming: string | null;
  /** Phones and narrow windows: which side sheet is open. */
  sheet: "layers" | "inspect" | null;
}

export const useDesignUi = create<DesignUiState>()(() => ({ overlay: null, aiFocus: null, menu: null, renaming: null, sheet: null }));

export const openOverlay = (overlay: Exclude<DesignOverlay, null>): void => useDesignUi.setState({ overlay, menu: null });
export const closeOverlay = (): void => useDesignUi.setState({ overlay: null });
export const focusAi = (frameIds: string[] = []): void => useDesignUi.setState({ aiFocus: { frameIds, at: Date.now() }, menu: null });
export const consumeAiFocus = (): void => useDesignUi.setState({ aiFocus: null });
export const openMenu = (x: number, y: number): void => useDesignUi.setState({ menu: { x, y } });
export const closeMenu = (): void => useDesignUi.setState({ menu: null });
export const startRename = (id: string): void => useDesignUi.setState({ renaming: id });
export const stopRename = (): void => useDesignUi.setState({ renaming: null });
export const setSheet = (sheet: DesignUiState["sheet"]): void => useDesignUi.setState({ sheet });

/** Start over (another project). */
export const resetDesignUi = (): void => useDesignUi.setState({ overlay: null, aiFocus: null, menu: null, renaming: null, sheet: null });
