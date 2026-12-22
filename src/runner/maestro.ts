// Maestro: one `maestro --device <udid> test` per flow into <runDir>/<flowSlug> (the udid of an
// iOS simulator, or the adb serial of an Android emulator), then
// harvest takeScreenshot/*.png (never screenshots/, which are failure captures) and the
// steps from commands.json. commands.json holds the -e values: it is read here and
// never served anywhere.
import { existsSync } from "node:fs";
import { mkdir, readFile, rename, stat } from "node:fs/promises";
import { homedir } from "node:os";
import { join } from "node:path";
import type { AppConfig } from "../shared/config.ts";
import { walkFiles } from "./glob.ts";
import { deviceErrorIn, flowSlug, remaining, skippedOutcome, type FlowFailureInfo, type FlowJob, type FlowOutcome, type FlowRunner, type RunnerContext } from "./flowrun.ts";
import { stripAnsi } from "./runlog.ts";
import { errorTail, type ExecResult } from "./procs.ts";
import { MIN_JAVA, workingJavaHome } from "./java.ts";

export function maestroBin(app: AppConfig, home = homedir()): string {
  if (app.maestro?.bin) return app.maestro.bin.replace(/^~(?=\/)/, home);
  const installed = join(home, ".maestro", "bin", "maestro");
  return existsSync(installed) ? installed : "maestro";
}

export function maestroEnv(app: AppConfig, defaultJava: () => string | null = workingJavaHome): Record<string, string | undefined> {
  // Maestro runs $JAVA_HOME, else java_home's default JDK, and either may not start on this machine (an
  // x86_64 JDK on Apple silicon). The working JDK is the environment's JAVA_HOME when that one starts.
  const javaHome = app.maestro?.javaHome ?? defaultJava();
  return {
    ...process.env,
    ...(javaHome ? { JAVA_HOME: javaHome } : {}),
    MAESTRO_CLI_NO_ANALYTICS: "1",
    MAESTRO_CLI_ANALYSIS_NOTIFICATION_DISABLED: "true",
  };
}

/**
 * Maestro's launcher could not exec its JDK: one built for another CPU says "Bad CPU type in executable",
 * or "Undefined error: 0" on newer macOS. Null for any other output.
 */
export function javaLaunchProblem(output: string): string | null {
  const m = /(\S*\/bin\/java): (Bad CPU type in executable|Undefined error: 0|cannot execute binary file)/.exec(output);
  if (!m) return null;
  return (
    `Maestro could not start Java at ${m[1]} (${m[2]}): that JDK does not run on this machine. ` +
    `Install a JDK ${MIN_JAVA}+ built for it (brew install openjdk@${MIN_JAVA}) or set maestro.javaHome in vibeboard.config.json to one; \`vibeboard doctor\` lists the JDKs it tried.`
  );
}

export function maestroArgs(input: { udid: string; outDir: string; flowFile: string; env: Record<string, string>; config?: string | null }): string[] {
  const args = ["--no-ansi", "--device", input.udid, "test", "--test-output-dir", input.outDir, "--format", "JUNIT", "--output", join(input.outDir, "report.xml")];
  if (input.config) args.push("--config", input.config);
  for (const [k, v] of Object.entries(input.env)) args.push("-e", `${k}=${v}`);
  args.push(input.flowFile);
  return args;
}

// ------------------------------------------------------------------ stdout progress

const STATUS_LINE = /^[\s║|>]*(.+?)\.\.\.\s*(COMPLETED|FAILED|WARNED|SKIPPED|RUNNING|PENDING)\s*$/;
const ICON_LINE = /^[\s║|]*(✅|❌|⚠️|⚠|🔲|➖|⏭️?)\s+(.+?)\s*$/u;

export interface StepParse {
  /** A finished step (counts towards progress), or the step now running. */
  step: string;
  finished: boolean;
  failed: boolean;
}

/** One line of Maestro's console output → a step, if it is one. */
export function parseMaestroLine(raw: string): StepParse | null {
  const line = stripAnsi(raw);
  const s = STATUS_LINE.exec(line);
  if (s) return { step: s[1].trim(), finished: !["RUNNING", "PENDING"].includes(s[2]), failed: s[2] === "FAILED" };
  const icon = ICON_LINE.exec(line);
  if (icon) {
    const finished = icon[1] !== "🔲";
    return { step: icon[2], finished, failed: icon[1] === "❌" };
  }
  return null;
}

// ------------------------------------------------------------------ commands.json

interface CommandEntry {
  command?: Record<string, unknown>;
  metadata?: { status?: string; sequenceNumber?: number; depth?: number; error?: { message?: string } | string; logMessages?: string[] };
}

const INTERNAL_COMMANDS = new Set(["defineVariables", "applyConfiguration"]);

function commandKey(entry: CommandEntry): string {
  const key = Object.keys(entry.command ?? {})[0] ?? "unknown";
  return key.replace(/Command$/, "");
}

function quoted(value: unknown): string {
  return typeof value === "string" && value ? ` "${value.replace(/^\.\*/, "").replace(/\.\*$/, "")}"` : "";
}

function selectorText(sel: unknown): string {
  if (!sel || typeof sel !== "object") return "";
  const s = sel as Record<string, unknown>;
  return quoted(s.textRegex ?? s.text ?? s.idRegex ?? s.id ?? s.label);
}

/** A human description of a commands.json entry. Never includes typed text or env values. */
export function describeCommand(entry: CommandEntry): string {
  const key = commandKey(entry);
  const body = ((entry.command ?? {})[Object.keys(entry.command ?? {})[0] ?? ""] ?? {}) as Record<string, unknown>;
  if (typeof body.label === "string" && body.label) return body.label;
  switch (key) {
    case "tapOnElement":
    case "tapOn":
      return `Tap on${selectorText(body.selector)}`;
    case "tapOnPoint":
    case "tapOnPointV2":
      return `Tap on point${quoted(body.point)}`;
    case "assertCondition": {
      const cond = (body.condition ?? {}) as Record<string, unknown>;
      if (cond.visible) return `Assert visible${selectorText(cond.visible)}`;
      if (cond.notVisible) return `Assert not visible${selectorText(cond.notVisible)}`;
      return "Assert condition";
    }
    case "inputText":
    case "inputRandomText":
      return "Input text";
    case "launchApp":
      return "Launch app";
    case "openLink":
      return "Open link";
    case "scrollUntilVisible":
      return `Scroll until visible${selectorText(body.selector)}`;
    case "takeScreenshot":
      return `Take screenshot${quoted(body.path)}`;
    case "runFlow":
      return `Run flow${quoted(body.sourceDescription ?? (body.config && (body.config as Record<string, unknown>).name))}`;
    default:
      return key.replace(/([a-z])([A-Z])/g, "$1 $2").replace(/^./, (c) => c.toUpperCase());
  }
}

export interface CommandSummary {
  total: number;
  completed: number;
  failed: number;
  warned: number;
  skipped: number;
  failure: { step: string; stepIndex: number; stepCount: number; message: string; sequenceNumber: number | null } | null;
}

export function summarizeCommands(json: unknown): CommandSummary {
  const entries = (Array.isArray(json) ? json : []).filter((e): e is CommandEntry => !!e && typeof e === "object" && !INTERNAL_COMMANDS.has(commandKey(e as CommandEntry)));
  const summary: CommandSummary = { total: 0, completed: 0, failed: 0, warned: 0, skipped: 0, failure: null };
  const hasDepth = entries.some((e) => typeof e.metadata?.depth === "number");
  const isTop = (e: CommandEntry) => !hasDepth || (e.metadata?.depth ?? 0) === 0;
  let topIndex = 0;
  let deepest: { entry: CommandEntry; topIndex: number; depth: number } | null = null;
  for (const e of entries) {
    if (isTop(e)) topIndex++;
    const status = e.metadata?.status;
    if (status === "COMPLETED") summary.completed++;
    else if (status === "FAILED") summary.failed++;
    else if (status === "WARNED") summary.warned++;
    else if (status === "SKIPPED") summary.skipped++;
    if (status === "FAILED") {
      const depth = e.metadata?.depth ?? 0;
      // The deepest failed command names the real step (its parents failed because of it).
      if (!deepest || depth > deepest.depth) deepest = { entry: e, topIndex, depth };
    }
  }
  summary.total = hasDepth ? entries.filter(isTop).length : entries.length;
  if (deepest) {
    const err = deepest.entry.metadata?.error;
    const message = typeof err === "string" ? err : (err?.message ?? "");
    summary.failure = {
      step: describeCommand(deepest.entry),
      stepIndex: deepest.topIndex,
      stepCount: summary.total,
      message,
      sequenceNumber: deepest.entry.metadata?.sequenceNumber ?? null,
    };
  }
  return summary;
}

// ------------------------------------------------------------------ output harvesting

export interface MaestroHarvest {
  shots: { name: string; path: string }[];
  commands: CommandSummary | null;
  failureImage: string | null;
}

/**
 * Read a flow's output dir. Handles the observed 2.11 layout
 * (<dir>/<timestamp>/<flow>/takeScreenshot/x.png) and the flattened one
 * (<dir>/takeScreenshot/x.png); expected names are also looked up anywhere but screenshots/.
 */
export async function harvestMaestro(outDir: string, expectedNames: readonly string[] = []): Promise<MaestroHarvest> {
  const files = await walkFiles(outDir, { maxDepth: 8, maxFiles: 20_000 });
  const shots = new Map<string, string>();
  for (const rel of files) {
    const m = /(?:^|\/)takeScreenshot\/(.+)\.png$/i.exec(rel);
    if (m) shots.set(m[1], join(outDir, rel));
  }
  for (const name of expectedNames) {
    if (shots.has(name)) continue;
    const hit = files.find((rel) => !/(?:^|\/)screenshots\//.test(rel) && (rel === `${name}.png` || rel.endsWith(`/${name}.png`)));
    if (hit) shots.set(name, join(outDir, hit));
  }
  let commands: CommandSummary | null = null;
  const commandFiles = files.filter((rel) => /(?:^|\/)commands[^/]*\.json$/.test(rel));
  const newest = await newestFile(outDir, commandFiles);
  if (newest) {
    try {
      commands = summarizeCommands(JSON.parse(await readFile(join(outDir, newest), "utf8")));
    } catch {
      commands = null;
    }
  }
  const failureShots = files.filter((rel) => /(?:^|\/)screenshots\/[^/]+\.png$/i.test(rel));
  const seq = commands?.failure?.sequenceNumber;
  const pick =
    (seq != null ? failureShots.find((rel) => new RegExp(`step-0*${seq}-`).test(rel)) : undefined) ??
    failureShots.find((rel) => /❌|fail/i.test(rel)) ??
    failureShots.sort().at(-1) ??
    null;
  // In the order the flow takes them (the board's lane order), unknown names last.
  const rank = (name: string) => (expectedNames.includes(name) ? expectedNames.indexOf(name) : expectedNames.length);
  const ordered = [...shots].map(([name, path]) => ({ name, path })).sort((a, b) => rank(a.name) - rank(b.name) || a.name.localeCompare(b.name));
  return { shots: ordered, commands, failureImage: pick ? join(outDir, pick) : null };
}

async function newestFile(dir: string, rels: string[]): Promise<string | null> {
  let best: { rel: string; at: number } | null = null;
  for (const rel of rels) {
    try {
      const at = (await stat(join(dir, rel))).mtimeMs;
      if (!best || at > best.at) best = { rel, at };
    } catch {}
  }
  return best?.rel ?? null;
}

// ------------------------------------------------------------------ running

export const runMaestro: FlowRunner = async (jobs, rc) => {
  const outcomes: FlowOutcome[] = [];
  for (let i = 0; i < jobs.length; i++) {
    if (rc.signal.aborted) {
      outcomes.push(...jobs.slice(i).map((j) => skippedOutcome(j, "cancelled")));
      break;
    }
    if (i > 0 && rc.shouldYield()) {
      rc.log(`yielding the table to a higher-priority run after ${i} of ${jobs.length} flows`);
      outcomes.push(...jobs.slice(i).map((j) => skippedOutcome(j, "skipped")));
      break;
    }
    const outcome = await runMaestroFlow(jobs[i], i, rc);
    outcomes.push(outcome);
    await rc.afterFlow(outcome);
  }
  return outcomes;
};

async function runMaestroFlow(job: FlowJob, index: number, rc: RunnerContext): Promise<FlowOutcome> {
  const udid = rc.device.udid;
  if (!udid) throw new Error("the Maestro runner needs a simulator or emulator table");
  if (!existsSync(job.file)) return failed(job, 1, { step: "start", stepIndex: 0, stepCount: null, imagePath: null, message: `flow file ${job.flowId} does not exist in this checkout` });
  const outDir = join(rc.runDir, flowSlug(job.flowId, index));
  for (let attempt = 1; ; attempt++) {
    if (existsSync(outDir)) await rename(outDir, `${outDir}.attempt${attempt - 1}`);
    await mkdir(outDir, { recursive: true });
    const timeLeft = remaining(rc);
    if (timeLeft <= 0) return failed(job, attempt, { step: "start", stepIndex: 0, stepCount: null, imagePath: null, message: "the run is out of time" });
    rc.log(`flow ${job.flowId}${attempt > 1 ? ` (attempt ${attempt})` : ""}: maestro test, env ${Object.keys(rc.env).join(", ") || "none"}`);
    let stepIndex = 0;
    let lastStep: string | null = null;
    let lastLine = "";
    rc.progress({ flowIndex: index, flowId: job.flowId, step: null, stepIndex: 0, stepCount: null });
    const res: ExecResult = await rc.procs.exec(maestroBin(rc.app), maestroArgs({ udid, outDir, flowFile: job.file, env: rc.env, config: rc.app.maestro?.config ? join(rc.checkout, rc.app.flowsDir, rc.app.maestro.config) : null }), {
      cwd: rc.checkout,
      env: maestroEnv(rc.app),
      signal: rc.signal,
      timeoutMs: timeLeft,
      onSpawn: rc.onSpawn,
      maxBuffer: 256 * 1024,
      onLine: (line) => {
        rc.log(line);
        if (line === lastLine) return;
        lastLine = line;
        const parsed = parseMaestroLine(line);
        if (!parsed) return;
        if (parsed.finished) stepIndex++;
        lastStep = parsed.step;
        rc.progress({ flowIndex: index, flowId: job.flowId, step: parsed.step, stepIndex, stepCount: null });
      },
    });
    const harvest = await harvestMaestro(outDir, job.shotNames);
    if (harvest.commands) rc.progress({ flowIndex: index, flowId: job.flowId, step: lastStep, stepIndex: harvest.commands.completed + harvest.commands.warned, stepCount: harvest.commands.total });
    if (rc.signal.aborted && !res.timedOut) return { ...skippedOutcome(job, "cancelled"), files: harvest.shots, attempts: attempt };
    if (res.code === 0) return { flowId: job.flowId, status: "passed", files: harvest.shots, failure: null, attempts: attempt, retried: attempt > 1 };
    const output = `${res.stdout}\n${res.stderr}\n${harvest.commands?.failure?.message ?? ""}`;
    const javaProblem = javaLaunchProblem(output);
    if (javaProblem) return failed(job, attempt, { step: "start maestro", stepIndex: 0, stepCount: null, imagePath: null, message: javaProblem });
    const deviceError = res.timedOut ? null : (deviceErrorIn(output) ?? (res.error ? `maestro could not start: ${res.error}` : null));
    if (deviceError && !res.error && attempt <= rc.retries && !rc.signal.aborted) {
      rc.retryReason(`${job.name}: ${deviceError}`);
      rc.log(`device error, rebooting the ${rc.app.platform === "android" ? "emulator" : "simulator"} and retrying: ${deviceError}`);
      await rc.recoverDevice(deviceError);
      continue;
    }
    const cf = harvest.commands?.failure;
    const message = res.timedOut
      ? "timed out"
      : cf?.message || errorTail(stripAnsi(output), 4).join("\n") || `maestro exited with code ${res.code ?? res.signal}`;
    return {
      flowId: job.flowId,
      status: "failed",
      files: harvest.shots,
      failure: {
        step: cf?.step ?? lastStep ?? (res.error ? "start maestro" : "unknown step"),
        stepIndex: cf?.stepIndex ?? stepIndex,
        stepCount: cf?.stepCount ?? harvest.commands?.total ?? null,
        imagePath: harvest.failureImage,
        message,
      },
      attempts: attempt,
      retried: false,
    };
  }
}

function failed(job: FlowJob, attempts: number, failure: FlowFailureInfo): FlowOutcome {
  return { flowId: job.flowId, status: "failed", files: [], failure, attempts, retried: false };
}
