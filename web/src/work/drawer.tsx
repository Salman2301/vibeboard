// The work page's thread opens in the board's side panel (?panel=tasks&task=n, a history entry).
import { setQuery } from "../router";

/** Open a thread of the page in the side panel. */
export function openWorkThread(n: number): void {
  setQuery({ panel: "tasks", task: n, comment: null }, { replace: false });
}
