// React hooks over the store. Each data hook loads on first use (de-duplicated), stays live
// through the event reducer, and returns a Resource:
//   { data, status: "idle"|"loading"|"ready"|"error", error, loading (first load), reload() }
import { useEffect, useMemo, useRef } from "react";
import { pageParam } from "../api";
import type { AppNotification, Board, Comment, Id, ModelCatalog, Page, PageRef, ProjectSetup, ProjectSummary, Run, ShareStatus, T3Status, TablesView, Task, ThreadMessage, Viewer, Settings, Approval } from "../../../src/shared/types";
import { ACTIVE_RUN_STATUSES } from "../../../src/shared/types";
import {
  loadBoard,
  loadCatalog,
  loadComments,
  loadGit,
  loadNotifications,
  loadPageBoard,
  loadPages,
  loadProjects,
  loadRuns,
  loadScreen,
  loadSettings,
  loadSetup,
  loadShare,
  loadT3,
  loadTables,
  loadTask,
  loadTaskMessages,
  loadTasks,
} from "./loaders";
import { IDLE, anyBoardOf, boardKey, getLoad, keys, pageBoardKey, screenKey, useAppStore, type AppState, type LoadState, type LoadStatus, type ScreenDetail } from "./store";

export interface Resource<T> {
  data: T | null;
  status: LoadStatus;
  error: string | null;
  /** True only for the first load (no data yet): show skeletons. */
  loading: boolean;
  reload: () => void;
}

function useLoadState(key: string | null): LoadState {
  return useAppStore((s) => (key ? s.loads[key] : undefined)) ?? IDLE;
}

/** Load `key` once when first used (and again after an error when the key changes). */
function useEnsure(key: string | null, loader: () => unknown, enabled = true): void {
  const ref = useRef(loader);
  ref.current = loader;
  useEffect(() => {
    if (!key || !enabled) return;
    const st = getLoad(key).status;
    if (st === "idle" || st === "error") void ref.current();
  }, [key, enabled]);
}

function resource<T>(data: T | null, ls: LoadState, reload: () => unknown): Resource<T> {
  return { data, status: ls.status, error: ls.error, loading: data === null && ls.status !== "error", reload: () => void reload() };
}

const useIsOwner = (): boolean => useAppStore((s) => s.viewer?.role === "owner");

/** The project id of a slug (from the projects list or a loaded board). */
export function useProjectId(slug: string | null | undefined): Id | null {
  return useAppStore((s) => (slug ? (s.projects?.find((p) => p.slug === slug)?.id ?? anyBoardOf(s, slug)?.project.id ?? null) : null));
}

// ---------------------------------------------------------------- global

export function useViewer(): Viewer | null {
  return useAppStore((s) => s.viewer);
}

export function useConnection(): AppState["connection"] {
  return useAppStore((s) => s.connection);
}

export function useSettings(): Resource<Settings> {
  const owner = useIsOwner();
  const data = useAppStore((s) => s.settings);
  useEnsure(keys.settings, loadSettings, owner);
  return resource(data, useLoadState(keys.settings), loadSettings);
}

export function useProjects(): Resource<ProjectSummary[]> {
  const data = useAppStore((s) => s.projects);
  useEnsure(keys.projects, loadProjects);
  return resource(data, useLoadState(keys.projects), loadProjects);
}

export function useProject(slug: string | null | undefined): Resource<ProjectSummary> {
  const all = useProjects();
  const data = useMemo(() => (slug ? (all.data?.find((p) => p.slug === slug) ?? null) : null), [all.data, slug]);
  const notFound = all.status === "ready" && slug && !data;
  return { ...all, data, status: notFound ? "error" : all.status, error: notFound ? `No project "${slug}"` : all.error, loading: all.loading };
}

export function useT3(): Resource<T3Status> {
  const owner = useIsOwner();
  const data = useAppStore((s) => s.t3);
  useEnsure(keys.t3, loadT3, owner);
  return resource(data, useLoadState(keys.t3), loadT3);
}

export function useCatalog(): ModelCatalog | null {
  const owner = useIsOwner();
  const data = useAppStore((s) => s.catalog);
  useEnsure(keys.catalog, loadCatalog, owner);
  return data;
}

export function useTables(): Resource<TablesView> {
  const owner = useIsOwner();
  const data = useAppStore((s) => s.tables);
  useEnsure(keys.tables, loadTables, owner);
  return resource(data, useLoadState(keys.tables), loadTables);
}

export function useNotifications(): Resource<AppNotification[]> & { unread: number } {
  const owner = useIsOwner();
  const data = useAppStore((s) => s.notifications);
  useEnsure(keys.notifications, loadNotifications, owner);
  const unread = useMemo(() => (data ?? []).filter((n) => !n.readAt).length, [data]);
  return { ...resource(data, useLoadState(keys.notifications), loadNotifications), unread };
}

export function useShare(): Resource<ShareStatus> {
  const owner = useIsOwner();
  const data = useAppStore((s) => s.share);
  useEnsure(keys.share, loadShare, owner);
  return resource(data, useLoadState(keys.share), loadShare);
}

// ---------------------------------------------------------------- per project

/** The board of a project: the working tree, or a ref (time travel). */
export function useBoard(slug: string | null | undefined, ref?: string | null): Resource<Board> {
  const k = slug ? keys.board(slug, ref) : null;
  const data = useAppStore((s) => (slug ? (s.boards[boardKey(slug, ref)] ?? null) : null));
  useEnsure(k, () => slug && loadBoard(slug, ref));
  return resource(data, useLoadState(k), () => slug && loadBoard(slug, ref));
}

/** The pages of a project (explore and work boards), in nav order. */
export function usePages(slug: string | null | undefined): Resource<Page[]> {
  const k = slug ? keys.pages(slug) : null;
  const data = useAppStore((s) => (slug ? (s.pages[slug] ?? null) : null));
  useEnsure(k, () => slug && loadPages(slug));
  return resource(data, useLoadState(k), () => slug && loadPages(slug));
}

/** A page's board: by id, or by kind and slug (the route's); a ref is time travel. */
export function usePageBoard(slug: string | null | undefined, page: PageRef | null | undefined, ref?: string | null): Resource<Board> {
  const key = page ? pageParam(page) : null;
  const k = slug && key ? keys.pageBoard(slug, key, ref) : null;
  const data = useAppStore((s) => (slug && key ? (s.pageBoards[pageBoardKey(slug, key, ref)] ?? null) : null));
  useEnsure(k, () => slug && key && loadPageBoard(slug, key, ref));
  return resource(data, useLoadState(k), () => slug && key && loadPageBoard(slug, key, ref));
}

/** The project's setup (owner only). */
export function useSetup(slug: string | null | undefined): Resource<ProjectSetup> {
  const owner = useIsOwner();
  const id = useProjectId(slug);
  const k = slug ? keys.setup(slug) : null;
  const data = useAppStore((s) => (id ? (s.setups[id] ?? null) : null));
  useEnsure(k, () => slug && loadSetup(slug), owner);
  return resource(data, useLoadState(k), () => slug && loadSetup(slug));
}

/** One screen with its version history (Shot[]). */
export function useScreen(slug: string | null | undefined, id: string | null | undefined): Resource<ScreenDetail> {
  const k = slug && id ? keys.screen(slug, id) : null;
  const data = useAppStore((s) => (slug && id ? (s.screens[screenKey(slug, id)] ?? null) : null));
  useEnsure(k, () => slug && id && loadScreen(slug, id));
  return resource(data, useLoadState(k), () => slug && id && loadScreen(slug, id));
}

export function useGit(slug: string | null | undefined): Resource<AppState["git"][string]> {
  const owner = useIsOwner();
  const id = useProjectId(slug);
  const k = slug ? keys.git(slug) : null;
  const data = useAppStore((s) => (id ? (s.git[id] ?? null) : null));
  useEnsure(k, () => slug && loadGit(slug), owner && !!id);
  return resource(data, useLoadState(k), () => slug && loadGit(slug));
}

export interface CommentFilter {
  status?: "open" | "resolved" | "all";
  approval?: Approval | "all";
  /** Only comments on this screen; null = only board notes. */
  screen?: string | null;
}

/** Comments of a project, newest first (optimistic ones included). */
export function useComments(slug: string | null | undefined, filter: CommentFilter = {}): Resource<Comment[]> {
  const pid = useProjectId(slug);
  const k = slug ? keys.comments(slug) : null;
  const all = useAppStore((s) => s.comments);
  const ls = useLoadState(k);
  useEnsure(k, () => slug && loadComments(slug), !!pid);
  const { status = "all", approval = "all", screen } = filter;
  const data = useMemo(() => {
    if (!pid || ls.at === 0) return null;
    return Object.values(all)
      .filter((c) => c.projectId === pid)
      .filter((c) => status === "all" || c.status === status)
      .filter((c) => approval === "all" || c.approval === approval)
      .filter((c) => screen === undefined || c.screenId === screen)
      .sort((a, b) => (a.number === 0 ? -1 : b.number === 0 ? 1 : b.number - a.number));
  }, [all, pid, ls.at, status, approval, screen]);
  return resource(data, ls, () => slug && loadComments(slug));
}

/** Tasks of a project, newest first. */
export function useTasks(slug: string | null | undefined): Resource<Task[]> {
  const pid = useProjectId(slug);
  const k = slug ? keys.tasks(slug) : null;
  const all = useAppStore((s) => s.tasks);
  const ls = useLoadState(k);
  useEnsure(k, () => slug && loadTasks(slug), !!pid);
  const data = useMemo(() => {
    if (!pid || ls.at === 0) return null;
    return Object.values(all)
      .filter((t) => t.projectId === pid)
      .sort((a, b) => b.number - a.number);
  }, [all, pid, ls.at]);
  return resource(data, ls, () => slug && loadTasks(slug));
}

/** One task by id. */
export function useTask(id: Id | null | undefined): Resource<Task> {
  const k = id ? keys.task(id) : null;
  const data = useAppStore((s) => (id ? (s.tasks[id] ?? null) : null));
  const ls = useLoadState(k);
  useEnsure(k, () => id && loadTask(id), !!id && !data);
  return resource(data, data ? { ...ls, status: "ready" } : ls, () => id && loadTask(id));
}

/** One task by its per-project number (#12). */
export function useTaskByNumber(slug: string | null | undefined, n: number | null | undefined): Resource<Task> {
  const tasks = useTasks(slug);
  const data = useMemo(() => tasks.data?.find((t) => t.number === n) ?? null, [tasks.data, n]);
  const missing = tasks.status === "ready" && n != null && !data;
  return { ...tasks, data, status: missing ? "error" : tasks.status, error: missing ? `No task #${n}` : tasks.error };
}

/** The T3 thread messages of a task (streamed live while it is open). */
export function useTaskMessages(id: Id | null | undefined): Resource<ThreadMessage[]> {
  const owner = useIsOwner();
  const k = id ? keys.messages(id) : null;
  const data = useAppStore((s) => (id ? (s.messages[id] ?? null) : null));
  useEnsure(k, () => id && loadTaskMessages(id), owner);
  return resource(data, useLoadState(k), () => id && loadTaskMessages(id));
}

export interface RunFilter {
  active?: boolean;
  flow?: string;
  task?: Id;
  limit?: number;
}

/** Runs of a project (slug) or of all projects (null), newest first. */
export function useRuns(slug: string | null, filter: RunFilter = {}): Resource<Run[]> {
  const owner = useIsOwner();
  const pid = useProjectId(slug);
  const k = keys.runs(slug);
  const all = useAppStore((s) => s.runs);
  const ls = useLoadState(k);
  useEnsure(k, () => loadRuns(slug), owner && (slug === null || !!pid));
  const { active, flow, task, limit } = filter;
  const data = useMemo(() => {
    if (ls.at === 0) return null;
    let list = Object.values(all).filter((r) => (slug === null ? true : r.projectId === pid));
    if (active !== undefined) list = list.filter((r) => ACTIVE_RUN_STATUSES.includes(r.status) === active);
    if (flow) list = list.filter((r) => r.flowIds.includes(flow));
    if (task) list = list.filter((r) => r.taskId === task);
    list.sort((a, b) => (a.queuedAt < b.queuedAt ? 1 : -1));
    return limit ? list.slice(0, limit) : list;
  }, [all, slug, pid, ls.at, active, flow, task, limit]);
  return resource(data, ls, () => loadRuns(slug));
}

/**
 * Active runs on every project (for the top bar indicator, the rail ring, the activity popover and the run counts).
 * A warm-up's device held at a warm screen (trigger "warm") is not work going on: left out.
 */
export function useActiveRuns(): Run[] {
  const r = useRuns(null, { active: true });
  return useMemo(() => (r.data ?? []).filter((run) => run.trigger !== "warm"), [r.data]);
}
