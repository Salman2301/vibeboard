// Open a screen to test it (docs/DESIGN-pages.md §9): a run with trigger "open" replays one flow up to
// one screen, then holds its table, its dev servers and the app for the owner until Done testing, the
// browser window closing, or idle. Nothing it does reaches the board: no shots, no flow health, no requeue.
//   Web: Playwright headed with VIBEBOARD_OPEN_AT; the shot runtime holds the test at that screenshot and
//        writes <runDir>/ready; <runDir>/stop lets it go (and <runDir>/active says the owner is busy).
//   Mobile: a copy of the Maestro flow cut right after that screenshot, run on the leased simulator,
//        which is then brought to the front.
// A warm-up's session (trigger "warm") is the same hold for nobody in particular: headless on web, the simulator
// left where it is, ended by idle (settings devServers.idleMin) or at once when a run needs the table.
import { existsSync, mkdirSync, readFileSync, rmSync, statSync, writeFileSync } from "node:fs";
import { basename, dirname, isAbsolute, join, resolve } from "node:path";
import type { DatabaseSync } from "node:sqlite";
import { stringify } from "yaml";
import { now, parseJson, toJson } from "../core/util.ts";
import type { Id, PageRef } from "../shared/types.ts";
import { splitMaestroDocs } from "./discovery.ts";
import type { ActiveRun } from "./execute.ts";
import type { FlowJob, FlowOutcome, RunnerContext } from "./flowrun.ts";
import { runMaestro } from "./maestro.ts";
import { makePlaywrightRunner } from "./playwright.ts";
import type { ProcessAdapter } from "./procs.ts";

export const READY_STEP = "ready: test it now";
/** A warm-up's session at its screen. */
export const WARM_READY_STEP = "warm: held at the screen";
/** How a held session ended: Done testing, the browser window closed (web), or nobody used it. */
export type OpenEnd = "done" | "closed" | "idle";

const READY_POLL_MS = 300;
/** After stop, the runtime closes the browser and the flow fails out at its next step; then it is killed. */
const STOP_GRACE_MS = 4000;
/** The replay is bounded by the run's timeout; a held session only by idle (and this, for setTimeout's sake). */
export const OPEN_MAX_MS = 24 * 60 * 60_000;

// ------------------------------------------------------------------ what to open

/** Which copy of a screen to open: the page the card is on, the side of a work page, or a given flow. */
export interface OpenScreenInput {
  page?: PageRef;
  /** Work pages: "after" (default) the change, "before" the page it compares with. */
  side?: "before" | "after";
  flowId?: string;
  /** Playwright apps with devices: the device to open it on (default: the app's primary device). */
  device?: string;
  /** The role to open it as: another role's credentials under the flow's own names (default: the screen's primary role). */
  role?: string;
}

/** The screen an open session stops at, and the screenshot name its flow takes for it (before screens.map). */
export interface OpenTarget {
  screenId: string;
  shot: string;
  /** The capture device to open it on (an id of apps.<id>.devices); absent = the app's primary. */
  device?: string;
  /** The role to sign in as when it is not the flow's own: its credentials go under `base`'s env names. */
  role?: string;
  /** The flow's own role (it signs in as exactly this one); set with `role`. */
  base?: string;
  /** The screen's title (a warm-up's table reads "warm · <title>"). */
  title?: string;
  /**
   * A warm-up's pick role (the flow's own or `role`) and its title: what its table reads ("warm · Dashboard as
   * Admin") and how a later warm-up knows the session is already held as that role.
   */
  warmRole?: string;
  warmRoleTitle?: string;
}

const targetKey = (runId: Id): string => `run-open:${runId}`;

export function setOpenTarget(db: DatabaseSync, runId: Id, target: OpenTarget): void {
  db.prepare("INSERT INTO kv (key, value, updated_at) VALUES (?, ?, ?) ON CONFLICT(key) DO UPDATE SET value = excluded.value, updated_at = excluded.updated_at").run(
    targetKey(runId),
    toJson(target),
    now(),
  );
}

export function openTarget(db: DatabaseSync, runId: Id): OpenTarget | null {
  const row = db.prepare("SELECT value FROM kv WHERE key = ?").get(targetKey(runId)) as { value: string } | undefined;
  const target = parseJson<Partial<OpenTarget> | null>(row?.value, null);
  if (!target?.screenId || !target.shot) return null;
  const role = typeof target.role === "string" && target.role && typeof target.base === "string" && target.base ? { role: target.role, base: target.base } : {};
  const title = typeof target.title === "string" && target.title ? { title: target.title } : {};
  const warm = typeof target.warmRole === "string" && target.warmRole ? { warmRole: target.warmRole, warmRoleTitle: typeof target.warmRoleTitle === "string" && target.warmRoleTitle ? target.warmRoleTitle : target.warmRole } : {};
  return { screenId: target.screenId, shot: target.shot, ...(typeof target.device === "string" && target.device ? { device: target.device } : {}), ...role, ...title, ...warm };
}

// ------------------------------------------------------------------ scoped captures: stop after the asked screens

const stopKey = (runId: Id): string => `run-stop:${runId}`;

/** A scoped capture (CaptureRequest.stopAtScreens): the screens its flows stop after. */
export function setStopAt(db: DatabaseSync, runId: Id, screens: Id[]): void {
  db.prepare("INSERT INTO kv (key, value, updated_at) VALUES (?, ?, ?) ON CONFLICT(key) DO UPDATE SET value = excluded.value, updated_at = excluded.updated_at").run(stopKey(runId), toJson(screens), now());
}

export function stopAtOf(db: DatabaseSync, runId: Id): Id[] {
  const row = db.prepare("SELECT value FROM kv WHERE key = ?").get(stopKey(runId)) as { value: string } | undefined;
  const list = parseJson<unknown>(row?.value, []);
  return Array.isArray(list) ? list.filter((s): s is string => typeof s === "string") : [];
}

/**
 * Maestro flows of a scoped capture: each flow that takes asked screens runs as a copy cut right after the last of
 * them (as an open session's does); the others, and flows that cannot be cut, run in full. `names`: flow id -> the
 * shot names it takes of the asked screens, in the order the flow takes them.
 */
export function cutForStop(jobs: FlowJob[], names: Map<string, string[]>, dir: string, log: (line: string) => void): FlowJob[] {
  return jobs.map((job, index) => {
    const last = names.get(job.flowId)?.at(-1);
    if (!last) return job;
    try {
      const cut = cutMaestroFlow({ text: readFileSync(job.file, "utf8"), file: job.file, shot: last });
      // Same file name: Maestro reports the flow by it.
      const copy = join(dir, "stop", String(index), basename(job.file));
      mkdirSync(dirname(copy), { recursive: true });
      writeFileSync(copy, cut.yaml);
      log(`scoped capture: ${job.flowId} cut after ${cut.subflow ? `${cut.subflow}, which takes ${last}` : `takeScreenshot: ${last}`} (${cut.steps} step(s))`);
      return { ...job, file: copy };
    } catch (err) {
      log(`scoped capture: ${job.flowId} runs in full (${(err as Error).message})`);
      return job;
    }
  });
}

// ------------------------------------------------------------------ Maestro: the flow cut at the screenshot

export interface CutFlow {
  /** The copy: the header (appId, env, onFlowStart) and the steps up to the screenshot, paths made absolute. */
  yaml: string;
  /** The step the copy ends with when the screenshot is inside it (a subflow file or a block); null when it is a top-level step. */
  subflow: string | null;
  steps: number;
}

type Command = Record<string, unknown>;

/**
 * A copy of a Maestro flow that ends right after `takeScreenshot: <shot>`, or after the top-level step
 * that contains it (a runFlow subflow, a repeat or retry block). It runs from another folder, so the
 * paths it refers to (runFlow, runScript, addMedia) become absolute paths of the originals. The header
 * stays, without onFlowComplete: it would run when the copy ends and undo the screen (log out, stop the app).
 */
export function cutMaestroFlow(input: { text: string; file: string; shot: string; read?: (absPath: string) => string | null }): CutFlow {
  const read = input.read ?? readOrNull;
  const file = resolve(input.file);
  const { header, commands, errors } = splitMaestroDocs(input.text);
  if (errors.length) throw new Error(`${basename(file)} does not parse: ${errors[0]}`);
  const at = commands.findIndex((c) => takes(c, input.shot, file, read, new Set([file])));
  if (at < 0) throw new Error(`${basename(file)} never takes the screenshot "${input.shot}"`);
  const dir = dirname(file);
  const kept = commands.slice(0, at + 1).map((c) => absolutePaths(c, dir));
  let head: Command | null = null;
  if (header) {
    const { onFlowComplete: _done, ...rest } = header;
    head = rest;
    if (Array.isArray(rest.onFlowStart)) head.onFlowStart = rest.onFlowStart.map((c) => absolutePaths(c, dir));
  }
  const yaml = `${head ? stringify(head, { lineWidth: 0 }) : ""}---\n${stringify(kept, { lineWidth: 0 })}`;
  return { yaml, subflow: commandKind(commands[at]) === "takeScreenshot" ? null : describeStep(commands[at] as Command), steps: kept.length };
}

function readOrNull(path: string): string | null {
  try {
    return readFileSync(path, "utf8");
  } catch {
    return null;
  }
}

const commandKind = (command: unknown): string | null => (command && typeof command === "object" ? (Object.keys(command)[0] ?? null) : null);

/** Whether a step takes the screenshot, itself or anywhere inside (inline blocks, subflow files). */
function takes(command: unknown, shot: string, file: string, read: (p: string) => string | null, seen: Set<string>): boolean {
  if (!command || typeof command !== "object") return false;
  for (const [key, value] of Object.entries(command as Command)) {
    if (key === "takeScreenshot") {
      const name = typeof value === "string" ? value : field(value, "path");
      if (name === shot) return true;
      continue;
    }
    if (key !== "runFlow" && key !== "retry" && key !== "repeat") continue;
    const block = blockOf(value);
    if (block.commands?.some((c) => takes(c, shot, file, read, seen))) return true;
    if (!block.file || block.file.includes("${")) continue;
    const sub = resolve(dirname(file), block.file);
    if (seen.has(sub)) continue;
    seen.add(sub);
    const text = read(sub);
    if (text !== null && splitMaestroDocs(text).commands.some((c) => takes(c, shot, sub, read, seen))) return true;
  }
  return false;
}

/** runFlow / retry / repeat: an inline list of steps, or (runFlow, retry) a file. */
function blockOf(value: unknown): { file: string | null; commands: unknown[] | null } {
  if (typeof value === "string") return { file: value, commands: null };
  if (!value || typeof value !== "object") return { file: null, commands: null };
  const v = value as Command;
  return { file: typeof v.file === "string" ? v.file : null, commands: Array.isArray(v.commands) ? v.commands : null };
}

function field(value: unknown, name: string): string | null {
  if (!value || typeof value !== "object") return null;
  const v = (value as Command)[name];
  return typeof v === "string" ? v : null;
}

const absolute = (path: string, dir: string): string => (isAbsolute(path) || path.includes("${") ? path : resolve(dir, path));

/** The step with every path it refers to absolute (relative paths are relative to the flow's folder). */
function absolutePaths(command: unknown, dir: string): unknown {
  if (!command || typeof command !== "object" || Array.isArray(command)) return command;
  const out: Command = {};
  for (const [key, value] of Object.entries(command as Command)) {
    if ((key === "runFlow" || key === "retry" || key === "runScript") && typeof value === "string") out[key] = absolute(value, dir);
    else if ((key === "runFlow" || key === "retry" || key === "repeat" || key === "runScript") && value && typeof value === "object" && !Array.isArray(value)) {
      const v = { ...(value as Command) };
      if (typeof v.file === "string") v.file = absolute(v.file, dir);
      if (Array.isArray(v.commands)) v.commands = v.commands.map((c) => absolutePaths(c, dir));
      out[key] = v;
    } else if (key === "addMedia" && Array.isArray(value)) out[key] = value.map((p) => (typeof p === "string" ? absolute(p, dir) : p));
    else out[key] = value;
  }
  return out;
}

/** "subflows/login.yaml", or the block's label, for "stopped after …". */
function describeStep(command: Command): string {
  const [key, value] = Object.entries(command)[0] ?? ["step", null];
  const label = field(value, "label");
  if (label) return label;
  const { file } = blockOf(value);
  if (file) return file;
  return key === "runFlow" ? "an inline runFlow block" : `a ${key} block`;
}

// ------------------------------------------------------------------ the hold

/**
 * A held session's state: whether the app is at the screen, when the owner last used it, and how it
 * ended. Idle counts from ready, or from the last input the shot runtime noted in `<dir>/active` (web).
 */
export class OpenHold {
  readonly dir: string;
  readonly idleMs: number;
  ready = false;
  endedBy: OpenEnd | null = null;
  /** Resolves with how the session ended (end() is idempotent: the first reason wins). */
  readonly ended: Promise<OpenEnd>;
  private readyAt = 0;
  private readonly now: () => number;
  private timer: NodeJS.Timeout | null = null;
  private settle: (reason: OpenEnd) => void = () => {};

  constructor(opts: { dir: string; idleMs: number; now?: () => number }) {
    this.dir = opts.dir;
    this.idleMs = opts.idleMs;
    this.now = opts.now ?? Date.now;
    this.ended = new Promise((resolvePromise) => {
      this.settle = resolvePromise;
    });
    // Markers of an earlier attempt of this run must not count.
    for (const name of ["ready", "stop", "active"]) rmSync(join(this.dir, name), { force: true });
  }

  /** The app is at the screen: from now on the idle clock runs (`checkEvery` ms; 0 = the caller checks). */
  markReady(checkEvery = idleCheckEvery(this.idleMs)): void {
    if (this.ready) return;
    this.ready = true;
    this.readyAt = this.now();
    if (checkEvery > 0) {
      this.timer = setInterval(() => this.checkIdle(), checkEvery);
      this.timer.unref();
    }
  }

  /** Epoch ms of the last sign of use: ready, or the newest input the runtime noted. */
  lastActivity(): number {
    let at = this.readyAt;
    try {
      at = Math.max(at, statSync(join(this.dir, "active")).mtimeMs);
    } catch {}
    return at;
  }

  /** Ends the session when it has been idle too long; true when it did. */
  checkIdle(): boolean {
    if (!this.ready || this.endedBy) return false;
    if (this.now() - this.lastActivity() < this.idleMs) return false;
    this.end("idle");
    return true;
  }

  /** Ends the session: `<dir>/stop` tells the shot runtime to let the browser go. */
  end(reason: OpenEnd): void {
    if (this.endedBy) return;
    this.endedBy = reason;
    this.dispose();
    try {
      mkdirSync(this.dir, { recursive: true });
      writeFileSync(join(this.dir, "stop"), `${reason}\n`);
    } catch {}
    this.settle(reason);
  }

  dispose(): void {
    if (this.timer) clearInterval(this.timer);
    this.timer = null;
  }
}

/** How often idle is checked: often enough for short limits, at most every 15 s. */
export function idleCheckEvery(idleMs: number): number {
  return Math.min(15_000, Math.max(50, Math.floor(idleMs / 4)));
}

const ENDED: Record<OpenEnd, string> = { done: "done testing", closed: "the browser was closed", idle: "idle" };

// ------------------------------------------------------------------ the session

export interface OpenSessionInput {
  state: ActiveRun;
  /** The run's runner context, with a deadline far off (the run's own timeout covers the replay). */
  rc: RunnerContext;
  job: FlowJob;
  target: OpenTarget;
  /** Web: the dev server the browser opens. */
  baseURL: string | null;
  idleMs: number;
  /** Persist and emit (throttled unless now). */
  update(opts?: { now?: boolean }): void;
  /** The screen is reached: the run's timeout stops counting. */
  onReady(): void;
  /** A failure screenshot as a board image URL. */
  failureImage(path: string | null): Promise<string | null>;
  /** A warm-up's session: headless, never brought to the front, and it ends "cancelled" (idle, yielded), not "passed". */
  warm?: boolean;
}

/**
 * Replay the flow to the screen and hold it until the session ends. The outcome is written onto
 * state.run: passed once a held session ends, failed when the screen was never reached, cancelled or
 * failed by the run's stop reason. Never throws for a flow failure.
 */
export async function runOpenSession(input: OpenSessionInput): Promise<void> {
  const { state, rc, target } = input;
  const run = state.run;
  const hold = new OpenHold({ dir: rc.runDir, idleMs: input.idleMs });
  state.open = hold;
  const ready = () => {
    if (hold.ready) return;
    hold.markReady();
    input.onReady();
    run.interactive = true;
    run.progress = { ...run.progress, step: input.warm ? WARM_READY_STEP : READY_STEP };
    if (input.warm) rc.log(`warm: ${target.shot} is held on ${state.table.name}; it ends when a run needs the table or after ${Math.round(input.idleMs / 60_000)} idle min`);
    else rc.log(`ready: ${target.shot} is open on ${rc.device.name}${target.device ? ` (${target.device})` : ""}${target.role ? `, signed in as ${target.role}` : ""}; the session ends on Done testing${rc.app.platform === "web" ? ", when the browser window closes" : ""} or after ${Math.round(input.idleMs / 60_000)} idle min`);
    input.update({ now: true });
  };
  try {
    const outcome = rc.app.runner === "maestro" ? await openMaestro(input, hold, ready) : await openPlaywright(input, hold, ready);
    if (state.abort.signal.aborted && state.stopReason) {
      run.status = state.stopReason.status;
      run.error = state.stopReason.message;
    } else if (hold.endedBy && input.warm) {
      run.status = "cancelled";
      run.error = hold.endedBy === "idle" ? `Warm-up ended: nobody used ${state.table.name} for ${Math.max(1, Math.round(input.idleMs / 60_000))} min.` : `Warm-up ended: ${ENDED[hold.endedBy]}.`;
      run.progress = { ...run.progress, step: `ended: ${ENDED[hold.endedBy]}` };
      rc.log(run.error);
    } else if (hold.endedBy) {
      run.status = "passed";
      run.error = null;
      run.progress = { ...run.progress, step: `ended: ${ENDED[hold.endedBy]}` };
      rc.log(`session ended: ${ENDED[hold.endedBy]}${hold.endedBy === "idle" ? ` for ${Math.round(input.idleMs / 60_000)} min` : ""}`);
    } else {
      await notReached(input, outcome);
    }
  } finally {
    // The service emits the ended run once its lease is released.
    hold.dispose();
    run.interactive = false;
  }
}

/** The run ended before the screen: why, as the run's failure. */
async function notReached(input: OpenSessionInput, outcome: FlowOutcome | null): Promise<void> {
  const { state, job, target } = input;
  const run = state.run;
  run.status = "failed";
  const failure = outcome?.status === "failed" ? outcome.failure : null;
  if (failure) {
    run.failure = { flowId: job.flowId, step: failure.step, stepIndex: failure.stepIndex, imageUrl: await input.failureImage(failure.imagePath) };
    run.error = `${job.name} failed before ${target.shot}, at ${failure.step}: ${failure.message.split("\n")[0]}`.slice(0, 500);
  } else if (input.rc.app.runner === "playwright") {
    run.error =
      `${job.name} ran to its end without stopping at ${target.shot}: the flow never took a screenshot attached as "<prefix>:${target.shot}" ` +
      "(the screen may be skipped on this branch, or renamed). Capture the flow again to refresh the board, or Open URL in your browser instead.";
  } else {
    run.error = `${job.name} ended without reaching ${target.shot}.`;
  }
  input.rc.log(run.error);
}

async function openPlaywright(input: OpenSessionInput, hold: OpenHold, ready: () => void): Promise<FlowOutcome | null> {
  const { rc, job, target } = input;
  const kill = new AbortController();
  const runner = makePlaywrightRunner(input.baseURL, { shot: target.shot, dir: hold.dir, headed: !input.warm });
  const exited = runner([job], { ...rc, signal: AbortSignal.any([rc.signal, kill.signal]) }).then((outcomes) => outcomes[0] ?? null);
  const reached = () => {
    if (hold.ready || !existsSync(join(hold.dir, "ready"))) return;
    ready();
    if (!input.warm) void focusBrowser(rc.procs, readyBrowser(hold.dir), rc.log);
  };
  const watch = setInterval(reached, READY_POLL_MS);
  try {
    const first = await Promise.race([exited.then(() => "exited" as const), hold.ended.then(() => "ended" as const)]);
    if (first === "ended") {
      const gone = await Promise.race([exited.then(() => true), new Promise<boolean>((r) => setTimeout(() => r(false), STOP_GRACE_MS).unref())]);
      if (!gone) kill.abort();
      return await exited;
    }
    // Ready may have landed between two polls.
    reached();
    if (hold.ready) hold.end("closed");
    return await exited;
  } finally {
    clearInterval(watch);
  }
}

async function openMaestro(input: OpenSessionInput, hold: OpenHold, ready: () => void): Promise<FlowOutcome | null> {
  const { rc, job, target, state } = input;
  let cut: CutFlow;
  try {
    cut = cutMaestroFlow({ text: readFileSync(job.file, "utf8"), file: job.file, shot: target.shot });
  } catch (err) {
    return { flowId: job.flowId, status: "failed", files: [], failure: { step: "open the flow", stepIndex: 0, stepCount: null, imagePath: null, message: (err as Error).message }, attempts: 0, retried: false };
  }
  // Same file name: Maestro reports the flow by it.
  const copy = join(rc.runDir, "open", basename(job.file));
  mkdirSync(dirname(copy), { recursive: true });
  writeFileSync(copy, cut.yaml);
  rc.log(`open: ${job.flowId} cut after ${cut.subflow ? `${cut.subflow}, which takes ${target.shot}` : `takeScreenshot: ${target.shot}`} (${cut.steps} step(s)) → ${copy}`);
  if (cut.subflow) {
    state.run.progress = { ...state.run.progress, step: `stopped after ${cut.subflow}` };
    input.update({ now: true });
  }
  const [outcome] = await runMaestro([{ ...job, file: copy }], rc);
  if (!outcome || outcome.status !== "passed" || rc.signal.aborted) return outcome ?? null;
  // A warm-up leaves the simulator booted where it is: Simulator.app is not brought to the front. An Android
  // emulator has its own window already.
  if (rc.device.udid && !input.warm && rc.app.platform === "ios") await focusSimulator(rc.procs, rc.device.udid, rc.log);
  ready();
  await Promise.race([hold.ended, new Promise<void>((r) => (rc.signal.aborted ? r() : rc.signal.addEventListener("abort", () => r(), { once: true })))]);
  return outcome;
}

/** The browser executable the shot runtime wrote into `<dir>/ready`, if any. */
function readyBrowser(dir: string): string | null {
  const ready = parseJson<{ browser?: unknown } | null>(readOrNull(join(dir, "ready")) ?? undefined, null);
  return typeof ready?.browser === "string" ? ready.browser : null;
}

/**
 * The bundle of a browser Playwright downloaded (".../ms-playwright/chromium-1248/.../Google Chrome for
 * Testing.app"); null for any other, so a channel browser never activates (or starts) the owner's own Chrome.
 */
export function playwrightBrowserApp(executable: string | null): string | null {
  if (!executable || !/[\\/]ms-playwright[\\/]/.test(executable)) return null;
  const at = executable.indexOf(".app/");
  return at > 0 ? executable.slice(0, at + 4) : null;
}

/** Bring the session's browser app to the front (macOS; the window is already open: this only activates it). */
async function focusBrowser(procs: ProcessAdapter, executable: string | null, log: (line: string) => void): Promise<void> {
  const app = process.platform === "darwin" ? playwrightBrowserApp(executable) : null;
  if (!app) return;
  const res = await procs.exec("open", ["-a", app], { timeoutMs: 15_000 });
  if (res.code !== 0) log(`could not bring the browser to the front: ${(res.stderr || res.error || `exit ${res.code}`).trim().split("\n")[0]}`);
}

/** Bring the Simulator app to the front, on this device's window. */
export async function focusSimulator(procs: ProcessAdapter, udid: string, log: (line: string) => void): Promise<void> {
  const res = await procs.exec("open", ["-a", "Simulator", "--args", "-CurrentDeviceUDID", udid], { timeoutMs: 15_000 });
  if (res.code !== 0) log(`could not bring the Simulator to the front: ${(res.stderr || res.error || `exit ${res.code}`).trim().split("\n")[0]}`);
}

/** The tasks whose runs shot any of these screen ids (a screen and its earlier names), newest shot first. */
export function screenTaskIds(db: DatabaseSync, projectId: Id, screenIds: readonly string[]): Id[] {
  if (!screenIds.length) return [];
  const rows = db
    .prepare(
      `SELECT task_id, MAX(created_at) AS at FROM shots WHERE project_id = ? AND task_id IS NOT NULL AND tainted = 0
         AND screen_id IN (${screenIds.map(() => "?").join(", ")}) GROUP BY task_id ORDER BY at DESC`,
    )
    .all(projectId, ...screenIds) as { task_id: string }[];
  return rows.map((r) => r.task_id);
}
