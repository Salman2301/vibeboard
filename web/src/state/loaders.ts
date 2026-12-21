// Loaders (fetch into the store, de-duplicated per key) and actions (mutations with toasts and
// optimistic updates). Everything here is plain functions: call them from event handlers.
//
//   await loadBoard(slug)            // concurrent callers share one request
//   await createCommentOptimistic(slug, draft)
import { api, errorMessage, pageParam, type CommentDraft } from "../api";
import type { Comment, Id, PageRef, Reply, Run, Task } from "../../../src/shared/types";
import { toast } from "../ui/toast";
import { share } from "./share";
import { applyTheme } from "./theme";
import { IDLE, boardKey, getLoad, getState, keys, pageBoardKey, projectIdOf, screenKey, setLoad, setState } from "./store";

// ---------------------------------------------------------------- de-duplication

const inflight = new Map<string, Promise<unknown>>();

/** Run `fn` once per key at a time; concurrent callers get the same promise. */
export function dedupe<T>(key: string, fn: () => Promise<T>): Promise<T> {
  const hit = inflight.get(key) as Promise<T> | undefined;
  if (hit) return hit;
  const p = fn().finally(() => inflight.delete(key));
  inflight.set(key, p);
  return p;
}

/** Load `key` with `fetcher`, tracking status; `apply` writes the result into the store. */
async function load<T>(key: string, fetcher: () => Promise<T>, apply: (data: T) => void): Promise<T | null> {
  return dedupe(key, async () => {
    const prev = getLoad(key);
    setLoad(key, { status: prev.status === "ready" ? "ready" : "loading", error: null });
    try {
      const data = await fetcher();
      apply(data);
      setLoad(key, { status: "ready", error: null, at: Date.now() });
      return data;
    } catch (err) {
      setLoad(key, { status: "error", error: errorMessage(err) });
      return null;
    }
  });
}

/** Mark a key as loading-from-scratch (shows skeletons instead of stale data). */
export function invalidate(key: string): void {
  setLoad(key, { ...IDLE });
}

const isOwner = () => getState().viewer?.role === "owner";

// ---------------------------------------------------------------- global loaders

export const loadViewer = () =>
  load(keys.viewer, () => api.me(), (viewer) => setState({ viewer }));

export const loadSettings = () =>
  load(
    keys.settings,
    () => api.settings(),
    (settings) => {
      setState({ settings });
      applyTheme(settings.ui.theme);
    },
  );

export const loadProjects = () => load(keys.projects, () => api.projects(), (projects) => setState((s) => ({ projects: share(s.projects, projects) })));

export const loadT3 = () => load(keys.t3, () => api.t3Status(), (t3) => setState({ t3 }));

export const loadCatalog = () => load(keys.catalog, () => api.t3Catalog(), (catalog) => setState({ catalog }));

export const loadTables = () => load(keys.tables, () => api.tables(), (tables) => setState((s) => ({ tables: share(s.tables, tables) })));

export const loadNotifications = () => load(keys.notifications, () => api.notifications(), (notifications) => setState({ notifications }));

export const loadShare = () => load(keys.share, () => api.share(), (share) => setState({ share }));

// ---------------------------------------------------------------- per project

export const loadBoard = (slug: string, ref?: string | null) =>
  load(
    keys.board(slug, ref),
    () => api.board(slug, ref ?? undefined),
    (board) =>
      setState((s) => ({
        boards: { ...s.boards, [boardKey(slug, ref)]: share(s.boards[boardKey(slug, ref)], board) },
        git: !ref && board.git ? { ...s.git, [board.project.id]: { state: share(s.git[board.project.id]?.state, board.git), branch: s.git[board.project.id]?.branch ?? null } } : s.git,
      })),
  );

/** A page's board (explore: the page lens · work: the scope with before/after). */
export const loadPageBoard = (slug: string, page: PageRef, ref?: string | null) => {
  const key = pageParam(page);
  return load(keys.pageBoard(slug, key, ref), () => api.pageBoard(slug, page, ref ?? undefined), (board) =>
    setState((s) => ({ pageBoards: { ...s.pageBoards, [pageBoardKey(slug, key, ref)]: share(s.pageBoards[pageBoardKey(slug, key, ref)], board) } })),
  );
};

export const loadPages = (slug: string) => load(keys.pages(slug), () => api.pages(slug), (list) => setState((s) => ({ pages: { ...s.pages, [slug]: share(s.pages[slug], list) } })));

/** The project's setup (owner only). */
export const loadSetup = (slug: string) => load(keys.setup(slug), () => api.setup(slug), (setup) => setState((s) => ({ setups: { ...s.setups, [setup.projectId]: setup } })));

export const loadScreen = (slug: string, id: string) =>
  load(keys.screen(slug, id), () => api.screen(slug, id), (detail) => setState((s) => ({ screens: { ...s.screens, [screenKey(slug, id)]: detail } })));

export const loadGit = (slug: string) =>
  load(
    keys.git(slug),
    () => api.git(slug),
    (g) => {
      const id = projectIdOf(slug);
      if (id) setState((s) => ({ git: { ...s.git, [id]: share(s.git[id], g) } }));
    },
  );

function upsertMany<T extends { id: Id; projectId: Id }>(field: "comments" | "tasks" | "runs", items: T[], replaceProject?: Id | null): void {
  setState((s) => {
    const before = s[field] as unknown as Record<Id, T>;
    const next: Record<Id, T> = {};
    // What the list says as before stays the same object, and an unchanged list changes nothing.
    for (const [id, v] of Object.entries(before)) if (!replaceProject || v.projectId !== replaceProject || id.startsWith("tmp_")) next[id] = v;
    for (const it of items) next[it.id] = share(before[it.id], it);
    const ids = Object.keys(next);
    if (ids.length === Object.keys(before).length && ids.every((id) => next[id] === before[id])) return s;
    return { [field]: next } as Partial<typeof s>;
  });
}

export const loadComments = (slug: string) =>
  load(
    keys.comments(slug),
    () => api.comments(slug, { status: "all", approval: "all" }),
    (list) => upsertMany("comments", list, projectIdOf(slug) ?? list[0]?.projectId),
  );

export const loadTasks = (slug: string) =>
  load(
    keys.tasks(slug),
    () => api.tasks(slug),
    (list) => upsertMany("tasks", list, projectIdOf(slug) ?? list[0]?.projectId),
  );

export const loadTask = (id: Id) => load(keys.task(id), () => api.task(id), (t) => upsertMany("tasks", [t]));

export const loadTaskMessages = (id: Id) =>
  load(keys.messages(id), () => api.taskMessages(id), (list) => setState((s) => ({ messages: { ...s.messages, [id]: list } })));

/** Runs of a project (slug) or of every project (null). Keeps up to 100 recent. */
export const loadRuns = (slug: string | null) =>
  load(
    keys.runs(slug),
    () => (slug ? api.runs(slug, { limit: 100 }) : api.allRuns({ limit: 100 })),
    (list) => upsertMany("runs", list),
  );

// ---------------------------------------------------------------- boot and revalidation

/** First load after the viewer is known. Owner-only resources are skipped for guests. */
export async function bootData(): Promise<void> {
  const viewer = getState().viewer ?? (await loadViewer());
  if (!viewer) return;
  const tasks: Promise<unknown>[] = [loadProjects()];
  if (viewer.role === "owner") tasks.push(loadSettings(), loadT3(), loadCatalog(), loadNotifications(), loadTables(), loadRuns(null), loadShare());
  await Promise.all(tasks);
}

/** Reload everything that was loaded before (after a reconnect). */
export function revalidateAll(): void {
  const s = getState();
  const owner = s.viewer?.role === "owner";
  void loadProjects();
  if (owner) {
    void loadSettings();
    void loadT3();
    void loadCatalog();
    void loadNotifications();
    void loadTables();
    void loadShare();
  }
  for (const key of Object.keys(s.loads)) {
    if (s.loads[key].status === "idle") continue;
    const [kind, rest] = [key.slice(0, key.indexOf(":")), key.slice(key.indexOf(":") + 1)];
    if (kind === "board") {
      const [slug, ref] = rest.split("@");
      void loadBoard(slug, ref || null);
    } else if (kind === "pageBoard") {
      const [path, ref] = rest.split("@");
      const slash = path.indexOf("/");
      void loadPageBoard(path.slice(0, slash), path.slice(slash + 1), ref || null);
    } else if (kind === "pages") void loadPages(rest);
    else if (kind === "setup" && owner) void loadSetup(rest);
    else if (kind === "comments") void loadComments(rest);
    else if (kind === "tasks") void loadTasks(rest);
    else if (kind === "runs" && owner) void loadRuns(rest === "*" ? null : rest);
    else if (kind === "git" && owner) void loadGit(rest);
  }
}

// ---------------------------------------------------------------- optimistic comments

let tmpSeq = 0;

/**
 * Create a comment immediately in the store (number shown as "…"), then replace it with the
 * server's. On failure the temporary comment is removed, a toast explains why, and it rethrows. `device`: the
 * stored device of the card column it was made on, so the temporary pin shows there (the server's comment
 * derives it from the shot).
 */
export async function createCommentOptimistic(slug: string, draft: CommentDraft, device: string | null = null): Promise<Comment> {
  const s = getState();
  const projectId = projectIdOf(slug);
  const viewer = s.viewer;
  const tmpId = `tmp_${++tmpSeq}`;
  if (projectId && viewer) {
    const temp: Comment = {
      id: tmpId,
      projectId,
      number: 0,
      screenId: draft.screenId ?? null,
      shotId: draft.shotId ?? null,
      // The server derives it from the shot the pin lands on.
      device: draft.screenId ? device : null,
      x: draft.x,
      y: draft.y,
      // The server builds the element target from the map; the pin shows without it until then.
      target: null,
      text: draft.text,
      author: { kind: viewer.role === "owner" ? "owner" : "guest", name: viewer.name, guestId: viewer.guestId ?? undefined },
      approval: viewer.role === "owner" ? "approved" : "pending",
      status: "open",
      annotations: draft.annotations ?? [],
      attachments: [],
      replies: [],
      taskIds: [],
      createdAt: new Date().toISOString(),
      updatedAt: new Date().toISOString(),
      resolvedAt: null,
      resolvedBy: null,
    };
    setState((st) => ({ comments: { ...st.comments, [tmpId]: temp } }));
  }
  try {
    const real = await api.createComment(slug, draft);
    setState((st) => {
      const next = { ...st.comments };
      delete next[tmpId];
      next[real.id] = real;
      return { comments: next };
    });
    return real;
  } catch (err) {
    setState((st) => {
      const next = { ...st.comments };
      delete next[tmpId];
      return { comments: next };
    });
    toast.error("Couldn't post the comment", err);
    throw err;
  }
}

/** Append a reply right away; replaced by the server's reply (or rolled back on failure). */
export async function replyOptimistic(slug: string, commentId: Id, text: string): Promise<Reply> {
  const s = getState();
  const viewer = s.viewer;
  const tmpId = `tmp_${++tmpSeq}`;
  const patchComment = (fn: (c: Comment) => Comment) =>
    setState((st) => {
      const c = st.comments[commentId];
      return c ? { comments: { ...st.comments, [commentId]: fn(c) } } : {};
    });
  if (viewer) {
    const temp: Reply = {
      id: tmpId,
      commentId,
      author: { kind: viewer.role === "owner" ? "owner" : "guest", name: viewer.name, guestId: viewer.guestId ?? undefined },
      text,
      approval: viewer.role === "owner" ? "approved" : "pending",
      createdAt: new Date().toISOString(),
      forwardedAt: null,
    };
    patchComment((c) => ({ ...c, replies: [...c.replies, temp] }));
  }
  try {
    const real = await api.reply(slug, commentId, text);
    patchComment((c) => ({ ...c, replies: c.replies.some((r) => r.id === real.id) ? c.replies.filter((r) => r.id !== tmpId) : c.replies.map((r) => (r.id === tmpId ? real : r)) }));
    return real;
  } catch (err) {
    patchComment((c) => ({ ...c, replies: c.replies.filter((r) => r.id !== tmpId) }));
    toast.error("Couldn't send the reply", err);
    throw err;
  }
}

// ---------------------------------------------------------------- store writers (used by actions and live events)

export function upsertComment(c: Comment): void {
  setState((s) => ({ comments: { ...s.comments, [c.id]: share(s.comments[c.id], c) } }));
}
export function removeComment(id: Id): void {
  setState((s) => {
    if (!s.comments[id]) return {};
    const next = { ...s.comments };
    delete next[id];
    return { comments: next };
  });
}
export function upsertTask(t: Task): void {
  setState((s) => ({ tasks: { ...s.tasks, [t.id]: share(s.tasks[t.id], t) } }));
}
export function removeTask(id: Id): void {
  setState((s) => {
    if (!s.tasks[id]) return {};
    const next = { ...s.tasks };
    delete next[id];
    return { tasks: next };
  });
}
export function upsertRun(r: Run): void {
  setState((s) => ({ runs: { ...s.runs, [r.id]: share(s.runs[r.id], r) } }));
}

// ---------------------------------------------------------------- generic action helper

/**
 * Run a mutation with error toasts: `await action(() => api.discardTask(id), { success: "Discarded" })`.
 * Returns the result, or null when it failed (the toast already explained why).
 */
export async function action<T>(fn: () => Promise<T>, opts: { success?: string; error?: string } = {}): Promise<T | null> {
  try {
    const res = await fn();
    if (opts.success) toast.success(opts.success);
    return res;
  } catch (err) {
    toast.error(opts.error ?? "That didn't work", err);
    return null;
  }
}

/** Mark notifications read (optimistic). */
export async function markNotificationsRead(ids: Id[] | "all"): Promise<void> {
  const at = new Date().toISOString();
  setState((s) => ({ notifications: s.notifications?.map((n) => ((ids === "all" || ids.includes(n.id)) && !n.readAt ? { ...n, readAt: at } : n)) ?? null }));
  try {
    await api.markNotificationsRead(ids);
  } catch {
    void loadNotifications();
  }
}

export { isOwner };
