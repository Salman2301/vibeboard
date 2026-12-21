/**
 * Stations: a project's desks. A station is a checkout vibeboard keeps (its folder, with node_modules and the
 * build caches in it), the dev servers started on it and the devices held on it. A thread works in a station
 * instead of in a fresh worktree, so nothing is installed again and nothing is copied before a capture. When the
 * thread ends, or is parked, the station takes the next one (src/runner/stations.ts, src/tasks/stationing.ts).
 */
import type { Id, ISODate, Platform, TaskState } from "./types.ts";

/** ok: ready · busy: being made ready · down: needed and not there · warn: works, with a note · off: not used here. */
export type StationLinkState = "ok" | "busy" | "down" | "warn" | "off";

/** One link of a station's chain (code, dependencies, servers, stack, device): its state in a sentence. */
export interface StationLink {
  state: StationLinkState;
  text: string;
}

/** The thread at a station, or one parked from it. */
export interface StationThread {
  taskId: Id;
  number: number;
  title: string;
  state: TaskState;
  /** The thread's one live line (TaskStation.text); null when it has none. */
  line: string | null;
  since: ISODate;
}

/**
 * empty: no folder yet (made the first time a thread needs it) · free: ready for the next thread · preparing: being
 * switched, installed or started · working: its thread's turn runs · capturing: a capture runs on it · held: its
 * thread waits for the owner (a try to review, a question).
 */
export type StationPhase = "empty" | "free" | "preparing" | "working" | "capturing" | "held";

export interface StationView {
  /** 1-based: "Station 2". */
  n: number;
  path: string;
  phase: StationPhase;
  /** The one sentence: "#12 · editing Card.tsx", "main · ready", "Installing dependencies". */
  line: string;
  /** The thread working here; null when the station is free. */
  thread: StationThread | null;
  /** Threads parked from this station: their work is saved, and they come back to this folder. */
  parked: StationThread[];
  /** What is checked out. `ref` names it when it is not a branch ("main" for a warm-up of the base branch). */
  code: { branch: string | null; ref: string | null; sha: string | null };
  deps: StationLink;
  servers: { name: string; port: number; url: string; state: "up" | "starting" | "down" }[];
  devices: { table: string; platform: Platform; text: string }[];
  /** What vibeboard is doing on it right now ("Installing dependencies"); null when nothing. */
  step: string | null;
}

/** The project's local stack (Docker), as every station of the project sees it. */
export interface StationStack {
  /** off: the project has no stack, or captures do not use it. */
  /** unknown: Docker runs but does not answer, so whether the stack is up cannot be told (no Start: it would hang too). */
  state: "up" | "partial" | "down" | "starting" | "off" | "no-docker" | "unknown";
  text: string;
  services: { name: string; state: string; port: number | null }[];
  /** The one thing the owner can do about it. */
  action: "start" | "start-docker" | null;
}

export interface StationsView {
  projectId: Id;
  slug: string;
  name: string;
  /** Stations are off for this project (worktree.warm false, or the setting): threads get their own worktrees. */
  enabled: boolean;
  /** How many stations the project may have; they are made one by one, as threads need them. */
  max: number;
  stations: StationView[];
  /** Threads that wait for a station to come free, oldest first. */
  waiting: StationThread[];
  stack: StationStack;
}

/** What a thread's station line needs to know about its desk (Task.station.desk). */
export interface TaskDesk {
  n: number;
  /** attached: the thread's code is in the station · parked: saved, the station works on something else · waiting: none free yet. */
  state: "attached" | "parked" | "waiting";
  /** What the station is doing for the thread right now ("Installing dependencies"); null when nothing. */
  step: string | null;
}

/** "Station 2". */
export const stationName = (n: number): string => `Station ${n}`;

// ------------------------------------------------------------ the daemon's side (src/runner/stations.ts)

/** Where a thread is: in a station, or parked from it. Kept in kv `station:<taskId>`. */
export interface StationRecord {
  taskId: Id;
  projectId: Id;
  /** 0-based: station n is slot n - 1. */
  slot: number;
  path: string;
  /** The branch the thread works on: the one it was launched on, then whatever was checked out when it was parked. */
  branch: string | null;
  state: "attached" | "parked";
  since: ISODate;
  /** Parked: the commit that holds its working tree, and the HEAD it was on. */
  parked?: { sha: string; head: string; at: ISODate } | null;
}

export type ClaimResult =
  | { ok: true; record: StationRecord; /** The folder was made now: nothing is installed in it yet. */ fresh: boolean; /** A thread parked to make room. */ parked: Id | null }
  | { ok: false; /** The threads in the project's stations. */ holders: Id[] };

export type ResumeResult = { ok: true; record: StationRecord; parked: Id | null; note: string | null } | { ok: false; /** The thread in its station (null: a capture uses the folder). */ holder: Id | null };

/** ctx.services.runner.stations: what the tasks module asks of the stations. */
export interface StationsApi {
  /** How many stations the project may have; 0: stations are off for it. */
  max(projectId: Id): number;
  record(taskId: Id): StationRecord | null;
  records(projectId?: Id): StationRecord[];
  /** Move a thread into a station on `branch` at `sha`; `parkable`: threads that may be parked to make room, best first. */
  claim(input: { projectId: Id; taskId: Id; sha: string; branch: string; parkable?: Id[]; label?: string }): Promise<ClaimResult>;
  /** Move a thread that is not running out of its station, keeping its work. Rejects while a capture runs there. */
  park(taskId: Id): Promise<StationRecord>;
  /** Bring a parked thread back to its station. */
  resume(input: { taskId: Id; parkable?: Id[] }): Promise<ResumeResult>;
  /** A thread ended: its station is free. `saved`: its working tree is kept already. */
  release(taskId: Id, opts?: { saved?: boolean }): Promise<boolean>;
  /**
   * Get the thread's station ready where it stands: install when what it depends on changed, `app`'s dev servers
   * (kept running until rest()), the local stack. `onDeps` is called once the env files are copied and the
   * dependencies are installed (or could not be): the thread may start then, while the servers come up. Resolves
   * with what went wrong, or null.
   */
  prepare(taskId: Id, opts?: { app?: string; onDeps?: () => void }): Promise<string | null>;
  /** The thread's turn is over: its dev servers may stop once idle. */
  rest(taskId: Id): void;
  /** Start the project's local stack when captures use it and it is down (not one the owner stopped). Never throws. */
  ensureStack?(projectId: Id): Promise<void>;
  /** What is being done to the thread's station right now ("Installing dependencies"). */
  step(taskId: Id): string | null;
  view(projectId: Id): Promise<StationsView>;
  /** A station came free (a thread ended or was parked, a capture let go of the folder). */
  onFreed(listener: (projectId: Id) => void): () => void;
}
