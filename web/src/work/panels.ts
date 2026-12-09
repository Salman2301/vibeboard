// Which work-page panels are open. One store, so the top bar, the phone "Change" sheet and the empty
// state open the same scope editor and files panel. WorkTopBar renders both once and closes them when
// the page goes away (BoardPage remounts per page).
import { create } from "zustand";

export const useWorkPanels = create<{ scope: boolean; files: boolean; change: boolean }>(() => ({ scope: false, files: false, change: false }));

export const openScope = (): void => useWorkPanels.setState({ scope: true, change: false });
export const closeScope = (): void => useWorkPanels.setState({ scope: false });
export const openFiles = (): void => useWorkPanels.setState({ files: true, change: false });
export const closeFiles = (): void => useWorkPanels.setState({ files: false });
export const setChangeSheet = (change: boolean): void => useWorkPanels.setState({ change });
export const closeWorkPanels = (): void => useWorkPanels.setState({ scope: false, files: false, change: false });
