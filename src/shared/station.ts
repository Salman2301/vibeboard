/**
 * The station: the one live line a thread shows (decision 4 of docs/plans/core-flow-redesign.md), and the warm
 * checkouts' readiness (decision 38). Computed by the daemon (src/tasks/station.ts, src/runner/prewarm.ts).
 */
import type { TaskDesk } from "./stations.ts";
import type { Platform } from "./types.ts";

/**
 * starting: T3 prepares the thread · working: the turn runs · queued: waiting for a table · preparing: a table or
 * warm checkout is being set up · capturing: the try's flows run · ready: warm and idle · failed · idle: nothing
 * going on (a settled thread).
 */
export type StationPhase = "starting" | "working" | "queued" | "preparing" | "capturing" | "ready" | "failed" | "idle";

export interface TaskStation {
  phase: StationPhase;
  /** The one line to show, e.g. "Queued #2 for a web table". */
  text: string;
  /** ms epoch the phase began (for "· 4m"). */
  since: number | null;
  table: { id: string; name: string } | null;
  queuePosition: number | null;
  warm: { slot: number; ready: boolean; step: string | null } | null;
  localEnv: "up" | "down" | "off";
  /** The one button the line may offer. */
  action: "start-local-env" | null;
  /** The station the thread works in, is parked from or waits for (src/shared/stations.ts); absent: it has none (its own worktree, or the main checkout). */
  desk?: TaskDesk | null;
}

export interface WarmSlotStatus {
  slot: number;
  path: string;
  sha: string | null;
  /** What the slot was last synced to: "main" (a warm-up, the base branch), "thread fork" (warm on send); null for a run's snapshot. */
  ref: string | null;
  installKey: string | null;
  devServers: { name: string; port: number; state: "up" | "starting" | "down" }[];
  busy: boolean;
  ready: boolean;
  /** What the prewarm of this slot is doing now ("Installing dependencies"); null when idle. */
  step?: string | null;
  /** A thread works in the slot (a station, src/shared/stations.ts): it is never synced. */
  held?: boolean;
}

/** The base branch commit the last warm-up resolved (fetched from its remote into vibeboard's own ref, or local). */
export interface WarmBase {
  branch: string;
  sha: string;
  source: "remote" | "local";
  /** Why it is not the fetched tip, e.g. "could not fetch origin: using local main"; null when fetched. */
  note: string | null;
}

/**
 * A screen a device warms at, the flow replayed up to it, and the role it signs in as: the flow's own, or another
 * one of a single-role flow (a variant, opened over the flow's role). The same screen may be picked as several roles.
 */
export interface WarmScreenPick {
  screenId: string;
  title: string;
  flowId: string;
  flowName: string;
  /** The role it signs in as; null: signed out, or as the flow signs in when that is not one role. */
  role: string | null;
  roleTitle: string | null;
  /** The titles of the roles it signs in as with no sign-in saved (a variant: its role's and the flow's own): a warm-up skips it. */
  needsSignIn?: string[];
}

/** "Dashboard as Admin", or "Dashboard" for a pick with no role: how a warm pick is named everywhere. */
export function warmLabel(p: { title: string; roleTitle?: string | null }): string {
  return p.roleTitle ? `${p.title} as ${p.roleTitle}` : p.title;
}

/** An app's warm screens: the owner's choice (in order, one device each), else the default (every login by role). */
export interface WarmScreens {
  app: string;
  platform: Platform;
  /** The app's title. */
  title: string;
  chosen: WarmScreenPick[];
  /** No choice saved (or none of it is left): the default picks. */
  isDefault: boolean;
  /**
   * What the app opens at without a choice, even when one is saved: each role's landing screen (in the roles'
   * order), else its login screen (else its first).
   */
  defaults: WarmScreenPick[];
  /** Chosen screens dropped, roles the default cannot reach, or why the app warms no device; null when none. */
  note: string | null;
}

/**
 * A device a warm-up holds at a warm screen (a run with trigger "warm") or could not: starting (the run prepares or
 * replays), ready (held at the screen), failed (the replay failed), skipped (never started: reason), ended (yielded
 * to a run, or idle). An app that warms no device at all (custom runner, Android, no screen) has one skipped entry
 * with an empty screenId.
 */
export interface WarmDevice {
  app: string;
  platform: Platform;
  tableId: string | null;
  tableName: string | null;
  screenId: string;
  screenTitle: string;
  /** The role it signs in as (WarmScreenPick.role) and its title; label it with warmLabel({ title: screenTitle, roleTitle }). */
  role: string | null;
  roleTitle: string | null;
  state: "starting" | "ready" | "failed" | "skipped" | "ended";
  /** The run's current step while starting. */
  step: string | null;
  reason: string | null;
  runId: string | null;
  /** Skipped only because every table of its platform was taken (more warm screens than tables): not a failure. */
  noTable?: boolean;
}

export interface WarmStatus {
  slots: WarmSlotStatus[];
  /** The last base the warm-up resolved; null before the first one (or without warm checkouts). */
  base: WarmBase | null;
  /** Set when the project has no warm checkouts: devices warm on the main checkout as it is. */
  note: string | null;
  /** Why the last warm-up failed (the base branch could not be resolved, the sync failed); null otherwise. */
  error: string | null;
  screens: WarmScreens[];
  devices: WarmDevice[];
}
