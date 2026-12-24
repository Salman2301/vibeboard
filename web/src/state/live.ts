// Live updates: connect to /api/events  and apply every VibeBoardEvent to the store.
//   const stop = startLive();   // App does this once
import { connectEvents } from "../api/events";
import type { AppNotification, Comment, Id, VibeBoardEvent } from "../../../src/shared/types";
import { navigate } from "../router";
import { toast, type ToastTone } from "../ui/toast";
import { bootData, loadBoard, loadPageBoard, loadPages, loadProjects, removeComment, removeTask, revalidateAll, upsertComment, upsertRun, upsertTask } from "./loaders";
import { boardKey, getState, initialState, setState, slugOf } from "./store";
import { toastsHere } from "./notify-scope";
import { applyTheme } from "./theme";
import { refreshBoardItemsOf, refreshDesignOf } from "../board/itemsStore";
import { designChanged } from "../design/sync";

// ---------------------------------------------------------------- debounce per key

const timers = new Map<string, ReturnType<typeof setTimeout>>();
function debounce(key: string, ms: number, fn: () => void): void {
  const t = timers.get(key);
  if (t) clearTimeout(t);
  timers.set(
    key,
    setTimeout(() => {
      timers.delete(key);
      fn();
    }, ms),
  );
}

const refreshProjects = () => debounce("projects", 700, () => void loadProjects());

/** Refetch the working-lens board of a project (if loaded), debounced. */
function refreshBoard(projectId: Id): void {
  debounce(`board:${projectId}`, 300, () => {
    const slug = slugOf(projectId);
    if (!slug) return;
    if (getState().boards[boardKey(slug)]) void loadBoard(slug);
  });
}

/** Refetch every loaded page board of a project (key "<slug>/<page>@<ref>"), debounced. */
function refreshPageBoards(projectId: Id): void {
  debounce(`pageBoards:${projectId}`, 300, () => {
    const slug = slugOf(projectId);
    if (!slug) return;
    for (const key of Object.keys(getState().pageBoards)) {
      if (!key.startsWith(`${slug}/`)) continue;
      const rest = key.slice(slug.length + 1);
      const at = rest.indexOf("@");
      const page = at >= 0 ? rest.slice(0, at) : rest;
      const ref = at >= 0 ? rest.slice(at + 1) : "";
      void loadPageBoard(slug, page, ref || null);
    }
  });
}

/**
 * Refetch every loaded board of a project (the working lens and its pages), debounced: after an edit whose
 * board.changed event may come late or not at all (a screen's roles).
 */
export function refreshBoardsOf(projectId: Id): void {
  refreshBoard(projectId);
  refreshPageBoards(projectId);
}

/** Refetch the page list of a project (if loaded), debounced. */
function refreshPages(projectId: Id): void {
  debounce(`pages:${projectId}`, 300, () => {
    const slug = slugOf(projectId);
    if (slug && getState().pages[slug]) void loadPages(slug);
  });
}

// ---------------------------------------------------------------- notifications

const KIND_TONE: Record<AppNotification["kind"], ToastTone> = {
  iteration: "try",
  "run-failed": "error",
  "guest-comment": "warning",
  "needs-you": "warning",
  "unexpected-change": "warning",
  applied: "success",
  pr: "agent",
  "task-failed": "error",
};

function showNotification(n: AppNotification): void {
  // Another project's news stays in the Inbox instead of popping up over this project's board.
  if (!toastsHere(n.projectId ? slugOf(n.projectId) : null, window.location.pathname)) return;
  toast({ title: n.title, body: n.body, tone: KIND_TONE[n.kind], action: n.link ? { label: "Open", onClick: () => navigate(n.link) } : undefined, duration: 7000 });
  const s = getState();
  if (!s.settings?.notifications.browser || typeof Notification === "undefined" || Notification.permission !== "granted" || !document.hidden) return;
  try {
    const bn = new Notification(n.title, { body: n.body, icon: "/favicon-32.png", tag: n.id });
    bn.onclick = () => {
      window.focus();
      if (n.link) navigate(n.link);
      bn.close();
    };
  } catch {
    /* some browsers only allow notifications from a service worker */
  }
}

// ---------------------------------------------------------------- the reducer

/** For guests, drop comments they may not see (defensive: the server filters too). */
function visibleToViewer(c: Comment): boolean {
  const v = getState().viewer;
  if (!v || v.role === "owner") return true;
  return c.approval === "approved" || (!!v.guestId && c.author.guestId === v.guestId);
}

let helloCount = 0;

/** Get started (and the board's "Setting up" strip) follow threads, runs, setup and the local stack: refetch it. */
const nudgeOnboarding = (projectId: string) => window.dispatchEvent(new CustomEvent("vb-onboarding", { detail: projectId }));

export function applyEvent(e: VibeBoardEvent, seq: number | null = null): void {
  switch (e.type) {
    case "hello": {
      helloCount += 1;
      const prev = getState().viewer;
      const changed = prev && (prev.role !== e.viewer.role || prev.guestId !== e.viewer.guestId);
      if (changed) {
        // A different viewer sees different data: start over.
        const { theme, connection } = getState();
        setState({ ...initialState(), theme, connection, viewer: e.viewer });
        void bootData();
        return;
      }
      setState({ viewer: e.viewer });
      // A hello with seq === null means the daemon already replayed every missed event losslessly.
      if (helloCount > 1 && seq !== null) revalidateAll();
      return;
    }
    case "projects.changed":
      refreshProjects();
      return;
    case "board.changed":
      nudgeOnboarding(e.projectId);
      refreshBoard(e.projectId);
      refreshPageBoards(e.projectId);
      refreshProjects();
      refreshDesignOf(e.projectId);
      return;
    case "board.items.changed":
      refreshBoardItemsOf(e.projectId);
      return;
    case "comment.updated":
      if (visibleToViewer(e.comment)) upsertComment(e.comment);
      else removeComment(e.comment.id);
      return;
    case "comment.removed":
      removeComment(e.commentId);
      return;
    case "task.updated":
      if (getState().tasks[e.task.id]?.state !== e.task.state) nudgeOnboarding(e.projectId);
      upsertTask(e.task);
      refreshProjects();
      // A thread in a station (or waiting for one): its line is the station's line.
      if (e.task.station?.desk) window.dispatchEvent(new CustomEvent("vb-stations", { detail: e.projectId }));
      return;
    case "task.removed":
      removeTask(e.taskId);
      refreshProjects();
      return;
    case "task.message": {
      const list = getState().messages[e.taskId];
      if (!list) return; // not open anywhere; loaded fresh when it is
      const i = list.findIndex((m) => m.id === e.message.id);
      const next = i >= 0 ? list.map((m, j) => (j === i ? e.message : m)) : [...list.filter((m) => !(m.streaming && m.role === e.message.role && !e.message.streaming)), e.message];
      setState((s) => ({ messages: { ...s.messages, [e.taskId]: next } }));
      return;
    }
    case "run.updated": {
      const prev = getState().runs[e.run.id];
      upsertRun(e.run);
      if (!prev || prev.status !== e.run.status) (refreshProjects(), nudgeOnboarding(e.run.projectId));
      return;
    }
    case "tables.updated":
      setState({ tables: e.view });
      // A station's devices, dev servers and warm-up steps are part of its line (web/src/stations/store.ts).
      window.dispatchEvent(new CustomEvent("vb-stations"));
      return;
    case "stations.changed":
      window.dispatchEvent(new CustomEvent("vb-stations", { detail: e.projectId }));
      return;
    case "git.changed":
      setState((s) => {
        const cur = s.git[e.projectId];
        const slug = slugOf(e.projectId);
        const bk = slug ? boardKey(slug) : null;
        const board = bk ? s.boards[bk] : null;
        // The base page's board is the working lens too (page boards of other branches keep their own git).
        let pageBoards = s.pageBoards;
        for (const [key, b] of Object.entries(s.pageBoards))
          if (b.project.id === e.projectId && b.lens.kind === "working") pageBoards = { ...pageBoards, [key]: { ...b, git: e.git } };
        return {
          git: { ...s.git, [e.projectId]: { state: e.git, branch: cur?.branch ?? null } },
          boards: board && bk ? { ...s.boards, [bk]: { ...board, git: e.git } } : s.boards,
          pageBoards,
        };
      });
      refreshProjects();
      refreshDesignOf(e.projectId);
      return;
    case "t3.status":
      setState({ t3: e.status });
      return;
    case "t3.catalog":
      setState({ catalog: e.catalog });
      return;
    case "notification":
      setState((s) => ({ notifications: [e.notification, ...(s.notifications ?? []).filter((n) => n.id !== e.notification.id)] }));
      showNotification(e.notification);
      return;
    case "share.status":
      setState({ share: e.status });
      return;
    case "settings.changed":
      setState({ settings: e.settings });
      applyTheme(e.settings.ui.theme);
      return;
    case "pages.changed":
      refreshPages(e.projectId);
      refreshPageBoards(e.projectId);
      return;
    case "frontier.changed":
      refreshPageBoards(e.projectId);
      return;
    case "localenv.changed":
      // EnvChip and the Database section listen (web/src/setup/EnvChip.tsx); no store state of their own.
      window.dispatchEvent(new CustomEvent("vb-localenv", { detail: e.projectId }));
      nudgeOnboarding(e.projectId);
      return;
    case "clone.progress":
      // Add project follows its own clone (web/src/pages/useClone.ts).
      window.dispatchEvent(new CustomEvent("vb-clone", { detail: e.clone }));
      return;
    case "setup.changed":
      setState((s) => ({ setups: { ...s.setups, [e.projectId]: e.setup } }));
      nudgeOnboarding(e.projectId);
      return;
    case "design.changed":
      // The design canvas (web/src/design/sync.ts) refetches the frames whose version moved.
      designChanged(e);
      return;
    default: {
      const never: never = e;
      void never;
    }
  }
}

// ---------------------------------------------------------------- connection

let stopFn: (() => void) | null = null;

/** Connect once; returns a stop function. Safe to call repeatedly. */
export function startLive(): () => void {
  if (stopFn) return stopFn;
  const stop = connectEvents({
    onEvent: (e, seq) => applyEvent(e, seq),
    onState: (state) => setState({ connection: state }),
  });
  stopFn = () => {
    stop();
    stopFn = null;
  };
  return stopFn;
}
