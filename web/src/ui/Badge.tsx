// Badges / chips and the status vocabulary of vibeboard (labels + tones for every state).
import type { ReactNode } from "react";
import type { RunStatus, ScreenBadge, TaskKind, TaskState, ThreadState } from "../../../src/shared/types";
import { Icon, type IconName } from "./icons";
import { PathLoader } from "./PathLoader";
import { cx } from "./util";

/** Tones map 1:1 to the status tokens (try = --status-iteration-*). */
export type Tone = "fresh" | "agent" | "needs" | "error" | "done" | "uncommitted" | "stale" | "pending" | "unexpected" | "try" | "neutral";

export interface BadgeProps {
  tone?: Tone;
  /** soft: tinted (default) · solid: filled · outline: border only. */
  variant?: "soft" | "solid" | "outline";
  size?: "sm" | "md";
  icon?: IconName;
  /** A leading dot; "live" pulses (working). */
  dot?: boolean | "live";
  /** The path loader (a small pin being drawn) before the label (agent working). */
  live?: boolean;
  title?: string;
  className?: string;
  children?: ReactNode;
}

export function Badge({ tone = "neutral", variant = "soft", size = "sm", icon, dot, live, title, className, children }: BadgeProps) {
  return (
    <span className={cx("badge", `badge--${tone}`, `badge--${variant}`, `badge--${size}`, className)} title={title}>
      {live ? <PathLoader shape="mini" className="badge__live" /> : dot ? <span className={cx("badge__dot", dot === "live" && "badge__dot--live")} aria-hidden="true" /> : null}
      {icon && <Icon name={icon} size={size === "md" ? 14 : 12} stroke={2.1} />}
      {children !== undefined && <span className="badge__label">{children}</span>}
    </span>
  );
}

/** Alias: chips and badges are the same component. */
export const Chip = Badge;

/** A small numeric bubble (tab counts, rail badges). */
export function Count({ n, tone = "neutral", max = 99, className, label }: { n: number; tone?: "neutral" | "accent" | "error" | "agent" | "try" | "needs"; max?: number; className?: string; label?: string }) {
  return (
    <span className={cx("count", `count--${tone}`, className)} aria-label={label}>
      {n > max ? `${max}+` : n}
    </span>
  );
}

// ---------------------------------------------------------------- the state vocabulary

export interface StateMeta {
  label: string;
  tone: Tone;
  icon?: IconName;
  /** In progress: show the live ring. */
  live?: boolean;
  /** One line for tooltips / guests. */
  description: string;
}

export const THREAD_STATE: Record<ThreadState, StateMeta> = {
  working: { label: "Working", tone: "agent", live: true, description: "The T3 thread is running" },
  needs: { label: "Needs you", tone: "needs", icon: "bell", description: "The agent is waiting on an answer or an approval" },
  error: { label: "Error", tone: "error", icon: "error", description: "The thread stopped with an error" },
  stopped: { label: "Stopped", tone: "stale", icon: "stop", description: "The run was interrupted" },
  done: { label: "Done", tone: "done", icon: "check", description: "The turn finished" },
  idle: { label: "Idle", tone: "neutral", description: "The thread has not run yet" },
};

export const TASK_STATE: Record<TaskState, StateMeta> = {
  "waiting-t3": { label: "Waiting for T3", tone: "stale", icon: "clock", description: "T3 is offline: queued in the outbox, sent when it is back" },
  sending: { label: "Sending", tone: "agent", live: true, description: "Launching the T3 thread" },
  preparing: { label: "Preparing", tone: "agent", live: true, description: "Creating the worktree and running setup" },
  working: { label: "Working", tone: "agent", live: true, description: "The agent is changing the code" },
  "needs-you": { label: "Needs you", tone: "needs", icon: "bell", description: "The agent is waiting on an answer, an approval or a plan" },
  capturing: { label: "Capturing", tone: "try", live: true, description: "The agent is done; its turn ended with changes and vibeboard is capturing the try" },
  review: { label: "Try ready", tone: "try", icon: "sparkle", description: "A try is waiting for your review" },
  "no-changes": { label: "No changes", tone: "stale", icon: "info", description: "The turn ended without changing the worktree" },
  applying: { label: "Applying", tone: "done", live: true, description: "Landing the try on the target branch" },
  "push-failed": { label: "Push failed", tone: "error", icon: "warning", description: "Landed locally but the push was rejected: retry or open a PR" },
  "pr-open": { label: "PR open", tone: "agent", icon: "pull-request", description: "Applied as a pull request, waiting for merge" },
  applied: { label: "Applied", tone: "done", icon: "check", description: "Landed on the target branch" },
  discarded: { label: "Discarded", tone: "neutral", icon: "trash", description: "The thread was discarded; its comments stay open" },
  failed: { label: "Failed", tone: "error", icon: "error", description: "The thread failed" },
  answered: { label: "Answered", tone: "done", icon: "check", description: "The question has its answer" },
};

export const RUN_STATUS: Record<RunStatus, StateMeta> = {
  queued: { label: "Queued", tone: "stale", icon: "clock", description: "Waiting for a free table" },
  leasing: { label: "Leasing", tone: "agent", live: true, description: "Taking a table" },
  preparing: { label: "Preparing", tone: "agent", live: true, description: "Starting dev servers and the device" },
  running: { label: "Running", tone: "agent", live: true, description: "Running the flows" },
  passed: { label: "Passed", tone: "done", icon: "check", description: "Every flow passed" },
  failed: { label: "Failed", tone: "error", icon: "error", description: "A flow failed" },
  cancelled: { label: "Cancelled", tone: "neutral", icon: "x", description: "Cancelled before it finished" },
};

export const SCREEN_BADGE: Record<ScreenBadge, StateMeta> = {
  uncommitted: { label: "Uncommitted", tone: "uncommitted", description: "Captured from uncommitted changes" },
  stale: { label: "Stale", tone: "stale", icon: "refresh", description: "Its inputs changed since this shot; recapture to update" },
  new: { label: "NEW", tone: "fresh", description: "First appeared in the last three days" },
  "try-ready": { label: "Try ready", tone: "try", icon: "sparkle", description: "A thread has a try for this screen waiting for review" },
  unexpected: { label: "Unexpected", tone: "unexpected", icon: "warning", description: "Changed on a commit recapture with no thread asking for it" },
  "from-base": { label: "From main", tone: "neutral", icon: "git-branch", description: "No shot on this branch; showing the base branch's" },
  failing: { label: "Failing", tone: "error", icon: "error", description: "Its flow failed on the last run; the last good shot stays" },
  flaky: { label: "Flaky", tone: "stale", icon: "zap", description: "Pixels changed without its inputs changing" },
  proposed: { label: "Proposed", tone: "agent", icon: "sparkle", description: "From a thread's new flow, not applied yet" },
};

function StateChip({ meta, size, variant, label, className }: { meta: StateMeta; size?: "sm" | "md"; variant?: BadgeProps["variant"]; label?: string; className?: string }) {
  return (
    <Badge tone={meta.tone} size={size} variant={variant} icon={meta.live ? undefined : meta.icon} live={meta.live} title={meta.description} className={className}>
      {label ?? meta.label}
    </Badge>
  );
}

export function ThreadStateChip({ state, size, className }: { state: ThreadState; size?: "sm" | "md"; className?: string }) {
  return <StateChip meta={THREAD_STATE[state]} size={size} className={className} />;
}

/** A design thread draws on the canvas instead of answering: its finished state reads "Designed". */
const DESIGNED: StateMeta = { label: "Designed", tone: "done", icon: "check", description: "The designer finished drawing on the canvas" };

/** How a thread's state reads for its kind: TASK_STATE, except a finished design thread reads "Designed". */
export function taskStateMeta(state: TaskState, kind?: TaskKind): StateMeta {
  return state === "answered" && kind === "design" ? DESIGNED : TASK_STATE[state];
}

export function TaskStateChip({ state, size, className, tryNumber, kind }: { state: TaskState; size?: "sm" | "md"; className?: string; /** "Try 2 ready" */ tryNumber?: number | null; kind?: TaskKind }) {
  const meta = taskStateMeta(state, kind);
  const label = state === "review" && tryNumber ? `Try ${tryNumber} ready` : undefined;
  return <StateChip meta={meta} size={size} label={label} className={className} />;
}

export function RunStatusChip({ status, size, className }: { status: RunStatus; size?: "sm" | "md"; className?: string }) {
  return <StateChip meta={RUN_STATUS[status]} size={size} className={className} />;
}

export function ScreenBadgeChip({ badge, size, className, label }: { badge: ScreenBadge; size?: "sm" | "md"; className?: string; label?: string }) {
  const meta = SCREEN_BADGE[badge];
  return (
    <Badge tone={meta.tone} size={size} variant={badge === "new" ? "solid" : "soft"} icon={meta.icon} title={meta.description} className={cx(badge === "uncommitted" && "badge--dashed", badge === "stale" && "badge--striped", className)}>
      {label ?? meta.label}
    </Badge>
  );
}

/** "v3" version pill. */
export function VersionPill({ version, tone = "neutral", className }: { version: number; tone?: Tone; className?: string }) {
  return (
    <Badge tone={tone} variant="outline" icon="layers" className={cx("badge--mono", className)}>
      v{version}
    </Badge>
  );
}
