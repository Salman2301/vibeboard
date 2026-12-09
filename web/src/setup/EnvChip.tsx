// The env-stack indicator (owner only): which compose project, containers and ports a project is connected to, in
// one mono line: "acme · pg :5432 · redis · mail · 4/4". Green, amber (some down) or red (a port held by
// nothing, or a conflict); "(from acme-bak)" when another checkout runs the stack. The popover lists services,
// ports and health, which key points where, and offers Start, Stop, Logs and the conflict fixes. It sits in the
// pages nav header, the thread header and each Tables card, never in the top bar.
import { useCallback, useEffect, useState, useSyncExternalStore } from "react";
import type { StackStatus } from "../../../src/shared/localenv";
import { api, errorMessage } from "../api";
import { localenvApi } from "../api/localenv";
import { Link, paths } from "../router";
import { action, useAppStore } from "../state";
import { Button, ConfirmDialog, Popover, Spinner, cx } from "../ui";
import "./localenv.css";

interface Entry {
  data: StackStatus | null;
  error: string | null;
  at: number;
  busy: boolean;
}

// One cache for every chip on the page: the nav, the thread header and a Tables card ask once per few seconds.
const cache = new Map<string, Entry>();
const subs = new Set<() => void>();
const EMPTY: Entry = { data: null, error: null, at: 0, busy: false };
const STALE_MS = 5_000;
const emit = () => subs.forEach((f) => f());

export function refreshStack(project: string, fresh = false): void {
  const cur = cache.get(project) ?? EMPTY;
  if (cur.busy || (!fresh && Date.now() - cur.at < STALE_MS)) return;
  cache.set(project, { ...cur, busy: true });
  localenvApi.stack(project, fresh).then(
    (data) => (cache.set(project, { data, error: null, at: Date.now(), busy: false }), emit()),
    (err: unknown) => (cache.set(project, { ...cur, error: errorMessage(err), at: Date.now(), busy: false }), emit()),
  );
}

/** The project's stack: loads on mount, again on localenv.changed and every minute (keeps the daemon watching). */
export function useStack(project: string | null): { stack: StackStatus | null; error: string | null; refresh: (fresh?: boolean) => void } {
  const entry = useSyncExternalStore(
    (cb) => (subs.add(cb), () => void subs.delete(cb)),
    () => (project ? cache.get(project) : undefined) ?? EMPTY,
  );
  useEffect(() => {
    if (!project) return;
    refreshStack(project);
    const onChange = () => refreshStack(project, true);
    window.addEventListener("vb-localenv", onChange);
    const timer = setInterval(() => refreshStack(project), 60_000);
    return () => {
      window.removeEventListener("vb-localenv", onChange);
      clearInterval(timer);
    };
  }, [project]);
  const refresh = useCallback((fresh = true) => void (project && refreshStack(project, fresh)), [project]);
  return { stack: entry.data, error: entry.error, refresh };
}

const TONE: Record<StackStatus["tone"], string> = { green: "is-green", amber: "is-amber", red: "is-red", off: "is-off" };

/** The chip's text: the daemon's line plus "(from acme-bak)" when another checkout owns the stack. */
export function chipText(s: StackStatus): string {
  return s.composeProject !== s.ownProject ? `${s.line} (from ${s.composeProject})` : s.line;
}

/** Nothing to show: no containers and no service URLs point anywhere. */
const quiet = (s: StackStatus): boolean => s.total === 0 && s.targets.length === 0;

export function EnvChip({ project, compact }: { project: string; compact?: boolean }) {
  const owner = useAppStore((s) => s.viewer?.role === "owner");
  const { stack, refresh } = useStack(owner ? project : null);
  const [ask, setAsk] = useState<boolean>(false);
  const [busy, setBusy] = useState<string | null>(null);
  const [logs, setLogs] = useState<string | null>(null);
  if (!owner || !stack || quiet(stack)) return null;

  const run = async (name: string, fn: () => Promise<unknown>) => {
    setBusy(name);
    await action(fn);
    setBusy(null);
    setAsk(false);
    refresh(true);
  };
  const other = stack.owner === "other-checkout" || stack.owner === "unmanaged";
  const adopted = !!stack.adopted;
  const showLogs = async () => {
    const res = await action(() => api.localEnvLogs(project, 80));
    if (res) setLogs(res.output || "No output.");
  };

  return (
    <>
      <Popover
        placement="bottom-start"
        width={380}
        trigger={(props) => (
          <button type="button" {...props} className={cx("envchip", TONE[stack.tone], compact && "envchip--compact")} title={chipText(stack)} aria-label={`Local stack: ${chipText(stack)}`}>
            <span className="envchip__dot" aria-hidden="true" />
            <span className="envchip__text">{chipText(stack)}</span>
          </button>
        )}
      >
        <div className="envpop">
          <p className="envpop__lead">
            {adopted ? <>Using the stack of <b>{stack.composeProject}</b>.</> : stack.owner === "other-checkout" ? <>Another checkout runs these services: <b>{stack.composeProject}</b>{stack.stackDir ? <span className="envpop__dir" title={stack.stackDir}> · {stack.stackDir}</span> : null}.</> : stack.owner === "unmanaged" ? <>A container outside compose holds these ports.</> : stack.total ? <>This project's own stack, <b>{stack.composeProject}</b>.</> : <>Nothing runs yet for <b>{stack.ownProject}</b>.</>}
          </p>
          {!stack.dockerRunning && <p className="envpop__warn">Docker is not running.</p>}
          {stack.services.length > 0 && (
            <ul className="envpop__list" aria-label="Services">
              {stack.services.map((s) => (
                <li key={s.container}>
                  <span className={cx("envpop__dot", s.state === "running" ? "is-green" : "is-off")} aria-hidden="true" />
                  <span className="envpop__name">{s.service}</span>
                  <span className="envpop__meta">{s.ports.length ? s.ports.map((p) => `:${p.host}`).join(" ") : s.state}{s.health ? ` · ${s.health}` : ""}</span>
                </li>
              ))}
            </ul>
          )}
          {stack.targets.length > 0 && (
            <ul className="envpop__list envpop__list--keys" aria-label="Where the keys point">
              {stack.targets.map((t) => (
                <li key={t.key}>
                  <span className="envpop__name">{t.key}</span>
                  <span className={cx("envpop__meta", !t.container && "is-red")}>:{t.port} {t.container ? `${t.service ?? t.container}${t.composeProject && t.composeProject !== stack.ownProject ? ` (${t.composeProject})` : ""}` : "nothing is listening"}</span>
                </li>
              ))}
            </ul>
          )}
          {stack.conflicts.length > 0 && <p className="envpop__warn">{stack.conflicts.length === 1 ? `Port ${stack.conflicts[0].port} is held by ${stack.conflicts[0].composeProject ?? stack.conflicts[0].container}.` : `${stack.conflicts.length} ports are held by another stack.`}</p>}
          {stack.notes.map((n) => (
            <p key={n} className="envpop__note">{n}</p>
          ))}
          <div className="envpop__actions">
            {adopted || other || stack.conflicts.length > 0 ? (
              <StackFixes project={project} stack={stack} onDone={() => refresh(true)} />
            ) : stack.up < stack.total || stack.total === 0 ? (
              <Button size="sm" variant="primary" loading={busy === "up"} onClick={() => run("up", () => api.localEnvAction(project, "up"))}>
                Start
              </Button>
            ) : (
              <Button size="sm" loading={busy === "down"} onClick={() => setAsk(true)}>
                Stop
              </Button>
            )}
            {stack.total > 0 && (
              <Button size="sm" variant="ghost" onClick={showLogs}>
                Logs
              </Button>
            )}
            <span className="envpop__spacer" />
            <Link className="envpop__link" to={paths.setup(project, "local-env")}>
              Local environment
            </Link>
          </div>
          {logs !== null && <pre className="envpop__logs">{logs}</pre>}
          {busy && <Spinner size={12} label="Working" />}
        </div>
      </Popover>
      <ConfirmDialog
        open={ask}
        onClose={() => setAsk(false)}
        title="Stop the local stack?"
        confirmLabel="Stop"
        danger
        busy={busy !== null}
        onConfirm={() => run("down", () => api.localEnvAction(project, "down", true))}
      >
        This stops the containers. The data is kept.
      </ConfirmDialog>
    </>
  );
}

/** The conflict fixes: use the other checkout's stack, or stop it and start ours (asks first); or go back to ours. */
export function StackFixes({ project, stack, onDone }: { project: string; stack: StackStatus; onDone: () => void }) {
  const [busy, setBusy] = useState<string | null>(null);
  const [ask, setAsk] = useState(false);
  const target = stack.conflicts[0]?.composeProject ?? stack.composeProject;
  const run = async (name: string, fn: () => Promise<unknown>) => {
    setBusy(name);
    await action(fn);
    setBusy(null);
    setAsk(false);
    onDone();
  };
  if (stack.adopted)
    return (
      <Button size="sm" loading={busy === "own"} onClick={() => run("own", () => localenvApi.adopt(project, null))}>
        Use our own stack
      </Button>
    );
  return (
    <>
      <Button size="sm" variant="primary" loading={busy === "adopt"} onClick={() => run("adopt", () => localenvApi.adopt(project, target))}>
        Use that stack
      </Button>
      <Button size="sm" onClick={() => setAsk(true)}>
        Stop it and start ours
      </Button>
      <ConfirmDialog
        open={ask}
        onClose={() => setAsk(false)}
        title={`Stop ${target}?`}
        confirmLabel="Stop it and start ours"
        danger
        busy={busy === "stop"}
        onConfirm={() =>
          run("stop", async () => {
            await localenvApi.stopOther(project, target);
            await api.localEnvAction(project, "up");
          })
        }
      >
        This stops the containers of {target} (its data is kept), then starts this project's own stack.
      </ConfirmDialog>
    </>
  );
}
