// Open sessions (§9): a screen opened to test it by hand. vibeboard replays a flow up to the screen on a
// test browser or simulator and holds it there (a run with trigger "open"). A floating card follows the
// run live: "Opening <screen> on <device> · step x/y", then "Ready: test it in the <browser|simulator>"
// with Done testing, Restart and the run log. The sessions started here are kept in a small store
// (and localStorage), so the cards survive navigating between the project's pages and reloads.
import { useEffect, useLayoutEffect, useMemo, useRef, useState } from "react";
import { create } from "zustand";
import type { Id, Page, Platform, Run } from "../../../src/shared/types";
import { ACTIVE_RUN_STATUSES } from "../../../src/shared/types";
import { ApiError, api, type OpenScreenInput } from "../api";
import { navigate, paths } from "../router";
import { action, upsertRun, useAppStore, useProjectId, useSettings, useTables, useViewer, type AppState } from "../state";
import { Button, Icon, ProgressBar, Spinner, cx, toast } from "../ui";
import { readLocal, writeLocal } from "./model";
import { sessionStatus } from "./openScreen";

/** What the screen menu asks to open. */
export interface OpenRequest {
  slug: string;
  screen: { id: string; title: string };
  /** The page the card is on: it picks the checkout (null: the working board, the main checkout). */
  page: Page | null;
  side: "before" | "after" | null;
  flow: { id: string; name: string };
  platform: Platform;
  /** "signed in as Admin" or "signed out", for the card. */
  signedInAs: string;
  /** A role variant: the role to sign in as (null: the screen's primary role). */
  role?: string | null;
}

export interface OpenSession {
  runId: Id;
  slug: string;
  screenId: string;
  title: string;
  platform: Platform;
  /** What it was opened with, for Restart. */
  page: Id | null;
  side: "before" | "after" | null;
  flowId: string;
  signedInAs: string;
  /** The role variant it was opened as (null or absent: the screen's primary role). */
  role?: string | null;
  /** Done testing or Restart is in flight: the run ending is ours, not news. */
  ending?: boolean;
}

const STORAGE_KEY = "vibeboard:open-sessions";

export const useOpenSessions = create<{ sessions: OpenSession[] }>()(() => ({
  sessions: readLocal<OpenSession[]>(STORAGE_KEY, []).map((s) => ({ ...s, ending: false })),
}));

function setSessions(fn: (list: OpenSession[]) => OpenSession[]): void {
  const sessions = fn(useOpenSessions.getState().sessions);
  useOpenSessions.setState({ sessions });
  writeLocal(
    STORAGE_KEY,
    sessions.map((s) => ({ ...s, ending: undefined })),
  );
}

const patchSession = (runId: Id, patch: Partial<OpenSession>) => setSessions((l) => l.map((s) => (s.runId === runId ? { ...s, ...patch } : s)));
const dropSession = (runId: Id) => setSessions((l) => l.filter((s) => s.runId !== runId));

const isActive = (r: Run) => ACTIVE_RUN_STATUSES.includes(r.status);

function inputOf(s: Pick<OpenSession, "page" | "side" | "flowId" | "role">): OpenScreenInput {
  return { page: s.page ?? undefined, side: s.side ?? undefined, flowId: s.flowId, role: s.role ?? undefined };
}

/** Explain a refused open: a missing sign-in links to setup; anything else is an error toast. */
function openFailed(slug: string, title: string, err: unknown): void {
  if (err instanceof ApiError && err.code === "needs_sign_in") {
    toast({
      title: `Can't open ${title} yet`,
      body: err.message,
      tone: "warning",
      duration: 10000,
      action: { label: "Add sign-ins", onClick: () => navigate(paths.setup(slug, "sign-ins")) },
    });
    return;
  }
  // An old copy of e2e/vibeboard.ts can't stop at a screen; setup can update it.
  if (err instanceof ApiError && err.code === "helper_outdated") {
    toast({
      title: `Can't stop at ${title}`,
      body: `${err.message} Open URL in my browser still works.`,
      tone: "warning",
      duration: 10000,
      action: { label: "Open setup", onClick: () => navigate(paths.setup(slug)) },
    });
    return;
  }
  toast.error(`Couldn't open ${title}`, err);
}

/** Start an open session and show its card. Errors become toasts. */
export async function startOpenSession(req: OpenRequest): Promise<void> {
  const session: Omit<OpenSession, "runId"> = {
    slug: req.slug,
    screenId: req.screen.id,
    title: req.screen.title,
    platform: req.platform,
    page: req.page?.id ?? null,
    side: req.side,
    flowId: req.flow.id,
    signedInAs: req.signedInAs,
    role: req.role ?? null,
  };
  try {
    const run = await api.openScreen(req.slug, req.screen.id, inputOf(session));
    upsertRun(run);
    setSessions((l) => [...l.filter((s) => s.runId !== run.id), { ...session, runId: run.id }]);
  } catch (err) {
    openFailed(req.slug, req.screen.title, err);
  }
}

/** The open-session cards of a project: the ones started here, and any other open run (MCP's open_screen). */
export function OpenSessions({ slug }: { slug: string }) {
  const owner = useViewer()?.role === "owner";
  const pid = useProjectId(slug);
  const all = useOpenSessions((s) => s.sessions);
  const runs = useAppStore((s) => s.runs);
  const mine = useMemo(() => all.filter((s) => s.slug === slug), [all, slug]);
  const others = useMemo(() => {
    const ids = new Set(mine.map((s) => s.runId));
    return Object.values(runs).filter((r) => r.trigger === "open" && r.projectId === pid && isActive(r) && !ids.has(r.id));
  }, [runs, pid, mine]);
  if (!owner || (!mine.length && !others.length)) return null;
  return (
    <div className="open-sessions" role="region" aria-label="Open sessions">
      {mine.map((s) => (
        <SessionCard key={s.runId} slug={slug} session={s} run={runs[s.runId] ?? null} />
      ))}
      {others.map((r) => (
        <SessionCard key={r.id} slug={slug} session={null} run={r} />
      ))}
    </div>
  );
}

/** Finished more than this long ago: the card was not on screen when it ended, so no toast. */
const NEWS_MS = 60_000;

function SessionCard({ slug, session, run }: { slug: string; session: OpenSession | null; run: Run | null }) {
  const tables = useTables().data;
  const idleMinutes = useSettings().data?.open?.idleMinutes ?? null;
  const flowName = useAppStore((s) => (run ? flowNameOf(s, slug, run.flowIds[0]) : null));
  const [busy, setBusy] = useState<"done" | "restart" | null>(null);
  const [log, setLog] = useState(false);
  const runId = session?.runId ?? run?.id ?? "";
  const title = session?.title ?? flowName ?? "Screen";
  const platform = session?.platform ?? run?.platform ?? "web";

  // A session from before a reload whose run is not loaded: fetch it, or forget it when it's gone.
  useEffect(() => {
    if (run || !session) return;
    let live = true;
    api
      .run(session.runId)
      .then((r) => live && upsertRun(r))
      .catch(() => live && dropSession(session.runId));
    return () => {
      live = false;
    };
  }, [run, session]);

  // The run ended on its own (failed, the window was closed, idle): drop the card and say why.
  const ended = !!run && !isActive(run);
  useEffect(() => {
    if (!ended || !run || !session || session.ending) return;
    dropSession(run.id);
    if (!run.finishedAt || Date.now() - new Date(run.finishedAt).getTime() > NEWS_MS) return;
    if (run.status === "failed") {
      toast({
        title: `Couldn't open ${session.title}`,
        body: run.error ?? (run.failure ? `Failed at: ${run.failure.step}` : undefined),
        tone: "error",
        action: { label: "Runs", onClick: () => navigate(paths.projectRuns(slug)) },
      });
    } else toast.info(`Stopped testing ${session.title}`, run.error ?? "The session ended and its table is free again.");
  }, [ended, run, session, slug]);

  if (ended && !busy) return null;

  const table = run?.tableId ? (tables?.tables.find((t) => t.id === run.tableId) ?? null) : null;
  const device = table && table.platform !== "web" ? table.device.name : null;
  // Queued: say what holds the tables it could use, so a wait is never a mystery.
  const heldBy = run?.status === "queued" ? (tables?.tables ?? []).filter((t) => t.platform === platform && t.lease).map((t) => t.lease?.holder.label ?? t.name) : [];
  const { headline, ready, progress, stoppedAt } = sessionStatus(run, { title, platform, device, busy, heldBy });
  const detail = ready ? [title, session?.signedInAs, device, stoppedAt].filter(Boolean).join(" · ") : (session?.signedInAs ?? null);

  const done = async () => {
    if (!runId) return;
    setBusy("done");
    if (session) patchSession(runId, { ending: true });
    const r = await action(() => api.doneTesting(runId), { error: "Couldn't end the session" });
    setBusy(null);
    if (r) {
      upsertRun(r);
      if (session) dropSession(runId);
    } else if (session) patchSession(runId, { ending: false });
  };

  const restart = async () => {
    if (!session) return;
    setBusy("restart");
    patchSession(runId, { ending: true });
    // Already over is fine: Restart opens it again either way.
    const old = await api.doneTesting(runId).catch(() => null);
    if (old) upsertRun(old);
    try {
      const next = await api.openScreen(slug, session.screenId, inputOf(session));
      upsertRun(next);
      setSessions((l) => l.map((s) => (s.runId === runId ? { ...s, runId: next.id, ending: false } : s)));
    } catch (err) {
      dropSession(runId);
      openFailed(slug, session.title, err);
    }
    setBusy(null);
  };

  return (
    <section className={cx("open-session", ready && "open-session--ready")} aria-live="polite" aria-busy={!ready || undefined}>
      <div className="open-session__head">
        <span className="open-session__icon" aria-hidden="true">
          {ready ? <Icon name={platform === "web" ? "monitor" : "phone"} size={15} /> : <Spinner size={15} />}
        </span>
        <div className="open-session__text">
          <div className="open-session__title">{headline}</div>
          {detail && <div className="open-session__detail">{detail}</div>}
        </div>
      </div>
      {!ready && <ProgressBar size="sm" tone="agent" value={progress} label={headline} />}
      {ready && idleMinutes ? <div className="open-session__hint">Ends on its own after {idleMinutes} idle minutes.</div> : null}
      {log && run && <RunLog lines={run.logTail} onRuns={() => navigate(paths.projectRuns(slug))} />}
      <div className="open-session__actions">
        <Button size="sm" variant={ready ? "primary" : "secondary"} icon={ready ? "check" : "x"} loading={busy === "done"} disabled={!!busy || !runId} onClick={() => void done()}>
          {ready ? "Done testing" : "Cancel"}
        </Button>
        {session && (
          <Button size="sm" variant="ghost" icon="refresh" loading={busy === "restart"} disabled={!!busy} onClick={() => void restart()}>
            Restart
          </Button>
        )}
        <Button size="sm" variant="ghost" icon="logs" pressed={log} disabled={!run} onClick={() => setLog((v) => !v)}>
          Run log
        </Button>
      </div>
    </section>
  );
}

/** The run's last log lines, kept scrolled to the newest. */
function RunLog({ lines, onRuns }: { lines: string[]; onRuns: () => void }) {
  const ref = useRef<HTMLPreElement>(null);
  useLayoutEffect(() => {
    if (ref.current) ref.current.scrollTop = ref.current.scrollHeight;
  }, [lines]);
  return (
    <div className="open-session__log">
      <pre ref={ref} aria-label="Run log">
        {lines.join("\n") || "No output yet."}
      </pre>
      <button type="button" className="open-session__runs" onClick={onRuns}>
        All runs of the project
        <Icon name="arrow-right" size={12} />
      </button>
    </div>
  );
}

/** A flow's lane title from any loaded board of the project (sessions started elsewhere have no screen title). */
function flowNameOf(s: AppState, slug: string, flowId: string | undefined): string | null {
  if (!flowId) return null;
  for (const b of [s.boards[slug], ...Object.entries(s.pageBoards).filter(([k]) => k.startsWith(`${slug}/`)).map(([, b]) => b)]) {
    const lane = b?.sections.flatMap((sec) => sec.lanes).find((l) => l.flow.id === flowId);
    if (lane) return lane.flow.name;
  }
  return null;
}
