// `vibeboard doctor`: checks everything vibeboard relies on and says how to fix what is missing.
// Tools only some apps need (Maestro, Java, simctl, the Android SDK, Playwright browsers) are hard failures
// only when one of the user's projects uses them.
import { existsSync, readdirSync, readFileSync } from "node:fs";
import { homedir } from "node:os";
import { join } from "node:path";
import type { ProjectSummary, Settings, T3Status } from "../../shared/types.ts";
import { compareVersions, flagBool, renderTable, UsageError } from "../args.ts";
import type { Io } from "../args.ts";
import { FAIL, OK, SKIP, WARN } from "../command.ts";
import type { Command } from "../command.ts";
import { DaemonClient, findDaemon } from "../daemon.ts";
import type { DaemonEndpoint } from "../daemon.ts";
import { clientDetected, installEnv, mcpStatus, MCP_CLIENTS } from "../../mcp/install.ts";
import { exec, which } from "../which.ts";
import { findJava, MIN_JAVA } from "../../runner/java.ts";
import { hostAbi, listSystemImages, locateSdk, pickSystemImage, type AndroidSdk } from "../../runner/android.ts";
import { clientName } from "./mcp.ts";
import { dockerStatus } from "../../localenv/docker.ts";
import { runCommand } from "../../localenv/run.ts";

type CheckState = "ok" | "fail" | "warn" | "skip";

interface Check {
  name: string;
  state: CheckState;
  detail: string;
  fix?: string;
}

const MIN_NODE = "22.18";
const MIN_GIT = "2.38";
const DEFAULT_T3_URL = "http://127.0.0.1:3773";
const MARKS: Record<CheckState, string> = { ok: OK, fail: FAIL, warn: WARN, skip: SKIP };

/** What the user's projects need; null when unknown (daemon down or no projects). */
interface Needs {
  maestro: boolean | null;
  ios: boolean | null;
  android: boolean | null;
  playwright: boolean | null;
}

/** Missing optional tooling: a failure when a project needs it, a warning when unknown, skipped when not needed. */
function missing(need: boolean | null, check: Omit<Check, "state">): Check {
  if (need === false) return { ...check, state: "skip", detail: `${check.detail} (no project needs it)`, fix: undefined };
  return { ...check, state: need ? "fail" : "warn" };
}

function readJson(path: string): Record<string, unknown> {
  try {
    const data = JSON.parse(readFileSync(path, "utf8")) as unknown;
    return data && typeof data === "object" && !Array.isArray(data) ? (data as Record<string, unknown>) : {};
  } catch {
    return {};
  }
}

function checkNode(): Check {
  const version = process.versions.node;
  return compareVersions(version, MIN_NODE) >= 0
    ? { name: "Node", state: "ok", detail: `v${version}` }
    : { name: "Node", state: "fail", detail: `v${version}; vibeboard needs ${MIN_NODE} or newer`, fix: "brew install node (or nvm install --lts)" };
}

async function checkGit(): Promise<Check> {
  const res = await exec("git", ["--version"]);
  const version = /(\d+\.\d+(?:\.\d+)?)/.exec(res.stdout)?.[1];
  if (res.code !== 0 || !version) return { name: "git", state: "fail", detail: "not found", fix: "xcode-select --install, or brew install git" };
  if (compareVersions(version, MIN_GIT) < 0)
    return { name: "git", state: "fail", detail: `${version}; needs ${MIN_GIT}+ (merge-tree --write-tree)`, fix: "brew install git" };
  return { name: "git", state: "ok", detail: `${version} (merge-tree --write-tree)` };
}

function checkDaemon(endpoint: DaemonEndpoint | null, home: string): Check {
  return endpoint
    ? { name: "vibeboard daemon", state: "ok", detail: `running at ${endpoint.origin}` }
    : { name: "vibeboard daemon", state: "fail", detail: `not running (home ${home})`, fix: "vibeboard serve" };
}

async function checkT3(client: DaemonClient | null, home: string): Promise<Check[]> {
  const settings = client ? await client.get<Settings>("/api/settings").catch(() => null) : null;
  const creds = readJson(join(home, "credentials.json"));
  const baseUrl = settings?.t3.baseUrl ?? (typeof creds.t3BaseUrl === "string" ? creds.t3BaseUrl : DEFAULT_T3_URL);
  let reachable: Check;
  try {
    const res = await fetch(`${baseUrl.replace(/\/+$/, "")}/.well-known/t3/environment`, { signal: AbortSignal.timeout(3_000) });
    const body = (await res.json().catch(() => ({}))) as { label?: unknown; serverVersion?: unknown };
    const label = typeof body.label === "string" ? ` (${body.label})` : "";
    reachable = res.ok
      ? { name: "T3 Code", state: "ok", detail: `reachable at ${baseUrl}${label}` }
      : { name: "T3 Code", state: "fail", detail: `${baseUrl} answered HTTP ${res.status}`, fix: `Is T3 Code the server at ${baseUrl}? vibeboard asks it for /.well-known/t3/environment` };
  } catch {
    reachable = { name: "T3 Code", state: "fail", detail: `not reachable at ${baseUrl}`, fix: "Start T3 Code (https://t3.codes). Captures and the board work without it; comments become changes with it" };
  }

  const status = client ? await client.get<T3Status>("/api/t3/status").catch(() => null) : null;
  const token = typeof creds.t3Token === "string" && creds.t3Token.length > 0;
  const expiresAt = typeof creds.t3TokenExpiresAt === "string" ? Date.parse(creds.t3TokenExpiresAt) : NaN;
  const fix = "Pair vibeboard with T3: Settings → Overview → T3 connection (run t3 pair, paste the token)";
  let credentials: Check;
  if (!token) credentials = { name: "T3 credentials", state: "fail", detail: "none stored", fix };
  else if (Number.isFinite(expiresAt) && expiresAt < Date.now()) credentials = { name: "T3 credentials", state: "fail", detail: `expired ${new Date(expiresAt).toLocaleDateString()}`, fix };
  else if (status && !status.connected) credentials = { name: "T3 credentials", state: "warn", detail: `stored, but not connected${status.error ? `: ${status.error}` : ""}`, fix };
  else credentials = { name: "T3 credentials", state: "ok", detail: status?.connected ? `connected${status.environmentLabel ? ` to ${status.environmentLabel}` : ""}` : "stored" };
  return [reachable, credentials];
}

function checkMaestro(needs: Needs): Check {
  const path = which("maestro") ?? [join(homedir(), ".maestro", "bin", "maestro")].find((p) => existsSync(p)) ?? null;
  if (path) return { name: "Maestro", state: "ok", detail: path };
  return missing(needs.maestro, { name: "Maestro", detail: "not found (mobile flows)", fix: "curl -fsSL https://get.maestro.mobile.dev | bash" });
}

function checkJava(needs: Needs): Check {
  const { pick, skipped } = findJava();
  if (!pick) return missing(needs.maestro, { name: "Java", detail: `no JDK ${MIN_JAVA}+ that starts${skipped.length ? ` (${skipped.map((s) => `${s.home}: ${s.reason}`).join("; ")})` : ""} (Maestro needs it)`, fix: "brew install openjdk@17, then set JAVA_HOME or maestro.javaHome in vibeboard.config.json" });
  const detail = `${pick.major} at ${pick.home} (${pick.via})`;
  if (!skipped.length) return { name: "Java", state: "ok", detail };
  // vibeboard gives Maestro the working JDK, but `maestro` from a shell still gets the broken default.
  return {
    name: "Java",
    state: "warn",
    detail: `${detail}; vibeboard gives Maestro this one because ${skipped.map((s) => `${s.home} (${s.via}) does not start: ${s.reason}`).join("; ")}`,
    fix: `export JAVA_HOME=${pick.home} for maestro in a shell, or remove the JDK that does not start`,
  };
}

async function checkSimctl(needs: Needs): Promise<Check> {
  if (process.platform !== "darwin") return { name: "iOS simulators", state: "skip", detail: "macOS only" };
  const res = await exec("xcrun", ["simctl", "list", "runtimes", "-j"], { timeoutMs: 30_000 });
  if (res.code !== 0) return missing(needs.ios, { name: "iOS simulators", detail: "xcrun simctl is not available", fix: "Install Xcode, then: sudo xcode-select -s /Applications/Xcode.app" });
  let runtimes: { name?: string; platform?: string; isAvailable?: boolean }[] = [];
  try {
    runtimes = (JSON.parse(res.stdout) as { runtimes?: typeof runtimes }).runtimes ?? [];
  } catch {}
  const ios = runtimes.filter((r) => r.isAvailable !== false && (r.platform === "iOS" || r.name?.startsWith("iOS")));
  if (!ios.length) return missing(needs.ios, { name: "iOS simulators", detail: "no iOS runtime installed", fix: "xcodebuild -downloadPlatform iOS" });
  return { name: "iOS simulators", state: "ok", detail: ios.map((r) => r.name).join(", ") };
}

/** The Android SDK pieces Android tables use: adb, the emulator, avdmanager and a system image this machine runs natively. */
export function checkAndroid(needs: Pick<Needs, "android">, sdk: AndroidSdk = locateSdk(), arch: string = process.arch): Check {
  const name = "Android emulators";
  const abi = hostAbi(arch);
  const imageFix = `sdkmanager "system-images;android-35;google_apis;${abi}"`;
  if (!sdk.root) return missing(needs.android, { name, detail: "no Android SDK (ANDROID_HOME, or the default SDK folder)", fix: "Install Android Studio (or the SDK command-line tools), then set ANDROID_HOME" });
  const lacking = [!existsSync(sdk.emulator) && "emulator", !sdk.avdmanager && "cmdline-tools (avdmanager)"].filter(Boolean);
  if (lacking.length) return missing(needs.android, { name, detail: `${sdk.root} has no ${lacking.join(" or ")}`, fix: `sdkmanager ${lacking.map((l) => (l === "emulator" ? '"emulator"' : '"cmdline-tools;latest"')).join(" ")}` });
  const images = listSystemImages(sdk.root);
  const pick = pickSystemImage(images, arch);
  if (!pick) return missing(needs.android, { name, detail: `no system image in ${sdk.root}`, fix: imageFix });
  const detail = `${sdk.root}; new tables get ${pick.package}`;
  if (pick.abi !== abi) return { name, state: needs.android === false ? "skip" : "warn", detail: `${detail}, which this ${arch} machine only emulates (slow)`, fix: imageFix };
  return { name, state: "ok", detail };
}

function checkPlaywright(needs: Needs): Check {
  const dir =
    process.env.PLAYWRIGHT_BROWSERS_PATH ||
    (process.platform === "darwin" ? join(homedir(), "Library", "Caches", "ms-playwright") : join(homedir(), ".cache", "ms-playwright"));
  let browsers: string[] = [];
  try {
    browsers = readdirSync(dir).filter((name) => /^(chromium|firefox|webkit)(_headless_shell)?-\d+/.test(name));
  } catch {}
  if (browsers.length) return { name: "Playwright browsers", state: "ok", detail: browsers.sort().join(", ") };
  return missing(needs.playwright, { name: "Playwright browsers", detail: `none in ${dir}`, fix: "npx playwright install chromium (in the project)" });
}

/** Docker runs the projects' local environments (Setup → Local environment): optional, so never a failure. */
async function checkDocker(): Promise<Check> {
  const status = await dockerStatus(runCommand).catch(() => null);
  if (!status) return { name: "Docker", state: "warn", detail: "could not ask the docker CLI" };
  const fix = status.hints.map((h) => h.command ?? h.url).filter(Boolean)[0];
  if (!status.problem) return { name: "Docker", state: "ok", detail: `${status.runtimeLabel ?? "Docker"} ${status.serverVersion ?? status.version}, compose ${status.compose.version}` };
  return { name: "Docker", state: "warn", detail: `${status.problem} (only needed for a local environment)`, fix };
}

function checkTunnel(): Check {
  const tools = ["zrok", "cloudflared", "tailscale"].filter((tool) => which(tool));
  if (existsSync("/Applications/Tailscale.app") && !tools.includes("tailscale")) tools.push("tailscale");
  return tools.length
    ? { name: "Sharing tunnel", state: "ok", detail: tools.join(", ") }
    : { name: "Sharing tunnel", state: "warn", detail: "no zrok, cloudflared or tailscale (only needed to share with guests)", fix: "brew install zrok (or cloudflared)" };
}

function checkMcp(): Check[] {
  const env = installEnv();
  return MCP_CLIENTS.map((client): Check => {
    const name = `MCP: ${clientName(client)}`;
    const status = mcpStatus(client, env);
    if (status.present) return { name, state: "ok", detail: `registered in ${status.path}` };
    if (!clientDetected(client, env)) return { name, state: "skip", detail: "client not installed" };
    return { name, state: "fail", detail: "not registered", fix: `vibeboard mcp install ${client}` };
  });
}

async function projectNeeds(client: DaemonClient | null): Promise<Needs> {
  const list = client ? await client.get<ProjectSummary[]>("/api/projects").catch(() => null) : null;
  if (!list?.length) return { maestro: null, ios: null, android: null, playwright: null };
  const apps = list.flatMap((p) => p.apps);
  return {
    maestro: apps.some((a) => a.runner === "maestro"),
    ios: apps.some((a) => a.platform === "ios"),
    android: apps.some((a) => a.platform === "android"),
    playwright: apps.some((a) => a.runner === "playwright"),
  };
}

export async function runChecks(home: string): Promise<Check[]> {
  const endpoint = await findDaemon(home).catch(() => null);
  const client = endpoint ? new DaemonClient(endpoint) : null;
  const needs = await projectNeeds(client);
  const [git, t3, java, simctl, docker] = await Promise.all([checkGit(), checkT3(client, home), Promise.resolve(checkJava(needs)), checkSimctl(needs), checkDocker()]);
  return [checkNode(), git, checkDaemon(endpoint, home), ...t3, checkMaestro(needs), java, simctl, checkAndroid(needs), checkPlaywright(needs), docker, checkTunnel(), ...checkMcp()];
}

function print(io: Io, checks: Check[]): void {
  // Each fix on its own line under its check: one long result or fix does not push every row's columns apart.
  const table = renderTable(["", "CHECK", "RESULT"], checks.map((c) => [MARKS[c.state], c.name, c.detail])).split("\n");
  const indent = " ".repeat(Math.max(...checks.map((c) => c.name.length), "CHECK".length) + 3 + 2);
  io.out(table[0]);
  checks.forEach((c, i) => {
    io.out(table[i + 1]);
    if (c.fix && c.state !== "ok" && c.state !== "skip") io.out(`${indent}→ ${c.fix}`);
  });
  const failures = checks.filter((c) => c.state === "fail").length;
  const warnings = checks.filter((c) => c.state === "warn").length;
  io.out(failures ? `\n${failures} problem${failures === 1 ? "" : "s"} to fix${warnings ? `, ${warnings} warning${warnings === 1 ? "" : "s"}` : ""}.` : `\nAll good${warnings ? ` (${warnings} warning${warnings === 1 ? "" : "s"})` : ""}.`);
}

export const doctor: Command = {
  name: "doctor",
  summary: "Check vibeboard's requirements and how to fix what is missing",
  usage: `Usage: vibeboard doctor [--json]

Checks Node, git, the daemon, T3 Code and its credentials, Maestro and Java, iOS
simulators, Android emulators (the SDK and a system image), Playwright browsers, Docker
(local environments), a sharing tunnel, and the MCP registration per client.
Tools for a platform none of your projects use are not counted as problems.

Exit code 1 when something needs fixing.

Options:
  --json   Print the checks as JSON`,
  flags: { json: "boolean" },
  async run(args, io) {
    if (args.positionals.length) throw new UsageError(`Unexpected argument "${args.positionals[0]}"`);
    const checks = await runChecks(io.home);
    if (flagBool(args, "json")) io.out(JSON.stringify(checks, null, 2));
    else print(io, checks);
    return checks.some((c) => c.state === "fail") ? 1 : 0;
  },
};
