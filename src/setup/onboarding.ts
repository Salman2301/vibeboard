// The Get started checklist (Setup → Get started): five steps computed from the setup, the threads, the local
// environment, the sign-ins and the warm table. "Do the rest for me" runs steps 3 to 5 in the daemon, one at a
// time, and stops on the first failure with its reason; steps 1 and 2 run alongside (the init thread and the first
// explore). Rows can be skipped (kept in setup.json). Estimates are for the first time, not after.
import type { Ctx } from "../core/context.ts";
import { HttpError } from "../core/context.ts";
import { now } from "../core/util.ts";
import { accountsFile, listAccounts } from "../runner/accounts.ts";
import { ONBOARDING_STEPS, type Onboarding, type OnboardingStep, type OnboardingStepId } from "../shared/onboarding.ts";
import { warmLabel, type WarmStatus } from "../shared/station.ts";
import type { Author, Id, Task } from "../shared/types.ts";
import type { LocalEnvStatus } from "../shared/localenv.ts";
import type { SeedService } from "./seed.ts";
import type { SetupServiceImpl } from "./service.ts";

export const ESTIMATE_SEC: Record<OnboardingStepId, number> = { read: 120, explore: 240, services: 180, signins: 120, warm: 180 };
const CHAIN: readonly OnboardingStepId[] = ["services", "signins", "warm"];
const FINAL = ["applied", "discarded", "failed", "no-changes"];
const ACTIVE = ["waiting-t3", "sending", "preparing", "working", "capturing", "applying"];
const WAIT_STEP_MS = 12 * 60_000;
const POLL_MS = 3_000;

/** The steps' titles, as the checklist shows them (a failure names its step). */
const STEP_TITLES: Record<OnboardingStepId, string> = { read: "Read the repo", explore: "Explore the pages", services: "Local services", signins: "Sign-ins and test data", warm: "Warm table ready" };
const sleep = (ms: number) => new Promise<void>((r) => setTimeout(r, ms));
const lastLine = (text: string): string => text.trim().split("\n").filter(Boolean).pop()?.slice(0, 200) ?? "";
const errorText = (e: unknown): string => (e instanceof Error ? e.message : String(e)).split("\n")[0].slice(0, 240);

type Part = Pick<OnboardingStep, "state" | "reason" | "taskId">;

export class OnboardingService {
  readonly #ctx: Ctx;
  readonly #setup: SetupServiceImpl;
  readonly #seed: SeedService;
  readonly #chains = new Map<Id, { current: OnboardingStepId; startedAt: string }>();
  readonly #times = new Map<string, { startedAt: string | null; finishedAt: string | null }>();
  /** Wait between polls in the chain (tests make it short). */
  pollMs = POLL_MS;

  constructor(ctx: Ctx, setup: SetupServiceImpl, seed: SeedService) {
    this.#ctx = ctx;
    this.#setup = setup;
    this.#seed = seed;
  }

  // ------------------------------------------------------------ reading

  async get(projectId: Id): Promise<Onboarding> {
    const project = this.#ctx.services.projects.get(projectId);
    const setup = this.#setup.get(project.id);
    const memo = setup.onboarding ?? {};
    const parts: Record<OnboardingStepId, Part> = {
      read: this.#read(setup),
      explore: this.#explore(project.id, setup.state === "ready"),
      services: await this.#services(project.id),
      signins: await this.#signins(project.id),
      warm: this.#warm(project.id, memo.warmedAt ?? null),
    };
    const steps: OnboardingStep[] = ONBOARDING_STEPS.map((id) => {
      let part = parts[id];
      const ownerSkipped = !!memo.skipped?.includes(id) && part.state !== "done";
      if (ownerSkipped) part = { state: "skipped", reason: "Skipped", taskId: part.taskId };
      else if (memo.failed?.step === id && part.state === "todo") part = { ...part, state: "failed", reason: memo.failed.reason };
      const key = `${project.id}:${id}`;
      const t = this.#times.get(key) ?? { startedAt: null, finishedAt: null };
      if (part.state === "running" && !t.startedAt) t.startedAt = now();
      if ((part.state === "done" || part.state === "failed") && t.startedAt && !t.finishedAt) t.finishedAt = now();
      if (part.state === "todo" || part.state === "running") t.finishedAt = null;
      this.#times.set(key, t);
      return { id, ...part, skippedByOwner: ownerSkipped, startedAt: t.startedAt, finishedAt: t.finishedAt, estimateSec: ESTIMATE_SEC[id] };
    });
    const done = steps.every((s) => s.state === "done" || s.state === "skipped");
    const chain = this.#chains.get(project.id) ?? null;
    let startedAt: string | null = null;
    try {
      startedAt = setup.initTaskId ? this.#ctx.services.tasks.get(setup.initTaskId).createdAt : null;
    } catch {}
    return { steps, done, active: !done && (memo.started === true || setup.state !== "ready"), chain, startedAt };
  }

  #read(setup: ReturnType<SetupServiceImpl["get"]>): Part {
    switch (setup.state) {
      case "ready":
        return { state: "done", reason: null, taskId: setup.initTaskId };
      case "initializing":
        // Parked in the outbox while T3 is not connected: say so, it is not reading anything yet.
        return { state: "running", reason: this.#initWaitsForT3(setup.initTaskId) ? "Waiting for T3 Code to connect" : "Reading the repo", taskId: setup.initTaskId };
      case "proposed":
        return { state: "needs-you", reason: "Review the proposal and confirm it", taskId: setup.initTaskId };
      default:
        return { state: "todo", reason: null, taskId: null };
    }
  }

  #initWaitsForT3(taskId: Id | null): boolean {
    if (!taskId) return false;
    try {
      return this.#ctx.services.tasks.get(taskId).state === "waiting-t3";
    } catch {
      return false;
    }
  }

  #explore(projectId: Id, confirmed: boolean): Part {
    let tasks: Task[] = [];
    try {
      tasks = this.#ctx.services.tasks.list(projectId).filter((t) => t.kind === "explore");
    } catch {}
    const live = tasks.find((t) => ACTIVE.includes(t.state));
    if (live) return { state: "running", reason: "Exploring in the background", taskId: live.id };
    const ok = tasks.find((t) => t.state === "applied" || t.state === "no-changes" || t.state === "review" || t.state === "pr-open");
    if (ok) return { state: "done", reason: null, taskId: ok.id };
    return { state: "todo", reason: confirmed ? null : "Starts when you confirm the proposal", taskId: tasks[0]?.id ?? null };
  }

  async #services(projectId: Id): Promise<Part> {
    const localEnv = this.#ctx.services.localEnv;
    if (!localEnv) return { state: "skipped", reason: "No local environment on this daemon", taskId: null };
    try {
      const status = await localEnv.status(projectId);
      if (!status.plan.up && !status.plan.compose.length && !status.detected.compose.length) {
        const sqlite = Object.values(status.plan.env).some((v) => /^file:/i.test(v));
        return { state: "skipped", reason: sqlite ? "No services to start (the database is a SQLite file)" : "No services to start", taskId: null };
      }
      if (status.running?.action === "up") return { state: "running", reason: "Starting the stack", taskId: null };
      const stack = await localEnv.stack(projectId);
      if (stack.total > 0 && stack.up === stack.total) return { state: "done", reason: stack.line, taskId: null };
      if (!status.docker.running) return { state: "todo", reason: status.docker.problem ?? "Docker is not running", taskId: null };
      if (status.last && status.last.action === "up" && !status.last.ok) return { state: "failed", reason: lastLine(status.last.output) || "Start failed", taskId: null };
      return { state: "todo", reason: stack.total ? `${stack.up} of ${stack.total} services up` : null, taskId: null };
    } catch (e) {
      return { state: "todo", reason: errorText(e), taskId: null };
    }
  }

  async #signins(projectId: Id): Promise<Part> {
    const setup = this.#setup.get(projectId);
    // The roles come from step 1's proposal: until it is confirmed there is nothing to sign in as yet.
    if (setup.state !== "ready") return { state: "todo", reason: "Waits for step 1", taskId: null };
    const roles = setup.roles.filter((r) => !r.public && r.id !== "public");
    if (!roles.length) return { state: "skipped", reason: "No signed-in roles", taskId: null };
    let ready = 0;
    try {
      const config = this.#config(projectId);
      const accounts = listAccounts(config, accountsFile(this.#ctx.home, projectId));
      ready = roles.filter((r) => accounts.find((a) => a.id === r.id)?.ready).length;
    } catch {}
    const localEnv = this.#ctx.services.localEnv;
    const status = await localEnv?.status(projectId).catch(() => null);
    // Saved credentials sign in only once the account exists: with a local stack that seeds, after a seed succeeded.
    const awaitsSeed = ready > 0 && signInsAwaitSeed(status ?? null);
    if (ready === roles.length && !awaitsSeed) return { state: "done", reason: `${ready} sign-in${ready === 1 ? "" : "s"} ready`, taskId: null };
    const seed = this.#seed.status(projectId);
    const task = seed.task;
    if (task && !FINAL.includes(task.state)) {
      const waiting = task.state === "review" || task.state === "needs-you";
      return { state: waiting ? "needs-you" : "running", reason: waiting ? "Apply the seed thread's try" : "Auto-seed is writing the accounts", taskId: task.id };
    }
    {
      if (status?.running?.action === "seed" || status?.running?.action === "migrate") return { state: "running", reason: status.running.action === "seed" ? "Seeding" : "Running migrations", taskId: null };
      if (status?.last && !status.last.ok && (status.last.action === "seed" || status.last.action === "migrate")) return { state: "failed", reason: lastLine(status.last.output) || `${status.last.action} failed`, taskId: null };
    }
    if (awaitsSeed) return { state: "todo", reason: `${ready} of ${roles.length} sign-ins saved: seed the local database to create the accounts`, taskId: null };
    return { state: "todo", reason: `${ready} of ${roles.length} sign-ins saved`, taskId: null };
  }

  /**
   * Done when a warm slot is ready at the base branch (projects with warm checkouts) and every app that can warm a
   * device has one held at a warm screen; apps that cannot (custom runner, Android, no screen yet) do not block.
   * Once done it stays done (kept in setup.json): warm sessions end on their own, and setup is not undone by that.
   */
  #warm(projectId: Id, warmedAt: string | null): Part {
    let status: WarmStatus | null = null;
    try {
      status = this.#ctx.services.runner?.warmStatus?.(projectId) ?? null;
    } catch {}
    const live = warmPart(status);
    if (live.state === "done") {
      if (!warmedAt) {
        try {
          this.#setup.updateOnboarding(projectId, (m) => ({ ...m, warmedAt: now() }));
        } catch {}
      }
      return live;
    }
    if (!warmedAt || live.state === "skipped") return live;
    return { state: "done", reason: `Warmed up before · ${live.reason ?? "nothing is held now"}`, taskId: null };
  }

  #config(projectId: Id) {
    try {
      return this.#ctx.services.projects.config(projectId);
    } catch {
      return null;
    }
  }

  // ------------------------------------------------------------ acting

  async skip(projectId: Id, step: unknown, skip = true): Promise<Onboarding> {
    if (!ONBOARDING_STEPS.includes(step as OnboardingStepId)) throw new HttpError(400, `step must be one of ${ONBOARDING_STEPS.join(", ")}`, "invalid_body");
    const id = step as OnboardingStepId;
    this.#setup.updateOnboarding(projectId, (m) => {
      const rest = (m.skipped ?? []).filter((s) => s !== id);
      return { ...m, skipped: skip ? [...rest, id] : rest };
    });
    return this.get(projectId);
  }

  /** "Do the rest for me": starts the chain in the background and returns the checklist as it is now. */
  async run(projectId: Id, input: { from?: unknown }, by: Author): Promise<Onboarding> {
    const project = this.#ctx.services.projects.get(projectId);
    let from: OnboardingStepId | null = null;
    if (input.from !== undefined && input.from !== null) {
      if (!CHAIN.includes(input.from as OnboardingStepId)) throw new HttpError(400, `from must be one of ${CHAIN.join(", ")}`, "invalid_body");
      from = input.from as OnboardingStepId;
    }
    if (this.#chains.has(project.id)) return this.get(project.id);
    this.#setup.updateOnboarding(project.id, (m) => ({ ...m, started: true, failed: null }));
    const first = from ?? CHAIN[0];
    this.#chains.set(project.id, { current: first, startedAt: now() });
    // Step 1 runs alongside: the init thread reads the repo while the chain starts services.
    if (this.#setup.get(project.id).state === "new") void this.#setup.initialize(project.id, {}, by).catch((e) => this.#ctx.log.warn("onboarding: could not start the init thread", { error: errorText(e) }));
    void this.#chain(project.id, first, by);
    return this.get(project.id);
  }

  async #chain(projectId: Id, from: OnboardingStepId, by: Author): Promise<void> {
    let failed: { step: OnboardingStepId; reason: string } | null = null;
    try {
      for (const step of CHAIN.slice(CHAIN.indexOf(from))) {
        const before = (await this.get(projectId)).steps.find((s) => s.id === step)!;
        if (before.state === "done" || before.state === "skipped") continue;
        this.#chains.set(projectId, { current: step, startedAt: this.#chains.get(projectId)?.startedAt ?? now() });
        this.#ctx.bus.emit({ type: "setup.changed", projectId, setup: this.#setup.get(projectId) });
        try {
          await this.#doStep(projectId, step, by);
        } catch (e) {
          failed = { step, reason: errorText(e) };
          break;
        }
        const after = (await this.get(projectId)).steps.find((s) => s.id === step)!;
        // Waiting for the owner (apply the seed thread's try) or running on its own: the chain stops here, no failure.
        if (after.state === "needs-you" || after.state === "running") break;
        if (after.state !== "done" && after.state !== "skipped") {
          failed = { step, reason: after.reason ?? this.#unfinished(projectId, step) };
          break;
        }
      }
    } finally {
      this.#chains.delete(projectId);
      try {
        this.#setup.updateOnboarding(projectId, (m) => ({ ...m, failed }));
      } catch {}
    }
  }

  /** Why a step the chain ran ended neither done nor failed: its title, and for the warm row what its devices did. */
  #unfinished(projectId: Id, step: OnboardingStepId): string {
    const title = STEP_TITLES[step];
    if (step !== "warm") return `${title} did not finish`;
    let status: WarmStatus | null = null;
    try {
      status = this.#ctx.services.runner?.warmStatus?.(projectId) ?? null;
    } catch {}
    const ended = status?.devices.find((d) => d.screenId && (d.state === "ended" || d.state === "failed"));
    if (ended) return `${title} did not finish: ${warmLabel({ title: ended.screenTitle, roleTitle: ended.roleTitle })} on ${ended.tableName ?? ended.app} ${ended.state === "failed" ? "failed" : "ended before it was ready"}${ended.reason ? ` (${ended.reason})` : ""}`;
    return `${title} did not finish: no device got ready at a warm screen`;
  }

  async #doStep(projectId: Id, step: OnboardingStepId, by: Author): Promise<void> {
    const localEnv = this.#ctx.services.localEnv;
    if (step === "services") {
      if (!localEnv) return;
      await localEnv.start(projectId, "up");
      await localEnv.idle(projectId);
      const status = await localEnv.status(projectId, { fresh: true });
      if (status.last && !status.last.ok) throw new Error(lastLine(status.last.output) || "Start failed");
      return;
    }
    if (step === "signins") {
      if (!localEnv) throw new Error("No local environment on this daemon");
      const migrations = await localEnv.migrations(projectId).catch(() => null);
      if (migrations?.pending && migrations.command) {
        await localEnv.start(projectId, "migrate", { confirm: true });
        await localEnv.idle(projectId);
        const status = await localEnv.status(projectId);
        if (status.last && !status.last.ok) throw new Error(lastLine(status.last.output) || "Migrations failed");
      }
      await this.#seed.start(projectId, { confirm: true }, by);
      return;
    }
    if (step === "warm") {
      const runner = this.#ctx.services.runner;
      if (!runner?.prewarm) throw new Error("Warm tables are not available on this daemon");
      // Both parts: the slot at the base, then the devices at their warm screens.
      await runner.prewarm({ projectId });
      const until = Date.now() + WAIT_STEP_MS;
      while (Date.now() < until) {
        const part = warmPart(runner.warmStatus(projectId));
        if (part.state !== "running") return;
        await sleep(this.pollMs);
      }
    }
  }
}

/** The warm row from the warm status (exported for tests). */
export function warmPart(status: WarmStatus | null): Part {
  const none = { taskId: null };
  if (!status) return { state: "skipped", reason: "Warm tables are not available on this daemon", ...none };
  const slots = status.slots ?? [];
  const devices = status.devices ?? [];
  const screens = status.screens ?? [];
  const branch = status.base?.branch ?? null;
  // Apps that can hold a device: a Playwright or Maestro app (not Android) with a warm screen.
  const warmable = screens.filter((s) => s.chosen.length > 0 && !devices.some((d) => d.app === s.app && d.state === "skipped" && !d.screenId));
  const cannot = devices.filter((d) => d.state === "skipped" && !d.screenId);
  if (!slots.length && !warmable.length) return { state: "skipped", reason: cannot[0]?.reason ?? status.note ?? "This project does not use a warm table", ...none };
  const slot = slots.find((s) => s.ready && branch !== null && s.ref === branch && s.sha === status.base?.sha) ?? null;
  const slotDone = !slots.length || !!slot;
  const ready = warmable.map((s) => devices.find((d) => d.app === s.app && d.state === "ready")).filter((d): d is WarmStatus["devices"][number] => !!d);
  // An app whose every pick found every table taken (more warm screens than tables) is not a failure once others are ready.
  const tableless = warmable.filter((s) => !ready.some((d) => d.app === s.app) && devices.some((d) => d.app === s.app && d.screenId) && devices.filter((d) => d.app === s.app && d.screenId).every((d) => d.state === "skipped" && d.noTable));
  if (slotDone && ready.length > 0 && ready.length + tableless.length === warmable.length) {
    const where = ready.map((d) => `${d.tableName ?? d.app} at ${warmLabel({ title: d.screenTitle, roleTitle: d.roleTitle })}`);
    const left = tableless.map((s) => `${s.title}: no free ${s.platform} table`);
    const at = slot && status.base ? `${status.base.branch} @${status.base.sha.slice(0, 7)}` : slots.length ? null : "main checkout as it is";
    return { state: "done", reason: [at, ...where, ...left].filter(Boolean).join(" · ") || "A warm table is ready", ...none };
  }
  if (slotDone && !warmable.length && slots.length) return { state: "done", reason: slot && status.base ? `${status.base.branch} @${status.base.sha.slice(0, 7)}` : "A warm checkout is ready", ...none };
  const preparing = slots.find((s) => s.busy || s.step);
  if (preparing) return { state: "running", reason: preparing.step ?? "Preparing the warm checkout", ...none };
  const starting = devices.find((d) => d.state === "starting");
  if (starting) return { state: "running", reason: [starting.step ?? `Opening ${starting.tableName ?? starting.platform}`, starting.screenTitle && warmLabel({ title: starting.screenTitle, roleTitle: starting.roleTitle })].filter(Boolean).join(" · "), ...none };
  if (status.error) return { state: "failed", reason: status.error, ...none };
  const failed = devices.find((d) => (d.state === "failed" || d.state === "skipped") && d.screenId && warmable.some((s) => s.app === d.app) && !ready.some((r) => r.app === d.app));
  if (failed && slotDone) return { state: "failed", reason: failed.reason ?? `${warmLabel({ title: failed.screenTitle, roleTitle: failed.roleTitle })} did not open`, ...none };
  return { state: "todo", reason: null, ...none };
}

/**
 * Whether saved sign-ins still wait for their accounts: there is a local stack (in use, or one Start would run) with a seed command and no
 * seed has succeeded on this machine yet (a fresh local database has no users, whatever credentials are saved).
 */
export function signInsAwaitSeed(status: Pick<LocalEnvStatus, "plan" | "useForCaptures" | "seededAt"> | null): boolean {
  if (!status?.plan?.seed) return false;
  // A stack vibeboard can start counts even before captures use it (a fresh one is off until Start): its database
  // is where the accounts will be. Without one, the seed may target a database that already has them.
  if (!status.useForCaptures && !status.plan.up) return false;
  return !status.seededAt;
}
