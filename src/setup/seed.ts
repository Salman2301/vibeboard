// Auto-seed with AI (Setup → Sign-ins → "Auto-seed with AI"). The owner starts a T3 "seed" task (prompt
// ./tasks/prompts/seed.md) that finds how the app creates users, writes or extends a seed script creating one
// test account per signed-in role, runs it against a local/dev environment only, and hands the sign-ins in
// with the MCP tool submit_accounts. The passwords never pass through the agent: vibeboard generates them
// when the task starts into <home>/projects/<id>/seed.env (mode 0600, outside the repo), the agent's seed
// command loads that file into its environment without printing it, and submit_accounts takes {role, email}
// only, the daemon reading each password back from the file. They go into the same accounts.json the Sign-ins
// card writes (mode 0600); answers, errors and logs name roles and emails only. seed.env goes once the task is
// closed. The seed script is the task's try, reviewed and applied like any other. seed.json remembers the
// last hand-in for the card's result line (role ids and when, never credentials). Routes are owner only (the
// router's default).
import { randomBytes } from "node:crypto";
import { chmodSync, existsSync, mkdirSync, readFileSync, renameSync, rmSync, writeFileSync } from "node:fs";
import { dirname, join } from "node:path";
import type { Ctx, McpRegistry, McpToolResult, RequestCtx, Router } from "../core/context.ts";
import { HttpError } from "../core/context.ts";
import { now } from "../core/util.ts";
import { accountEnvNames, accountsFile, listAccounts, saveAccount } from "../runner/accounts.ts";
import type { VibeBoardConfig } from "../shared/config.ts";
import { SEED_FINAL_STATES, SEED_PASSWORD_MIN, seedBlocked, seedEmail, seedOpenReason, seedRoles, type SeedLocalEnv, type SeedResult, type SeedStatus } from "../shared/seed.ts";
import type { Author, Id, ModelSelection, SetupRole, Task } from "../shared/types.ts";

const MAX_ACCOUNTS = 50;
const MAX_PASSWORD = 200;
const EMAIL = /^[^\s@]+@[^\s@]+\.[^\s@]+$/;

const errorText = (error: unknown): string => (error instanceof Error ? error.message : String(error));

export interface SeedAccount {
  role: string;
  email: string;
}

export function seedFile(home: string, projectId: Id): string {
  return join(home, "projects", projectId, "seed.json");
}

/** The open seed task's generated sign-ins (<ROLE>_EMAIL / <ROLE>_PASSWORD lines), outside every checkout. */
export function seedEnvFile(home: string, projectId: Id): string {
  return join(home, "projects", projectId, "seed.env");
}

/**
 * A random password for a seeded account: 24 base64url characters (safe unquoted in a shell, dotenv and
 * `docker --env-file`), starting with a letter (never read as a flag) and with one of each character class
 * sign-up rules tend to ask for.
 */
export function seedPassword(): string {
  return `V${randomBytes(18).toString("base64url")}-a1`;
}

/**
 * The project's local environment (../localenv, ctx.services.localEnv), where a seed may write when the
 * project's own data is production data; null when none is known (or the module is not loaded).
 */
export function localEnvOf(ctx: Ctx, projectId: Id): SeedLocalEnv | null {
  try {
    const summary = ctx.services.localEnv?.summary(projectId);
    return summary?.available ? { description: summary.description, configured: summary.configured, targetProblem: summary.seedTarget ?? null } : null;
  } catch {
    return null;
  }
}

/**
 * submit_accounts' input: one {role, email} per seeded role (each role once, every role one of `roles`).
 * Passwords are not taken (vibeboard generated them); problems never quote a value that is not a known role.
 */
export function parseSeedAccounts(input: unknown, roles: readonly string[]): SeedAccount[] {
  const problems: string[] = [];
  if (!Array.isArray(input) || !input.length) throw new HttpError(400, "accounts must be a non-empty list of {role, email}.", "invalid_accounts");
  if (input.length > MAX_ACCOUNTS) throw new HttpError(400, `At most ${MAX_ACCOUNTS} accounts at once.`, "invalid_accounts");
  const out: SeedAccount[] = [];
  const seen = new Set<string>();
  input.forEach((item, i) => {
    const at = `accounts[${i}]`;
    if (!item || typeof item !== "object" || Array.isArray(item)) {
      problems.push(`${at}: must be {role, email}`);
      return;
    }
    const { role, email, password } = item as Record<string, unknown>;
    const id = typeof role === "string" ? role.trim() : "";
    if (!id) problems.push(`${at}.role: required`);
    // Only a known role id is quoted back: a value in the wrong field (a password) is never repeated.
    else if (!roles.includes(id)) problems.push(`${at}.role: not a signed-in role of this project (${roles.join(", ") || "none"})`);
    else if (seen.has(id)) problems.push(`${at}.role: "${id}" twice`);
    if (roles.includes(id)) seen.add(id);
    const mail = typeof email === "string" ? email.trim() : "";
    if (!EMAIL.test(mail) || mail.length > 254) problems.push(`${at}.email: must be an email address`);
    if (password !== undefined) problems.push(`${at}.password: leave it out, vibeboard generated the passwords (seed.env) and reads them itself; never send one`);
    if (roles.includes(id) && mail) out.push({ role: id, email: mail });
  });
  if (problems.length) throw new HttpError(400, `The accounts: ${problems.join("; ")}. Nothing was saved.`, "invalid_accounts");
  return out;
}

/** seed.env for `roles`: each role's suggested email and a fresh random password, mode 0600. */
export function writeSeedEnv(file: string, roles: readonly SetupRole[]): void {
  const lines = [
    "# vibeboard Auto-seed: the test sign-ins the seed task creates, one email and random password per role.",
    "# Load it into the seed command's environment only (set -a; . <this file>; set +a). Never print, copy or commit it.",
  ];
  for (const r of roles) {
    const env = accountEnvNames(r.id);
    lines.push(`${env.email}=${seedEmail(r.id)}`, `${env.password}=${seedPassword()}`);
  }
  writePrivate(file, `${lines.join("\n")}\n`);
}

/** seed.env's KEY=value lines (empty when there is none). */
export function readSeedEnv(file: string): Map<string, string> {
  const out = new Map<string, string>();
  if (!existsSync(file)) return out;
  try {
    for (const line of readFileSync(file, "utf8").split("\n")) {
      const m = /^([A-Z][A-Z0-9_]*)=(.*)$/.exec(line.trim());
      if (m) out.set(m[1], m[2]);
    }
  } catch {
    return new Map();
  }
  return out;
}

const usablePassword = (value: string | undefined): value is string =>
  typeof value === "string" && value.length >= SEED_PASSWORD_MIN && value.length <= MAX_PASSWORD && !/\s/.test(value);

interface SeedFile {
  version: 1;
  result: SeedResult | null;
}

function readSeed(file: string): SeedFile {
  if (!existsSync(file)) return { version: 1, result: null };
  try {
    const parsed = JSON.parse(readFileSync(file, "utf8")) as Partial<SeedFile>;
    const r = parsed?.result;
    return { version: 1, result: r && typeof r.taskId === "string" && Array.isArray(r.roles) ? { taskId: r.taskId, roles: r.roles.filter((x) => typeof x === "string"), at: String(r.at ?? "") } : null };
  } catch {
    return { version: 1, result: null };
  }
}

function writePrivate(file: string, text: string): void {
  mkdirSync(dirname(file), { recursive: true });
  const tmp = `${file}.${process.pid}.tmp`;
  writeFileSync(tmp, text, { mode: 0o600 });
  renameSync(tmp, file);
  chmodSync(file, 0o600);
}

export class SeedService {
  readonly #ctx: Ctx;
  readonly #localEnv: (projectId: Id) => SeedLocalEnv | null;
  /** Projects whose seed task is being launched: seed.env is theirs already, the task not listed yet. */
  readonly #starting = new Set<Id>();

  constructor(ctx: Ctx, localEnv?: (projectId: Id) => SeedLocalEnv | null) {
    this.#ctx = ctx;
    this.#localEnv = localEnv ?? ((projectId) => localEnvOf(ctx, projectId));
  }

  localEnv(projectId: Id): SeedLocalEnv | null {
    try {
      return this.#localEnv(projectId);
    } catch {
      return null;
    }
  }

  status(projectId: Id): SeedStatus {
    const project = this.#ctx.services.projects.get(projectId);
    const setup = this.#setup(project.id);
    const localEnv = this.localEnv(project.id);
    const task = this.#latest(project.id);
    // The task is closed: its generated passwords (kept in accounts.json when handed in) go.
    if ((!task || SEED_FINAL_STATES.includes(task.state)) && !this.#starting.has(project.id)) this.#dropEnv(project.id);
    const result = readSeed(seedFile(this.#ctx.home, project.id)).result;
    return {
      roles: seedRoles(setup).map((r) => ({ id: r.id, title: r.title || r.id, email: seedEmail(r.id) })),
      blocked: seedBlocked(setup, localEnv),
      localEnv,
      task: task ? { id: task.id, number: task.number, state: task.state, threadLink: task.thread?.link ?? null } : null,
      result,
    };
  }

  /**
   * "Auto-seed with AI": generate the sign-ins (seed.env) and launch the seed task. Refused (409 seed_running)
   * while the newest seed task is open, also when its agent is done but the owner has not applied or
   * discarded it: the same rule as the task launcher, so the button and the server agree.
   */
  async start(projectId: Id, input: { model?: ModelSelection | null; confirm?: unknown }, by: Author): Promise<Task> {
    const project = this.#ctx.services.projects.get(projectId);
    const setup = this.#setup(project.id);
    const blocked = seedBlocked(setup, this.localEnv(project.id));
    if (blocked) throw new HttpError(409, blocked, "seed_blocked");
    const open = this.#starting.has(project.id) ? "Auto-seed is starting already." : seedOpenReason(this.#latest(project.id));
    if (open) throw new HttpError(409, open, "seed_running");
    if (input.confirm !== true) throw new HttpError(400, "Seeding creates test accounts in the app's local database: send confirm: true (the setup page asks first).", "confirm_required");
    // Before the launch, so the file is there when the agent reads its prompt.
    this.#starting.add(project.id);
    let task: Task;
    try {
      writeSeedEnv(seedEnvFile(this.#ctx.home, project.id), seedRoles(setup));
      task = await this.#ctx.services.tasks.launch(project.id, "seed", { model: input.model ?? undefined }, by);
    } catch (error) {
      this.#dropEnv(project.id);
      throw error;
    } finally {
      this.#starting.delete(project.id);
    }
    this.#ctx.log.info("setup: seed task launched", { project: project.slug, taskId: task.id, by: by.name });
    return task;
  }

  /**
   * submit_accounts: the running seed task of the project names the accounts its seed script created
   * ({role, email}); each password is read back from seed.env. Saved with the Sign-ins card's own store; the
   * answer names roles and emails only.
   */
  submit(taskId: Id, accounts: unknown, opts: { projectId?: Id } = {}): { saved: { role: string; email: string }[]; missing: string[] } {
    const { projects, tasks } = this.#ctx.services;
    const task = tasks.get(taskId);
    if (task.kind !== "seed") throw new HttpError(403, `Task #${task.number} is a ${task.kind} task: only an Auto-seed task hands in sign-ins.`, "not_seed_task");
    if (SEED_FINAL_STATES.includes(task.state)) throw new HttpError(409, `Task #${task.number} is ${task.state}: start Auto-seed again from the setup page.`, "task_closed");
    if (opts.projectId && opts.projectId !== task.projectId) throw new HttpError(403, `Task #${task.number} seeds another project.`, "wrong_project");
    const project = projects.get(task.projectId);
    const latest = this.#latest(project.id);
    if (latest && latest.id !== task.id) throw new HttpError(409, `Task #${task.number} is not the project's current Auto-seed task (#${latest.number} is).`, "stale_seed_task");
    const setup = this.#setup(project.id);
    const blocked = seedBlocked(setup, this.localEnv(project.id));
    if (blocked) throw new HttpError(409, blocked, "seed_blocked");
    const roles = seedRoles(setup);
    const parsed = parseSeedAccounts(accounts, roles.map((r) => r.id));
    const env = readSeedEnv(seedEnvFile(this.#ctx.home, project.id));
    const withPassword = parsed.map((a) => ({ ...a, password: env.get(accountEnvNames(a.role).password) }));
    const lacking = withPassword.filter((a) => !usablePassword(a.password)).map((a) => a.role);
    if (lacking.length)
      throw new HttpError(409, `seed.env has no usable generated password for ${lacking.join(", ")} (the role was added after the task started, or the file was changed): start Auto-seed again from the setup page. Nothing was saved.`, "seed_env_missing");
    const config = this.#config(project.id);
    const file = accountsFile(this.#ctx.home, project.id);
    const existing = new Set(listAccounts(config, file).map((a) => a.id));
    for (const a of withPassword) {
      const role = roles.find((r) => r.id === a.role);
      const named = existing.has(a.role) || !role ? {} : { title: role.title, description: role.description };
      saveAccount(config, file, a.role, { ...named, email: a.email, password: a.password as string });
    }
    const saved = parsed.map((a) => a.role);
    writePrivate(seedFile(this.#ctx.home, project.id), `${JSON.stringify({ version: 1, result: { taskId: task.id, roles: saved, at: now() } } satisfies SeedFile, null, 2)}\n`);
    this.#ctx.log.info("setup: seeded sign-ins saved", { project: project.slug, taskId: task.id, roles: saved });
    this.#touch(project.id);
    return { saved: parsed.map((a) => ({ role: a.role, email: a.email })), missing: roles.map((r) => r.id).filter((id) => !saved.includes(id)) };
  }

  #latest(projectId: Id): Task | null {
    try {
      return this.#ctx.services.tasks.list(projectId).filter((t) => t.kind === "seed").sort((a, b) => b.number - a.number)[0] ?? null;
    } catch {
      return null;
    }
  }

  #dropEnv(projectId: Id): void {
    try {
      rmSync(seedEnvFile(this.#ctx.home, projectId), { force: true });
    } catch (error) {
      this.#ctx.log.warn("setup: could not remove seed.env", { projectId, error: errorText(error) });
    }
  }

  #setup(projectId: Id) {
    return this.#ctx.services.setup?.get(projectId) ?? null;
  }

  #config(projectId: Id): VibeBoardConfig | null {
    try {
      return this.#ctx.services.projects.config(projectId);
    } catch {
      return null;
    }
  }

  /** The setup page listens for setup.changed: the accounts it lists changed. */
  #touch(projectId: Id): void {
    try {
      const setup = this.#setup(projectId);
      if (setup) this.#ctx.bus.emit({ type: "setup.changed", projectId, setup });
    } catch (error) {
      this.#ctx.log.warn("setup: could not announce the seeded sign-ins", { projectId, error: errorText(error) });
    }
  }
}

// ------------------------------------------------------------ HTTP (owner only)

async function jsonBody(rc: RequestCtx): Promise<Record<string, unknown>> {
  const body = await rc.body<unknown>();
  if (body == null) return {};
  if (typeof body !== "object" || Array.isArray(body)) throw new HttpError(400, "Expected a JSON object", "invalid_body");
  return body as Record<string, unknown>;
}

function model(value: unknown): ModelSelection | null | undefined {
  if (value === undefined) return undefined;
  if (value === null) return null;
  const m = value as ModelSelection;
  if (typeof m !== "object" || typeof m.instanceId !== "string" || typeof m.model !== "string") throw new HttpError(400, "model must be {instanceId, model, options?}", "invalid_body");
  return { instanceId: m.instanceId, model: m.model, ...(Array.isArray(m.options) ? { options: m.options } : {}) };
}

export function registerSeedRoutes(router: Router, seed: SeedService): void {
  const P = "/api/p/:project/setup/seed";
  router.get(P, (rc) => seed.status(rc.project().id));
  router.post(P, async (rc) => {
    const body = await jsonBody(rc);
    return seed.start(rc.project().id, { model: model(body.model), confirm: body.confirm }, { kind: "owner", name: rc.viewer.name || "Owner" });
  });
}

// ------------------------------------------------------------ MCP

export function registerSeedMcp(mcp: McpRegistry, seed: SeedService): void {
  mcp.tool({
    name: "submit_accounts",
    title: "Hand in seeded sign-ins",
    description:
      "Auto-seed tasks only, called from the task's own worktree: after your seed script created one test account per signed-in role in the local environment (with the emails and passwords vibeboard generated in the seed.env file your prompt names), tell vibeboard which accounts exist so flows can sign in as each role. One {role, email} per role; no passwords: vibeboard reads them from seed.env itself. Never print, copy or commit that file or its values.",
    inputSchema: {
      type: "object",
      properties: {
        accounts: {
          type: "array",
          items: {
            type: "object",
            properties: {
              role: { type: "string", description: 'A signed-in role id from your prompt ("admin")' },
              email: { type: "string", description: "The account's sign-in email, as your seed created it (admin@vibeboard.test)" },
            },
            required: ["role", "email"],
          },
        },
        task_id: { type: "string", description: "Your task id (optional; must be the task whose worktree you run in)" },
        project: { type: "string", description: "Project id or slug (optional; must be your task's project)" },
      },
      required: ["accounts"],
    },
    annotations: { idempotentHint: true },
    async handler(args, mc): Promise<McpToolResult> {
      try {
        // mc.task("") is the task whose worktree holds the caller's cwd: only the seed task itself hands in
        // sign-ins, so a caller outside every task worktree (or naming another task) is refused.
        const own = mc.task("");
        if (!own) throw new Error("submit_accounts works only from the Auto-seed task's own worktree (vibeboard could not tell which task you run in).");
        const named = args.task_id !== undefined && args.task_id !== null && args.task_id !== "" ? mc.task(args.task_id) : own;
        if (!named || named.id !== own.id) throw new Error(`You run in task #${own.number}${named ? `, not #${named.number}` : ""}: a task hands in its own sign-ins only.`);
        const projectId = typeof args.project === "string" && args.project ? mc.project(args.project).id : undefined;
        const out = seed.submit(own.id, args.accounts, { projectId });
        const list = out.saved.map((a) => `${a.role} (${a.email})`).join(", ");
        const missing = out.missing.length ? ` Still without a sign-in: ${out.missing.join(", ")}.` : "";
        return {
          content: [{ type: "text", text: `Saved ${out.saved.length} sign-in${out.saved.length === 1 ? "" : "s"}: ${list}, with the passwords from seed.env. They are kept on the owner's Mac; never print or copy them.${missing} End your turn with a short summary.` }],
          structuredContent: { saved: out.saved, missing: out.missing },
        };
      } catch (error) {
        return { content: [{ type: "text", text: errorText(error) }], isError: true };
      }
    },
  });
}
