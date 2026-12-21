// The T3 side of a task: thread state, model · variant (changeable), runtime mode, Stop,
// Open in T3, Retry preparation, and the banners for states that need a decision.
import { useEffect, useState, type ReactNode } from "react";
import type { RuntimeMode, Task } from "../../../src/shared/types";
import { api } from "../api";
import { navigate, paths } from "../router";
import { action, useCatalog } from "../state";
import { Badge, Button, Callout, CopyButton, Icon, IconButton, ModelPicker, Popover, RelativeTime, Select, TextField, ThreadStateChip, Tooltip, shortSha } from "../ui";
import { ApplyProgress } from "./ApplyDialog";
import { useTaskPr } from "./prTask";
import { RichText } from "./RichText";

export const RUNTIME_MODES: { value: RuntimeMode; label: string; description: string }[] = [
  { value: "approval-required", label: "Ask for approval", description: "The agent asks before edits and commands" },
  { value: "auto-accept-edits", label: "Auto-accept edits", description: "Edits go through; commands ask" },
  { value: "auto", label: "Auto", description: "T3 decides what needs approval" },
  { value: "full-access", label: "Full access", description: "No approvals (T3's usual default)" },
];

export function ThreadBlock({ task, compact }: { task: Task; compact?: boolean }) {
  const catalog = useCatalog();
  const th = task.thread;
  const [stopping, setStopping] = useState(false);
  const [retrying, setRetrying] = useState(false);
  const failedPreparing = task.state === "failed" && !task.setupAt;

  if (!th)
    return (
      <div className="t3card t3card--pending">
        <div className="t3card__top">
          <Badge tone="stale" icon="clock">
            No thread yet
          </Badge>
          <span className="t3card__title muted">{task.state === "waiting-t3" ? "Sent when T3 is back" : "T3 is creating the thread…"}</span>
        </div>
        {failedPreparing && (
          <Button size="sm" icon="refresh" loading={retrying} onClick={async () => {
            setRetrying(true);
            await action(() => api.retryTaskPreparation(task.id), { success: "Retrying preparation" });
            setRetrying(false);
          }}>
            Retry preparation
          </Button>
        )}
      </div>
    );

  return (
    <div className={compact ? "t3card t3card--compact" : "t3card"}>
      <div className="t3card__top">
        <span className="t3card__t3" aria-hidden="true">T3</span>
        <span className="t3card__title" title={th.title ?? undefined}>
          {th.title ?? "Untitled thread"}
        </span>
        <ThreadStateChip state={th.state} />
      </div>
      <div className="t3card__controls">
        <ModelPicker
          size="sm"
          label="Model for this thread"
          value={th.model ?? task.model}
          allowDefault={false}
          catalog={catalog}
          onChange={(m) => {
            if (m) void action(() => api.setTaskModel(task.id, m), { success: "Model changed for the next turn" });
          }}
          disabled={th.archived}
        />
        <Select
          size="sm"
          label="Runtime mode"
          hideLabel
          value={th.runtimeMode ?? ""}
          onChange={(e) => void action(() => api.setTaskRuntimeMode(task.id, e.target.value as RuntimeMode), { success: "Runtime mode changed" })}
          options={[...(th.runtimeMode ? [] : [{ value: "", label: "T3 default" }]), ...RUNTIME_MODES.map((r) => ({ value: r.value, label: r.label }))]}
          disabled={th.archived}
          className="t3card__runtime"
        />
        <span className="t3card__spacer" />
        {th.state === "working" && (
          <Button size="sm" variant="danger" icon="stop" loading={stopping} onClick={async () => {
            setStopping(true);
            await action(() => api.interruptTask(task.id), { success: "Stopped the run" });
            setStopping(false);
          }}>
            Stop
          </Button>
        )}
        {failedPreparing && (
          <Button size="sm" icon="refresh" loading={retrying} onClick={async () => {
            setRetrying(true);
            await action(() => api.retryTaskPreparation(task.id), { success: "Retrying preparation" });
            setRetrying(false);
          }}>
            Retry preparation
          </Button>
        )}
        {th.link && (
          <a className="btn btn--secondary btn--sm" href={th.link}>
            <span className="btn__label">Open in T3</span>
            <Icon name="arrow-up-right" size={14} className="btn__icon" />
          </a>
        )}
      </div>
      {!compact && (
        <dl className="t3card__facts">
          {task.branch && (
            <div>
              <dt>Branch</dt>
              <dd className="mono t3card__path" title={task.branch}>
                {task.branch}
              </dd>
            </div>
          )}
          <div>
            <dt>Lands on</dt>
            <dd className="mono">{task.targetBranch}</dd>
          </div>
          {task.forkSha && (
            <div>
              <dt>Forked at</dt>
              <dd>
                <Tooltip label="The exact state you commented on, uncommitted changes included (refs/vibeboard/tasks/…/fork)">
                  <span className="mono" tabIndex={0}>
                    {shortSha(task.forkSha)}
                  </span>
                </Tooltip>
              </dd>
            </div>
          )}
          {task.worktreePath && (
            <div>
              <dt>Worktree</dt>
              <dd className="mono t3card__path" title={task.worktreePath}>
                {task.worktreePath.replace(/^\/Users\/[^/]+/, "~")}
              </dd>
            </div>
          )}
          {th.lastError && (
            <div>
              <dt>Last error</dt>
              <dd className="t3card__err">{th.lastError}</dd>
            </div>
          )}
        </dl>
      )}
    </div>
  );
}

// ---------------------------------------------------------------- header actions

/**
 * The thread's header actions, one row of 28px icon buttons in a fixed order: Stop (while it works), Retry
 * preparation (when that failed), Open in T3, then ⋯ with the model and the access mode.
 */
export function ThreadActions({ task }: { task: Task }) {
  const catalog = useCatalog();
  const th = task.thread;
  const [stopping, setStopping] = useState(false);
  const [retrying, setRetrying] = useState(false);
  const failedPreparing = task.state === "failed" && !task.setupAt;
  return (
    <span className="thread-actions">
      {th?.state === "working" && (
        <IconButton
          icon="stop"
          size="sm"
          label="Stop"
          loading={stopping}
          onClick={async () => {
            setStopping(true);
            await action(() => api.interruptTask(task.id), { success: "Stopped the run" });
            setStopping(false);
          }}
        />
      )}
      {failedPreparing && (
        <IconButton
          icon="refresh"
          size="sm"
          label="Retry preparation"
          loading={retrying}
          onClick={async () => {
            setRetrying(true);
            await action(() => api.retryTaskPreparation(task.id), { success: "Retrying preparation" });
            setRetrying(false);
          }}
        />
      )}
      {th?.link && (
        <Tooltip label="Open in T3">
          <a className="icon-btn icon-btn--ghost icon-btn--sm" href={th.link} aria-label="Open in T3">
            <Icon name="arrow-up-right" size={15} />
          </a>
        </Tooltip>
      )}
      {th && (
        <Popover title="Thread settings" placement="bottom-end" width={280} trigger={(p) => <IconButton {...p} icon="more" size="sm" label="Model and access" />}>
          <div className="thread-actions__menu">
            <ModelPicker
              size="sm"
              label="Model"
              value={th.model ?? task.model}
              allowDefault={false}
              catalog={catalog}
              onChange={(m) => {
                if (m) void action(() => api.setTaskModel(task.id, m), { success: "Model changed for the next turn" });
              }}
              disabled={th.archived}
            />
            <Select
              size="sm"
              label="Access"
              value={th.runtimeMode ?? ""}
              onChange={(e) => void action(() => api.setTaskRuntimeMode(task.id, e.target.value as RuntimeMode), { success: "Access changed" })}
              options={[...(th.runtimeMode ? [] : [{ value: "", label: "T3 default" }]), ...RUNTIME_MODES.map((r) => ({ value: r.value, label: r.label }))]}
              disabled={th.archived}
            />
          </div>
        </Popover>
      )}
    </span>
  );
}

/** Details: branch, lands on, forked at and worktree, each on one line with a copy button; `children` after them. */
export function ThreadDetails({ task, children }: { task: Task; children?: ReactNode }) {
  const rows: { label: string; value: string; shown?: string; hint?: string }[] = [];
  if (task.branch) rows.push({ label: "Branch", value: task.branch });
  rows.push({ label: "Lands on", value: task.targetBranch, hint: "Apply lands here: the branch the commented screenshot came from" });
  if (task.forkSha) rows.push({ label: "Forked at", value: task.forkSha, shown: shortSha(task.forkSha), hint: "The exact state you commented on, uncommitted changes included" });
  if (task.worktreePath) rows.push({ label: "Worktree", value: task.worktreePath, shown: task.worktreePath.replace(/^\/Users\/[^/]+/, "~") });
  return (
    <Popover title="Details" showTitle placement="bottom-end" width={360} trigger={(p) => <IconButton {...p} icon="info" size="sm" label="Details" />}>
      <dl className="thread-details">
        {rows.map((r) => (
          <div key={r.label} className="thread-details__row">
            <dt title={r.hint}>{r.label}</dt>
            <dd className="mono" title={r.value}>
              {r.shown ?? r.value}
            </dd>
            <CopyButton text={r.value} label={`Copy ${r.label.toLowerCase()}`} />
          </div>
        ))}
      </dl>
      {children}
    </Popover>
  );
}

// ---------------------------------------------------------------- banners

/** A task that stopped on an error: failed, or still in review / waiting with the error of its last run. */
export function needsHealing(task: Task): boolean {
  if (task.state === "failed") return true;
  return !!task.error && !!task.threadId && ["review", "no-changes", "needs-you"].includes(task.state) && !!task.heal;
}

export function TaskBanners({ task, slug, onApplyProgress }: { task: Task; slug: string; onApplyProgress?: () => void }) {
  if (task.state === "failed") return <HealBanner task={task} />;
  if (needsHealing(task))
    return (
      <>
        <HealBanner task={task} />
        <StateBanner task={task} slug={slug} onApplyProgress={onApplyProgress} />
      </>
    );
  return <StateBanner task={task} slug={slug} onApplyProgress={onApplyProgress} />;
}

/** Date.now(), re-rendering every second while `on` (the heal countdown). */
function useSecondTicker(on: boolean): number {
  const [now, setNow] = useState(Date.now());
  useEffect(() => {
    if (!on) return;
    setNow(Date.now());
    const t = setInterval(() => setNow(Date.now()), 1000);
    return () => clearInterval(t);
  }, [on]);
  return now;
}

/** The error, what self-heal is doing about it, and Heal with AI (with an optional hint). */
export function HealBanner({ task, compact }: { task: Task; compact?: boolean }) {
  const heal = task.heal;
  const now = useSecondTicker(!!heal?.nextAt);
  const [hint, setHint] = useState("");
  const [busy, setBusy] = useState(false);
  const waitMs = heal?.nextAt ? new Date(heal.nextAt).getTime() - now : 0;
  const scheduled = waitMs > 0;
  const exhausted = !!heal && heal.attempts >= heal.max && !scheduled;
  const unhealable = /waits for a sign-in|Not captured: .*sign|Could not record the commented state|overlap this change/i.test(task.error ?? "");
  const title = scheduled
    ? `Healing itself in ${Math.ceil(waitMs / 1000)}s`
    : exhausted
      ? "It couldn't heal itself"
      : task.state === "failed"
        ? task.setupAt
          ? "The thread failed"
          : "Preparation failed"
        : "The last run stopped on an error";
  const status = !heal
    ? null
    : scheduled
      ? `Self-heal ${heal.attempts + 1} of ${heal.max}: vibeboard sends the error to the agent so it finds the cause and fixes it.`
      : heal.attempts > 0
        ? `Healed ${heal.attempts} time${heal.attempts === 1 ? "" : "s"}${heal.max ? ` (${Math.min(heal.attempts, heal.max)} of ${heal.max} automatic)` : ""}.`
        : !heal.auto
          ? "Automatic healing is off for this thread."
          : null;
  const run = async () => {
    setBusy(true);
    const t = await action(() => api.healTask(task.id, hint.trim() || undefined), { success: task.threadId ? "Sent the error to the agent to heal" : "Relaunching the thread" });
    setBusy(false);
    if (t) setHint("");
  };
  return (
    <Callout
      tone={scheduled ? "agent" : "error"}
      icon={scheduled ? "wand" : "error"}
      title={title}
      className="heal-banner"
      actions={
        unhealable ? undefined : (
          <div className="heal-banner__actions">
            {!compact && <TextField size="sm" label="Hint for the agent" hideLabel placeholder="Optional hint for the agent" value={hint} onChange={(e) => setHint(e.target.value)} onKeyDown={(e) => e.key === "Enter" && void run()} />}
            <Button size="sm" variant="primary" icon="wand" loading={busy} onClick={() => void run()}>
              {scheduled ? "Heal now" : "Heal with AI"}
            </Button>
          </div>
        )
      }
    >
      <span className="heal-banner__error">{task.error ?? task.thread?.lastError ?? "Something went wrong."}</span>
      {status && (
        <span className="heal-banner__status">
          {status}
          {heal?.lastAt && !scheduled && (
            <>
              {" "}
              Last <RelativeTime date={heal.lastAt} />.
            </>
          )}
        </span>
      )}
      {unhealable && <span className="heal-banner__status">An agent can't fix this one from its worktree: it needs you.</span>}
      {task.state === "failed" && !task.setupAt && !task.threadId && <span className="heal-banner__status">If it is the worktree setup, fix worktree.install or copyFiles in vibeboard.config.json and retry preparation.</span>}
    </Callout>
  );
}

function StateBanner({ task, slug, onApplyProgress }: { task: Task; slug: string; onApplyProgress?: () => void }) {
  const pending = task.thread?.pendingRequest;
  switch (task.state) {
    case "needs-you":
      return pending ? <NeedsYouBanner task={task} /> : <Callout tone="warning" icon="bell" title="The agent is waiting on you">Answer in the conversation below.</Callout>;
    case "waiting-t3":
      return (
        <Callout
          tone="info"
          icon="clock"
          title="Waiting for T3"
          actions={
            <Button size="sm" icon="plug" onClick={() => navigate(paths.settings("overview"))}>
              Connect T3
            </Button>
          }
        >
          T3 is offline, so this thread is in the outbox. It is sent as soon as T3 is back; nothing is lost.
        </Callout>
      );
    case "failed":
      return (
        <Callout tone="error" title={task.setupAt ? "The thread failed" : "Preparation failed"}>
          {task.error ?? "Something went wrong."}
          {!task.setupAt && " Fix the setup (worktree.install, copyFiles in vibeboard.config.json) and retry preparation."}
        </Callout>
      );
    case "no-changes":
      return (
        <Callout tone="info" icon="info" title="The turn ended without changes">
          The agent didn't change the worktree. Reply in the conversation to ask again, or discard the thread.
        </Callout>
      );
    case "applying":
      return (
        <div className="banner-card">
          <div className="banner-card__head">
            <span className="banner-card__title">Applying Try {task.apply?.iteration}</span>
            {onApplyProgress && (
              <Button size="sm" variant="ghost" onClick={onApplyProgress}>
                Details
              </Button>
            )}
          </div>
          <ApplyProgress task={task} />
        </div>
      );
    case "push-failed":
      return <PushFailedBanner task={task} slug={slug} />;
    case "pr-open":
      return (
        <Callout tone="agent" icon="pull-request" title={task.pr ? `In PR #${task.pr.number}` : "PR open"}>
          {task.pr ? (
            <>
              Try {task.appliedIteration} is in a pull request{task.pr.checks ? ` (checks: ${task.pr.checks})` : ""}. When it merges, the comments resolve and the thread settles.{" "}
              <a href={task.pr.url} target="_blank" rel="noreferrer noopener">
                Open PR
              </a>
            </>
          ) : (
            "Waiting for the PR to merge."
          )}
        </Callout>
      );
    case "applied":
      return (
        <Callout tone="success" icon="check" title={`Applied Try ${task.appliedIteration ?? ""} on ${task.targetBranch}`}>
          {task.appliedCommit ? (
            <>
              Commit <span className="mono">{shortSha(task.appliedCommit)}</span>. The comments are resolved and the T3 thread is settled.
            </>
          ) : (
            "The comments are resolved and the T3 thread is settled."
          )}{" "}
          <a href={paths.board(slug)} onClick={(e) => { e.preventDefault(); navigate(paths.board(slug)); }}>
            See it on the board
          </a>
        </Callout>
      );
    case "discarded":
      return (
        <Callout tone="info" icon="trash" title="Discarded">
          The worktree is gone and the thread is archived; its tries are kept as refs. The comments stay open: send them again with another model from the board.
        </Callout>
      );
    default:
      return null;
  }
}

function NeedsYouBanner({ task }: { task: Task }) {
  const req = task.thread!.pendingRequest!;
  const [text, setText] = useState("");
  const [busy, setBusy] = useState<"approve" | "deny" | "answer" | null>(null);
  const respond = async (kind: "approve" | "deny" | "answer") => {
    setBusy(kind);
    await action(() => api.respondToTask(task.id, kind === "answer" ? { requestId: req.id, text: text.trim() } : { requestId: req.id, decision: kind, text: text.trim() || undefined }), {
      success: kind === "approve" ? "Approved" : kind === "deny" ? "Denied" : "Answer sent",
    });
    setBusy(null);
  };
  const isApproval = /approv|permission|command|plan/i.test(req.kind);
  return (
    <div className="needs-banner" role="region" aria-label="The agent needs you">
      <div className="needs-banner__head">
        <span className="needs-banner__icon" aria-hidden="true">
          <Icon name="bell" size={16} />
        </span>
        <div className="needs-banner__text">
          <span className="needs-banner__kind">{isApproval ? "Approval requested" : "The agent asks"}</span>
          <RichText className="needs-banner__summary" text={req.summary ?? "The agent is waiting on you."} />
        </div>
      </div>
      <form
        className="needs-banner__form"
        onSubmit={(e) => {
          e.preventDefault();
          if (text.trim()) void respond("answer");
        }}
      >
        <TextField label="Answer" hideLabel size="sm" placeholder={isApproval ? "Add a note (optional)" : "Type your answer…"} value={text} onChange={(e) => setText(e.target.value)} />
        {isApproval ? (
          <>
            <Button size="sm" variant="ghost" icon="x" loading={busy === "deny"} onClick={() => void respond("deny")} type="button">
              Deny
            </Button>
            <Button size="sm" variant="primary" icon="check" loading={busy === "approve"} onClick={() => void respond("approve")} type="button">
              Approve
            </Button>
          </>
        ) : (
          <Button size="sm" variant="primary" icon="send" loading={busy === "answer"} disabled={!text.trim()} type="submit">
            Answer
          </Button>
        )}
      </form>
    </div>
  );
}

function PushFailedBanner({ task, slug }: { task: Task; slug: string }) {
  const [busy, setBusy] = useState<"retry" | "pr" | null>(null);
  // A task on a pull request pushes the PR's branch: opening another PR is refused (pr_task).
  const pr = useTaskPr(task, slug);
  return (
    <Callout
      tone="error"
      icon="warning"
      title={`Landed on ${task.targetBranch}, the push was rejected`}
      actions={
        <>
          <Button size="sm" variant="primary" icon="refresh" loading={busy === "retry"} onClick={async () => {
            setBusy("retry");
            await action(() => api.retryApply(task.id));
            setBusy(null);
          }}>
            Retry push
          </Button>
          {!pr && (
            <Button size="sm" icon="pull-request" loading={busy === "pr"} onClick={async () => {
              setBusy("pr");
              await action(() => api.applyTask(task.id, { iteration: task.appliedIteration ?? task.iterations.at(-1)?.n ?? 1, mode: "pr", push: true }), { success: "Opening a PR" });
              setBusy(null);
            }}>
              Open PR
            </Button>
          )}
        </>
      }
    >
      {task.apply?.error ?? "origin has commits that are not in your branch."}
      {task.appliedCommit && (
        <>
          {" "}The commit <span className="mono">{shortSha(task.appliedCommit)}</span> is on your local {task.targetBranch}.
        </>
      )}
    </Callout>
  );
}
