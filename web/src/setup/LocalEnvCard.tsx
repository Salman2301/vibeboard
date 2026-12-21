// Setup → Local environment (owner only): run the app's backing services (database, auth, queues) on this machine
// with Docker so captures never depend on production. Shows Docker's state with how to install or start it
// (copyable commands, links), what the repo has (compose, Supabase, Prisma, scripts, env example), Start / Stop /
// Seed (Stop and Seed ask first) with the running action and the last output, the compose services and their logs,
// "Set up with AI" (a T3 task adds compose, seed and env example as a try) and this machine's "use for captures".
import { useCallback, useEffect, useState } from "react";
import type { LocalEnvAction, LocalEnvStatus } from "../../../src/shared/localenv";
import { api, errorMessage } from "../api";
import { localenvApi } from "../api/localenv";
import { Link, paths } from "../router";
import { action, upsertTask, useTask } from "../state";
import { Badge, Button, Callout, CodeBlock, ConfirmDialog, CopyButton, ErrorState, Icon, RelativeTime, SkeletonText, Spinner, Switch, cx, useInterval } from "../ui";
import { StackFixes, useStack } from "./EnvChip";
import "./localenv.css";

const VERB: Record<LocalEnvAction, string> = { up: "Starting", down: "Stopping", seed: "Seeding", migrate: "Migrating" };

export function LocalEnvCard({ slug, productionData }: { slug: string; productionData: boolean }) {
  const [status, setStatus] = useState<LocalEnvStatus | null>(null);
  const [error, setError] = useState<string | null>(null);
  const [refreshing, setRefreshing] = useState(false);
  const [ask, setAsk] = useState<"down" | "seed" | null>(null);
  const [busy, setBusy] = useState<LocalEnvAction | "use" | "ai" | "cleanup" | null>(null);
  const [logs, setLogs] = useState<string | null>(null);
  const { stack, refresh: refreshStack } = useStack(slug);

  const load = useCallback(
    (fresh = false) => {
      setRefreshing(true);
      api.localEnv(slug, fresh).then(
        (s) => (setStatus(s), setError(null), setRefreshing(false)),
        (err: unknown) => (setError(errorMessage(err)), setRefreshing(false)),
      );
    },
    [slug],
  );
  useEffect(() => load(), [load]);
  // Live while an action runs: the daemon runs it in the background.
  useInterval(() => load(), status?.running ? 2_000 : null);

  const run = async (act: LocalEnvAction, confirm = false) => {
    setBusy(act);
    const s = await action(() => (act === "migrate" ? localenvApi.migrate(slug) : api.localEnvAction(slug, act, confirm)));
    setBusy(null);
    setAsk(null);
    if (s) setStatus(s);
  };
  const cleanup = async () => {
    setBusy("cleanup");
    const r = await action(() => localenvApi.cleanupSignups(slug), { success: "Fresh accounts cleaned up" });
    setBusy(null);
    if (r) load(true);
  };
  const setUse = async (use: boolean) => {
    setBusy("use");
    const s = await action(() => api.setLocalEnvUse(slug, use), { success: use ? "Captures use the local environment" : "Captures use the app's own settings" });
    setBusy(null);
    if (s) setStatus(s);
  };
  const setupWithAi = async () => {
    setBusy("ai");
    const t = await action(() => api.localEnvSetupTask(slug), { success: "T3 is setting up the local environment" });
    setBusy(null);
    if (!t) return;
    upsertTask(t);
    load();
  };
  const showLogs = async () => {
    const res = await action(() => api.localEnvLogs(slug, 200));
    if (res) setLogs(res.output || "(no output)");
  };

  return (
    <section className="set-card setup-card localenv" id="setup-local-env" aria-labelledby="setup-local-env-title">
      <header className="set-card__head">
        <div className="set-card__id">
          <h3 className="set-card__title" id="setup-local-env-title">
            Local environment
          </h3>
          <p className="set-card__desc">Run the app's database, auth and other backing services on this Mac with Docker, so captures never depend on production. Commands run in the project folder; nothing here is shown to guests.</p>
        </div>
        <div className="set-card__actions">
          <Button size="sm" variant="ghost" icon="refresh" loading={refreshing && !!status} onClick={() => load(true)}>
            Check again
          </Button>
        </div>
      </header>
      {error && !status ? <ErrorState size="compact" error={error} onRetry={() => load(true)} /> : !status ? <SkeletonText lines={4} /> : body()}
    </section>
  );

  // A plain function, not a component: polling re-renders must not remount the dialogs.
  function body() {
    const s = status!;
    const { docker, detected, plan } = s;
    const dockerOk = docker.running && docker.compose.available;
    const needsDocker = plan.compose.length > 0;
    // The daemon's own check (seedProblem: localEnv.env must exist and point at this machine), plus the
    // page's unsaved "production data" tick.
    const seedBlocked = !!s.seedProblem || ((s.productionData || productionData) && !s.useForCaptures);
    const envKeys = Object.keys(plan.env);
    return (
      <div className="localenv__body">
        {s.servicesUnknown && (
          <Callout tone="warning" title={s.servicesUnknown}>
            The containers may still be up. Restart Docker Desktop if this stays.
          </Callout>
        )}
        {/* Docker matters only to a stack that runs containers (compose, or vibeboard's own Postgres): a SQLite app has none. */}
        {docker.problem && (needsDocker || /\bdocker\b/.test(plan.up ?? "")) ? (
          <Callout tone="warning" title={docker.problem}>
            <ul className="localenv__hints">
              {docker.hints.map((h) => (
                <li key={h.title} className="localenv__hint">
                  <span className="localenv__hint-title">{h.title}</span>
                  {h.command && (
                    <span className="localenv__cmd">
                      <code>{h.command}</code>
                      <CopyButton text={h.command} label={`Copy: ${h.command}`} />
                    </span>
                  )}
                  {h.url && (
                    <a href={h.url} target="_blank" rel="noreferrer" className="localenv__link">
                      {new URL(h.url).host} <Icon name="external" size={12} />
                    </a>
                  )}
                  {h.note && <span className="localenv__note">{h.note}</span>}
                </li>
              ))}
            </ul>
          </Callout>
        ) : (
          <p className="localenv__docker">
            <Badge tone="done" dot>
              {docker.runtimeLabel ?? "Docker"} {docker.serverVersion ?? docker.version}
            </Badge>
            <span>compose {docker.compose.version}</span>
            {docker.context && <span className="localenv__muted">context {docker.context}</span>}
          </p>
        )}

        {stack && (stack.adopted || stack.owner === "other-checkout" || stack.owner === "unmanaged" || stack.conflicts.length > 0) && (
          <Callout
            tone="warning"
            title={stack.adopted ? `Using the stack of ${stack.composeProject}` : stack.owner === "unmanaged" ? "A container outside compose holds this project's ports" : `Another checkout runs this stack: ${stack.composeProject}`}
            actions={<StackFixes project={slug} stack={stack} onDone={() => (load(true), refreshStack(true))} />}
          >
            {stack.adopted ? "Start and Stop leave it alone; logs, status and the database tools use it." : "Two checkouts of one project cannot both run it. Use that stack, or stop it and start ours."}
          </Callout>
        )}
        {stack?.notes.map((n) => (
          <p key={n} className="localenv__muted">
            {n}
          </p>
        ))}

        <div className="localenv__stack">
          <div className="localenv__stack-head">
            <span className="localenv__label">What the repo has</span>
            <Badge tone={s.source === "config" ? "done" : s.source === "detected" ? "pending" : "neutral"}>{s.source === "config" ? "vibeboard.config.json localEnv" : s.source === "detected" ? "Detected" : "Nothing yet"}</Badge>
          </div>
          <ul className="localenv__found">
            {detected.compose.map((f) => (
              <li key={f}>
                Compose file <code>{f}</code>
              </li>
            ))}
            {detected.supabase && (
              <li>
                Supabase local stack <code>{detected.supabase.config}</code>
                {detected.supabase.apiPort ? ` (API on :${detected.supabase.apiPort})` : ""}
              </li>
            )}
            {detected.prisma && (
              <li>
                Prisma <code>{detected.prisma.schema}</code>
                {detected.prisma.seed ? (
                  <>
                    , seed <code>{detected.prisma.seed}</code>
                  </>
                ) : (
                  ", no seed yet"
                )}
              </li>
            )}
            {detected.scripts.map((sc) => (
              <li key={sc.name}>
                Script <code>{sc.name}</code> <span className="localenv__muted">({sc.kind})</span>
              </li>
            ))}
            {detected.envExample && (
              <li>
                <code>{detected.envExample.file}</code> points at this machine for {detected.envExample.keys.map((k) => k.key).join(", ")}
              </li>
            )}
            {detected.notes.map((n) => (
              <li key={n} className="localenv__muted">
                {n}
              </li>
            ))}
          </ul>
          {(plan.up || plan.down || plan.seed) && (
            <dl className="localenv__plan">
              {plan.up && (
                <>
                  <dt>Start</dt>
                  <dd>
                    <code>{plan.up}</code>
                  </dd>
                </>
              )}
              {plan.down && (
                <>
                  <dt>Stop</dt>
                  <dd>
                    <code>{plan.down}</code>
                  </dd>
                </>
              )}
              {plan.seed && (
                <>
                  <dt>Seed</dt>
                  <dd>
                    <code>{plan.seed}</code>
                  </dd>
                </>
              )}
            </dl>
          )}
        </div>

        <div className="localenv__actions">
          <Button variant="primary" size="sm" icon="play" disabled={!plan.up || !!s.adopted || !!s.running || (!dockerOk && needsDocker) || !docker.running} loading={busy === "up"} onClick={() => void run("up")}>
            Start
          </Button>
          <Button size="sm" icon="stop" disabled={!plan.down || !!s.adopted || !!s.running || !docker.running} loading={busy === "down"} onClick={() => setAsk("down")}>
            Stop
          </Button>
          <Button size="sm" icon="wand" disabled={!plan.seed || !!s.running || seedBlocked || (needsDocker && !docker.running)} loading={busy === "seed"} onClick={() => setAsk("seed")}>
            Seed
          </Button>
          {plan.compose.length > 0 && docker.running && (
            <Button size="sm" variant="ghost" icon="logs" onClick={() => void showLogs()}>
              Logs
            </Button>
          )}
          <span className="localenv__spacer" />
          <SetupTaskLink slug={slug} taskId={s.setupTaskId} />
          <Button size="sm" variant="accent" icon="sparkle" loading={busy === "ai"} onClick={() => void setupWithAi()}>
            Set up with AI
          </Button>
        </div>
        {seedBlocked && plan.seed && <p className="localenv__muted">{s.seedProblem ?? "This app runs against production data: turn on “Use the local environment for captures” before seeding, so the seed only reaches the local stack."}</p>}

        {s.running && (
          <p className="localenv__running" role="status">
            <Spinner size={14} /> {VERB[s.running.action]}: <code>{s.running.command}</code> <RelativeTime date={s.running.startedAt} />
          </p>
        )}

        {s.services.length > 0 && (
          <table className="localenv__services">
            <thead>
              <tr>
                <th>Service</th>
                <th>State</th>
                <th>Ports</th>
              </tr>
            </thead>
            <tbody>
              {s.services.map((svc) => (
                <tr key={svc.name || svc.service}>
                  <td>
                    <code>{svc.service}</code>
                  </td>
                  <td>
                    <Badge tone={svc.state === "running" ? (svc.health && svc.health !== "healthy" ? "pending" : "done") : svc.state === "exited" ? "error" : "neutral"} dot>
                      {svc.status || svc.state}
                    </Badge>
                  </td>
                  <td className="localenv__muted">{svc.ports || "—"}</td>
                </tr>
              ))}
            </tbody>
          </table>
        )}

        {s.last && !s.running && (
          <CodeBlock
            className={cx("localenv__output", !s.last.ok && "is-failed")}
            title={
              <>
                {s.last.action === "up" ? "Start" : s.last.action === "down" ? "Stop" : s.last.action === "migrate" ? "Migrate" : "Seed"} {s.last.ok ? "finished" : s.last.timedOut ? "timed out" : `failed (exit ${s.last.code ?? "?"})`} <RelativeTime date={s.last.finishedAt} />
                {s.last.truncated ? " · the end of the output" : ""}
              </>
            }
            code={s.last.output.trim() || "(no output)"}
            maxHeight={240}
          />
        )}
        {logs !== null && <CodeBlock title="docker compose logs (last 200 lines)" code={logs} maxHeight={320} />}

        {s.signups.issued > 0 && (
          <p className="localenv__muted">
            {s.signups.issued} fresh account{s.signups.issued === 1 ? "" : "s"}, {s.signups.pending} not cleaned
            {s.signups.pending > 0 && (
              <>
                {" · "}
                <Button size="sm" variant="ghost" loading={busy === "cleanup"} disabled={!plan.cleanup} onClick={() => void cleanup()}>
                  Clean up now
                </Button>
                {!plan.cleanup && " (no localEnv.cleanup command yet)"}
              </>
            )}
          </p>
        )}

        <Switch
          checked={s.useForCaptures}
          disabled={busy === "use"}
          onChange={(v) => void setUse(v)}
          label="Use the local environment for captures"
          description={
            envKeys.length
              ? `Captures' dev servers and flows get ${envKeys.join(", ")} from localEnv.env, on this Mac.`
              : "No localEnv.env in vibeboard.config.json yet, so captures run as they do now. Set up with AI adds it."
          }
        />

        <ConfirmDialog
          open={ask === "down"}
          onClose={() => setAsk(null)}
          onConfirm={() => void run("down", true)}
          title="Stop the local environment?"
          confirmLabel="Stop"
          danger
          busy={busy === "down"}
        >
          Runs <code>{plan.down}</code> in the project folder. Its containers stop; their volumes (the local data) stay.
        </ConfirmDialog>
        <ConfirmDialog open={ask === "seed"} onClose={() => setAsk(null)} onConfirm={() => void run("seed", true)} title="Seed the local database?" confirmLabel="Seed" busy={busy === "seed"}>
          Runs <code>{plan.seed}</code> in the project folder, with {envKeys.join(", ")} from localEnv.env pointing at the local stack. It writes test data and test accounts into the local database.
        </ConfirmDialog>
      </div>
    );
  }
}

function SetupTaskLink({ slug, taskId }: { slug: string; taskId: string | null }) {
  const { data: task } = useTask(taskId);
  if (!task) return null;
  return (
    <Link to={paths.task(slug, task.number)} className="localenv__task">
      Thread #{task.number} · {task.state}
    </Link>
  );
}
