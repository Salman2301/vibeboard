// The local environment of a project (src/localenv): the backing services of the app (database, auth, queues)
// run on this machine with Docker, so captures talk to them instead of production. Shared by the daemon and the
// Setup page's "Local environment" card. Everything here is owner only: commands, paths and env values.
import type { VibeBoardConfig } from "./config.ts";
import type { DbMigrations } from "./db.ts";
import type { Id, ISODate } from "./types.ts";

/** vibeboard.config.json `localEnv`. Detection (detectStack) fills what is left out. */
export interface LocalEnvConfig {
  /** Use the local stack for captures (the Setup page's switch on this machine overrides it). */
  enabled?: boolean;
  /** Compose files, relative to the repo root (default: the detected ones). */
  compose?: string[];
  /** Shell command that starts the stack (default: `docker compose -f … up -d`, or the project's own script). */
  up?: string;
  /** Shell command that stops it (default: `docker compose -f … down`; volumes are kept). */
  down?: string;
  /** Shell command that creates the test data and one test account per signed-in role. */
  seed?: string;
  /** Env merged into the captures' dev servers and flows while the local stack is used, e.g. DATABASE_URL. */
  env?: Record<string, string>;
  /** Shell command that runs the project's migrations on the local database (default: the detected migrate script). */
  migrate?: string;
  /** Shell command that deletes the fresh sign-up accounts named in VB_SIGNUP_EMAILS (comma separated). */
  cleanup?: string;
}

export type DockerRuntime = "docker-desktop" | "orbstack" | "colima" | "rancher-desktop" | "podman" | "docker-engine";

/** One way to fix what is missing: a command to copy, a link, or both. */
export interface DockerHint {
  title: string;
  command?: string;
  url?: string;
  note?: string;
}

export interface DockerStatus {
  /** The docker CLI answered `docker --version`. */
  installed: boolean;
  /** Client version, e.g. "27.3.1". */
  version: string | null;
  /** The daemon answered `docker info` in time. */
  running: boolean;
  serverVersion: string | null;
  compose: { available: boolean; version: string | null };
  /** Best guess from `docker context show` and `docker info`; null when unknown. */
  runtime: DockerRuntime | null;
  runtimeLabel: string | null;
  context: string | null;
  /** What went wrong, in a sentence (null when Docker and compose v2 work). */
  problem: string | null;
  /** How to install or start what is missing, for this OS. Empty when all is well. */
  hints: DockerHint[];
}

export type LocalEnvScriptKind = "up" | "down" | "seed" | "migrate" | "reset";

/** What detectStack found in the repo, and the localEnv it proposes. */
export interface DetectedStack {
  /** Compose files, repo-relative (root, docker/ and .devcontainer/). */
  compose: string[];
  /** supabase/config.toml: the Supabase CLI's local stack. */
  supabase: { config: string; apiPort: number | null } | null;
  prisma: { schema: string; seed: string | null } | null;
  /** package.json scripts that look like starting, seeding or migrating the database. */
  scripts: { name: string; command: string; kind: LocalEnvScriptKind; run: string }[];
  /** Keys of the env example file whose value points at this machine (localhost, 127.0.0.1, …). */
  envExample: { file: string; keys: { key: string; value: string }[] } | null;
  /** The localEnv this repo suggests (empty when nothing was found). */
  proposal: LocalEnvConfig;
  notes: string[];
}

export interface LocalEnvContainer {
  /** Compose service name. */
  service: string;
  /** Container name. */
  name: string;
  /** running, exited, … */
  state: string;
  /** "Up 3 minutes (healthy)" */
  status: string;
  health: string | null;
  /** "0.0.0.0:5432->5432/tcp" */
  ports: string;
}

export type LocalEnvAction = "up" | "down" | "seed" | "migrate";

export interface LocalEnvActionResult {
  action: LocalEnvAction;
  command: string;
  ok: boolean;
  /** Exit code; null when it was killed (timeout). */
  code: number | null;
  timedOut: boolean;
  /** stdout and stderr together, the end of it when long. */
  output: string;
  truncated: boolean;
  startedAt: ISODate;
  finishedAt: ISODate;
}

/** The commands the local environment runs: vibeboard.config.json `localEnv` over the detected proposal. */
export interface LocalEnvPlan {
  compose: string[];
  up: string | null;
  down: string | null;
  seed: string | null;
  migrate: string | null;
  cleanup: string | null;
  /** Only the config's env: detected example values are a suggestion, never applied to captures on their own. */
  env: Record<string, string>;
}

/** GET /api/p/:project/local-env */
export interface LocalEnvStatus {
  projectId: Id;
  docker: DockerStatus;
  detected: DetectedStack;
  /** vibeboard.config.json `localEnv`, as written (null: none). */
  configured: LocalEnvConfig | null;
  plan: LocalEnvPlan;
  /** Where the plan comes from: the config, detection, or nothing to run yet. */
  source: "config" | "detected" | "none";
  /** Captures merge plan.env into their dev servers and flows (this machine's switch, else localEnv.enabled). */
  useForCaptures: boolean;
  /** This machine's switch; null: follow localEnv.enabled. */
  useOverride: boolean | null;
  /** `docker compose ps` while compose files are known and Docker runs. */
  services: LocalEnvContainer[];
  /** Why services could not be listed (Docker runs but `docker compose ps` timed out or failed); null when they were. */
  servicesUnknown?: string | null;
  /** The action running now, if any (one at a time per project). */
  running: { action: LocalEnvAction; command: string; startedAt: ISODate } | null;
  last: LocalEnvActionResult | null;
  /** When a seed last finished without an error (on this machine); null when none has. */
  seededAt?: ISODate | null;
  /** The setup says the app runs against production data. */
  productionData: boolean;
  /** Why Seed is refused now (it could reach a database that is not the local stack); null when it may run. */
  seedProblem: string | null;
  /** The last "Set up with AI" task. */
  setupTaskId: Id | null;
  /** The compose project this project uses instead of its own ("Use that stack"); null: its own. */
  adopted: string | null;
  /** Fresh sign-up accounts issued to runs: how many, and how many are not deleted yet. */
  signups: { issued: number; pending: number };
}

/** A small view for other modules (the Sign-ins card's auto-seed): is a local stack configured, and can it seed? */
export interface LocalEnvSummary {
  /** One line for prompts and cards, no env values: "Docker compose (compose.yaml); seed: npm run db:seed; env DATABASE_URL". */
  description: string;
  configured: boolean;
  /** A compose file, Supabase or an up command is known (configured or detected). */
  available: boolean;
  canSeed: boolean;
  seed: string | null;
  /** Why a seed into this environment could reach a database not on this machine, checked as for production data (seedTargetProblem; keys only); null when localEnv.env points here. */
  seedTarget: string | null;
  useForCaptures: boolean;
  env: Record<string, string>;
}

/** ctx.services.localEnv: what other modules use (the runner's captures, the seed task). */
export interface LocalEnvApi {
  /** `recent`: what the services were up to 5 seconds ago will do (a view that is asked for often). */
  status(projectId: Id, opts?: { fresh?: boolean; recent?: boolean }): Promise<LocalEnvStatus>;
  /** Synchronous: reads files only. */
  summary(projectId: Id): LocalEnvSummary;
  /** The env captures merge into their dev servers and flows ({} while the local env is not in use). */
  captureEnv(projectId: Id, config: VibeBoardConfig): Record<string, string>;
  /** The stack this project is connected to (compose project, containers, ports, conflicts). */
  stack(projectId: Id, opts?: { fresh?: boolean }): Promise<StackStatus>;
  /** Start or stop the project's own stack, and wait until the action ends. */
  start(projectId: Id, action: LocalEnvAction, input?: { confirm?: unknown }): Promise<LocalEnvStatus>;
  idle(projectId: Id): Promise<void>;
  /** Migrations of the project's tool against its local database. */
  migrations(projectId: Id): Promise<DbMigrations>;
  /** Mail inbox API of the stack (mailpit or mailhog), as last seen; null when it has none. */
  mailApi(projectId: Id): string | null;
  /** Delete fresh sign-up accounts with localEnv.cleanup: one run's, or all not cleaned yet. */
  cleanupSignups(projectId: Id, opts: { runId?: string; confirm?: unknown }): Promise<{ cleaned: number; left: number; skipped: string | null }>;
}

// ------------------------------------------------------------ the stack (src/localenv/stack.ts)

export type StackKind = "postgres" | "mysql" | "redis" | "mail" | "storage" | "mongo" | "queue" | "search" | "other";

export interface StackService {
  service: string;
  container: string;
  image: string;
  kind: StackKind;
  state: string;
  health: string | null;
  /** Ports published on this machine. */
  ports: { host: number; container: number }[];
  composeProject: string | null;
  workingDir: string | null;
}

/** A service URL of localEnv.env or the copied .env (host and port only, never the value). */
export interface StackTarget {
  key: string;
  host: string;
  port: number;
  /** The container publishing the port; null: nothing does. */
  container: string | null;
  service: string | null;
  kind: StackKind | null;
  composeProject: string | null;
  workingDir: string | null;
}

export interface StackConflict {
  port: number;
  key: string;
  container: string;
  composeProject: string | null;
  workingDir: string | null;
}

/** GET /api/p/:project/local-env/stack */
export interface StackStatus {
  projectId: Id;
  /** This checkout's own compose project name. */
  ownProject: string;
  /** this: our stack runs the targets; other-checkout: another compose project does; unmanaged: a container with no compose project; none: nothing. */
  owner: "this" | "other-checkout" | "unmanaged" | "none";
  /** The compose project whose containers are shown (the adopted one, the owner of the targets, or ours). */
  composeProject: string;
  stackDir: string | null;
  adopted: string | null;
  dockerRunning: boolean;
  /** Docker was said to run but `docker ps` timed out or failed: the services are unknown, not down. */
  dockerUnresponsive?: string | null;
  services: StackService[];
  targets: StackTarget[];
  conflicts: StackConflict[];
  up: number;
  total: number;
  tone: "green" | "amber" | "red" | "off";
  /** The chip's line: "acme · pg :5432 · redis · mail · 4/4" (the web adds "(from acme-bak)" when composeProject differs from ownProject). */
  line: string;
  /** Pinned container_name entries and the like. */
  notes: string[];
  fetchedAt: string;
}
