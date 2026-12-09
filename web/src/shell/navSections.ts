// The sections of the board on screen, for the project nav's tree under the active page. BoardPage
// publishes them (and clears them when it goes); ProjectNav lists them under the row of `pageKey`:
//   setNavSections({ pageKey: navPageKey(page), sections, hiddenApps, jump }); … clearNavSections(key);
import { create } from "zustand";
import type { PageKind, Platform } from "../../../src/shared/types";
import type { IconName } from "../ui";

export const PLATFORM_ICON = { ios: "phone", android: "phone", web: "monitor" } as const satisfies Record<Platform, IconName>;

export interface NavSection {
  /** The app id. */
  id: string;
  title: string;
  platform: Platform;
  /** Hidden on this board by the viewer (a jump shows it again). */
  hidden: boolean;
}

/** Apps hidden on an explore page (for everyone, Page.hiddenApps): the owner can show them again. */
export interface HiddenApps {
  apps: { id: string; title: string }[];
  page: string;
  /** null: guests see the count only. */
  onShow: ((apps: string[]) => void) | null;
}

export interface NavSections {
  /** The page they belong to (navPageKey); null: nothing published. */
  pageKey: string | null;
  sections: NavSection[];
  hiddenApps: HiddenApps | null;
  /** Fly the board to a section (unhiding it first). */
  jump: ((id: string) => void) | null;
}

/** A page's key in the tree; null is the base page when the board has no page (pages couldn't load). */
export const navPageKey = (page: { kind: PageKind; slug: string } | null): string => (page ? `${page.kind}:${page.slug}` : "base");

const EMPTY: NavSections = { pageKey: null, sections: [], hiddenApps: null, jump: null };

export const useNavSections = create<NavSections>()(() => EMPTY);

export const setNavSections = (next: NavSections): void => useNavSections.setState(next);

/** Clear what `pageKey` published (a no-op once another board has published its own). */
export function clearNavSections(pageKey: string): void {
  if (useNavSections.getState().pageKey === pageKey) useNavSections.setState(EMPTY);
}
