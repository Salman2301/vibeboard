// Stations in the UI (owner only):
//   <StationStrip slug={slug} />     one quiet row under the board: a chip per station ("1 · #12 · editing Card.tsx"),
//                                    the threads waiting for one, and the local stack. A chip opens the station.
//   <StationCard … />                a station's whole chain, one line per link: code, dependencies, dev servers,
//                                    stack, devices; the thread in it and the threads parked from it, with the one
//                                    thing to do about each (Open, Park, Bring back).
//   <StackLine … />                  the project's local stack in a sentence, with Start when it is down.
import { useState, type ReactNode } from "react";
import type { StationLinkState, StationPhase, StationStack, StationsView, StationThread, StationView } from "../../../src/shared/stations";
import { stationsApi } from "../api/stations";
import { navigate, paths } from "../router";
import { action, useViewer } from "../state";
import { Button, CopyButton, Popover, cx, shortSha, useIsPhone } from "../ui";
import { setStations, useStations } from "./store";
import "./stations.css";

const PHASE_WORD: Record<StationPhase, string> = { empty: "Not made yet", free: "Free", preparing: "Getting ready", working: "Working", capturing: "Capturing", held: "Waiting for you" };
/** Threads that only wait for their owner may be parked (the daemon refuses the others). */
const PARKABLE = ["review", "no-changes", "answered", "pr-open", "push-failed"];

const openThread = (slug: string, n: number): void => navigate(paths.board(slug, { panel: "tasks", task: n }));

/** The strip's chip text: the station's line, without the "#12 · " a thread chip already shows as its number. */
function chipText(s: StationView): string {
  return s.thread ? s.line.replace(/^#\d+ · /, "") : s.line;
}

export function StationStrip({ slug }: { slug: string }) {
  const owner = useViewer()?.role === "owner";
  const phone = useIsPhone();
  const { view } = useStations(owner && !phone ? slug : null);
  if (!view?.enabled) return null;
  const made = view.stations.filter((s) => s.phase !== "empty");
  return (
    <div className="stn-strip" role="group" aria-label="Stations">
      {made.map((s) => (
        <Popover
          key={s.n}
          placement="top-start"
          width={400}
          title={`Station ${s.n}`}
          trigger={(props) => (
            <button type="button" {...props} className={cx("stn-chip", `stn-chip--${s.phase}`)} title={`Station ${s.n}: ${s.line}`} aria-label={`Station ${s.n}: ${s.line}`}>
              <span className="stn-chip__n" aria-hidden="true">
                {s.n}
              </span>
              <span className="stn-chip__dot" aria-hidden="true" />
              {s.thread && <span className="stn-chip__thread">#{s.thread.number}</span>}
              <span className="stn-chip__text">{chipText(s)}</span>
              {s.parked.length > 0 && (
                <span className="stn-chip__parked" title={`${s.parked.length} parked from here`}>
                  +{s.parked.length}
                </span>
              )}
            </button>
          )}
        >
          <StationCard view={view} station={s} />
        </Popover>
      ))}
      {made.length === 0 && <span className="stn-strip__note">No station yet: the first thread makes one, and it stays warm for the next.</span>}
      {view.waiting.length > 0 && (
        <button type="button" className="stn-strip__waiting" onClick={() => openThread(slug, view.waiting[0].number)} title={view.waiting.map((w) => `#${w.number} ${w.title}`).join("\n")}>
          {view.waiting.length === 1 ? `#${view.waiting[0].number} waits for a station` : `${view.waiting.length} threads wait for a station`}
        </button>
      )}
      <span className="stn-strip__space" />
      <StackLine slug={slug} stack={view.stack} compact />
    </div>
  );
}

const STACK_TONE: Record<StationStack["state"], string> = { up: "is-ok", partial: "is-warn", down: "is-down", starting: "is-busy", "no-docker": "is-down", unknown: "is-warn", off: "is-off" };

/** The local stack in a sentence: "acme · pg :5432 · redis · 3/3", "The local stack is down · Start". Nothing when the project has none. */
export function StackLine({ slug, stack, compact }: { slug: string; stack: StationStack; compact?: boolean }) {
  const [busy, setBusy] = useState(false);
  if (stack.state === "off") return compact ? null : <span className="stn-stack is-off">{stack.text}</span>;
  const start = async () => {
    setBusy(true);
    const view = await action(() => stationsApi.startStack(slug));
    if (view) setStations(view);
    setBusy(false);
  };
  return (
    <span className={cx("stn-stack", STACK_TONE[stack.state], compact && "stn-stack--compact")} title={stack.services.map((s) => `${s.name}${s.port ? ` :${s.port}` : ""} ${s.state}`).join("\n") || stack.text}>
      <span className="stn-stack__dot" aria-hidden="true" />
      <span className="stn-stack__text">{stack.text}</span>
      {stack.action && (
        <Button size="sm" variant="ghost" loading={busy} onClick={start}>
          {stack.action === "start-docker" ? "Start Docker" : "Start"}
        </Button>
      )}
    </span>
  );
}

const LINK_TONE: Record<StationLinkState, string> = { ok: "is-ok", busy: "is-busy", down: "is-down", warn: "is-warn", off: "is-off" };

function Row({ label, tone, children, trail }: { label: string; tone: string; children: ReactNode; trail?: ReactNode }) {
  return (
    <div className="stn-row">
      <span className="stn-row__label">{label}</span>
      <span className={cx("stn-row__dot", tone)} aria-hidden="true" />
      <span className="stn-row__value">{children}</span>
      {trail && <span className="stn-row__trail">{trail}</span>}
    </div>
  );
}

function ThreadRow({ slug, thread, parked, onDone }: { slug: string; thread: StationThread; parked: boolean; onDone: (v: StationsView | null) => void }) {
  const [busy, setBusy] = useState(false);
  const run = async (fn: () => Promise<unknown>, success: string) => {
    setBusy(true);
    const ok = await action(fn, { success });
    if (ok) onDone(await stationsApi.project(slug).catch(() => null));
    setBusy(false);
  };
  return (
    <div className="stn-thread">
      <button type="button" className="stn-thread__open" onClick={() => openThread(slug, thread.number)} title="Open the thread">
        <span className="stn-thread__n">#{thread.number}</span>
        <span className="stn-thread__title">{thread.title}</span>
      </button>
      <span className="stn-thread__line">{parked ? "Parked" : (thread.line ?? "")}</span>
      {parked ? (
        <Button size="sm" loading={busy} onClick={() => run(() => stationsApi.resume(thread.taskId), `Thread #${thread.number} is back in its station`)}>
          Bring back
        </Button>
      ) : (
        PARKABLE.includes(thread.state) && (
          <Button size="sm" variant="ghost" loading={busy} onClick={() => run(() => stationsApi.park(thread.taskId), `Thread #${thread.number} parked: its work is kept`)}>
            Park
          </Button>
        )
      )}
    </div>
  );
}

/** A station's chain, top to bottom in the order things have to be ready. */
export function StationCard({ view, station, stack = true }: { view: StationsView; station: StationView; /** false where the stack is shown once for the project (the Stations page). */ stack?: boolean }) {
  const [warming, setWarming] = useState(false);
  const s = station;
  const done = (v: StationsView | null) => v && setStations(v);
  const code = s.code.branch ?? s.code.ref ?? (s.code.sha ? "detached" : "—");
  // The last two folders say which station it is; the whole path is in the tooltip and the copy button.
  const where = s.path.split("/").slice(-2).join("/");
  const warm = async () => {
    setWarming(true);
    done(await action(() => stationsApi.warm(view.slug), { success: "Warming a station on the latest base branch" }));
    setWarming(false);
  };
  return (
    <div className="stn-card">
      <header className="stn-card__head">
        <span className="stn-card__n">{s.n}</span>
        <span className="stn-card__title">Station {s.n}</span>
        <span className="stn-card__phase">{PHASE_WORD[s.phase]}</span>
        <span className="stn-card__path" title={s.path}>
          {where}
        </span>
        <CopyButton text={s.path} label="Copy the folder's path" />
      </header>
      {s.step && <p className="stn-card__step">{s.step}…</p>}
      {s.thread && <ThreadRow slug={view.slug} thread={s.thread} parked={false} onDone={done} />}
      {s.phase !== "empty" && (
        <div className="stn-rows">
          <Row label="Code" tone={s.code.sha ? "is-ok" : "is-off"}>
            <span className="stn-mono">{code}</span>
            {s.code.sha && <span className="stn-faint"> @ {shortSha(s.code.sha)}</span>}
          </Row>
          <Row label="Dependencies" tone={LINK_TONE[s.deps.state]}>
            {s.deps.text}
          </Row>
          {s.servers.length === 0 ? (
            <Row label="Dev server" tone="is-off">
              Starts with the next thread or capture
            </Row>
          ) : (
            s.servers.map((d) => (
              <Row
                key={d.name}
                label={d.name}
                tone={d.state === "up" ? "is-ok" : d.state === "starting" ? "is-busy" : "is-down"}
                trail={
                  d.state === "up" && (
                    <a className="stn-link" href={d.url} target="_blank" rel="noreferrer">
                      Open
                    </a>
                  )
                }
              >
                <span className="stn-mono">:{d.port}</span> {d.state === "up" ? "running" : d.state}
              </Row>
            ))
          )}
          {stack && view.stack.state !== "off" && (
            <Row label="Stack" tone={STACK_TONE[view.stack.state]}>
              <StackLine slug={view.slug} stack={view.stack} />
            </Row>
          )}
          {s.devices.map((d) => (
            <Row key={d.table} label="Device" tone="is-busy">
              <span className="stn-mono">{d.table}</span> {d.text}
            </Row>
          ))}
        </div>
      )}
      {s.phase === "empty" && <p className="stn-card__note">Made the first time a thread needs it. The first install takes a while; after that it stays warm.</p>}
      {s.parked.length > 0 && (
        <div className="stn-card__parked">
          <span className="stn-card__sub">Parked from here: their work is saved, and they come back to this folder</span>
          {s.parked.map((t) => (
            <ThreadRow key={t.taskId} slug={view.slug} thread={t} parked onDone={done} />
          ))}
        </div>
      )}
      {s.phase === "free" && (
        <div className="stn-card__actions">
          <Button size="sm" loading={warming} onClick={warm}>
            Warm on the latest base branch
          </Button>
        </div>
      )}
    </div>
  );
}
