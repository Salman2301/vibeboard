// Board UI state (one board at a time): mode, the comment draft, hidden sections, view toggles.
// Persistent bits live in localStorage: hidden sections per board (boardUiKey), minimap and sidebar for all.
import { create } from "zustand";
import type { Annotation, Attachment, Comment, TargetRef } from "../../../src/shared/types";
import { INK_HEX, type CommentTool } from "./annotations";
import { readLocal, writeLocal, type CommentFilterId } from "./model";

export type BoardMode = "move" | "comment";
export type StrokeSize = 1 | 2 | 3;

/** The side panel as it was when a draft started: Esc (cancel) brings it back. */
export interface DraftReturn {
  panel: string | null;
  comment: number | null;
  task: number | null;
}

export interface Draft {
  kind: "pin" | "note";
  /** Pin: the screen and the shot it was made on; note: null. */
  screenId: string | null;
  shotId: string | null;
  /** Pin: the stored device of the shot ("" = the app's primary device): the card column it shows in. */
  device: string;
  /** Pin: % of the shot; note: board px. */
  x: number;
  y: number;
  text: string;
  annotations: Annotation[];
  attachments: Attachment[];
  uploading: number;
  /** Pin: the element picked on the shot's element map (the server builds the comment's ElementTarget from it). */
  target: TargetRef | null;
}

/** Work pages: which shot a screen card shows. */
export type ScreenSide = "before" | "after";

export interface BoardUi {
  /** The board's key (boardUiKey): what the persisted bits are stored under. */
  board: string;
  mode: BoardMode;
  draft: Draft | null;
  /** An orphaned comment waiting for a new spot (Re-pin). */
  repin: Comment | null;
  hidden: Record<string, boolean>;
  minimap: boolean;
  sidebar: boolean;
  /** Narrow the board to the screens the branch makes stale. */
  onlyAffected: boolean;
  filter: CommentFilterId;
  /** The screen that just got flown to (arrive pulse). */
  arrive: { id: string; at: number } | null;
  /** Section in view (top bar tabs). */
  sectionInView: string | null;
  /** Work pages: screens switched away from their default side (after when there is one). */
  sides: Record<string, ScreenSide>;
  /** Screens shown unfolded (Show full page). */
  unfolded: Record<string, boolean>;
  /** Role variants: the role picked on a card's role switcher (absent: its primary role). */
  roles: Record<string, string>;
  /** Explore: the budget of the next launch (Explore with T3, Continue exploring); null = the page's default. */
  budget: number | null;
  /** Comment mode's tool row: pick an element, drop a pin, or draw a mark (on a shot, or a board item off them). */
  tool: CommentTool;
  /** The marks' colour (hex, as a comment stores it) and stroke size. */
  ink: string;
  stroke: StrokeSize;
  /** Where Esc on a draft goes back to. */
  draftReturn: DraftReturn | null;
  /** The element crumb under the pointer (ElementCrumbs): the shot outlines it. */
  crumbHover: number | null;
}

/**
 * The key a board's UI state is stored under: the project slug for the base explore page (as before
 * pages existed), `<slug>/<kind>:<page>` for the others.
 */
export function boardUiKey(project: string, page: { kind: string; slug: string } | null): string {
  return page ? `${project}/${page.kind}:${page.slug}` : project;
}

/** localStorage key of one persisted bit of a board ("hidden", "view"…). */
export const boardLocalKey = (board: string, what: string): string => `vibeboard:board:${board}:${what}`;

export const useBoardUi = create<BoardUi>()(() => ({
  board: "",
  mode: "move",
  draft: null,
  repin: null,
  hidden: {},
  minimap: false,
  sidebar: true,
  onlyAffected: false,
  filter: "open",
  arrive: null,
  sectionInView: null,
  sides: {},
  unfolded: {},
  roles: {},
  budget: null,
  tool: "select",
  ink: readLocal("vibeboard:board:ink", INK_HEX.red),
  stroke: readLocal<StrokeSize>("vibeboard:board:stroke", 2),
  draftReturn: null,
  crumbHover: null,
}));

export const boardUi = useBoardUi.getState;
const set = useBoardUi.setState;

/** Reset the UI state for a board (boardUiKey); a no-op when it is already the board shown. */
export function initBoardUi(board: string): void {
  if (boardUi().board === board) return;
  set({
    board,
    mode: "move",
    draft: null,
    repin: null,
    hidden: readLocal(boardLocalKey(board, "hidden"), {}),
    minimap: readLocal("vibeboard:board:minimap", false),
    sidebar: readLocal("vibeboard:board:sidebar", true),
    onlyAffected: false,
    filter: "open",
    arrive: null,
    sectionInView: null,
    sides: {},
    unfolded: {},
    roles: {},
    budget: null,
    tool: "select",
    draftReturn: null,
    crumbHover: null,
  });
}

export function setMode(mode: BoardMode): void {
  set(mode === "comment" ? { mode } : { mode, tool: "select" });
}

/** Comment mode's tool; picking one enters comment mode. */
export function setTool(tool: CommentTool): void {
  set({ tool, mode: "comment" });
}

export function setInk(ink: string): void {
  writeLocal("vibeboard:board:ink", ink);
  set({ ink });
}

export function setStroke(stroke: StrokeSize): void {
  writeLocal("vibeboard:board:stroke", stroke);
  set({ stroke });
}

export function setCrumbHover(i: number | null): void {
  if (boardUi().crumbHover !== i) set({ crumbHover: i });
}

export function toggleSection(app: string, hidden?: boolean): void {
  const s = boardUi();
  const next = { ...s.hidden, [app]: hidden ?? !s.hidden[app] };
  if (!next[app]) delete next[app];
  writeLocal(boardLocalKey(s.board, "hidden"), next);
  set({ hidden: next });
}

export function toggleMinimap(): void {
  const v = !boardUi().minimap;
  writeLocal("vibeboard:board:minimap", v);
  set({ minimap: v });
}

export function setSidebar(open: boolean): void {
  writeLocal("vibeboard:board:sidebar", open);
  set({ sidebar: open });
}

export function setOnlyAffected(v: boolean): void {
  set({ onlyAffected: v });
}

export function setFilter(filter: CommentFilterId): void {
  set({ filter });
}

/**
 * Start a draft. `from` is the side panel as it is now: Esc on the draft goes back to it (a draft started while
 * another one is open keeps the first one's).
 */
export function startDraft(d: Pick<Draft, "kind" | "screenId" | "shotId" | "x" | "y"> & Partial<Pick<Draft, "target" | "device" | "annotations">>, from: DraftReturn | null = null): void {
  const s = boardUi();
  set({ draft: { target: null, device: "", annotations: [], ...d, text: "", attachments: [], uploading: 0 }, draftReturn: s.draft ? s.draftReturn : from, crumbHover: null });
}

export function patchDraft(patch: Partial<Draft> | ((d: Draft) => Partial<Draft>)): void {
  const d = boardUi().draft;
  if (!d) return;
  set({ draft: { ...d, ...(typeof patch === "function" ? patch(d) : patch) } });
}

export function clearDraft(): void {
  set({ draft: null, draftReturn: null, crumbHover: null });
}

/** Drop the draft and hand back where the panel was when it started (null: nothing to restore). */
export function cancelDraft(): DraftReturn | null {
  const back = boardUi().draftReturn;
  clearDraft();
  return back;
}

export function draftHasContent(): boolean {
  const d = boardUi().draft;
  return !!d && (d.text.trim().length > 0 || d.annotations.length > 0 || d.attachments.length > 0);
}

export function setRepin(c: Comment | null): void {
  set({ repin: c, mode: c ? "comment" : boardUi().mode });
}

export function markArrive(id: string): void {
  set({ arrive: { id, at: Date.now() } });
}

export function setSectionInView(id: string | null): void {
  if (boardUi().sectionInView !== id) set({ sectionInView: id });
}

/** Work pages: show a screen's before or after. */
export function setSide(screenId: string, side: ScreenSide): void {
  set({ sides: { ...boardUi().sides, [screenId]: side } });
}

/** Show a screen's whole captures on its card, or fold them again. */
export function setUnfolded(screenId: string, open: boolean): void {
  const next = { ...boardUi().unfolded, [screenId]: open };
  if (!open) delete next[screenId];
  set({ unfolded: next });
}

/** Show a screen's card signed in as a role (its role switcher; opening a comment on a role variant). "": its default. */
export function setCardRole(screenId: string, role: string): void {
  const roles = boardUi().roles;
  if ((roles[screenId] ?? "") === role) return;
  const next = { ...roles, [screenId]: role };
  if (!role) delete next[screenId];
  set({ roles: next });
}

/** The budget of the next explore launch (null: back to the page's default). */
export function setBudget(budget: number | null): void {
  set({ budget });
}

/** What the next version viewer opens on (the screen menu's Components): taken once by the viewer that mounts. */
let viewerIntent: "components" | null = null;
export function setViewerIntent(intent: "components" | null): void {
  viewerIntent = intent;
}
export function takeViewerIntent(): "components" | null {
  const intent = viewerIntent;
  viewerIntent = null;
  return intent;
}
