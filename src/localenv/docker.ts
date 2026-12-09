// Is Docker here, running, with compose v2? dockerStatus() asks the docker CLI (version, a short `docker info`,
// `docker compose version`, `docker context show`), guesses the runtime (Docker Desktop, OrbStack, Colima, Rancher
// Desktop, Podman, plain Docker Engine) and says in plain words how to install or start what is missing on macOS
// or Linux. The parsing is pure so tests feed it CLI output; the commands go through the injectable runner.
import { existsSync } from "node:fs";
import type { DockerHint, DockerRuntime, DockerStatus } from "../shared/localenv.ts";
import type { LocalEnvRunner } from "./run.ts";

const DOCKER_DESKTOP_URL = "https://www.docker.com/products/docker-desktop/";
const ORBSTACK_URL = "https://orbstack.dev";
const COLIMA_URL = "https://github.com/abiosoft/colima";
const ENGINE_URL = "https://docs.docker.com/engine/install/";
const COMPOSE_URL = "https://docs.docker.com/compose/install/";

const LABELS: Record<DockerRuntime, string> = {
  "docker-desktop": "Docker Desktop",
  orbstack: "OrbStack",
  colima: "Colima",
  "rancher-desktop": "Rancher Desktop",
  podman: "Podman",
  "docker-engine": "Docker Engine",
};

/** "Docker version 27.3.1, build ce12230" → "27.3.1". */
export function parseDockerVersion(text: string): string | null {
  return /version\s+v?(\d+\.\d+(?:\.\d+)?[\w.+-]*)/i.exec(text)?.[1]?.replace(/,$/, "") ?? null;
}

/** `docker compose version --short` ("2.29.7" or "v2.29.7") or the long form; only v2+ counts as compose v2. */
export function parseComposeVersion(text: string): string | null {
  const match = /v?(\d+)\.(\d+)(?:\.(\d+))?/.exec(text.trim());
  if (!match || Number(match[1]) < 2) return null;
  return match[0].replace(/^v/, "");
}

export interface DockerInfo {
  ServerVersion?: string;
  OperatingSystem?: string;
  Name?: string;
  /** docker info --format json puts daemon errors here (the CLI still exits 0 on some versions). */
  ServerErrors?: string[];
}

/** `docker info --format '{{json .}}'`; null when it is not JSON. */
export function parseDockerInfo(text: string): DockerInfo | null {
  const line = text.split("\n").find((l) => l.trim().startsWith("{"));
  if (!line) return null;
  try {
    const data = JSON.parse(line) as unknown;
    return data && typeof data === "object" ? (data as DockerInfo) : null;
  } catch {
    return null;
  }
}

/** The runtime behind the docker CLI, from the context name and `docker info`. */
export function guessRuntime(context: string | null, info: DockerInfo | null, platform: NodeJS.Platform = process.platform): DockerRuntime | null {
  const hay = `${context ?? ""} ${info?.OperatingSystem ?? ""} ${info?.Name ?? ""}`.toLowerCase();
  if (hay.includes("orbstack")) return "orbstack";
  if (hay.includes("colima")) return "colima";
  if (hay.includes("rancher")) return "rancher-desktop";
  if (hay.includes("podman")) return "podman";
  if (hay.includes("docker desktop") || hay.includes("desktop-linux") || hay.includes("docker-desktop")) return "docker-desktop";
  if (info && platform === "linux") return "docker-engine";
  return null;
}

/** Desktop apps installed on this Mac even when the docker CLI is not on PATH yet. */
export function installedApps(exists: (path: string) => boolean = existsSync): DockerRuntime[] {
  const found: DockerRuntime[] = [];
  if (exists("/Applications/Docker.app")) found.push("docker-desktop");
  if (exists("/Applications/OrbStack.app")) found.push("orbstack");
  if (exists("/Applications/Rancher Desktop.app")) found.push("rancher-desktop");
  for (const bin of ["/opt/homebrew/bin/colima", "/usr/local/bin/colima"]) if (exists(bin) && !found.includes("colima")) found.push("colima");
  return found;
}

function installHints(platform: NodeJS.Platform): DockerHint[] {
  if (platform === "darwin")
    return [
      { title: "Docker Desktop", command: "brew install --cask docker", url: DOCKER_DESKTOP_URL, note: "Or download it, then open Docker once so it installs the docker command." },
      { title: "OrbStack (light, fast on Apple silicon)", command: "brew install orbstack", url: ORBSTACK_URL },
      { title: "Colima (command line only, free)", command: "brew install colima docker docker-compose && colima start", url: COLIMA_URL },
    ];
  if (platform === "linux")
    return [
      { title: "Docker Engine", command: "curl -fsSL https://get.docker.com | sh", url: ENGINE_URL, note: "Then let your user run it without sudo: sudo usermod -aG docker $USER, and log in again." },
      { title: "Docker Desktop for Linux", url: DOCKER_DESKTOP_URL },
    ];
  return [{ title: "Docker Desktop", url: DOCKER_DESKTOP_URL }];
}

function startHint(runtime: DockerRuntime | null, platform: NodeJS.Platform): DockerHint[] {
  switch (runtime) {
    case "docker-desktop":
      return [platform === "darwin" ? { title: "Start Docker Desktop", command: "open -a Docker", note: "Wait for the whale icon to stop animating." } : { title: "Start Docker Desktop", command: "systemctl --user start docker-desktop" }];
    case "orbstack":
      return [{ title: "Start OrbStack", command: "open -a OrbStack" }];
    case "colima":
      return [{ title: "Start Colima", command: "colima start" }];
    case "rancher-desktop":
      return [{ title: "Start Rancher Desktop", command: 'open -a "Rancher Desktop"' }];
    case "podman":
      return [{ title: "Start the Podman machine", command: "podman machine start" }];
    case "docker-engine":
      return [{ title: "Start the Docker service", command: "sudo systemctl start docker" }];
    default:
      return platform === "darwin"
        ? [
            { title: "Start Docker Desktop", command: "open -a Docker" },
            { title: "Or start Colima", command: "colima start" },
          ]
        : [{ title: "Start the Docker service", command: "sudo systemctl start docker" }];
  }
}

function composeHints(platform: NodeJS.Platform): DockerHint[] {
  if (platform === "darwin") return [{ title: "Install Compose v2", command: "brew install docker-compose", url: COMPOSE_URL, note: "Docker Desktop and OrbStack include it; with Colima, add it this way." }];
  return [{ title: "Install the Compose plugin", command: "sudo apt-get install docker-compose-plugin", url: COMPOSE_URL, note: "Or your distribution's docker-compose-plugin package." }];
}

/** What the CLI said, as raw text: the input of describeDocker (tests pass it directly). */
export interface DockerProbe {
  version: { code: number | null; output: string };
  info: { code: number | null; output: string; timedOut: boolean } | null;
  compose: { code: number | null; output: string } | null;
  context: { code: number | null; output: string } | null;
}

/** DockerStatus from the probe's output, with the hints for this platform. */
export function describeDocker(probe: DockerProbe, platform: NodeJS.Platform = process.platform, apps: DockerRuntime[] = []): DockerStatus {
  const version = probe.version.code === 0 ? parseDockerVersion(probe.version.output) : null;
  const installed = version !== null;
  const status: DockerStatus = { installed, version, running: false, serverVersion: null, compose: { available: false, version: null }, runtime: null, runtimeLabel: null, context: null, problem: null, hints: [] };
  if (!installed) {
    const app = apps[0] ?? null;
    if (app) {
      status.runtime = app;
      status.runtimeLabel = LABELS[app];
      status.problem = `${LABELS[app]} is installed, but the docker command is not available yet: start it once.`;
      status.hints = startHint(app, platform);
    } else {
      status.problem = "Docker is not installed.";
      status.hints = installHints(platform);
    }
    return status;
  }
  const context = probe.context?.code === 0 ? probe.context.output.trim().split("\n")[0]?.trim() || null : null;
  status.context = context;
  const info = probe.info && probe.info.code === 0 ? parseDockerInfo(probe.info.output) : null;
  const serverErrors = info?.ServerErrors?.filter(Boolean) ?? [];
  status.running = !!info && !!info.ServerVersion && serverErrors.length === 0;
  status.serverVersion = status.running ? (info?.ServerVersion ?? null) : null;
  status.runtime = guessRuntime(context, status.running ? info : null, platform) ?? (apps[0] ?? null);
  status.runtimeLabel = status.runtime ? LABELS[status.runtime] : null;
  const composeVersion = probe.compose?.code === 0 ? parseComposeVersion(probe.compose.output) : null;
  status.compose = { available: composeVersion !== null, version: composeVersion };
  if (!status.running) {
    const why = probe.info?.timedOut ? "did not answer in time" : "is not running";
    status.problem = `Docker is installed${status.runtimeLabel ? ` (${status.runtimeLabel})` : ""}, but its engine ${why}.`;
    status.hints = startHint(status.runtime, platform);
  } else if (!status.compose.available) {
    status.problem = "Docker runs, but Compose v2 (`docker compose`) is missing.";
    status.hints = composeHints(platform);
  }
  return status;
}

/** Ask the docker CLI. Each call has a short timeout: a stuck engine must not hang the Setup page. */
export async function dockerStatus(run: LocalEnvRunner, opts: { cwd?: string; platform?: NodeJS.Platform; apps?: DockerRuntime[] } = {}): Promise<DockerStatus> {
  const cwd = opts.cwd ?? process.cwd();
  const platform = opts.platform ?? process.platform;
  const version = await run("docker", ["--version"], { cwd, timeoutMs: 5_000 });
  const apps = opts.apps ?? (platform === "darwin" ? installedApps() : []);
  if (version.code !== 0) return describeDocker({ version, info: null, compose: null, context: null }, platform, apps);
  const [info, compose, context] = await Promise.all([
    run("docker", ["info", "--format", "{{json .}}"], { cwd, timeoutMs: 6_000 }),
    run("docker", ["compose", "version", "--short"], { cwd, timeoutMs: 5_000 }),
    run("docker", ["context", "show"], { cwd, timeoutMs: 5_000 }),
  ]);
  return describeDocker({ version, info: { code: info.code, output: info.stdout || info.output, timedOut: info.timedOut }, compose: { code: compose.code, output: compose.stdout || compose.output }, context: { code: context.code, output: context.stdout || context.output } }, platform, apps);
}
