// The app store (zustand). Normalized caches:
//   global:      viewer, settings, projects, t3 status, catalog, tables view, notifications, share
//   per project: boards (by slug + ref), page boards (by slug + page + ref), pages, git, setup
//   by id:       comments, tasks, runs (each carries its projectId), task messages
// Load state lives next to each cache in `loads` (keyed strings, see keys below).
// Components never write here directly: use the actions in loaders.ts and the hooks in hooks.ts.
import { create } from "zustand";
import type { ConnectionState } from "../api/events";
import type {
  AppNotification,
  Board,
  BranchInfo,
  Comment,
  GitState,
  Id,
  ModelCatalog,
  Page,
  ProjectSetup,
  ProjectSummary,
  Run,
  Settings,
  ScreenDetail,
  ShareStatus,
  T3Status,
  TablesView,
  Task,
  ThreadMessage,
  Viewer,
} from "../../../src/shared/types";

export type LoadStatus = "idle" | "loading" | "ready" | "error";

export interface LoadState {
  status: LoadStatus;
  error: string | null;
  /** ms timestamp of the last successful load. */
  at: number;
}

export const IDLE: LoadState = { status: "idle", error: null, at: 0 };

export type { ScreenDetail };

export interface AppState {
  /** Live events connection. */
  connection: ConnectionState;
  viewer: Viewer | null;
  settings: Settings | null;
  projects: ProjectSummary[] | null;
  t3: T3Status | null;
  catalog: ModelCatalog | null;
  tables: TablesView | null;
  notifications: AppNotification[] | null;
  share: ShareStatus | null;
  /** key: boardKey(slug, ref) */
  boards: Record<string, Board>;
  /** key: pageBoardKey(slug, page, ref); page as pageParam writes it (id or "<kind>:<slug>"). */
  pageBoards: Record<string, Board>;
  /** project slug → its pages, in nav order */
  pages: Record<string, Page[]>;
  /** projectId → project setup (owner only) */
  setups: Record<Id, ProjectSetup>;
  /** key: screenKey(slug, id) */
  screens: Record<string, ScreenDetail>;
  /** projectId → git state + branch info */
  git: Record<Id, { state: GitState; branch: BranchInfo | null }>;
  comments: Record<Id, Comment>;
  tasks: Record<Id, Task>;
  runs: Record<Id, Run>;
  messages: Record<Id, ThreadMessage[]>;
  /** Load state per resource key (see keys). */
  loads: Record<string, LoadState>;
  /** The theme in effect (settings.ui.theme for owners, local for guests). */
  theme: Settings["ui"]["theme"];
}

const savedTheme = (): Settings["ui"]["theme"] => {
  try {
    const t = localStorage.getItem("vibeboard:theme");
    return t === "light" || t === "dark" || t === "system" ? t : "system";
  } catch {
    return "system";
  }
};

export const initialState = (): AppState => ({
  connection: "connecting",
  viewer: null,
  settings: null,
  projects: null,
  t3: null,
  catalog: null,
  tables: null,
  notifications: null,
  share: null,
  boards: {},
  pageBoards: {},
  pages: {},
  setups: {},
  screens: {},
  git: {},
  comments: {},
  tasks: {},
  runs: {},
  messages: {},
  loads: {},
  theme: savedTheme(),
});

export const useAppStore = create<AppState>()(() => initialState());

/** Shorthand for imperative reads outside React. */
export const getState = useAppStore.getState;
export const setState = useAppStore.setState;

// ---------------------------------------------------------------- keys

export const keys = {
  viewer: "viewer",
  settings: "settings",
  projects: "projects",
  t3: "t3",
  catalog: "catalog",
  tables: "tables",
  notifications: "notifications",
  share: "share",
  board: (slug: string, ref?: string | null) => `board:${slug}${ref ? `@${ref}` : ""}`,
  pageBoard: (slug: string, page: string, ref?: string | null) => `pageBoard:${pageBoardKey(slug, page, ref)}`,
  pages: (slug: string) => `pages:${slug}`,
  setup: (slug: string) => `setup:${slug}`,
  screen: (slug: string, id: string) => `screen:${slug}:${id}`,
  git: (slug: string) => `git:${slug}`,
  comments: (slug: string) => `comments:${slug}`,
  tasks: (slug: string) => `tasks:${slug}`,
  task: (id: Id) => `task:${id}`,
  messages: (id: Id) => `messages:${id}`,
  /** runs of one project, or "*" for all projects */
  runs: (slug: string | null) => `runs:${slug ?? "*"}`,
};

export const boardKey = (slug: string, ref?: string | null): string => `${slug}${ref ? `@${ref}` : ""}`;
export const pageBoardKey = (slug: string, page: string, ref?: string | null): string => `${slug}/${page}${ref ? `@${ref}` : ""}`;
export const screenKey = (slug: string, id: string): string => `${slug}:${id}`;

export function setLoad(key: string, patch: Partial<LoadState>): void {
  setState((s) => ({ loads: { ...s.loads, [key]: { ...(s.loads[key] ?? IDLE), ...patch } } }));
}

export function getLoad(key: string): LoadState {
  return getState().loads[key] ?? IDLE;
}

// ---------------------------------------------------------------- project ids ↔ slugs

/** Any loaded board of a project: its working board, else one of its page boards. */
export function anyBoardOf(s: AppState, slug: string): Board | null {
  if (s.boards[slug]) return s.boards[slug];
  for (const [key, b] of Object.entries(s.pageBoards)) if (key.startsWith(`${slug}/`)) return b;
  return null;
}

/** The project id of a slug, from the projects list or a loaded board. */
export function projectIdOf(slug: string): Id | null {
  const s = getState();
  const p = s.projects?.find((x) => x.slug === slug);
  if (p) return p.id;
  return anyBoardOf(s, slug)?.project.id ?? null;
}

/** The slug of a project id. */
export function slugOf(projectId: Id): string | null {
  const s = getState();
  const p = s.projects?.find((x) => x.id === projectId);
  if (p) return p.slug;
  for (const b of [...Object.values(s.boards), ...Object.values(s.pageBoards)]) if (b.project.id === projectId) return b.project.slug;
  return null;
}
