// Fixture hooks (config.fixtures): setup prints {env, data, secrets} (stdout or
// $VIBEBOARD_OUT); its env reaches every flow, its secrets are redacted from the logs;
// verify and cleanup get the same JSON through $VIBEBOARD_FIXTURES.
import { readFile, writeFile } from "node:fs/promises";
import { join } from "node:path";
import type { FixtureHook } from "../shared/config.ts";
import { sh, tailLines, type ProcessAdapter } from "./procs.ts";
import type { Redactor } from "./redact.ts";

export interface FixtureData {
  env: Record<string, string>;
  data: unknown;
  secrets: string[];
}

export function parseFixtureOutput(text: string): FixtureData | null {
  const candidates = [text.trim(), ...text.trim().split(/\r?\n/).reverse()];
  for (const c of candidates) {
    if (!c.startsWith("{")) continue;
    try {
      const json = JSON.parse(c) as Record<string, unknown>;
      const env: Record<string, string> = {};
      if (json.env && typeof json.env === "object") for (const [k, v] of Object.entries(json.env as Record<string, unknown>)) if (v != null) env[k] = String(v);
      const secrets = Array.isArray(json.secrets) ? json.secrets.filter((s): s is string => typeof s === "string") : [];
      return { env, data: json.data ?? null, secrets };
    } catch {}
  }
  return null;
}

export async function runFixtureHook(input: {
  procs: ProcessAdapter;
  kind: "setup" | "verify" | "cleanup";
  hook: FixtureHook;
  cwd: string;
  runDir: string;
  env: Record<string, string>;
  redactor: Redactor;
  log: (line: string) => void;
  signal?: AbortSignal;
  setup?: FixtureData | null;
}): Promise<FixtureData | null> {
  const outFile = join(input.runDir, `fixtures-${input.kind}.json`);
  const env: Record<string, string | undefined> = { ...process.env, ...input.env, VIBEBOARD_OUT: outFile };
  if (input.setup) {
    const setupFile = join(input.runDir, "fixtures.json");
    await writeFile(setupFile, JSON.stringify(input.setup));
    env.VIBEBOARD_FIXTURES = setupFile;
  }
  input.log(`fixtures ${input.kind}: ${input.hook.run.split(/\s+/)[0]}…`);
  // Output is buffered, not streamed: the secrets it declares are only known once it is parsed.
  const res = await sh(input.procs, input.hook.run, { cwd: input.cwd, env, timeoutMs: (input.hook.timeoutSec ?? 300) * 1000, signal: input.signal, maxBuffer: 1024 * 1024 });
  let data: FixtureData | null = null;
  if (input.kind === "setup") {
    let text = "";
    try {
      text = await readFile(outFile, "utf8");
    } catch {
      text = res.stdout;
    }
    data = parseFixtureOutput(text);
    if (data) {
      for (const name of data.secrets) if (data.env[name]) input.redactor.addValue(data.env[name]);
      input.redactor.addEnv(data.env);
    }
  }
  for (const line of tailLines(`${res.stdout}\n${res.stderr}`, 30)) input.log(line);
  if (res.code !== 0) throw new Error(`fixtures ${input.kind} failed (${res.timedOut ? "timed out" : `exit ${res.code ?? res.signal}`})`);
  return data;
}
