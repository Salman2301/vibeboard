// The Git panel's state: each page's WorkingStatus in a small store (kept across tab switches, so the panel opens on
// what it last showed), loaded on mount, on window focus and after the main checkout's git.changed event; and the
// runner of every mutation. A mutation answers a GitActionResult whose status replaces the stored one ("the answer is
// the fresh status"); git's own refusals (`ok: false`) keep their output for the panel to show; API errors with a code
// the panel knows get their own toast title (model.ts gitErrorTitle) and a reload when the state moved on. A load
// started before an action's answer never overwrites it (sequence numbers). Owner only: nothing loads for a guest.
import { useEffect, useRef } from "react";
import { create } from "zustand";
import type { PullFailure } from "../../../src/shared/gitfix";
import type { DiscardUndo, GitActionResult, Page, WorkingStatus } from "../../../src/shared/types";
import { ApiError, api, errorMessage } from "../api";
import { useAppStore, useProjectId, useViewer } from "../state";
import { toast } from "../ui";
import { RELOAD_CODES, gitErrorTitle, lastLine, runningAfter } from "./model";

/** git's output of the last action, shown in the panel: under the commit box for a commit, else at the top. */
export interface GitOutput {
  /** The action it came from ("commit", "push", "stage"…). */
  key: string;
  title: string;
  text: string;
  ok: boolean;
  /** A pull's recovery (PullRecovery.tsx): why it failed, that the stashed edits are back, that the stash is kept. */
  pull?: { failure?: PullFailure; restored?: boolean; stashKept?: boolean };
}

interface Entry {
  status: WorkingStatus | null;
  error: string | null;
  code: string | null;
  /** Bumped each time the status is replaced (open diffs and lists reload on it). */
  version: number;
  /** The action the panel shows running in this checkout: the oldest of `running` (the daemon queues them too). */
  busy: string | null;
  /** Every action started and not ended yet (an Undo in a toast may start while a commit runs). */
  running: string[];
  output: GitOutput | null;
}

const EMPTY: Entry = { status: null, error: null, code: null, version: 0, busy: null, running: [], output: null };
const useGitWorkStore = create<{ byPage: Record<string, Entry> }>(() => ({ byPage: {} }));
const seqs = new Map<string, number>();

const keyOf = (slug: string, pageId: string): string => `${slug}/${pageId}`;

function patch(key: string, change: Partial<Entry> | ((e: Entry) => Partial<Entry>)): void {
  useGitWorkStore.setState((s) => {
    const cur = s.byPage[key] ?? EMPTY;
    return { byPage: { ...s.byPage, [key]: { ...cur, ...(typeof change === "function" ? change(cur) : change) } } };
  });
}

function nextSeq(key: string): number {
  const n = (seqs.get(key) ?? 0) + 1;
  seqs.set(key, n);
  return n;
}

/** Read the page's working tree again; an older load, or one an action answered over, is dropped. */
export async function loadGitStatus(slug: string, pageId: string): Promise<void> {
  const key = keyOf(slug, pageId);
  const n = nextSeq(key);
  try {
    const status = await api.pageGitStatus(slug, pageId);
    if (seqs.get(key) === n) patch(key, (e) => ({ status, error: null, code: null, version: e.version + 1 }));
  } catch (err) {
    if (seqs.get(key) === n) patch(key, { error: errorMessage(err), code: err instanceof ApiError ? (err.code ?? null) : null });
  }
}

/** Replace the page's status with an action's answer. */
export function setGitStatus(slug: string, pageId: string, status: WorkingStatus): void {
  const key = keyOf(slug, pageId);
  nextSeq(key);
  patch(key, (e) => ({ status, error: null, code: null, version: e.version + 1 }));
}

export interface ActOptions<T> {
  /** Toast and inline-output title when it fails (git refused, or the request did). */
  error: string;
  /** A success toast (null or absent: none). */
  success?: string | null | ((value: T) => string | null);
  /** The GitActionResult in the answer (default: the answer itself; required for an answer that is not one, see GitAct). */
  result?: (value: T) => GitActionResult | null;
  /** Put the result's status in the panel (default true): false for another checkout's status (worktree add / remove). */
  apply?: boolean;
  /** Keep git's output in the panel even when it worked (push says where it went). */
  keepOutput?: boolean;
  /** Handle an API error first; true when handled (a confirm_required that asks again). */
  onError?: (err: ApiError) => boolean;
}

/** An action on a page's checkout: an answer that is not a GitActionResult names where its result is (`result`, or `() => null`). */
export interface GitAct {
  <T extends GitActionResult>(key: string, run: () => Promise<T>, opts: ActOptions<T>): Promise<T | null>;
  <T>(key: string, run: () => Promise<T>, opts: ActOptions<T> & { result: (value: T) => GitActionResult | null }): Promise<T | null>;
}

/**
 * Run one of the panel's actions on the page's checkout: busy while it runs, the answer's status into the panel, git's
 * output kept when it refused, toasts. Answers the value, or null when the request failed (toasted). A value whose
 * result is `ok: false` is answered too: the caller may still want `needsForce`.
 */
export function runGitAction<T extends GitActionResult>(slug: string, pageId: string, key: string, run: () => Promise<T>, opts: ActOptions<T>): Promise<T | null>;
export function runGitAction<T>(slug: string, pageId: string, key: string, run: () => Promise<T>, opts: ActOptions<T> & { result: (value: T) => GitActionResult | null }): Promise<T | null>;
export function runGitAction<T>(slug: string, pageId: string, key: string, run: () => Promise<T>, opts: ActOptions<T>): Promise<T | null> {
  return act(slug, pageId, key, run, opts);
}

async function act<T>(slug: string, pageId: string, key: string, run: () => Promise<T>, opts: ActOptions<T>): Promise<T | null> {
  const page = keyOf(slug, pageId);
  patch(page, (e) => runningAfter(e.running, key, "start"));
  try {
    const value = await run();
    // The overloads make `result` required unless the answer is a GitActionResult.
    const r = opts.result ? opts.result(value) : (value as unknown as GitActionResult | null);
    if (r && opts.apply !== false) setGitStatus(slug, pageId, r.status);
    const recovery = r && (r.pull || r.restored || r.stashKept) ? { pull: { failure: r.pull, restored: r.restored, stashKept: r.stashKept } } : {};
    if (r && !r.ok) {
      patch(page, { output: { key, title: opts.error, text: r.output || `git exited with ${r.exitCode}.`, ok: false, ...recovery } });
      // A pull the panel explains with a callout does not toast the same sentence.
      if (!r.pull) toast.error(opts.error, lastLine(r.output) || undefined);
    } else {
      patch(page, (e) => ({
        output: (opts.keepOutput || r?.stashKept) && r?.output ? { key, title: opts.error, text: r.output, ok: true, ...recovery } : e.output?.key === key ? null : e.output,
      }));
      const message = typeof opts.success === "function" ? opts.success(value) : opts.success;
      if (message) toast.success(message);
    }
    return value;
  } catch (err) {
    if (err instanceof ApiError && opts.onError?.(err)) return null;
    const code = err instanceof ApiError ? (err.code ?? null) : null;
    toast.error(gitErrorTitle(code, opts.error), errorMessage(err));
    if (code && RELOAD_CODES.includes(code)) void loadGitStatus(slug, pageId);
    return null;
  } finally {
    patch(page, (e) => runningAfter(e.running, key, "end"));
  }
}

/** Forget the panel's output block. */
export function clearGitOutput(slug: string, pageId: string): void {
  patch(keyOf(slug, pageId), { output: null });
}

/**
 * The toast after a discard: what went and an Undo that puts it back (undo-discard with the answer's ref and paths).
 * Works after the panel closed: the store keeps the page's status.
 */
export function discardToast(slug: string, pageId: string, title: string, r: GitActionResult): void {
  const undo = r.undo;
  if (!undo) {
    toast.warning(title, lastLine(r.output) || "Undo is not available for this discard.");
    return;
  }
  const note = r.output.includes("Undo brings back the files only") ? lastLine(r.output) : undefined;
  toast({ title, body: note, tone: r.ok ? "success" : "warning", duration: 12_000, action: { label: "Undo", onClick: () => void undoDiscard(slug, pageId, undo) } });
}

async function undoDiscard(slug: string, pageId: string, undo: DiscardUndo): Promise<void> {
  const r = await runGitAction(slug, pageId, "undo", () => api.pageGitUndoDiscard(slug, pageId, undo), { error: "Couldn't undo the discard" });
  if (!r?.ok) return;
  if (r.skipped?.length) toast.warning("Put back part of it", r.output);
  else toast.success(lastLine(r.output) || "Put back");
}

// ---------------------------------------------------------------- the hook

export interface GitWork {
  slug: string;
  page: Page;
  status: WorkingStatus | null;
  error: string | null;
  code: string | null;
  loading: boolean;
  version: number;
  busy: string | null;
  output: GitOutput | null;
  reload: () => void;
  clearOutput: () => void;
  /** runGitAction on this page. */
  act: GitAct;
}

/** Window focus reloads at most this often. */
const FOCUS_MS = 2000;

/** The page's working tree for the Git panel, live: on mount, on focus, and (main checkout) after git.changed. */
export function useGitWork(slug: string, page: Page): GitWork {
  const owner = useViewer()?.role === "owner";
  const key = keyOf(slug, page.id);
  const entry = useGitWorkStore((s) => s.byPage[key]) ?? EMPTY;

  useEffect(() => {
    if (owner) void loadGitStatus(slug, page.id);
  }, [owner, slug, page.id, page.updatedAt]);

  useEffect(() => {
    if (!owner) return;
    let last = 0;
    const onFocus = () => {
      if (document.visibilityState === "hidden" || Date.now() - last < FOCUS_MS) return;
      last = Date.now();
      void loadGitStatus(slug, page.id);
    };
    window.addEventListener("focus", onFocus);
    document.addEventListener("visibilitychange", onFocus);
    return () => {
      window.removeEventListener("focus", onFocus);
      document.removeEventListener("visibilitychange", onFocus);
    };
  }, [owner, slug, page.id]);

  // The main checkout's git.changed event (the watcher saw its files or refs move): read it again. Other checkouts
  // have no such event: focus and the actions' answers keep them fresh.
  const projectId = useProjectId(slug);
  const mainState = useAppStore((s) => (projectId ? (s.git[projectId]?.state ?? null) : null));
  const isMain = entry.status?.checkout.kind === "main";
  const seen = useRef(mainState);
  const timer = useRef<ReturnType<typeof setTimeout> | null>(null);
  useEffect(() => {
    if (seen.current === mainState) return;
    seen.current = mainState;
    if (!owner || !isMain || !mainState) return;
    // Debounced: one save fires several events.
    if (timer.current) clearTimeout(timer.current);
    timer.current = setTimeout(() => {
      timer.current = null;
      void loadGitStatus(slug, page.id);
    }, 250);
  }, [mainState, isMain, owner, slug, page.id]);
  useEffect(
    () => () => {
      if (timer.current) clearTimeout(timer.current);
    },
    [],
  );

  return {
    slug,
    page,
    status: entry.status,
    error: entry.error,
    code: entry.code,
    loading: owner && entry.status === null && entry.error === null,
    version: entry.version,
    busy: entry.busy,
    output: entry.output,
    reload: () => void loadGitStatus(slug, page.id),
    clearOutput: () => clearGitOutput(slug, page.id),
    act: <T>(actionKey: string, run: () => Promise<T>, opts: ActOptions<T>) => act(slug, page.id, actionKey, run, opts),
  };
}
