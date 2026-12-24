// The contract between the orchestrator and the three runners (maestro, playwright,
// custom): flow jobs in, one outcome per flow out, progress and recovery via callbacks.
import type { AppConfig } from "../shared/config.ts";
import type { CapturePlan } from "./devices.ts";
import type { ProcessAdapter } from "./procs.ts";

export interface FlowJob {
  /** Repo-relative path, the flow id. */
  flowId: string;
  name: string;
  /** Absolute path of the flow file in the checkout the flows are read from (RunnerContext.checkout). */
  file: string;
  /** Screenshot names (before screens.map) the flow is known to take. */
  shotNames: string[];
}

export interface FlowFailureInfo {
  step: string;
  stepIndex: number;
  stepCount: number | null;
  /** Absolute path of the runner's own failure screenshot. */
  imagePath: string | null;
  message: string;
  /** What the page showed when the flow failed (Playwright's page snapshot, trimmed); absent when unknown. */
  page?: string | null;
}

export interface FlowOutcome {
  flowId: string;
  /**
   * The capture device this outcome is for, by its id in apps.<id>.devices ("desktop", "mobile"): a flow of
   * an app with devices has one outcome per device. Absent for apps without devices (and other runners).
   */
  device?: string;
  /** skipped: not reached (the run yielded to a higher priority) · cancelled: stopped · blocked: a role it signs in as has nothing saved. */
  status: "passed" | "failed" | "skipped" | "cancelled" | "blocked";
  /**
   * Screenshot name (before screens.map), absolute PNG path, the element map's JSON when the shot has one (web),
   * the capture key of the settings it was taken with (capture-key.ts; absent = the legacy shot() helper), and the
   * capture device it was taken on (a viewport preset such as "mobile", not a simulator table; absent or "" = the
   * app's primary device).
   */
  files: { name: string; path: string; mapPath?: string; captureKey?: string | null; device?: string; access?: "none" | null }[];
  failure: FlowFailureInfo | null;
  /** A role variant run: the role it signed in as (see IngestInput.role). Absent = the flow's own role. */
  role?: string;
  /** The flow stopped at expectAccess(): the role cannot reach its screen (Playwright annotation "vibeboard-access"). */
  access?: "none";
  attempts: number;
  /** Passed only after a device-recovery retry. */
  retried: boolean;
  /** Why a flow that ran put nothing on the board, when the runner can tell (logged after the flow). */
  note?: string;
}

export interface RunnerProgress {
  flowIndex: number;
  flowId: string;
  step: string | null;
  stepIndex: number;
  stepCount: number | null;
}

export interface RunnerContext {
  procs: ProcessAdapter;
  runId: string;
  runDir: string;
  /**
   * Where the flow files and the test tooling (Playwright config and install, Maestro config) are read:
   * the run's checkout, or the main checkout for a page run on the base flows. The app under test always
   * runs from the run's checkout (its dev servers and bundler are passed in env and vars).
   */
  checkout: string;
  appKey: string;
  app: AppConfig;
  device: { udid: string | null; name: string };
  /** Playwright: the capture devices, hide list and cut of this run (absent: the repo's own settings, no extra hides). */
  capture?: CapturePlan;
  /** Env passed to every flow (Maestro -e, process env for the others). */
  env: Record<string, string>;
  /** Template variables for config strings. */
  vars: Record<string, unknown>;
  log: (line: string) => void;
  signal: AbortSignal;
  /** Epoch ms after which the run is out of time. */
  deadline: number;
  /** Device-recovery retries per flow. */
  retries: number;
  /** Playwright: retries of a failing test the config sets (run.retries); absent or null: the runner's default. */
  flowRetries?: number | null;
  /** Track a started process group so cancel and Free can kill it. */
  onSpawn: (pid: number) => void;
  progress: (p: RunnerProgress) => void;
  /** Reboot only this table's simulator or emulator after a device error. */
  recoverDevice: (reason: string) => Promise<void>;
  retryReason: (reason: string) => void;
  /** Between flows: stop early so a waiting higher-priority run gets the table. */
  shouldYield: () => boolean;
  /** After each flow (foreign driver checks). */
  afterFlow: (outcome: FlowOutcome) => Promise<void>;
}

export type FlowRunner = (jobs: FlowJob[], rc: RunnerContext) => Promise<FlowOutcome[]>;

const DEVICE_ERRORS: RegExp[] = [
  /DeviceUnreachable/i,
  /XCUITest[^\n]*(?:unreachable|not running|did not start|failed to start|crash|terminated)/i,
  /(?:XCTest )?driver[^\n]*(?:unreachable|did not start|not responding|failed to start|is not running)/i,
  /Unable to launch/i,
  /Failed to connect to (?:the )?(?:XCTest|driver|device)/i,
  /AutoFill/i,
  /Unable to boot/i,
  /Simulator (?:is not|was not) booted/i,
  // Android: the emulator dropped off adb, or Maestro's on-device driver died.
  /(?:adb|error): device (?:'[^']*' )?(?:offline|not found)/i,
  /adb: no devices\/emulators found/i,
  /Device \S+ was requested, but it is not connected/i,
  /StatusRuntimeException: UNAVAILABLE/,
  /dadb[^\n]*(?:closed|refused|failed)/i,
  /Android driver[^\n]*(?:unreachable|did not start|not responding|failed to start)/i,
];

/** The first output line that looks like a device/driver failure (worth a reboot and retry). */
export function deviceErrorIn(text: string): string | null {
  for (const line of text.split(/\r?\n/)) {
    if (DEVICE_ERRORS.some((re) => re.test(line))) return line.trim().slice(0, 200);
  }
  return null;
}

export function flowSlug(flowId: string, index: number): string {
  const base = flowId
    .replace(/\.[a-z]+$/i, "")
    .replace(/[^a-zA-Z0-9]+/g, "-")
    .replace(/^-+|-+$/g, "")
    .slice(-60);
  return `${String(index + 1).padStart(2, "0")}-${base || "flow"}`;
}

export function remaining(rc: RunnerContext): number {
  return rc.deadline - Date.now();
}

export function skippedOutcome(job: FlowJob, status: "skipped" | "cancelled"): FlowOutcome {
  return { flowId: job.flowId, status, files: [], failure: null, attempts: 0, retried: false };
}

export function shellQuote(s: string): string {
  return /^[A-Za-z0-9_./:=@%+-]+$/.test(s) ? s : `'${s.replace(/'/g, `'\\''`)}'`;
}

/**
 * Fill `${name}` / `${a.b}` placeholders for a POSIX shell command, quoting each value for the quote context it sits
 * in: bare values use `shellQuote`, values inside `"..."` escape `\"$`\`, values inside `'...'` escape `'`.
 * Keys in `rawKeys` are inserted verbatim (e.g. `flows`, which is already shell-quoted word by word).
 */
export function fillShellTemplate(template: string, vars: Record<string, unknown>, rawKeys: ReadonlySet<string> = new Set()): string {
  let out = "";
  let quote: "'" | '"' | null = null;
  let i = 0;
  while (i < template.length) {
    const ch = template[i];
    if (ch === "\\" && quote !== "'" && i + 1 < template.length) {
      out += ch + template[i + 1];
      i += 2;
      continue;
    }
    if (ch === "'" && quote !== '"') {
      quote = quote === "'" ? null : "'";
      out += ch;
      i += 1;
      continue;
    }
    if (ch === '"' && quote !== "'") {
      quote = quote === '"' ? null : '"';
      out += ch;
      i += 1;
      continue;
    }
    if (ch === "$" && template[i + 1] === "{") {
      const end = template.indexOf("}", i + 2);
      if (end > i + 2) {
        const path = template.slice(i + 2, end);
        if (/^[a-zA-Z0-9_.]+$/.test(path)) {
          let value: unknown = vars;
          let found = true;
          for (const key of path.split(".")) {
            if (value && typeof value === "object" && key in (value as Record<string, unknown>)) value = (value as Record<string, unknown>)[key];
            else {
              found = false;
              break;
            }
          }
          if (found && value != null) {
            const text = String(value);
            if (rawKeys.has(path)) out += text;
            else if (quote === '"') out += text.replace(/([\\"$`])/g, "\\$1");
            else if (quote === "'") out += text.replace(/'/g, `'\\''`);
            else out += shellQuote(text);
            i = end + 1;
            continue;
          }
        }
      }
    }
    out += ch;
    i += 1;
  }
  return out;
}
