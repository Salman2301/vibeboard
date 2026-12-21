// Keeps the design canvas and the daemon in step (docs/plans/design-canvas.md, "Saving"): loads a project's frames,
// saves each changed frame 500 ms after the last change (PUT with the version it edited; a new frame sends
// baseVersion null), deletes removed frames, and shows Saved / Saving / Offline in the store's `save`.
//
// Never loses an edit: a frame is taken off the dirty list when its PUT starts; any edit during the PUT puts it back,
// and it saves again (with the new version) once the PUT returns. One request per frame at a time. Network errors
// keep the frame dirty and retry with backoff. A 409 takes the daemon's frame (an agent wrote it) and says so.
// design.changed (live.ts → designChanged) refetches frames whose version moved, unless they have unsaved edits.
import { useEffect, useState } from "react";
import type { DesignChangedEvent, DesignFrame, DesignFrameInput } from "../../../src/shared/design";
import { ApiError, api } from "../api";
import { slugOf } from "../state";
import { dismissToast, toast } from "../ui";
import { applyRemote, commitDoc, getDesign, resetDesign, setDesign, setDocListener, useDesign } from "./store";

const SAVE_DELAY = 500;

/** Versions the daemon has, by frame id (absent: not on the daemon). */
const serverVersion = new Map<string, number>();
const dirty = new Set<string>();
const deletes = new Set<string>();
const inflight = new Map<string, Promise<void>>();
/** Frames the daemon refused (400): not retried until they change again. */
const refused = new Map<string, string>();
/**
 * design.changed events skipped because the frame had a save running or pending: the version they named (null: a
 * delete). Fetched once that save settles, so an agent's write that lands during a save is not missed.
 */
const missed = new Map<string, number | null>();
/** Conflict toasts still up (their Keep mine acts on this project only): closed when the project changes. */
const conflictToasts = new Set<string>();
let offline = false;
let saveTimer: ReturnType<typeof setTimeout> | null = null;
let retryTimer: ReturnType<typeof setTimeout> | null = null;
let retryDelay = 0;
let loadSeq = 0;

function publish(): void {
  const pending = dirty.size + deletes.size + inflight.size;
  const state = offline ? "offline" : refused.size ? "error" : pending ? "saving" : "saved";
  const message = offline ? "Can't reach vibeboard. Retrying." : refused.size ? [...refused.values()][0]! : null;
  const cur = getDesign().save;
  if (cur.state !== state || cur.pending !== pending || cur.message !== message) setDesign({ save: { state, pending, message } });
}

function schedule(ms = SAVE_DELAY): void {
  if (saveTimer) clearTimeout(saveTimer);
  saveTimer = setTimeout(() => {
    saveTimer = null;
    void flush();
  }, ms);
}

function scheduleRetry(): void {
  if (retryTimer) return;
  retryDelay = Math.min(30_000, Math.max(2000, retryDelay * 2));
  retryTimer = setTimeout(() => {
    retryTimer = null;
    void flush();
  }, retryDelay);
}

/** The store calls this after every local edit. */
function onDocChange(changed: string[], deleted: string[]): void {
  for (const id of changed) {
    dirty.add(id);
    deletes.delete(id);
    refused.delete(id);
  }
  for (const id of deleted) {
    dirty.delete(id);
    refused.delete(id);
    deletes.add(id);
  }
  publish();
  schedule();
}

function toInput(f: DesignFrame): DesignFrameInput {
  const { version: _v, createdAt: _c, updatedAt: _u, updatedBy: _b, build: _d, ...rest } = f;
  return rest;
}

const isNetwork = (e: unknown): boolean => !(e instanceof ApiError) || e.status >= 500 || e.status === 0;

function wentOffline(): void {
  offline = true;
  publish();
  scheduleRetry();
}

function backOnline(): void {
  if (offline) {
    offline = false;
    retryDelay = 0;
  }
}

/** Save every dirty frame and send every delete now. */
export async function flush(): Promise<void> {
  const slug = getDesign().slug;
  if (!slug || getDesign().readOnly) return;
  if (saveTimer) {
    clearTimeout(saveTimer);
    saveTimer = null;
  }
  for (const id of [...deletes]) {
    if (inflight.has(id)) continue;
    deletes.delete(id);
    if (!serverVersion.has(id)) continue;
    run(id, async () => {
      try {
        await api.deleteDesignFrame(slug, id);
        serverVersion.delete(id);
        backOnline();
      } catch (e) {
        if (e instanceof ApiError && e.status === 404) serverVersion.delete(id);
        else if (isNetwork(e)) {
          if (!getDesign().frames[id]) deletes.add(id);
          wentOffline();
        } else toast({ title: "Couldn't delete the frame", body: (e as Error).message, tone: "error" });
      }
    });
  }
  for (const id of [...dirty]) {
    if (inflight.has(id)) continue;
    const frame = getDesign().frames[id];
    dirty.delete(id);
    if (!frame) continue;
    const base = serverVersion.get(id) ?? null;
    run(id, async () => {
      try {
        const saved = await api.putDesignFrame(slug, id, { frame: toInput(frame), baseVersion: base });
        if (getDesign().slug !== slug) return;
        serverVersion.set(id, saved.version);
        backOnline();
        // Fields the daemon owns (version, build, a suffixed screen id) come back onto the local frame.
        const cur = getDesign().frames[id];
        if (cur && (cur.version !== saved.version || cur.screenId !== saved.screenId || cur.build !== saved.build)) {
          const next = { ...cur, version: saved.version, build: saved.build, updatedBy: saved.updatedBy, updatedAt: saved.updatedAt, screenId: cur === frame ? saved.screenId : cur.screenId };
          setDesign((s) => ({ frames: { ...s.frames, [id]: next } }));
        }
      } catch (e) {
        if (getDesign().slug !== slug) return;
        if (e instanceof ApiError && e.status === 409 && e.code === "design_conflict") await takeServer(slug, id, e);
        else if (isNetwork(e)) {
          dirty.add(id);
          wentOffline();
        } else {
          const name = getDesign().frames[id]?.name ?? "the frame";
          refused.set(id, `Couldn't save ${name}: ${(e as Error).message}`);
          toast({ title: `Couldn't save ${name}`, body: (e as Error).message, tone: "error" });
        }
      }
    });
  }
  publish();
}

function run(id: string, fn: () => Promise<void>): void {
  const p = fn().finally(() => {
    inflight.delete(id);
    publish();
    if (dirty.has(id) || deletes.has(id)) {
      if (!offline) schedule(0);
    } else catchUp(id);
  });
  inflight.set(id, p);
}

/** After a frame's save settled: an event skipped meanwhile named a newer version (or a delete), so fetch it now. */
function catchUp(id: string): void {
  if (!missed.has(id)) return;
  const seen = missed.get(id)!;
  missed.delete(id);
  const slug = getDesign().slug;
  if (!slug || (seen !== null && (serverVersion.get(id) ?? -1) >= seen)) return;
  // A delete the canvas already shows (often the echo of the owner's own delete): nothing to fetch.
  if (seen === null && !serverVersion.has(id) && !getDesign().frames[id]) return;
  refetch(slug, id);
}

/** Fetch a frame the daemon has newer (or no longer has) and put it in place, unless it has local edits by then. */
function refetch(slug: string, id: string): void {
  const busy = () => dirty.has(id) || inflight.has(id) || deletes.has(id);
  void api
    .designFrame(slug, id)
    .then((frame) => {
      if (getDesign().slug !== slug) return;
      if (busy()) return void missed.set(id, frame.version);
      if ((serverVersion.get(id) ?? -1) >= frame.version) return;
      if (refused.has(id)) return replaceUnsaved(slug, id, frame);
      serverVersion.set(id, frame.version);
      applyRemote(id, frame);
    })
    .catch((err) => {
      if (getDesign().slug !== slug || !(err instanceof ApiError) || err.status !== 404) return; // the next event or a reload brings it
      if (busy()) return void missed.set(id, null);
      if (!getDesign().frames[id] && !serverVersion.has(id)) return;
      if (refused.has(id)) return replaceUnsaved(slug, id, null);
      serverVersion.delete(id);
      applyRemote(id, null);
    });
}

/** "Keep mine" after a conflict: the local copy goes back in as an edit, and saves over the newer version. */
function keepMine(frame: DesignFrame): void {
  commitDoc((doc) => {
    const now = doc.frames[frame.id];
    return { frames: { ...doc.frames, [frame.id]: { ...frame, version: now?.version ?? frame.version } }, order: doc.order.includes(frame.id) ? doc.order : [...doc.order, frame.id] };
  });
}

/** A 409: the daemon has a newer frame (or none). Take it. */
async function takeServer(slug: string, id: string, e: ApiError): Promise<void> {
  const details = e.details as { current?: DesignFrame | null } | undefined;
  let current: DesignFrame | null | undefined = details?.current;
  if (current === undefined) {
    try {
      current = await api.designFrame(slug, id);
    } catch (err) {
      if (err instanceof ApiError && err.status === 404) current = null;
      else {
        dirty.add(id);
        wentOffline();
        return;
      }
    }
  }
  dirty.delete(id);
  replaceUnsaved(slug, id, current);
}

/**
 * The daemon's frame (null: deleted) in place of a local copy with edits it does not have (a 409, or a frame it
 * refused). The local copy stays one undo away, and the toast's Keep mine puts it back, in this project only.
 */
function replaceUnsaved(slug: string, id: string, current: DesignFrame | null): void {
  const mine = getDesign().frames[id] ?? null;
  const seq = loadSeq;
  refused.delete(id);
  if (current) serverVersion.set(id, current.version);
  else serverVersion.delete(id);
  applyRemote(id, current, { keepLocal: true });
  publish();
  const who = current?.updatedBy.kind === "agent" ? "the AI designer" : "another window";
  const back = mine ? " Undo or Keep mine brings yours back." : "";
  const toastId = toast({
    title: current ? `Updated by ${who}` : "Deleted elsewhere",
    body: current ? `${current.name} now shows the newer version.${back}` : `The frame was deleted while you edited it.${back}`,
    tone: "agent",
    duration: mine ? 10_000 : undefined,
    action: mine
      ? {
          label: "Keep mine",
          onClick: () => {
            if (getDesign().slug === slug && loadSeq === seq) keepMine(mine);
          },
        }
      : undefined,
  });
  if (mine) conflictToasts.add(toastId);
}

/** design.changed from the live stream: refetch the frames of this project whose version moved. */
export function designChanged(e: DesignChangedEvent): void {
  bumpCount(e);
  const slug = getDesign().slug;
  if (!slug || slugOf(e.projectId) !== slug || getDesign().status !== "ready") return;
  for (const [id, version] of Object.entries(e.frames)) {
    if (deletes.has(id)) continue;
    if (dirty.has(id) || inflight.has(id)) {
      // Its own save decides (a 409 brings the newer frame); if that save wins, catchUp looks again.
      missed.set(id, version);
      continue;
    }
    if (version === null) {
      if (!getDesign().frames[id] && !serverVersion.has(id)) continue;
      if (refused.has(id)) {
        replaceUnsaved(slug, id, null);
        continue;
      }
      serverVersion.delete(id);
      applyRemote(id, null);
      continue;
    }
    if (serverVersion.get(id) === version) continue;
    refetch(slug, id);
  }
}

/** True while some edit has not reached the daemon (a frame it refused counts: closing the tab would lose it). */
export const hasUnsaved = (): boolean => dirty.size + deletes.size + inflight.size + refused.size > 0;

/** The version the daemon has of a frame (what a snapshot PUT names), or null when it has none yet. */
export const serverVersionOf = (id: string): number | null => serverVersion.get(id) ?? null;

/** Load a project's frames (starts over). */
export async function loadDesign(slug: string, readOnly: boolean): Promise<void> {
  const seq = ++loadSeq;
  // The canvas being replaced counted its own frames (bumpCount leaves a loaded canvas alone): keep its last count.
  const prev = getDesign();
  if (prev.slug && prev.status === "ready") setCount(prev.slug, prev.order.length);
  stopSync();
  resetDesign(slug);
  setDesign({ status: "loading", readOnly });
  setDocListener(onDocChange);
  try {
    const doc = await api.designDoc(slug);
    if (seq !== loadSeq) return;
    const frames: Record<string, DesignFrame> = {};
    for (const f of doc.frames) {
      frames[f.id] = f;
      serverVersion.set(f.id, f.version);
    }
    setDesign({ frames, order: doc.frames.map((f) => f.id), status: "ready", error: null });
    setCount(slug, doc.frames.length);
  } catch (e) {
    if (seq !== loadSeq) return;
    setDesign({ status: "error", error: (e as Error).message });
  }
}

/** Forget the project (pending saves are flushed first by the page's unmount). */
export function stopSync(): void {
  if (saveTimer) clearTimeout(saveTimer);
  if (retryTimer) clearTimeout(retryTimer);
  saveTimer = null;
  retryTimer = null;
  retryDelay = 0;
  offline = false;
  serverVersion.clear();
  dirty.clear();
  deletes.clear();
  refused.clear();
  missed.clear();
  inflight.clear();
  for (const id of conflictToasts) dismissToast(id);
  conflictToasts.clear();
  setDocListener(null);
}

/** Retry now (the Offline chip's click, the browser coming back online). */
export function retryNow(): void {
  if (retryTimer) clearTimeout(retryTimer);
  retryTimer = null;
  retryDelay = 0;
  void flush();
}

/** While mounted: warn before leaving with unsaved edits, flush when the tab hides, retry when back online. */
export function useSyncLifecycle(): void {
  useEffect(() => {
    const onBefore = (e: BeforeUnloadEvent) => {
      if (!hasUnsaved()) return;
      void flush();
      e.preventDefault();
    };
    const onHide = () => {
      if (document.visibilityState === "hidden" && hasUnsaved()) void flush();
    };
    const onOnline = () => retryNow();
    window.addEventListener("beforeunload", onBefore);
    document.addEventListener("visibilitychange", onHide);
    window.addEventListener("online", onOnline);
    return () => {
      window.removeEventListener("beforeunload", onBefore);
      document.removeEventListener("visibilitychange", onHide);
      window.removeEventListener("online", onOnline);
      // Leaving the page: send what is pending (the requests outlive the component).
      if (hasUnsaved()) void flush();
    };
  }, []);
}

// ---------------------------------------------------------------- frame count (the project nav's Canvas row)

const counts = new Map<string, number>();
const countSubs = new Set<() => void>();
const countLoading = new Set<string>();

function setCount(slug: string, n: number): void {
  if (counts.get(slug) === n) return;
  counts.set(slug, n);
  for (const s of countSubs) s();
}

function fetchCount(slug: string): void {
  if (countLoading.has(slug)) return;
  countLoading.add(slug);
  api
    .designDoc(slug)
    .then((d) => setCount(slug, d.frames.length))
    .catch(() => {
      /* no design module yet, or offline: no count */
    })
    .finally(() => countLoading.delete(slug));
}

function bumpCount(e: DesignChangedEvent): void {
  const slug = slugOf(e.projectId);
  if (!slug || !counts.has(slug)) return;
  // A loaded canvas counts its own frames (useDesignFrameCount reads it): no need to fetch the whole design.
  const d = getDesign();
  if (d.slug === slug && d.status === "ready") return;
  // Only a delete (null) or a new frame (version 1) changes the count.
  if (Object.values(e.frames).some((v) => v === null || v === 1)) fetchCount(slug);
}

/** How many frames the project's canvas has (null until known). Live while the canvas is open. */
export function useDesignFrameCount(slug: string | null): number | null {
  const [, bump] = useState(0);
  const open = useDesign((s) => (s.slug === slug && s.status === "ready" ? s.order.length : null));
  useEffect(() => {
    const sub = () => bump((n) => n + 1);
    countSubs.add(sub);
    if (slug && !counts.has(slug)) fetchCount(slug);
    return () => {
      countSubs.delete(sub);
    };
  }, [slug]);
  if (open !== null) return open;
  return slug ? (counts.get(slug) ?? null) : null;
}
