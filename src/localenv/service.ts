// LocalEnvServiceImpl (ctx.services.localEnv): the project's local environment. status() puts together Docker's
// state, what the repo has (detectStack), vibeboard.config.json `localEnv` and `docker compose ps`; up/down/seed
// run the plan's commands in the project root, one action at a time per project, in the background (the Setup
// page polls status while one runs). This machine's "use for captures" switch and the last action's output live
// in <home>/projects/<id>/localenv.json, never in the repo. captureEnv() is what the runner merges into captures.
import { existsSync, mkdirSync, readFileSync, renameSync, writeFileSync } from "node:fs";
import { dirname, join } from "node:path";
import { fileURLToPath } from "node:url";
import { HttpError } from "../core/context.ts";
import type { Ctx } from "../core/context.ts";
import { now } from "../core/util.ts";
import type { VibeBoardConfig } from "../shared/config.ts";
import type { DbInfo, DbMigrations } from "../shared/db.ts";
import type { DetectedStack, DockerStatus, LocalEnvAction, LocalEnvActionResult, LocalEnvConfig, LocalEnvApi, LocalEnvContainer, LocalEnvPlan, LocalEnvStatus, LocalEnvSummary, StackStatus } from "../shared/localenv.ts";
import type { Author, Id, ModelSelection, Project, Task } from "../shared/types.ts";
import { Redactor } from "../runner/redact.ts";
import { markCleaned, readSignups, signupsFile, signupStats } from "../runner/signup.ts";
import { accountEnv, accountsFile, listAccounts, saveAccount } from "../runner/accounts.ts";
import { seededAccounts } from "./seeded.ts";
import { ensureCheckoutDeps } from "../runner/worktree.ts";
import { isProductionData } from "../setup/store.ts";
import { renderTemplate } from "../tasks/template.ts";
import { isServiceVar, planOf, pointsHere, seedTargetProblem, sqliteDirs } from "./config.ts";
import { detectStack, djangoSqliteSettings, managedContainers, managedMongoName, managedPostgresName } from "./detect.ts";
import { dockerStatus } from "./docker.ts";
import { runCommand, shell, type LocalEnvRunner } from "./run.ts";
import { detectDb, openSession, type DbSession } from "./db.ts";
import { migrationStatus } from "./migrations.ts";
import { resolveStack } from "./stack.ts";
import { freePortBase, portsInEnv } from "./ports.ts";

const PROMPT = join(dirname(fileURLToPath(import.meta.url)), "..", "tasks", "prompts", "localenv.md");

const TIMEOUT_MS: Record<LocalEnvAction, number> = { up: 10 * 60_000, down: 3 * 60_000, seed: 10 * 60_000, migrate: 10 * 60_000 };
const STACK_CACHE_MS = 5_000;
const WATCH_MS = 2 * 60_000;
const COMPOSE_PROJECT = /^[a-z0-9][a-z0-9_-]*$/;
const PS_TIMEOUT_MS = 10_000;
const LOGS_TIMEOUT_MS = 20_000;
const DOCKER_CACHE_MS = 5_000;
export const MAX_LOG_LINES = 2_000;

interface Prefs {
  /** This machine's switch; null: follow localEnv.enabled. */
  useForCaptures: boolean | null;
  last: LocalEnvActionResult | null;
  /** When a seed last succeeded: the sign-ins it creates exist from then on. */
  seededAt: string | null;
  setupTaskId: Id | null;
  /** A compose project this project uses instead of its own ("Use that stack"). */
  adopted: string | null;
}

export function localEnvFile(home: string, projectId: Id): string {
  return join(home, "projects", projectId, "localenv.json");
}

/** `docker compose ps --format json`: one JSON object per line (compose ≥ 2.21) or one array (older). */
export function parseComposePs(text: string): LocalEnvContainer[] {
  const rows: Record<string, unknown>[] = [];
  const trimmed = text.trim();
  if (!trimmed) return [];
  const push = (v: unknown) => {
    if (Array.isArray(v)) for (const x of v) push(x);
    else if (v && typeof v === "object") rows.push(v as Record<string, unknown>);
  };
  try {
    push(JSON.parse(trimmed));
  } catch {
    for (const line of trimmed.split("\n")) {
      try {
        push(JSON.parse(line));
      } catch {}
    }
  }
  const str = (v: unknown): string => (typeof v === "string" ? v : "");
  return rows.map((r) => ({
    service: str(r.Service) || str(r.Name),
    name: str(r.Name),
    state: str(r.State),
    status: str(r.Status),
    health: str(r.Health) || null,
    ports: str(r.Ports) || (Array.isArray(r.Publishers) ? (r.Publishers as { URL?: string; PublishedPort?: number; TargetPort?: number; Protocol?: string }[]).filter((p) => p.PublishedPort).map((p) => `${p.URL ?? "0.0.0.0"}:${p.PublishedPort}->${p.TargetPort}/${p.Protocol ?? "tcp"}`).join(", ") : ""),
  }));
}

/** Output shown on the Setup page: secret-named env values (the plan's and the process's) and "password: …" masked. */
export function redactOutput(text: string, env: Record<string, string>, globs: readonly string[] = []): string {
  const redactor = new Redactor(globs);
  redactor.addEnv(env);
  redactor.addEnv(process.env as Record<string, string | undefined>);
  return redactor.redact(text).replace(/\b(password|passwd|secret|token)(["']?\s*[:=]\s*["']?)([^\s"',]+)/gi, "$1$2•••");
}

export interface LocalEnvDeps {
  run?: LocalEnvRunner;
  platform?: NodeJS.Platform;
}

export class LocalEnvServiceImpl implements LocalEnvApi {
  readonly #ctx: Ctx;
  readonly #run: LocalEnvRunner;
  readonly #platform: NodeJS.Platform;
  readonly #running = new Map<Id, { action: LocalEnvAction; command: string; startedAt: string; done: Promise<void> }>();
  #docker: { at: number; status: DockerStatus } | null = null;
  #dockerAsked: Promise<DockerStatus> | null = null;
  readonly #stacks = new Map<Id, { at: number; status: StackStatus }>();
  /** The newest `compose ps` of each project; forgotten when its stack is acted on. */
  readonly #listed = new Map<Id, { key: string; at: number; result: ReturnType<LocalEnvRunner> }>();
  readonly #lastStack = new Map<Id, StackStatus>();
  readonly #watched = new Map<Id, number>();
  readonly #signature = new Map<Id, string>();

  constructor(ctx: Ctx, deps: LocalEnvDeps = {}) {
    this.#ctx = ctx;
    this.#run = deps.run ?? runCommand;
    this.#platform = deps.platform ?? process.platform;
  }

  // ------------------------------------------------------------ reading

  async docker(fresh = false): Promise<DockerStatus> {
    if (!fresh && this.#docker && Date.now() - this.#docker.at < DOCKER_CACHE_MS) return this.#docker.status;
    // Every project's view asks at once: one question answers them all.
    if (!fresh && this.#dockerAsked) return this.#dockerAsked;
    const asked = dockerStatus(this.#run, { platform: this.#platform, ...(this.#platform === "darwin" ? {} : { apps: [] }) }).then((status) => {
      this.#docker = { at: Date.now(), status };
      return status;
    });
    this.#dockerAsked = asked;
    try {
      return await asked;
    } finally {
      if (this.#dockerAsked === asked) this.#dockerAsked = null;
    }
  }

  /** The project, its config's localEnv (null when the config is missing or broken) and what detection found. */
  #context(projectId: Id): { project: Project; config: VibeBoardConfig | null; configured: LocalEnvConfig | null; detected: DetectedStack } {
    const project = this.#ctx.services.projects.get(projectId);
    let config: VibeBoardConfig | null = null;
    try {
      config = this.#ctx.services.projects.config(project.id);
    } catch {}
    return { project, config, configured: config?.localEnv ?? null, detected: detectStack(project.root) };
  }

  /** As the setup's isProductionData: an unconfirmed proposal that says so counts too. */
  #productionData(projectId: Id): boolean {
    try {
      return isProductionData(this.#ctx.services.setup?.get(projectId));
    } catch {
      return false;
    }
  }

  /**
   * The owner's switch, else the config's `enabled`, else on when there is nothing to start and every value of the
   * env points at this machine (a SQLite file and local secrets): such a stack is always "up".
   */
  #useForCaptures(prefs: Prefs, configured: LocalEnvConfig | null, plan: LocalEnvPlan): boolean {
    if (prefs.useForCaptures !== null && prefs.useForCaptures !== undefined) return prefs.useForCaptures;
    if (configured?.enabled !== undefined) return configured.enabled;
    const entries = Object.entries(plan.env);
    return !plan.up && !plan.compose.length && entries.length > 0 && entries.every(([k, v]) => !isServiceVar(k, v) || pointsHere(v));
  }

  /**
   * Why a seed must not run now, or null. It only ever gets localEnv.env, so that env has to exist and point
   * at this machine; with production data the local env must also be in use for captures.
   */
  #seedProblem(projectId: Id, plan: LocalEnvPlan, prefs: Prefs, configured: LocalEnvConfig | null): { code: string; message: string } | null {
    const production = this.#productionData(projectId);
    if (production && !this.#useForCaptures(prefs, configured, plan))
      return { code: "production_data", message: "The setup says this app runs against production data, and captures do not use the local environment: turn on “Use for captures” first, so the seed only reaches the local stack." };
    const problem = seedTargetProblem(plan.env, production);
    return problem ? { code: production ? "production_data" : "local_env_required", message: problem } : null;
  }

  async status(projectId: Id, opts: { fresh?: boolean; recent?: boolean } = {}): Promise<LocalEnvStatus> {
    const { project, configured, detected } = this.#context(projectId);
    const { plan, source } = planOf(configured, detected, project.root);
    const prefs = this.#prefs(project.id);
    const docker = await this.docker(opts.fresh);
    let services: LocalEnvContainer[] = [];
    let servicesUnknown: string | null = null;
    if (docker.running && docker.compose.available && (plan.compose.length || detected.compose.length)) {
      const files = plan.compose.length ? plan.compose : detected.compose.slice(0, 1);
      const ps = await this.#ps(project, this.#target(prefs, files), opts.recent === true);
      if (ps.code === 0) services = parseComposePs(ps.stdout);
      // A hung engine is not a stopped stack: say so instead of "down" (and a Start that would hang the same way).
      else servicesUnknown = composePsProblem(ps);
    }
    const running = this.#running.get(project.id);
    return {
      projectId: project.id,
      docker,
      detected,
      configured,
      plan,
      source,
      useForCaptures: this.#useForCaptures(prefs, configured, plan),
      useOverride: prefs.useForCaptures,
      services,
      servicesUnknown,
      running: running ? { action: running.action, command: running.command, startedAt: running.startedAt } : null,
      last: prefs.last,
      seededAt: prefs.seededAt ?? seedThreadAt(this.#ctx.home, project.id),
      productionData: this.#productionData(project.id),
      seedProblem: plan.seed ? (this.#seedProblem(project.id, plan, prefs, configured)?.message ?? null) : null,
      setupTaskId: prefs.setupTaskId,
      adopted: prefs.adopted,
      signups: signupStats(signupsFile(this.#ctx.home, project.id)),
    };
  }

  /** `docker compose ps` of the project's stack; with `recent`, one asked up to STACK_CACHE_MS ago (or being asked now) will do. */
  #ps(project: Project, target: string[], recent: boolean): ReturnType<LocalEnvRunner> {
    const key = target.join("\0");
    const last = this.#listed.get(project.id);
    if (recent && last && last.key === key && Date.now() - last.at < STACK_CACHE_MS) return last.result;
    const result = this.#run("docker", ["compose", ...target, "ps", "--all", "--format", "json"], { cwd: project.root, timeoutMs: PS_TIMEOUT_MS });
    this.#listed.set(project.id, { key, at: Date.now(), result });
    result.catch(() => this.#listed.delete(project.id));
    return result;
  }

  /** `-p <adopted project>` while a stack is adopted, else the compose files. */
  #target(prefs: Prefs, files: string[]): string[] {
    return prefs.adopted ? ["-p", prefs.adopted] : files.flatMap((f) => ["-f", f]);
  }

  /** For other modules (the Sign-ins card's auto-seed): synchronous, reads files only, no env values in the description. */
  summary(projectId: Id): LocalEnvSummary {
    const { project, configured, detected } = this.#context(projectId);
    const { plan, source } = planOf(configured, detected, project.root);
    const prefs = this.#prefs(project.id);
    const parts: string[] = [];
    if (plan.compose.length) parts.push(`Docker compose (${plan.compose.join(", ")})`);
    else if (detected.supabase) parts.push("Supabase local stack (supabase start)");
    if (plan.up && !plan.compose.length && !detected.supabase) parts.push(`start: ${plan.up}`);
    if (plan.seed) parts.push(`seed: ${plan.seed}`);
    const keys = Object.keys(plan.env);
    if (keys.length) parts.push(`env ${keys.join(", ")}`);
    return {
      description: parts.join("; ") || "No local environment",
      configured: source === "config",
      available: !!(plan.up || plan.compose.length),
      canSeed: !!plan.seed,
      seed: plan.seed,
      seedTarget: seedTargetProblem(plan.env, true),
      useForCaptures: this.#useForCaptures(prefs, configured, plan),
      env: { ...plan.env },
    };
  }

  /**
   * The env captures merge into their dev servers and flows while the local env is in use ({} otherwise): the plan's
   * env, so the config's localEnv.env over what detection brings (vibeboard's own Postgres, a SQLite file).
   */
  captureEnv(projectId: Id, config: VibeBoardConfig): Record<string, string> {
    const project = this.#ctx.services.projects.get(projectId);
    const local = config.localEnv ?? null;
    const { plan } = planOf(local, detectStack(project.root), project.root);
    if (!this.#useForCaptures(this.#prefs(projectId), local, plan)) return {};
    makeSqliteDirs(plan.env);
    return { ...plan.env };
  }

  async logs(projectId: Id, lines: number): Promise<{ output: string; truncated: boolean }> {
    const { project, config, configured, detected } = this.#context(projectId);
    const { plan } = planOf(configured, detected, project.root);
    const files = plan.compose.length ? plan.compose : detected.compose.slice(0, 1);
    if (!files.length && !this.#prefs(project.id).adopted) throw new HttpError(409, "No compose file: logs come from `docker compose logs`, and this project has none yet.", "no_compose");
    const n = Math.max(1, Math.min(MAX_LOG_LINES, Math.floor(lines) || 200));
    const res = await this.#run("docker", ["compose", ...this.#target(this.#prefs(project.id), files), "logs", "--no-color", "--tail", String(n)], { cwd: project.root, timeoutMs: LOGS_TIMEOUT_MS });
    if (res.code !== 0 && !res.output.trim()) throw new HttpError(502, `docker compose logs failed${res.timedOut ? " (timed out)" : ""}.`, "docker_failed");
    return { output: redactOutput(res.output, plan.env, config?.redact ?? []), truncated: res.truncated };
  }

  // ------------------------------------------------------------ actions

  /** Start up, down or seed in the background; the status it returns shows it running. 409 while another action runs. */
  async start(projectId: Id, action: LocalEnvAction, input: { confirm?: unknown } = {}): Promise<LocalEnvStatus> {
    const { project, config, configured, detected } = this.#context(projectId);
    if (this.#running.has(project.id)) {
      const busy = this.#running.get(project.id)!;
      throw new HttpError(409, `The local environment is busy: ${busy.action} is running.`, "local_env_busy");
    }
    const { plan } = planOf(configured, detected, project.root);
    const adopted = this.#prefs(project.id).adopted;
    if (adopted && (action === "up" || action === "down")) throw new HttpError(409, `This project uses the stack of ${adopted}. Stop using it first to ${action === "up" ? "start" : "stop"} its own.`, "adopted");
    const command = plan[action];
    if (!command) throw new HttpError(409, action === "migrate" ? "No migrate command: add localEnv.migrate to vibeboard.config.json." : action === "seed" ? "No seed command: add localEnv.seed to vibeboard.config.json, or use Set up with AI." : `No ${action} command: add a compose file or localEnv.${action} to vibeboard.config.json.`, "not_configured");
    if (action === "down" && input.confirm !== true) throw new HttpError(400, "Stopping the local environment stops its containers: send confirm: true (the setup page asks first).", "confirm_required");
    if (action === "seed" || action === "migrate") {
      if (input.confirm !== true) throw new HttpError(400, `${action === "seed" ? "Seeding writes test data into" : "Running migrations changes"} the local database: send confirm: true (the setup page asks first).`, "confirm_required");
      const problem = this.#seedProblem(project.id, plan, this.#prefs(project.id), configured);
      if (problem) throw new HttpError(409, problem.message, problem.code);
    }
    // Take the project's slot before the first await: a second request (a double click, another tab) gets
    // local_env_busy instead of running alongside while Docker is being asked.
    const startedAt = now();
    const slot: { action: LocalEnvAction; command: string; startedAt: string; done: Promise<void> } = { action, command, startedAt, done: Promise.resolve() };
    this.#running.set(project.id, slot);
    try {
      const docker = await this.docker(true);
      const needsDocker = (action !== "seed" && action !== "migrate") || plan.compose.length > 0;
      if (needsDocker && !docker.running) throw new HttpError(409, docker.problem ?? "Docker is not running.", "docker_unavailable");
    } catch (error) {
      if (this.#running.get(project.id) === slot) this.#running.delete(project.id);
      throw error;
    }
    // A seed makes the accounts the saved sign-ins name: it gets them as captures do (<ROLE>_EMAIL, <ROLE>_PASSWORD),
    // under the local environment's own env. The passwords are redacted from its output.
    let accounts: { env: Record<string, string>; secrets: string[] } = { env: {}, secrets: [] };
    if (action === "seed") {
      try {
        accounts = accountEnv(config, accountsFile(this.#ctx.home, project.id));
      } catch {}
    }
    const env = action === "seed" ? { ...accounts.env, ...plan.env } : action === "migrate" ? plan.env : {};
    slot.done = this.#execute(project, action, command, env, startedAt, { ...accounts.env, ...plan.env }, config?.redact ?? []);
    this.#changed(project.id);
    return this.status(project.id);
  }

  /** Resolves when the project's running action ends (tests; the routes never wait). */
  async idle(projectId: Id): Promise<void> {
    await this.#running.get(projectId)?.done;
  }

  async #execute(project: Project, action: LocalEnvAction, command: string, env: Record<string, string>, startedAt: string, redactEnv: Record<string, string>, globs: readonly string[]): Promise<void> {
    let result: LocalEnvActionResult;
    try {
      // A fresh clone has no node_modules: seeds and migrations need the project's own tools (tsx, prisma, drizzle-kit).
      if (action === "seed" || action === "migrate") await ensureCheckoutDeps({ checkout: project.root, config: this.#configOrNull(project.id) });
      makeSqliteDirs(env);
      const res = await shell(this.#run, command, { cwd: project.root, timeoutMs: TIMEOUT_MS[action], env });
      result = { action, command, ok: res.code === 0, code: res.code, timedOut: res.timedOut, output: redactOutput(res.output, { ...redactEnv, ...env }, globs), truncated: res.truncated, startedAt, finishedAt: now() };
    } catch (error) {
      result = { action, command, ok: false, code: null, timedOut: false, output: error instanceof Error ? error.message : String(error), truncated: false, startedAt, finishedAt: now() };
    }
    // Save before freeing the slot: the next action (or a poll) sees this one's result.
    try {
      const prefs = this.#prefs(project.id);
      // The first stack that starts is the one captures use, unless the owner already chose (the switch).
      const use = action === "up" && result.ok && prefs.useForCaptures === null ? { useForCaptures: true } : {};
      const seeded = action === "seed" && result.ok ? { seededAt: result.finishedAt } : {};
      this.#save(project.id, { ...prefs, last: result, ...use, ...seeded });
      if (action === "seed" && result.ok) this.#saveSeededSignIns(project, env);
    } catch (error) {
      this.#ctx.log.warn("localenv: could not save the action's result", { projectId: project.id, error: String(error) });
    }
    this.#running.delete(project.id);
    this.#changed(project.id);
    this.#ctx.log.info("localenv: action ended", { projectId: project.id, action, ok: result.ok, code: result.code });
  }

  /** Saves the accounts the seed just made (seeded.ts) as sign-ins of roles that have none; never logs a password. */
  #saveSeededSignIns(project: Project, env: Record<string, string>): void {
    try {
      const roles = (this.#ctx.services.setup?.get(project.id).roles ?? []).filter((r) => !r.public && r.id !== "public").map((r) => r.id);
      if (!roles.length) return;
      const config = this.#configOrNull(project.id);
      const file = accountsFile(this.#ctx.home, project.id);
      const found = seededAccounts(roles, env, listAccounts(config, file));
      for (const a of found) saveAccount(config, file, a.role, { email: a.email, password: a.password });
      if (found.length) this.#ctx.log.info("localenv: saved the seeded sign-ins", { projectId: project.id, roles: found.map((a) => a.role) });
    } catch (error) {
      this.#ctx.log.warn("localenv: could not save the seeded sign-ins", { projectId: project.id, error: String(error) });
    }
  }

  #configOrNull(projectId: Id): VibeBoardConfig | null {
    try {
      return this.#ctx.services.projects.config(projectId);
    } catch {
      return null;
    }
  }

  setUse(projectId: Id, use: boolean | null): Promise<LocalEnvStatus> {
    const project = this.#ctx.services.projects.get(projectId);
    this.#save(project.id, { ...this.#prefs(project.id), useForCaptures: use });
    return this.status(project.id);
  }

  /** "Set up with AI": an ask task in its own worktree with the localenv prompt; the owner reviews and applies its try. */
  async setupWithAi(projectId: Id, input: { model?: ModelSelection | null }, by: Author): Promise<Task> {
    const { project, config, detected } = this.#context(projectId);
    const prefs = this.#prefs(project.id);
    const tasks = this.#ctx.services.tasks;
    if (prefs.setupTaskId) {
      try {
        const live = tasks.get(prefs.setupTaskId);
        if (live && !["applied", "discarded", "failed", "no-changes"].includes(live.state)) return live;
      } catch {}
    }
    const docker = await this.docker();
    const text = this.prompt(project, config, detected, docker, await this.#portBase(project.id));
    // Its own worktree even when the task mode is root: the prompt says it is a normal try, reviewed and applied.
    const task = await tasks.launch(project.id, "ask", { text, model: input.model ?? undefined, worktree: true }, by);
    this.#save(project.id, { ...this.#prefs(project.id), setupTaskId: task.id });
    return task;
  }

  /** A block of ten ports no other project's local env uses and nothing listens on (null: none found). */
  async #portBase(projectId: Id): Promise<number | null> {
    const used: number[] = [];
    let others: Project[] = [];
    try {
      others = this.#ctx.services.projects.list();
    } catch {}
    for (const other of others ?? []) {
      if (other.id === projectId) continue;
      try {
        const { configured, detected } = this.#context(other.id);
        used.push(...portsInEnv(planOf(configured, detected, other.root).plan.env));
      } catch {}
    }
    return freePortBase(used).catch(() => null);
  }

  /** The localenv prompt for this project (src/tasks/prompts/localenv.md). */
  prompt(project: Project, config: VibeBoardConfig | null, detected: DetectedStack, docker: DockerStatus | null, portBase: number | null = null): string {
    let roles: { id: string; title: string; description: string; signIn: string; accountHint: string }[] = [];
    try {
      // A proposal not confirmed yet still names the roles: seeding before Confirm must not fall back to "one user".
      const setup = this.#ctx.services.setup?.get(project.id);
      roles = ((setup?.roles?.length ? setup.roles : setup?.proposal?.roles) ?? []).filter((r) => !r.public && r.id !== "public").map((r) => ({ id: r.id, title: r.title || r.id, description: r.description, signIn: r.signIn ?? "", accountHint: r.accountHint ?? "" }));
    } catch {}
    const found: string[] = [];
    for (const f of detected.compose) found.push(`Compose file ${f}`);
    if (detected.supabase) found.push(`Supabase local stack (${detected.supabase.config})`);
    if (detected.prisma) found.push(`Prisma schema ${detected.prisma.schema}${detected.prisma.seed ? `, seed ${detected.prisma.seed}` : ", no seed yet"}`);
    for (const s of detected.scripts) found.push(`package.json script "${s.name}" (${s.kind}): ${s.command}`);
    const managed = !!detected.proposal.up?.includes(managedPostgresName(project.root));
    const envLine = Object.entries(detected.proposal.env ?? {}).map(([k, v]) => `${k}=${v}`).join(", ");
    if (managed) found.push(`No compose file, so Start runs vibeboard's own Postgres container and sets ${envLine}. A compose file and localEnv.up you add take its place; or keep it and add only the seed and env`);
    const managedMongo = !!detected.proposal.up?.includes(managedMongoName(project.root));
    if (managedMongo) found.push(`No compose file, so Start runs vibeboard's own MongoDB container (mongo:7) and sets ${envLine}. Keep it: add only the seed (one account per role) and the other env the app needs to localEnv, no compose file`);
    else if (detected.proposal.env && !detected.proposal.up) found.push(`The database is a SQLite file, so there is nothing to start: captures, migrations and seeds get ${envLine}. Do not add a compose file for it; add the seed and any other env the app needs to localEnv`);
    const djangoSqlite = !managed && !detected.proposal.up && detected.compose.length === 0 ? djangoSqliteSettings(project.root) : null;
    if (djangoSqlite)
      found.push(
        `A Django app on SQLite (${djangoSqlite}: django.db.backends.sqlite3), so there is nothing to start. Do not add a compose file, another database or packages. localEnv needs only "migrate" (.venv/bin/python manage.py migrate --noinput) and an idempotent "seed" that creates one account per role. Each checkout has its own db.sqlite3 unless settings read its path from the environment: if that is a two-line change in ${djangoSqlite} (os.environ.get("SQLITE_PATH", <the current path>)), make it and set SQLITE_PATH in localEnv.env to an absolute path outside the repo, so every checkout shares the seeded accounts`,
      );
    if (detected.envExample) found.push(`${detected.envExample.file} points at this machine for ${detected.envExample.keys.map((k) => k.key).join(", ")}`);
    if (config?.localEnv) found.push(`vibeboard.config.json already has a localEnv section: ${JSON.stringify({ ...config.localEnv, env: config.localEnv.env ? Object.keys(config.localEnv.env) : undefined })} (extend it)`);
    const dockerLine = docker ? (docker.running ? `${docker.runtimeLabel ?? "Docker"} ${docker.serverVersion ?? docker.version ?? ""}, compose ${docker.compose.version ?? "missing"}`.trim() : (docker.problem ?? "")) : "";
    const source = readFileSync(PROMPT, "utf8").trim();
    return renderTemplate(source, {
      project: { name: project.name, slug: project.slug, root: project.root },
      found: found.map((text) => ({ text })),
      docker: dockerLine,
      roles,
      productionData: this.#productionData(project.id),
      typecheck: config?.agent?.typecheck ?? "",
      portBase: portBase ?? 54330,
      portBase1: (portBase ?? 54330) + 1,
    });
  }

  // ------------------------------------------------------------ the stack

  /** The stack this project is connected to; cached 5 s (?fresh=1 asks again). */
  async stack(projectId: Id, opts: { fresh?: boolean } = {}): Promise<StackStatus> {
    const project = this.#ctx.services.projects.get(projectId);
    this.#watched.set(project.id, Date.now());
    const hit = this.#stacks.get(project.id);
    if (!opts.fresh && hit && Date.now() - hit.at < STACK_CACHE_MS) return hit.status;
    const { configured, detected } = this.#context(project.id);
    const { plan } = planOf(configured, detected, project.root);
    const docker = await this.docker(opts.fresh);
    const status = await resolveStack({ projectId: project.id, root: project.root, composeFiles: plan.compose.length ? plan.compose : detected.compose.slice(0, 1), env: plan.env, adopted: this.#prefs(project.id).adopted, dockerRunning: docker.running, run: this.#run, ownContainers: managedContainers(project.root, plan.up) });
    this.#stacks.set(project.id, { at: Date.now(), status });
    this.#lastStack.set(project.id, status);
    return status;
  }

  /** Every project's stack (the Tables page). */
  async stacks(): Promise<StackStatus[]> {
    const out: StackStatus[] = [];
    for (const p of this.#ctx.services.projects.list()) {
      try {
        out.push(await this.stack(p.id));
      } catch {}
    }
    return out;
  }

  /** "Use that stack": save the compose project (null: back to our own). */
  async adopt(projectId: Id, composeProject: string | null): Promise<LocalEnvStatus> {
    const project = this.#ctx.services.projects.get(projectId);
    if (composeProject !== null) {
      if (typeof composeProject !== "string" || !COMPOSE_PROJECT.test(composeProject)) throw new HttpError(400, "composeProject must be a compose project name or null", "invalid_body");
      const seen = await this.stack(project.id, { fresh: true });
      if (!seen.services.some((s) => s.composeProject === composeProject) && seen.composeProject !== composeProject) throw new HttpError(404, `No containers of ${composeProject} were found.`, "unknown_stack");
    }
    this.#save(project.id, { ...this.#prefs(project.id), adopted: composeProject });
    this.#changed(project.id);
    return this.status(project.id, { fresh: true });
  }

  /** "Stop it and start ours", step one: stop the other compose project (its volumes stay). */
  async stopOther(projectId: Id, input: { composeProject?: unknown; confirm?: unknown }): Promise<LocalEnvStatus> {
    const project = this.#ctx.services.projects.get(projectId);
    const name = input.composeProject;
    if (typeof name !== "string" || !COMPOSE_PROJECT.test(name)) throw new HttpError(400, "composeProject must be a compose project name", "invalid_body");
    if (input.confirm !== true) throw new HttpError(400, `Stopping ${name} stops its containers: send confirm: true (the setup page asks first).`, "confirm_required");
    const mine = (await this.stack(project.id, { fresh: true })).ownProject;
    if (name === mine) throw new HttpError(409, `${name} is this project's own stack.`, "own_stack");
    const res = await this.#run("docker", ["compose", "-p", name, "down"], { cwd: project.root, timeoutMs: TIMEOUT_MS.down });
    if (res.code !== 0) throw new HttpError(502, `Could not stop ${name}: ${res.output.trim().split("\n").pop() ?? "docker compose down failed"}`, "docker_failed");
    const prefs = this.#prefs(project.id);
    if (prefs.adopted === name) this.#save(project.id, { ...prefs, adopted: null });
    this.#changed(project.id);
    return this.status(project.id, { fresh: true });
  }

  /** The database tools for this project: the detected target (or why none), and a session when it is usable. */
  async dbOpen(projectId: Id): Promise<{ info: DbInfo; session: DbSession | null; migrate: string | null; root: string }> {
    const { project, configured, detected } = this.#context(projectId);
    const { plan } = planOf(configured, detected, project.root);
    const stack = await this.stack(project.id);
    const { info, conn } = detectDb({ root: project.root, env: plan.env, stack, productionData: this.#productionData(project.id), useForCaptures: this.#useForCaptures(this.#prefs(project.id), configured, plan) });
    return { info, session: conn ? openSession(conn, this.#run, project.root) : null, migrate: plan.migrate, root: project.root };
  }

  /** Migrations of the project's tool against the local database. */
  async migrations(projectId: Id): Promise<DbMigrations> {
    const { info, session, migrate, root } = await this.dbOpen(projectId);
    return migrationStatus(root, session, migrate, info.reason);
  }

  /** The mail inbox of the stack as last seen (mailpit or mailhog publish 8025); null without one. */
  mailApi(projectId: Id): string | null {
    const mail = this.#lastStack.get(projectId)?.services.find((s) => s.kind === "mail" && s.state === "running");
    const port = mail?.ports.find((p) => p.container === 8025)?.host ?? mail?.ports.find((p) => p.container !== 1025 && p.container !== 1110)?.host;
    return port ? `http://localhost:${port}` : null;
  }

  /** Delete fresh sign-up accounts with localEnv.cleanup: one run's, or all not deleted yet. Never touches anything without that command. */
  async cleanupSignups(projectId: Id, opts: { runId?: string; confirm?: unknown }): Promise<{ cleaned: number; left: number; skipped: string | null }> {
    const { project, config, configured, detected } = this.#context(projectId);
    const { plan } = planOf(configured, detected, project.root);
    const file = signupsFile(this.#ctx.home, project.id);
    const all = readSignups(file).filter((r) => !r.cleanedAt);
    const mine = opts.runId ? all.filter((r) => r.runId === opts.runId) : all;
    const out = (cleaned: number, skipped: string | null) => ({ cleaned, left: all.length - cleaned, skipped });
    if (!mine.length) return out(0, null);
    if (opts.confirm !== true) throw new HttpError(400, "Cleaning up deletes accounts from the local database: send confirm: true (the page asks first).", "confirm_required");
    if (!plan.cleanup) return out(0, "No localEnv.cleanup command: the seed task writes one when sign-up accounts are on, or add it to vibeboard.config.json.");
    const problem = this.#seedProblem(project.id, plan, this.#prefs(project.id), configured);
    if (problem) return out(0, problem.message);
    const env = { ...plan.env, VB_SIGNUP_EMAILS: mine.map((r) => r.email).join(",") };
    const res = await shell(this.#run, plan.cleanup, { cwd: project.root, timeoutMs: TIMEOUT_MS.seed, env });
    if (res.code !== 0) return out(0, `The cleanup command failed${res.timedOut ? " (timed out)" : ""}: ${redactOutput(res.output, env, config?.redact ?? []).trim().split("\n").pop() ?? ""}`);
    markCleaned(file, mine.map((r) => r.email));
    this.#changed(project.id);
    return out(mine.length, null);
  }

  /** Tell the web app the stack may have changed (after up, down, adopt). */
  #changed(projectId: Id): void {
    this.#stacks.delete(projectId);
    this.#listed.delete(projectId);
    this.#ctx.bus.emit({ type: "localenv.changed", projectId });
  }

  /** Every 30 s while somebody watches: ask again and emit when the stack's line changed. */
  async poll(): Promise<void> {
    const cutoff = Date.now() - WATCH_MS;
    for (const [id, at] of [...this.#watched]) {
      if (at < cutoff) {
        this.#watched.delete(id);
        continue;
      }
      try {
        const s = await this.stack(id, { fresh: true });
        const sig = `${s.line}|${s.tone}|${s.owner}|${s.conflicts.length}`;
        if (this.#signature.get(id) !== undefined && this.#signature.get(id) !== sig) this.#ctx.bus.emit({ type: "localenv.changed", projectId: id });
        this.#signature.set(id, sig);
      } catch {}
    }
  }

  // ------------------------------------------------------------ the file

  #prefs(projectId: Id): Prefs {
    const file = localEnvFile(this.#ctx.home, projectId);
    const empty: Prefs = { useForCaptures: null, last: null, seededAt: null, setupTaskId: null, adopted: null };
    if (!existsSync(file)) return empty;
    try {
      const data = JSON.parse(readFileSync(file, "utf8")) as Partial<Prefs>;
      return {
        useForCaptures: typeof data.useForCaptures === "boolean" ? data.useForCaptures : null,
        last: data.last && typeof data.last === "object" ? data.last : null,
        seededAt: typeof data.seededAt === "string" ? data.seededAt : null,
        setupTaskId: typeof data.setupTaskId === "string" ? data.setupTaskId : null,
        adopted: typeof data.adopted === "string" && COMPOSE_PROJECT.test(data.adopted) ? data.adopted : null,
      };
    } catch {
      return empty;
    }
  }

  #save(projectId: Id, prefs: Prefs): void {
    const file = localEnvFile(this.#ctx.home, projectId);
    mkdirSync(dirname(file), { recursive: true });
    const tmp = `${file}.${process.pid}.tmp`;
    writeFileSync(tmp, `${JSON.stringify({ version: 1, ...prefs }, null, 2)}\n`, { mode: 0o600 });
    renameSync(tmp, file);
  }
}

/** Creates the folders of the env's SQLite files (an empty folder: git does not see it), so the app can open them. */
function makeSqliteDirs(env: Record<string, string>): void {
  for (const dir of sqliteDirs(env)) {
    try {
      mkdirSync(dir, { recursive: true });
    } catch {
      // The app's own error names the path.
    }
  }
}

/** Why `docker compose ps` gave no list, in words for the stack line. */
export function composePsProblem(ps: { code: number | null; timedOut: boolean; output: string }): string {
  if (ps.timedOut) return "Docker is not answering (docker compose ps timed out)";
  const last = ps.output.trim().split("\n").filter(Boolean).pop() ?? "";
  const unset = /required variable (\w+) is missing/.exec(ps.output)?.[1];
  if (unset) return `The compose file needs ${unset} set, so docker compose could not read it. Docker itself is fine.`;
  if (/error while interpolating|yaml:|is invalid/i.test(ps.output)) return `docker compose could not read the compose file: ${last.slice(0, 200)}`;
  return `Docker is not answering (docker compose ps failed${last ? `: ${last.slice(0, 200)}` : ""})`;
}

/**
 * When the seed thread (Get started's "Seed sign-ins") last made accounts: its result in seed.json. The accounts
 * exist then even if the Seed button never ran here. null without one.
 */
function seedThreadAt(home: string, projectId: Id): string | null {
  try {
    const data = JSON.parse(readFileSync(join(home, "projects", projectId, "seed.json"), "utf8")) as { result?: { at?: unknown } | null };
    return typeof data.result?.at === "string" && data.result.at ? data.result.at : null;
  } catch {
    return null;
  }
}
