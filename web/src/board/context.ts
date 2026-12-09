// What every board node needs, provided once by BoardPage.
import { createContext, useContext } from "react";
import type { AppInfo, Board, BoardScreen, Comment, Flow, Id, Page, Run, Shot, TargetRef, Task } from "../../../src/shared/types";

export interface BoardActions {
  openThread: (c: Comment) => void;
  /** The version viewer of a screen, on one of its stored devices ("" or absent: the primary). */
  openViewer: (screenId: string, v?: number | null, device?: string) => void;
  flyToScreen: (screenId: string, opts?: { pulse?: boolean }) => void;
  /**
   * Comment mode: a click on a shot (x, y in %). `shotId`: the shot clicked when it is not the screen's
   * current one (a work page's before); `device`: the stored device of the column clicked ("" = primary);
   * `target`: the element picked on the shot's element map.
   */
  startPin: (screen: BoardScreen, x: number, y: number, opts?: { shotId?: Id | null; device?: string; target?: TargetRef | null }) => void;
  /** Move a node while dragging (board px); `done` saves it. */
  moveNode: (nodeId: string, pos: { x: number; y: number }, done: boolean) => void;
  openTask: (n: number) => void;
  /** Owner's call on an unexpected change: the shot of any device (true = intended, false = regression sent to T3). */
  markIntended: (shot: Shot, intended: boolean) => void;
  recapture: (input: { screenIds?: string[]; flowIds?: string[]; app?: string }) => void;
  fixFlow: (flow: Flow) => void;
  /** A journey flow (it takes several screens): a task rewrites it as one flow per screen, applied like any task. */
  splitFlow: (flow: Flow) => void;
  quarantine: (flow: Flow, on: boolean) => void;
  /** Sign-in accounts (owner): for flows waiting for a role's email and password (the setup's Sign-ins). */
  openAccounts: () => void;
  /** Explore pages (owner): turn an app such as "issue-1902" into a work page of its own. */
  moveToWork: (app: AppInfo) => void;
  /** Explore pages (owner): hide an app (a section) on this page for everyone, or show it again. */
  hideApp: (app: string, hidden: boolean) => void;
  /** Work pages: a screen's before and after in the version viewer. */
  compare: (screen: BoardScreen) => void;
  /** A board note (a comment on the board) at a board point, as a click in comment mode starts one. */
  startNote: (at: { x: number; y: number }) => void;
  /** Fit the whole board in view. */
  fit: () => void;
}

export interface BoardCtx extends BoardActions {
  slug: string;
  projectId: Id;
  board: Board;
  owner: boolean;
  canComment: boolean;
  /** Time travel: no comments, no drag. */
  readOnly: boolean;
  /** The page this board is (null while pages are unavailable: the working board). */
  page: Page | null;
  /** Screens may be dragged (owner; off on work pages: positions are project-wide). */
  canMove: boolean;
  /** Captures can run for this page (work pages only capture from a PR's worktree). */
  canCapture: boolean;
  /** Screens (and aliases) of the project this page does not show: hidden apps, outside a work page's scope. */
  offPage: Set<string>;
  screens: Map<string, BoardScreen>;
  apps: Map<string, AppInfo>;
  /** Pins to draw per screen id (already filtered; each card column draws its device's). */
  pins: Map<string, Comment[]>;
  /** Per screen id, the roles its card offers for the pins on them besides its ticked ones (variants.ts strayRoles). */
  strays: Map<string, string[]>;
  /** The checked devices (?devices=); null = each app's primary device. */
  devices: string[] | null;
  tasks: Record<Id, Task>;
  tasksByNumber: Map<number, Task>;
  /** Active run per flow id (owner only). */
  runsByFlow: Map<string, Run>;
  flows: Map<string, Flow>;
  /** Open comments per screen id (live). */
  openCounts: Map<string, number>;
  /** Owner: screens a design-system change reaches since their shots (the Design tab's Changed list). */
  designChanged: Set<string>;
}

export const BoardContext = createContext<BoardCtx | null>(null);

export function useBoardCtx(): BoardCtx {
  const ctx = useContext(BoardContext);
  if (!ctx) throw new Error("useBoardCtx outside the board");
  return ctx;
}
