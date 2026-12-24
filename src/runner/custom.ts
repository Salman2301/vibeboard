// Custom runners: a repo command filled with {udid, metroUrl, baseUrl, shotsDir, runDir,
// flows}. It must not take its own device lease. It reports {screen, file, flow, step}
// entries as JSON in $VIBEBOARD_OUT, or writes <screen>.png files into shotsDir.
import { existsSync } from "node:fs";
import { mkdir, readdir, readFile } from "node:fs/promises";
import { basename, isAbsolute, join, resolve } from "node:path";
import { deviceErrorIn, fillShellTemplate, remaining, shellQuote, skippedOutcome, type FlowJob, type FlowOutcome, type FlowRunner } from "./flowrun.ts";
import { sh, tailLines } from "./procs.ts";
import { stripAnsi } from "./runlog.ts";

export interface CustomEntry {
  screen: string;
  file: string;
  flow?: string;
  step?: string;
}

/** Parse $VIBEBOARD_OUT: an array of entries, or {shots|screens|entries: [...]}. */
export function parseCustomOut(json: unknown): CustomEntry[] {
  const list = Array.isArray(json) ? json : json && typeof json === "object" ? ((json as Record<string, unknown>).shots ?? (json as Record<string, unknown>).screens ?? (json as Record<string, unknown>).entries) : null;
  if (!Array.isArray(list)) return [];
  const out: CustomEntry[] = [];
  for (const e of list) {
    if (!e || typeof e !== "object") continue;
    const r = e as Record<string, unknown>;
    if (typeof r.screen !== "string" || typeof r.file !== "string") continue;
    out.push({ screen: r.screen, file: r.file, flow: typeof r.flow === "string" ? r.flow : undefined, step: typeof r.step === "string" ? r.step : undefined });
  }
  return out;
}

/** Which job an entry belongs to: by its flow (id, path suffix or basename), else by screen name. */
export function jobForEntry(jobs: FlowJob[], entry: CustomEntry): FlowJob {
  if (entry.flow) {
    const f = entry.flow.replace(/\\/g, "/");
    const stem = (p: string) => basename(p).replace(/\.[^.]+$/, "").replace(/\.(spec|test)$/, "");
    const hit = jobs.find((j) => j.flowId === f || j.flowId.endsWith(`/${f}`) || f.endsWith(`/${j.flowId}`) || stem(j.flowId) === stem(f));
    if (hit) return hit;
  }
  return jobs.find((j) => j.shotNames.includes(entry.screen)) ?? jobs[0];
}

function resolveFile(file: string, dirs: string[]): string | null {
  if (isAbsolute(file)) return existsSync(file) ? file : null;
  for (const dir of dirs) {
    const p = resolve(dir, file);
    if (existsSync(p)) return p;
  }
  return null;
}

export function makeCustomRunner(urls: { metroUrl: string | null; baseUrl: string | null }): FlowRunner {
  return async (jobs, rc) => {
    const template = rc.app.command;
    if (!template) throw new Error(`app ${rc.appKey} uses the custom runner but has no \`command\``);
    const shotsDir = join(rc.runDir, "shots");
    const outFile = join(rc.runDir, "out.json");
    await mkdir(shotsDir, { recursive: true });
    const command = fillShellTemplate(
      template,
      {
        ...rc.vars,
        udid: rc.device.udid ?? "",
        deviceName: rc.device.name,
        metroUrl: urls.metroUrl ?? "",
        baseUrl: urls.baseUrl ?? "",
        shotsDir,
        runDir: rc.runDir,
        checkout: rc.checkout,
        flows: jobs.map((j) => shellQuote(j.flowId)).join(" "),
      },
      new Set(["flows"]),
    );
    for (let attempt = 1; ; attempt++) {
      rc.log(`custom runner${attempt > 1 ? ` (attempt ${attempt})` : ""}: ${jobs.length} flow(s)`);
      rc.progress({ flowIndex: 0, flowId: jobs[0].flowId, step: null, stepIndex: 0, stepCount: null });
      let steps = 0;
      const res = await sh(rc.procs, command, {
        cwd: rc.checkout,
        env: {
          ...process.env,
          ...rc.env,
          VIBEBOARD_OUT: outFile,
          VIBEBOARD_SHOTS_DIR: shotsDir,
          VIBEBOARD_RUN_DIR: rc.runDir,
          VIBEBOARD_UDID: rc.device.udid ?? "",
          VIBEBOARD_FLOWS: jobs.map((j) => j.flowId).join("\n"),
        },
        signal: rc.signal,
        timeoutMs: Math.max(1, remaining(rc)),
        onSpawn: rc.onSpawn,
        maxBuffer: 256 * 1024,
        onLine: (line) => {
          rc.log(line);
          steps++;
          if (steps % 5 === 0) rc.progress({ flowIndex: 0, flowId: jobs[0].flowId, step: stripAnsi(line).trim().slice(0, 80) || null, stepIndex: steps, stepCount: null });
        },
      });
      if (rc.signal.aborted && !res.timedOut) return jobs.map((j) => skippedOutcome(j, "cancelled"));
      const output = `${res.stdout}\n${res.stderr}`;
      const deviceError = res.code !== 0 && !res.timedOut && rc.device.udid ? deviceErrorIn(output) : null;
      if (deviceError && attempt <= rc.retries) {
        rc.retryReason(`custom runner: ${deviceError}`);
        await rc.recoverDevice(deviceError);
        continue;
      }
      const entries = await collectEntries(outFile, shotsDir);
      const outcomes = toOutcomes(jobs, entries, [shotsDir, rc.runDir, rc.checkout], {
        ok: res.code === 0,
        attempts: attempt,
        message: res.timedOut ? "timed out" : tailLines(stripAnsi(output), 4).join("\n") || `the command exited with code ${res.code ?? res.signal}`,
      });
      for (const o of outcomes) await rc.afterFlow(o);
      return outcomes;
    }
  };
}

async function collectEntries(outFile: string, shotsDir: string): Promise<CustomEntry[]> {
  try {
    const entries = parseCustomOut(JSON.parse(await readFile(outFile, "utf8")));
    if (entries.length) return entries;
  } catch {}
  try {
    return (await readdir(shotsDir))
      .filter((f) => f.toLowerCase().endsWith(".png"))
      .sort()
      .map((f) => ({ screen: f.replace(/\.png$/i, ""), file: join(shotsDir, f) }));
  } catch {
    return [];
  }
}

export function toOutcomes(jobs: FlowJob[], entries: CustomEntry[], dirs: string[], result: { ok: boolean; attempts: number; message: string }): FlowOutcome[] {
  const byJob = new Map<string, { files: { name: string; path: string }[]; lastStep: string | null }>();
  for (const j of jobs) byJob.set(j.flowId, { files: [], lastStep: null });
  for (const entry of entries) {
    const path = resolveFile(entry.file, dirs);
    if (!path) continue;
    const slot = byJob.get(jobForEntry(jobs, entry).flowId);
    if (!slot || slot.files.some((f) => f.name === entry.screen)) continue;
    slot.files.push({ name: entry.screen, path });
    slot.lastStep = entry.step ?? entry.screen;
  }
  return jobs.map((job) => {
    const slot = byJob.get(job.flowId) ?? { files: [], lastStep: null };
    const complete = job.shotNames.length > 0 && job.shotNames.every((n) => slot.files.some((f) => f.name === n));
    if (result.ok || complete) return { flowId: job.flowId, status: "passed", files: slot.files, failure: null, attempts: result.attempts, retried: result.ok && result.attempts > 1 };
    return {
      flowId: job.flowId,
      status: "failed",
      files: slot.files,
      failure: { step: slot.lastStep ? `after ${slot.lastStep}` : "custom runner", stepIndex: slot.files.length, stepCount: job.shotNames.length || null, imagePath: null, message: result.message },
      attempts: result.attempts,
      retried: false,
    };
  });
}
