// Shell UI state: which global overlays are open. Pages can open them too:
//   openPalette(); openPalette("new-flow"); openShortcuts(); openUnlock();
//   openNewPage("work"); setNavSheet(true); toggleNav(); openActivity();
import { create } from "zustand";
import type { PageKind } from "../../../src/shared/types";

export type PaletteMode = "main" | "new-flow";

/** The project nav's "+" dialogs: an explore page, or a work page (thread, PR or issue) with this tab first. */
export type NewPageTab = "pr" | "issue" | "task" | "new" | "app";
export type NewPageRequest = { kind: "explore" } | { kind: "work"; tab?: NewPageTab };

interface ShellState {
  palette: { open: boolean; mode: PaletteMode; query: string };
  shortcuts: boolean;
  unlock: boolean;
  more: boolean;
  /** Desktop: the project nav is a column beside the page (kept across reloads). Unpinned, it floats over the page. */
  navPinned: boolean;
  /** Desktop: the project nav is not a column (= !navPinned; the board reads it). */
  navCollapsed: boolean;
  /** Desktop, unpinned: the nav floats over the page right now. */
  navOverlay: boolean;
  /** The page wants the whole window (the design canvas): the nav floats there even when pinned. The pin stays saved. */
  navFloats: boolean;
  /** Phones: the project nav, as a sheet. */
  navSheet: boolean;
  /** The "new page" dialog of the project nav. */
  newPage: NewPageRequest | null;
  /** Project memory, opened from the nav (owner). */
  memory: boolean;
  /** The activity popover of the rail's logo (⌘J). */
  activity: boolean;
}

/** The old pref (before the nav could float): "true" when the user hid the nav. */
const NAV_COLLAPSED_KEY = "vibeboard:shell:nav-collapsed";
const NAV_PINNED_KEY = "vibeboard:shell:nav-pinned";
/** Without a saved pref, the nav is pinned only on windows at least this wide. */
export const NAV_PIN_MIN_WIDTH = 1440;

/** Show / hide the project nav. ("[" and "]" step through the board's comments.) */
export const NAV_SHORTCUT = "mod+\\";

/** The saved pin pref; else pinned on wide windows unless the old pref hid the nav. */
export function defaultNavPinned(saved: { pinned: string | null; collapsed: string | null }, viewport: number): boolean {
  if (saved.pinned === "true" || saved.pinned === "false") return saved.pinned === "true";
  return viewport >= NAV_PIN_MIN_WIDTH && saved.collapsed !== "true";
}

const readPinned = (): boolean => {
  const get = (k: string): string | null => {
    try {
      return localStorage.getItem(k);
    } catch {
      return null;
    }
  };
  return defaultNavPinned({ pinned: get(NAV_PINNED_KEY), collapsed: get(NAV_COLLAPSED_KEY) }, typeof window === "undefined" ? NAV_PIN_MIN_WIDTH : window.innerWidth);
};
const pinnedAtStart = readPinned();

export const useShell = create<ShellState>()(() => ({
  palette: { open: false, mode: "main", query: "" },
  shortcuts: false,
  unlock: false,
  more: false,
  navPinned: pinnedAtStart,
  navCollapsed: !pinnedAtStart,
  navOverlay: false,
  navFloats: false,
  navSheet: false,
  newPage: null,
  memory: false,
  activity: false,
}));

export const openPalette = (mode: PaletteMode = "main", query = "") => useShell.setState({ palette: { open: true, mode, query } });
export const closePalette = () => useShell.setState((s) => ({ palette: { ...s.palette, open: false } }));
export const togglePalette = () => (useShell.getState().palette.open ? closePalette() : openPalette());
export const openShortcuts = () => useShell.setState({ shortcuts: true });
export const closeShortcuts = () => useShell.setState({ shortcuts: false });
export const openUnlock = () => useShell.setState({ unlock: true });
export const closeUnlock = () => useShell.setState({ unlock: false });
export const setMoreOpen = (more: boolean) => useShell.setState({ more });

/** Pin the nav as a column, or unpin it (it then floats, closed). Saved. */
export function setNavPinned(navPinned: boolean): void {
  try {
    localStorage.setItem(NAV_PINNED_KEY, String(navPinned));
  } catch {
    /* private mode */
  }
  useShell.setState({ navPinned, navCollapsed: !navPinned, navOverlay: false });
}
/** The nav is a column beside the page: pinned, on a page that does not want the whole window. */
export const navIsColumn = (s: Pick<ShellState, "navPinned" | "navFloats">): boolean => s.navPinned && !s.navFloats;
/** Set by the layout from the route: true on pages where the nav always floats (the design canvas). */
export const setNavFloats = (navFloats: boolean) => useShell.setState((s) => (s.navFloats === navFloats ? s : { navFloats, navOverlay: false }));
export const setNavOverlay = (navOverlay: boolean) => useShell.setState({ navOverlay: navOverlay && !navIsColumn(useShell.getState()) });
/** ⌘\ and the top bar's toggle: hide a pinned nav; open or close a floating one. */
export const toggleNav = () => {
  const s = useShell.getState();
  if (navIsColumn(s)) setNavPinned(false);
  else setNavOverlay(!s.navOverlay);
};
export const setActivityOpen = (activity: boolean) => useShell.setState({ activity });
export const toggleActivity = () => setActivityOpen(!useShell.getState().activity);
export const setNavSheet = (navSheet: boolean) => useShell.setState({ navSheet });
/** Open the nav's "+" dialog (closes the phone sheet first: one layer at a time). */
export const openNewPage = (kind: PageKind, tab?: NewPageTab) => useShell.setState({ newPage: kind === "explore" ? { kind } : { kind, tab }, navSheet: false });
export const closeNewPage = () => useShell.setState({ newPage: null });
export const setMemoryOpen = (memory: boolean) => useShell.setState(memory ? { memory, navSheet: false } : { memory });
