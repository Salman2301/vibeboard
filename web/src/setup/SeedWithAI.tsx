// "Auto-seed with AI" on the setup page's Sign-ins card (owner only): a T3 seed task writes a seed script that
// creates one test account per signed-in role, runs it against a local environment only, and hands the sign-ins
// to vibeboard (submit_accounts → accounts.json on this Mac). The button is off, with the reason, when the
// project runs against production data without a local environment, and while the newest seed task is open
// (running, or done but not applied or discarded: the server's rule, seedOpenReason). A confirm lists the roles;
// then the task's progress (links to the task and its T3 thread) and "Seeded 3 accounts: …" once they arrive.
// Passwords are never shown here: the status carries role ids and emails only.
import { useCallback, useEffect, useRef, useState } from "react";
import { SEED_RUNNING_STATES, seedOpenReason, seedResultLine, type SeedStatus } from "../../../src/shared/seed.ts";
import { api, errorMessage } from "../api";
import { Link, paths } from "../router";
import { action, upsertTask, useTask } from "../state";
import { Button, Callout, ConfirmDialog, Icon, TaskStateChip } from "../ui";

const POLL_MS = 4000;

export function SeedWithAI({ slug, onSeeded }: { slug: string; onSeeded: () => void }) {
  const [status, setStatus] = useState<SeedStatus | null>(null);
  const [error, setError] = useState<string | null>(null);
  const [asking, setAsking] = useState(false);
  const [starting, setStarting] = useState(false);
  const { data: liveTask } = useTask(status?.task?.id ?? null);
  const seenAt = useRef<string | null | undefined>(undefined);
  const alive = useRef(true);
  useEffect(() => {
    alive.current = true;
    return () => {
      alive.current = false;
    };
  }, []);

  const load = useCallback(() => {
    api.seedStatus(slug).then(
      (s) => {
        if (!alive.current) return;
        setError(null);
        setStatus(s);
        // New accounts arrived since the card opened: the Sign-ins list reloads.
        const at = s.result?.at ?? null;
        if (seenAt.current !== undefined && at && at !== seenAt.current) onSeeded();
        seenAt.current = at;
      },
      (err: unknown) => alive.current && setError(errorMessage(err)),
    );
  }, [slug, onSeeded]);
  useEffect(load, [load]);

  const state = liveTask?.state ?? status?.task?.state ?? null;
  // The same rule as the server (../../../src/shared/seed.ts): one seed task open at a time.
  const running = !!state && SEED_RUNNING_STATES.includes(state);
  const open = status?.task && state ? seedOpenReason({ number: status.task.number, state }) : null;
  // While the task works, look for its hand-in.
  useEffect(() => {
    if (!running) return;
    const timer = setInterval(load, POLL_MS);
    return () => clearInterval(timer);
  }, [running, load]);
  // Once more when it stops working (not on unmount).
  const wasRunning = useRef(running);
  useEffect(() => {
    if (wasRunning.current && !running) load();
    wasRunning.current = running;
  }, [running, load]);

  const start = async () => {
    setStarting(true);
    const task = await action(() => api.startSeed(slug), { success: "T3 is seeding the sign-ins" });
    if (!alive.current) return;
    setStarting(false);
    setAsking(false);
    if (!task) return;
    upsertTask(task);
    load();
  };

  if (error) return <p className="setup-row">Auto-seed is unavailable: {error}</p>;
  if (!status || !status.roles.length) return null;
  const task = status.task;
  const result = status.result && (!task || status.result.taskId === task.id) ? status.result : null;
  const latest = liveTask?.thread?.latestMessage?.text;
  const threadLink = liveTask?.thread?.link ?? task?.threadLink ?? null;

  return (
    <div className="setup-task">
      <div className="setup-row">
        <Icon name="sparkle" size={16} />
        <span className="setup-row__text">
          No test accounts yet? A T3 task finds how the app creates users, writes a seed script for one account per role ({status.roles.map((r) => r.id).join(", ")}), runs it against your local environment only and saves the sign-ins here. The script comes back as a try to review and apply.
        </span>
        <span className="setup-row__actions">
          <Button variant="secondary" icon="sparkle" disabled={!!status.blocked || !!open} loading={starting} onClick={() => setAsking(true)} title={status.blocked ?? open ?? undefined}>
            {running ? "Seeding…" : "Auto-seed with AI"}
          </Button>
        </span>
      </div>
      {status.blocked && <Callout tone="warning">{status.blocked}</Callout>}
      {task && (
        <div className="setup-task__top">
          {state && <TaskStateChip state={state} />}
          <span className="setup-task__title">{liveTask?.title ?? `Seed sign-ins (task #${task.number})`}</span>
          <span className="setup-task__actions">
            {threadLink && (
              <a className="btn btn--secondary btn--sm" href={threadLink}>
                <span className="btn__label">Open in T3</span>
                <Icon name="arrow-up-right" size={14} className="btn__icon" />
              </a>
            )}
            <Link to={paths.task(slug, task.number)} className="btn btn--ghost btn--sm">
              <span className="btn__label">Thread #{task.number}</span>
            </Link>
          </span>
        </div>
      )}
      {running && latest && <p className="setup-task__latest">{latest}</p>}
      {state === "needs-you" && <Callout tone="warning">The agent is waiting on you: answer it in T3 or on the thread's page.</Callout>}
      {result ? (
        <Callout tone="success">{seedResultLine(result)}. Review the seed script on the task, then apply it.</Callout>
      ) : (
        task && !running && <p className="setup-task__latest">The task handed in no sign-ins: open it to see why.</p>
      )}
      {open && !running && <p className="setup-task__latest">{open}</p>}
      <ConfirmDialog open={asking} onClose={() => setAsking(false)} onConfirm={() => void start()} busy={starting} title="Auto-seed sign-ins with AI?" confirmLabel="Start seeding">
        <p style={{ overflowWrap: "anywhere" }}>A T3 task writes a seed script and runs it against your local environment{status.localEnv ? ` (${status.localEnv.description})` : ""}, creating one test account per role:</p>
        <ul>
          {status.roles.map((r) => (
            <li key={r.id}>
              {r.title} ({r.id}): <code>{r.email}</code>
            </li>
          ))}
        </ul>
        <p>vibeboard generates the passwords on this Mac in a private file the agent's seed command loads (it is told never to read them out); they are saved here only and never shown. Existing sign-ins of these roles are replaced.</p>
      </ConfirmDialog>
    </div>
  );
}
