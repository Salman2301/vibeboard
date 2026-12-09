// Data for the work-page UI: one-off fetches (PR, issue, git, files: loaded when a panel opens, not
// kept in the store), the page's tasks, and the editors T3 can open files in.
import { useEffect, useMemo, useRef, useState } from "react";
import { create } from "zustand";
import type { Board, Page, PageGitAction, PageGitInfo, Task, TaskState } from "../../../src/shared/types";
import { ApiError, api, errorMessage } from "../api";
import { readLocal, writeLocal } from "../board/model";
import { action, getState, loadPageBoard, loadPages, useBoard, usePageBoard, usePages, useTasks } from "../state";

export interface Fetched<T> {
  data: T | null;
  error: string | null;
  /** The API's error code ("no_head", "gh_missing"…), when it gave one. */
  code: string | null;
  /** First load (no data and no error yet). */
  loading: boolean;
  reload: () => void;
  /** Replace the data (an action answered with the new state). */
  set: (data: T) => void;
}

/** Run `load` on mount and whenever `deps` change; null = disabled. */
export function useFetch<T>(load: (() => Promise<T>) | null, deps: readonly unknown[]): Fetched<T> {
  const [st, setSt] = useState<{ data: T | null; error: string | null; code: string | null; n: number }>({ data: null, error: null, code: null, n: 0 });
  const ref = useRef(load);
  ref.current = load;
  const enabled = !!load;
  useEffect(() => {
    const fn = ref.current;
    if (!fn) return;
    let alive = true;
    setSt((s) => ({ ...s, error: null, code: null }));
    fn().then(
      (data) => alive && setSt((s) => ({ ...s, data, error: null, code: null })),
      (err: unknown) => alive && setSt((s) => ({ ...s, error: errorMessage(err), code: err instanceof ApiError ? (err.code ?? null) : null })),
    );
    return () => {
      alive = false;
    };
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [enabled, st.n, ...deps]);
  return {
    data: st.data,
    error: st.error,
    code: st.code,
    loading: enabled && st.data === null && st.error === null,
    reload: () => setSt((s) => ({ ...s, n: s.n + 1 })),
    set: (data) => setSt((s) => ({ ...s, data, error: null, code: null })),
  };
}

/** A task whose work is over: nothing more happens on its thread. */
const ENDED: readonly TaskState[] = ["applied", "discarded", "pr-open"];

export interface PageTasks {
  /** Attached tasks, oldest first. */
  tasks: Task[];
  /** The newest task still in progress (its thread can still be talked to); null = none. */
  live: Task | null;
  /** The newest task, live or not. */
  latest: Task | null;
}

/** The tasks of a work page: `page.taskIds`, plus tasks launched for it that the page has not listed yet. */
export function usePageTasks(slug: string, page: Page): PageTasks {
  const all = useTasks(slug).data;
  return useMemo(() => {
    const ids = new Set(page.taskIds);
    const tasks = (all ?? []).filter((t) => ids.has(t.id) || t.pageId === page.id).sort((a, b) => a.number - b.number);
    const live = [...tasks].reverse().find((t) => !ENDED.includes(t.state)) ?? null;
    return { tasks, live, latest: tasks.at(-1) ?? null };
  }, [all, page.id, page.taskIds]);
}

// ---------------------------------------------------------------- git

/**
 * The page's git state (PageGitInfo), shared by the branch chip, the Git panel and the banner so one
 * fetch serves them all. Every git action answers with the fresh state, which replaces it here.
 */
const useGitStore = create<{ byPage: Record<string, { info: PageGitInfo | null; error: string | null }> }>(() => ({ byPage: {} }));
const gitLoads = new Map<string, Promise<void>>();

function setGit(pageId: string, patch: { info?: PageGitInfo | null; error?: string | null }): void {
  useGitStore.setState((s) => {
    const cur = s.byPage[pageId] ?? { info: null, error: null };
    return { byPage: { ...s.byPage, [pageId]: { ...cur, ...patch } } };
  });
}

export function loadPageGit(slug: string, pageId: string): Promise<void> {
  const running = gitLoads.get(pageId);
  if (running) return running;
  const p = api
    .pageGit(slug, pageId)
    .then(
      (info) => setGit(pageId, { info, error: null }),
      (err: unknown) => setGit(pageId, { error: errorMessage(err) }),
    )
    .finally(() => gitLoads.delete(pageId));
  gitLoads.set(pageId, p);
  return p;
}

export interface PageGit {
  info: PageGitInfo | null;
  error: string | null;
  reload: () => void;
  /** Run a git action; the answer (the new state) replaces the shared one. Null when it failed (toasted). */
  run: (what: PageGitAction, opts?: { success?: string }) => Promise<PageGitInfo | null>;
}

/**
 * The page's git state; reloaded when `revision` changes (the page or its live task moved on). Owner
 * only: pass enabled=false for guests.
 */
export function usePageGit(slug: string, page: Page, revision: unknown = null, enabled = true): PageGit {
  const entry = useGitStore((s) => s.byPage[page.id]);
  useEffect(() => {
    if (enabled) void loadPageGit(slug, page.id);
  }, [slug, page.id, enabled, revision]);
  return {
    info: entry?.info ?? null,
    error: entry?.info ? null : (entry?.error ?? null),
    reload: () => void loadPageGit(slug, page.id),
    run: async (what, opts = {}) => {
      const info = await action(() => api.pageGitAction(slug, page.id, what), { success: opts.success, error: GIT_ACTION_ERROR[what] });
      if (info) setGit(page.id, { info, error: null });
      return info;
    },
  };
}

const GIT_ACTION_ERROR: Record<PageGitAction, string> = {
  fetch: "Couldn't fetch",
  update: "Couldn't update",
  stash: "Couldn't stash",
  unstash: "Couldn't restore the stash",
  "ff-base": "Couldn't fast-forward",
};

// ---------------------------------------------------------------- the base board

/**
 * The page a work page's "before" comes from: its base page, else the project's base page. Its board
 * (all sections, lanes and screens) is what the scope editor picks from.
 */
export function useBaseBoard(slug: string, page: Page): { board: Board | null; error: string | null; reload: () => void } {
  const pages = usePages(slug).data;
  const basePage = page.basePageId ? (pages?.find((p) => p.id === page.basePageId) ?? null) : null;
  // A non-base environment page has its own board; the base page is the main checkout's working board,
  // read whole (an app moved to a work page is hidden on explore pages, yet it is this page's scope).
  const env = basePage && !basePage.base ? basePage.id : null;
  const own = usePageBoard(env ? slug : null, env);
  const working = useBoard(env ? null : slug);
  const res = env ? own : working;
  return { board: res.data ?? null, error: res.data ? null : res.error, reload: res.reload };
}

/** After the page changed (scope saved): refetch the page list and the loaded boards of the project's pages. */
export function reloadPages(slug: string): void {
  void loadPages(slug);
  for (const key of Object.keys(getState().pageBoards)) {
    if (!key.startsWith(`${slug}/`)) continue;
    const [pageKey, ref] = key.slice(slug.length + 1).split("@");
    void loadPageBoard(slug, pageKey, ref || null);
  }
}

// ---------------------------------------------------------------- open in editor

/** T3's "reveal in the file manager" target; listed with the editors when T3 supports it. */
const FILE_MANAGER = "file-manager";
const EDITOR_KEY = "vibeboard:editor";

const EDITOR_LABELS: Record<string, string> = {
  cursor: "Cursor",
  vscode: "VS Code",
  "vscode-insiders": "VS Code Insiders",
  vscodium: "VSCodium",
  zed: "Zed",
  windsurf: "Windsurf",
  idea: "IntelliJ IDEA",
  webstorm: "WebStorm",
  sublime: "Sublime Text",
  xcode: "Xcode",
};

export function editorLabel(id: string): string {
  return EDITOR_LABELS[id] ?? id.replace(/(^|[-_])(\w)/g, (_m, sep: string, c: string) => (sep ? " " : "") + c.toUpperCase());
}

let editorsOnce: Promise<string[]> | null = null;

export interface Editors {
  /** Editors T3 can open files in; null while loading, [] when T3 lists none (offline, or none installed). */
  list: string[] | null;
  /** The one "Open in editor" uses (the last picked, else T3's first). */
  current: string | null;
  pick: (id: string) => void;
  canReveal: boolean;
  /** Open a file of the page's checkout at a line (or reveal it in the file manager). */
  open: (path: string, opts?: { line?: number; reveal?: boolean }) => Promise<void>;
}

export function useEditors(slug: string, page: Page): Editors {
  const [all, setAll] = useState<string[] | null>(null);
  const [chosen, setChosen] = useState<string | null>(() => readLocal<string | null>(EDITOR_KEY, null));
  useEffect(() => {
    let alive = true;
    editorsOnce ??= api.editors().then(
      (r) => r.editors,
      () => {
        editorsOnce = null;
        return [];
      },
    );
    void editorsOnce.then((l) => alive && setAll(l));
    return () => {
      alive = false;
    };
  }, []);
  const list = all?.filter((e) => e !== FILE_MANAGER) ?? null;
  const current = list ? (chosen && list.includes(chosen) ? chosen : (list[0] ?? null)) : chosen;
  return {
    list,
    current,
    pick: (id) => {
      setChosen(id);
      writeLocal(EDITOR_KEY, id);
    },
    canReveal: !!all?.includes(FILE_MANAGER),
    open: async (path, opts = {}) => {
      const editor = opts.reveal ? undefined : (current ?? undefined);
      await action(() => api.openInEditor(slug, { page: page.id, path, line: opts.line, reveal: opts.reveal, editor }), {
        error: opts.reveal ? "Couldn't reveal the file" : "Couldn't open the file",
      });
    },
  };
}

// ---------------------------------------------------------------- text

/** A GitHub body as a short plain-text excerpt (never rendered as HTML). */
export function excerpt(body: string, max = 700): string {
  const text = body
    .replace(/<!--[\s\S]*?-->/g, "")
    .replace(/\r\n/g, "\n")
    .replace(/\n{3,}/g, "\n\n")
    .trim();
  if (text.length <= max) return text;
  const cut = text.slice(0, max);
  const at = cut.lastIndexOf(" ");
  return `${(at > max * 0.6 ? cut.slice(0, at) : cut).trimEnd()}…`;
}

/** A path for a `direction: rtl` box (ellipsis on the left): marks keep its slashes where they belong. */
export function ltr(path: string): string {
  return `\u200e${path}\u200e`;
}

export function basename(path: string): string {
  return path.slice(path.lastIndexOf("/") + 1) || path;
}

export function dirname(path: string): string {
  const i = path.lastIndexOf("/");
  return i < 0 ? "" : path.slice(0, i + 1);
}
